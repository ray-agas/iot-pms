import "server-only";

import { and, desc, eq, isNull, or } from "drizzle-orm";

import { ALGOPIN_TYPES, checkAlgoPin, inwardHours, localHourStart, nowIn } from "@/lib/algopin-rules";

import { deletedBeforeOf } from "../application/access-codes";
import { managedAllowlist } from "../application/device-registry";
import { vaultFingerprint, vaultRow } from "../application/pin-vault";
import { checkAlgoPinIssue } from "../application/safety";
import { machineCaller } from "../application/scopes";
import { getPinKey } from "../config";
import type { IgloohomeClient } from "../igloohome/client";
import { ProviderError } from "../igloohome/errors";
import type { Db } from "../storage/db";
import { algopinRequests, pins, cabins, accessPoints, accessCabinLinks, accessCredentials } from "../storage/schema";
import { appendAccessEvents } from "./journal";
import { backoffMs, failAccessPoint, windowChangedIfDone } from "./lifecycle";

// The offline PIN (docs/contracts/access-platform-v1.md §4.9, plan step 8): when the cabin is still offline 30 minutes before the
// stay (or already inside it), Access Platform stops retrying the standard PIN and issues an hourly algoPIN instead. igloohome
// computes it and the lock checks it on its own, so it works with the Bridge down; nothing has to reach the lock.
//   - Whole local hours inside the window (start up, end down): never valid outside what PMS asked for.
//   - Never both methods on one access point: only an access point with nothing in flight (next action "create") and
//     no unknown write being checked (`confirming`).
//   - The bed of an offline door is offline too: an algoPIN (7+ digits) can't be written as a 6-digit custom PIN.
//   - A deleted algoPIN is dead on that lock for good (EXP-20260928-01 K8): try the next variance.

const LEAD_MS = 30 * 60_000;
const VARIANCES = ALGOPIN_TYPES.hourly.variances; // 1–3
const ACTOR = "access:worker";

export interface OfflineDeps {
  db: Db;
  now: Date;
  algoPin: boolean; // IGLOOHOME_ENABLE_ALGOPIN
  api?: Partial<Pick<IgloohomeClient, "createAlgoPin">>;
}

export async function offlineFallback(deps: OfflineDeps): Promise<number> {
  const { db, now } = deps;
  const rows = await db
    .select({
      ap: accessPoints,
      credential: accessCredentials,
      timeZone: cabins.timeZone,
      cabinCode: cabins.cabinCode,
      link: accessCabinLinks.state,
    })
    .from(accessPoints)
    .innerJoin(accessCredentials, eq(accessCredentials.id, accessPoints.credentialId))
    .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
    .leftJoin(accessCabinLinks, eq(accessCabinLinks.cabinId, cabins.id))
    .where(
      and(
        eq(accessPoints.status, "pending"),
        eq(accessPoints.nextAction, "create"),
        eq(accessPoints.method, "standard"),
        eq(accessPoints.confirming, false), // an earlier write's outcome is still being checked: it may be on the lock
        isNull(accessCredentials.revokedAt),
        or(isNull(accessCredentials.revokeWhen), eq(accessCredentials.revokeWhen, "at_end")),
      ),
    );
  let done = 0;
  for (const r of rows) {
    const doorOffline = r.ap.accessPoint === "bed" && (await methodOf(db, r.ap.credentialId, "door")) === "offline";
    if (!doorOffline && (r.link !== "offline" || now.getTime() < r.credential.validFrom.getTime() - LEAD_MS)) continue;
    const tz = r.timeZone!; // required with a ref (cabins_ref_needs_time_zone)
    // From the stay's start, or from the current hour if it already began (an hourly algoPIN may start up to 1 h ago).
    const from = Math.max(r.credential.validFrom.getTime(), localHourStart(now.getTime(), tz));
    const window = inwardHours(from, r.credential.validUntil.getTime(), tz);
    if (!window) {
      // Contract §7.2: the standard PIN is retried until the window begins; then it has failed.
      if (now >= r.credential.validFrom) {
        await fail(db, r, "OFFLINE_WINDOW_TOO_SHORT", now);
        done++;
      }
      continue;
    }
    if (!deps.algoPin || !deps.api?.createAlgoPin) continue;
    if (await issue(deps, r, window, "first")) done++;
  }
  return done + (await nextParts(deps));
}

/**
 * An offline PIN's window can't change (§4.5). When the credential now ends later than the PIN covers (an extend, or a
 * stay longer than 672 h), a new offline PIN starts where the current one ends. It is issued 30 minutes before that,
 * not earlier: the current one keeps working until its own end, and a PIN issued more than 256 h ahead could never be
 * deleted (DOC). credential.value_changed tells PMS to read the new value (§4.7).
 * ponytail: a revoke-now in those 30 minutes deletes the new part only; the old one still ends on its own.
 */
async function nextParts(deps: OfflineDeps): Promise<number> {
  const { db, now } = deps;
  if (!deps.algoPin || !deps.api?.createAlgoPin) return 0;
  const rows = await db
    .select({ ap: accessPoints, credential: accessCredentials, timeZone: cabins.timeZone, cabinCode: cabins.cabinCode })
    .from(accessPoints)
    .innerJoin(accessCredentials, eq(accessCredentials.id, accessPoints.credentialId))
    .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
    .where(
      and(
        eq(accessPoints.status, "installed"),
        eq(accessPoints.method, "offline"),
        isNull(accessCredentials.revokedAt),
        or(isNull(accessCredentials.revokeWhen), eq(accessCredentials.revokeWhen, "at_end")),
      ),
    );
  let done = 0;
  for (const r of rows) {
    const tz = r.timeZone!;
    const covered = r.ap.effectiveUntil!.getTime();
    if (covered >= localHourStart(r.credential.validUntil.getTime(), tz)) continue; // it already covers every whole hour
    if (now.getTime() < covered - LEAD_MS) continue;
    const window = inwardHours(covered, r.credential.validUntil.getTime(), tz);
    if (window && (await issue(deps, r, window, "next"))) done++;
  }
  return done;
}

/** The last offline PINs asked for this lock and stay were refused: wait 30 s, 60 s … (backoffMs) before asking again. */
async function refusedRecently(db: Db, deviceId: string, accessName: string, now: Date): Promise<boolean> {
  const recent = await db
    .select({ state: algopinRequests.state, createdAt: algopinRequests.createdAt })
    .from(algopinRequests)
    .where(and(eq(algopinRequests.deviceId, deviceId), eq(algopinRequests.accessName, accessName)))
    .orderBy(desc(algopinRequests.id))
    .limit(10);
  const failures = recent.findIndex((q) => q.state !== "rejected" && q.state !== "unknown");
  const inARow = failures === -1 ? recent.length : failures;
  return inARow > 0 && now.getTime() < recent[0].createdAt.getTime() + backoffMs(inARow);
}

type Row = {
  ap: typeof accessPoints.$inferSelect;
  credential: typeof accessCredentials.$inferSelect;
  timeZone: string | null;
  cabinCode: string | null;
};

async function methodOf(db: Db, credentialId: string, accessPoint: "door" | "bed") {
  const [row] = await db
    .select({ method: accessPoints.method })
    .from(accessPoints)
    .where(and(eq(accessPoints.credentialId, credentialId), eq(accessPoints.accessPoint, accessPoint)));
  return row?.method;
}

async function issue(
  deps: OfflineDeps,
  r: Row,
  window: { startMs: number; endMs: number },
  part: "first" | "next",
): Promise<boolean> {
  const { db, now } = deps;
  const key = getPinKey();
  if (!key) return false;
  const caller = await machineCaller(db);
  const decision = checkAlgoPinIssue({
    role: caller.role,
    enabled: deps.algoPin,
    allowlist: await managedAllowlist(db),
    deviceId: r.ap.deviceId,
    algoPinCapable: true, // door locks and the EK2X keypad (HW, EXP-20260928-01); igloohome refuses otherwise
    grantedScopes: caller.scopes,
    ceiling: caller.ceiling,
    scope: ALGOPIN_TYPES.hourly.scope,
  });
  if (!decision.allowed) {
    console.warn(`[access] access point #${r.ap.id}: no offline PIN: ${decision.reason}`);
    return false;
  }
  if (await refusedRecently(db, r.ap.deviceId, r.credential.label, now)) return false;
  const tz = r.timeZone!;
  const start = nowIn(tz, window.startMs);
  const end = nowIn(tz, window.endMs);
  for (let variance = 1; variance <= VARIANCES; variance++) {
    const check = checkAlgoPin(
      {
        type: "hourly",
        accessName: r.credential.label,
        variance,
        startDate: start.date,
        startHour: start.hour,
        endDate: end.date,
        endHour: end.hour,
      },
      { now: now.getTime(), timeZone: tz },
    );
    if (!check.body) {
      console.warn(`[access] access point #${r.ap.id}: no offline PIN: ${Object.values(check.errors).join("; ")}`);
      return false;
    }
    // Like the staff algoPIN form: the row first, then the call; shown on the Access page with its activation rule.
    const [code] = await db
      .insert(algopinRequests)
      .values({
        createdAt: now,
        actor: ACTOR,
        deviceId: r.ap.deviceId,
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
      created = await deps.api!.createAlgoPin!(r.ap.deviceId, "hourly", check.body);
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
      console.warn(`[access] access point #${r.ap.id}: offline PIN refused: ${e.code}`);
      return false; // tried again after a backoff (refusedRecently); it gives up when the stay starts (sweepStuck)
    }
    const fingerprint = vaultFingerprint(created.pin);
    await db
      .update(algopinRequests)
      .set({ state: "issued", pinId: created.pinId ?? null, pinFingerprint: fingerprint, httpStatus: 200 })
      .where(eq(algopinRequests.id, code.id));
    if (await deletedBeforeOf(fingerprint, r.ap.deviceId, now, db)) continue; // dead on this lock: next variance

    const kept = await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      // A revoke or window change may have come in while igloohome computed the PIN: only an unchanged access point
      // takes it (as settle does in the worker). The unused algoPIN's value is never shown to anyone.
      const [current] = await tx.select().from(accessPoints).where(eq(accessPoints.id, r.ap.id)).for("update");
      if (
        !current ||
        current.status !== r.ap.status ||
        current.nextAction !== r.ap.nextAction ||
        current.pinId !== r.ap.pinId
      )
        return false;
      const [vault] = await tx
        .insert(pins)
        .values(
          vaultRow(
            {
              deviceId: r.ap.deviceId,
              kind: "algopin",
              pinType: "hourly",
              pin: created.pin,
              accessName: check.body!.accessName,
              startAt: check.body!.startDate,
              endAt: check.body!.endDate,
              algopinRequestId: code.id,
              actor: ACTOR,
            },
            key,
          ),
        )
        .returning({ id: pins.id });
      const effectiveUntil = new Date(window.endMs);
      if (part === "next") {
        // The previous part stays in the vault as it was: it keeps working until its own end.
        await tx
          .update(accessPoints)
          .set({ pinId: vault.id, since: now, effectiveUntil })
          .where(eq(accessPoints.id, r.ap.id));
        await appendAccessEvents(
          tx,
          [
            {
              type: "credential.value_changed",
              credentialId: r.credential.id,
              cabinCode: r.cabinCode ?? undefined,
              data: {
                accessPoint: r.ap.accessPoint,
                method: "offline",
                effectiveFrom: new Date(window.startMs).toISOString(),
                effectiveUntil: effectiveUntil.toISOString(),
              },
            },
          ],
          now,
        );
      } else {
        // The standard value never reached the lock (every write was refused, or none was sent): release it.
        await tx.update(pins).set({ revokedAt: now, revokedBy: ACTOR }).where(eq(pins.id, r.ap.pinId));
        const effectiveFrom = new Date(window.startMs);
        await tx
          .update(accessPoints)
          .set({
            method: "offline",
            pinId: vault.id,
            status: "installed",
            since: now,
            effectiveFrom,
            effectiveUntil,
            nextAction: null,
            nextTryAt: null,
          })
          .where(eq(accessPoints.id, r.ap.id));
        const data = {
          accessPoint: r.ap.accessPoint,
          method: "offline",
          effectiveFrom: effectiveFrom.toISOString(),
          effectiveUntil: effectiveUntil.toISOString(),
        };
        await appendAccessEvents(
          tx,
          [{ type: "credential.installed", credentialId: r.credential.id, cabinCode: r.cabinCode ?? undefined, data }],
          now,
        );
      }
      await windowChangedIfDone(tx, r.credential.id, now);
      return true;
    });
    return kept;
  }
  await fail(db, r, "PROVIDER_ERROR", now); // every variance is dead on this lock
  return true;
}

async function fail(db: Db, r: Row, reason: "OFFLINE_WINDOW_TOO_SHORT" | "PROVIDER_ERROR", now: Date) {
  await db.transaction((t) => failAccessPoint(t as unknown as Db, r.ap, reason, now));
}
