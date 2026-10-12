import "server-only";

import { and, asc, eq, inArray } from "drizzle-orm";

import { ALGOPIN_TYPES, checkAlgoPin, nowIn, outwardHours } from "@/lib/algopin-rules";

import { deletedBeforeOf } from "../application/access-codes";
import { managedAllowlist } from "../application/device-registry";
import { igloohomeAs } from "../application/igloohome-session";
import { vaultFingerprint } from "../application/pin-vault";
import { checkAlgoPinIssue } from "../application/safety";
import { machineCaller } from "../application/scopes";
import { getAppEnvironment, getIgloohomeConfig, type AppEnvironment } from "../config";
import type { IgloohomeClient } from "../igloohome/client";
import { ProviderError } from "../igloohome/errors";
import type { Db } from "../storage/db";
import { algopinRequests, accessCredentials, accessPoints, cabins } from "../storage/schema";
import { accessError, type AccessReply } from "./http";

// SHOWCASE ONLY (offline PIN): docs/plans/showcase-offline-pin.md (the user, 2026-10-08).
// Next to the custom PIN, the guest also gets the offline PIN (an hourly algoPIN) of every access point whose lock has the custom
// PIN, so the demo can show both. Nothing is stored and the credential does not change: an algoPIN is deterministic (the same lock,
// hours, name and variance give the same value, EXP-20260926-02 A2, EXP-20260928-01 K8), so asking again gives the same answer.
// Only the audit row every algoPIN gets (algopin_requests, with the actor) is written. The hours round outward (outwardHours).
// Limits that follow from igloohome's rules (DOC): a start more than 1 hour ago can't be asked for, so after that the value is
// only in the guest's email; and a value deleted from a lock is dead there for good, so the next variance is tried.

const VARIANCES = ALGOPIN_TYPES.hourly.variances; // 1–3

export interface ShowcaseDeps {
  now: Date;
  enabled: boolean; // showcaseEnabled(...)
  api?: Partial<Pick<IgloohomeClient, "createAlgoPin">>;
}

/** Development only, and only with algoPINs switched on (IGLOOHOME_ENABLE_ALGOPIN). Production never answers. */
export function showcaseEnabled(s: { environment: AppEnvironment; algoPin: boolean }): boolean {
  return s.environment === "development" && s.algoPin;
}

/** The route's wiring: the settings and the vendor client as the machine caller. */
export async function showcaseOfflinePinsNow(db: Db, id: string, actor: string, now: Date): Promise<AccessReply> {
  const enabled = showcaseEnabled({
    environment: getAppEnvironment(),
    algoPin: Boolean(getIgloohomeConfig()?.enableAlgoPin),
  });
  return showcaseOfflinePins(db, id, actor, {
    now,
    enabled,
    api: enabled ? igloohomeAs((await machineCaller(db)).scopes) : undefined,
  });
}

export async function showcaseOfflinePins(db: Db, id: string, actor: string, deps: ShowcaseDeps): Promise<AccessReply> {
  if (!deps.enabled)
    return accessError(404, "SHOWCASE_OFF", "Offline PINs next to the custom PIN are a showcase in development only");
  const [c] = /^[0-9a-f-]{36}$/i.test(id)
    ? await db
        .select({ credential: accessCredentials, timeZone: cabins.timeZone })
        .from(accessCredentials)
        .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
        .where(eq(accessCredentials.id, id.toLowerCase()))
    : [];
  if (!c) return accessError(404, "CREDENTIAL_NOT_FOUND", "No such credential");
  if (c.credential.revokedAt) return accessError(410, "CREDENTIAL_REVOKED", "This credential is revoked");
  const aps = await db
    .select({ accessPoint: accessPoints.accessPoint, deviceId: accessPoints.deviceId })
    .from(accessPoints)
    .where(and(eq(accessPoints.credentialId, c.credential.id), inArray(accessPoints.status, ["installed", "updating"])))
    .orderBy(asc(accessPoints.id));
  if (aps.length === 0)
    return accessError(409, "NOT_INSTALLED", "No access point has the custom PIN on its lock yet", true);

  const tz = c.timeZone!; // required with a ref (cabins_ref_needs_time_zone)
  const window = outwardHours(c.credential.validFrom.getTime(), c.credential.validUntil.getTime(), tz);
  const values: { accessPoint: string; pin: string; effectiveFrom: string; effectiveUntil: string }[] = [];
  const missing: { accessPoint: string; reason: string }[] = [];
  for (const ap of aps) {
    const got = await offlinePin(db, deps, actor, ap.deviceId, c.credential.label, window, tz);
    if ("pin" in got)
      values.push({
        accessPoint: ap.accessPoint,
        pin: got.pin,
        effectiveFrom: new Date(window.startMs).toISOString(),
        effectiveUntil: new Date(window.endMs).toISOString(),
      });
    else missing.push({ accessPoint: ap.accessPoint, reason: got.reason });
  }
  return { status: 200, body: { credentialId: c.credential.id, values, missing } };
}

async function offlinePin(
  db: Db,
  deps: ShowcaseDeps,
  actor: string,
  deviceId: string,
  accessName: string,
  window: { startMs: number; endMs: number },
  tz: string,
): Promise<{ pin: string } | { reason: string }> {
  const { now } = deps;
  const caller = await machineCaller(db);
  const decision = checkAlgoPinIssue({
    role: caller.role,
    enabled: deps.enabled,
    allowlist: await managedAllowlist(db),
    deviceId,
    algoPinCapable: true, // door locks and the EK2X keypad (HW, EXP-20260928-01)
    grantedScopes: caller.scopes,
    ceiling: caller.ceiling,
    scope: ALGOPIN_TYPES.hourly.scope,
  });
  if (!decision.allowed) return { reason: decision.reason ?? "not allowed" };
  if (!deps.api?.createAlgoPin) return { reason: "unavailable" };
  const start = nowIn(tz, window.startMs);
  const end = nowIn(tz, window.endMs);
  for (let variance = 1; variance <= VARIANCES; variance++) {
    const check = checkAlgoPin(
      {
        type: "hourly",
        accessName,
        variance,
        startDate: start.date,
        startHour: start.hour,
        endDate: end.date,
        endHour: end.hour,
      },
      { now: now.getTime(), timeZone: tz },
    );
    if (!check.body) return { reason: Object.values(check.errors).join("; ") };
    const [code] = await db
      .insert(algopinRequests)
      .values({
        createdAt: now,
        actor,
        deviceId,
        pinType: "hourly",
        accessName: check.body.accessName,
        variance,
        startAt: check.body.startDate,
        endAt: check.body.endDate ?? null,
        startMs: check.startMs!,
        endMs: check.endMs ?? null,
        activateByMs: check.activateBy ?? null,
        state: "requested",
      })
      .returning({ id: algopinRequests.id });
    let created: { pin: string; pinId?: string };
    try {
      created = await deps.api.createAlgoPin(deviceId, "hourly", check.body);
    } catch (error) {
      const e = error instanceof ProviderError ? error : new ProviderError("unavailable", (error as Error).message);
      await db
        .update(algopinRequests)
        .set({
          state: e.status === undefined ? "unknown" : "rejected",
          httpStatus: e.status ?? null,
          errorCode: e.code,
          errorMessage: e.message,
        })
        .where(eq(algopinRequests.id, code.id));
      return { reason: "refused" };
    }
    const fingerprint = vaultFingerprint(created.pin);
    await db
      .update(algopinRequests)
      .set({ state: "issued", pinId: created.pinId ?? null, pinFingerprint: fingerprint, httpStatus: 200 })
      .where(eq(algopinRequests.id, code.id));
    if (await deletedBeforeOf(fingerprint, deviceId, now, db)) continue; // dead on this lock: the next variance
    return { pin: created.pin };
  }
  return { reason: "every variance was deleted from this lock before" };
}
