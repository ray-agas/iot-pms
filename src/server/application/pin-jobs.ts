import "server-only";

import { opensOf } from "@/lib/device-kinds";
import { provenUnsupported } from "@/lib/device-support";

import { eq } from "drizzle-orm";

import { checkCustomPin, checkDeletePin, type CustomPinDraft, type CustomPinJobData } from "@/lib/pin-job-rules";

import { getIgloohomeConfig, getWebhookConfig } from "../config";
import type { IgloohomeClient } from "../igloohome/client";
import { ProviderError, type ProviderErrorCode } from "../igloohome/errors";
import { AMBIGUOUS_DISPLAY_ID, byDisplayId, redactDeviceId } from "../igloohome/redaction";
import { pinFingerprint } from "../igloohome/webhooks";
import { getDb, type Db } from "../storage/db";
import { providerJobs } from "../storage/schema";
import { getTopology, igloohomeAs, placesOf, toLoadError, type LoadError } from "./dashboard";
import { managedAllowlist } from "./device-registry";
import { loadTargets, recentJobs } from "./health-check";
import { markRevoking, storePin } from "./pin-vault";
import { checkHealthCheck, type HealthCheckDecision } from "./safety";
import { checkConfirmation, type Confirmation } from "./step-up";
import { audit } from "../users";
import type { Caller } from "./scopes";

// M5 E12/E14: Bridge job 4 (create custom PIN) and job 5 (delete PIN). Same pipeline as health checks: the
// provider_jobs row is written before the POST, the POST is never retried, the job page follows it to the end.
// The PIN is never stored: only its fingerprint, so the job and later lock logs can be matched.

const PIN_SCOPES = {
  pin_create: "igloohomeapi/create-pin-bridge-proxied-job",
  pin_delete: "igloohomeapi/delete-pin-bridge-proxied-job",
} as const;
export type PinKind = keyof typeof PIN_SCOPES;

export interface PinJobTarget {
  deviceRef: string;
  name: string;
  bridgeName?: string;
  timeZone: string;
  create: { allowed: boolean; reason?: string };
  remove: { allowed: boolean; reason?: string };
  /** G1: undocumented for this device kind; the form asks for a reason and the password. */
  experimental?: boolean;
  kind: string;
  place?: string; // cabin
  /** Keypads: the devices a PIN typed here unlocks (e.g. the bedlock switch). */
  opens?: string[];
}

async function decide(kind: PinKind, caller: Caller) {
  const config = getIgloohomeConfig();
  if (!config) return undefined;
  const now = new Date();
  const [targets, jobs, topology, allowlist] = await Promise.all([
    loadTargets(),
    getDb().then((db) => recentJobs(db, now)),
    getTopology(),
    managedAllowlist(),
  ]);
  const roomTz = new Map((topology.data?.vendorProperties ?? []).map((r) => [r.id, r.timezone]));
  const views = new Map((topology.data?.devices ?? []).map((d) => [d.id, d]));
  const places = placesOf(topology.data);
  return (
    targets
      // Locks and the keypad (proven, G1). Kinds proven unable to hold PINs (the switch) are left out; its PINs live on
      // its keypad. Symmetric for create and delete so both lists always hold the same devices.
      .filter(
        (t) =>
          (t.kind === "lock" || t.kind === "keypad" || t.kind === "switch") &&
          !provenUnsupported(t.kind, ["pin_create", "pin_delete"]),
      )
      .map((t) => {
        const ref = redactDeviceId(t.device.deviceId);
        const view = views.get(ref);
        const decision = checkHealthCheck({
          role: caller.role,
          enabled: config.enablePinJobs,
          allowlist,
          kind,
          device: { id: t.device.deviceId, kind: t.kind },
          bridgeId: t.bridge?.deviceId,
          scope: PIN_SCOPES[kind],
          grantedScopes: caller.scopes,
          ceiling: caller.ceiling,
          experiments: caller.experiments,
          recentJobs: jobs,
          now,
        });
        return {
          target: t,
          ref,
          name: view?.name ?? ref,
          opens: opensOf(view, (r) => views.get(r)?.name),
          bridgeName: t.bridge
            ? (views.get(redactDeviceId(t.bridge.deviceId))?.name ?? t.bridge.deviceName)
            : undefined,
          timeZone: view?.vendorPropertyIds.map((id) => roomTz.get(id)).find(Boolean) ?? "Asia/Jakarta",
          place: places.get(ref),
          decision,
        };
      })
  );
}

export async function pinJobTargets(caller: Caller): Promise<{ data: PinJobTarget[]; error?: LoadError }> {
  let decided;
  try {
    decided = await Promise.all([decide("pin_create", caller), decide("pin_delete", caller)]);
  } catch (error) {
    return { data: [], error: toLoadError(error) }; // a refusal while a page renders shows in place; sending still throws
  }
  const [create, remove] = decided;
  if (!create || !remove) return { data: [] };
  const data = create.map((c) => {
    const r = remove.find((x) => x.ref === c.ref)!;
    const view = (d: typeof c.decision) => (d.allowed ? { allowed: true } : { allowed: false, reason: d.reason });
    return {
      deviceRef: c.ref,
      name: c.name,
      bridgeName: c.bridgeName,
      timeZone: c.timeZone,
      create: view(c.decision),
      remove: view(r.decision),
      experimental:
        (c.decision.allowed && c.decision.experimental) || (r.decision.allowed && r.decision.experimental) || undefined,
      kind: c.target.kind,
      place: c.place,
      opens: c.opens,
    };
  });
  return { data };
}

export type PinJobResult =
  { ok: true; id: number } | { ok: false; reason: string; id?: number; fieldErrors?: Record<string, string> };

async function send(
  kind: PinKind,
  input: { deviceRef: string; caller: Caller; actor: string; confirm?: Confirmation; uid?: number },
  jobData: CustomPinJobData | { pin: string },
): Promise<PinJobResult> {
  const api = igloohomeAs(input.caller.scopes); // token carries only this user's scopes (plan F3)
  const rows = await decide(kind, input.caller);
  if (!api || !rows) return { ok: false, reason: "igloohome credentials are not set" };
  const row = byDisplayId(rows, input.deviceRef, (r) => r.ref);
  if (row === "ambiguous") return { ok: false, reason: AMBIGUOUS_DISPLAY_ID };
  if (!row) return { ok: false, reason: "Not a lock in the live device list" };
  if (!row.decision.allowed) return { ok: false, reason: row.decision.reason };
  const { target, decision } = row;
  const experimental = Boolean(decision.experimental);
  if (experimental) {
    const refused = await checkConfirmation(
      input.confirm,
      { uid: input.uid, actor: input.actor },
      { action: "device.experiment_started", deviceRef: input.deviceRef },
    );
    if (refused) return { ok: false, reason: refused };
  }

  const result = await submitPinJob({
    kind,
    deviceId: target.device.deviceId,
    decision,
    jobData,
    actor: input.actor,
    api,
    db: await getDb(),
    now: new Date(),
    onRow: experimental
      ? (id) =>
          audit(
            input.actor,
            "device.experiment_started",
            input.deviceRef,
            `${kind === "pin_create" ? "Create custom PIN (job 4)" : "Delete PIN (job 5)"} on ${target.kind} · job #${id} · ${input.confirm!.reason.trim()}`,
          )
      : undefined,
  });
  if (!result.ok) return { ok: false, reason: result.reason, id: result.id };
  // Plan F4: keep the PIN (encrypted) once igloohome accepted the job; a delete marks matching vault entries.
  if (kind === "pin_create") {
    const data = jobData as CustomPinJobData;
    await storePin({
      deviceId: target.device.deviceId,
      kind: "custom",
      pinType: String(data.pinType),
      pin: data.pin,
      accessName: data.accessName,
      startAt: data.startDate,
      endAt: data.endDate,
      createJobId: result.id,
      actor: input.actor,
    });
  } else {
    await markRevoking(target.device.deviceId, jobData.pin, result.id, input.actor);
  }
  return { ok: true, id: result.id };
}

export type SubmitResult =
  { ok: true; id: number } | { ok: false; id: number; reason: string; code: ProviderErrorCode; status?: number };

/**
 * The core of every PIN job: the staff forms (through `send`) and the Access Platform worker. The caller has already passed the
 * guard (checkHealthCheck) and chosen the token. The provider_jobs row is written before the POST, so a crash mid-request
 * leaves "requested", never nothing; the POST is never repeated here (rule 1). No answer at all is "unknown", not
 * "rejected": the job may have reached the Bridge. `onRow` runs between the insert and the POST (the G1 audit line).
 */
export async function submitPinJob(input: {
  kind: PinKind;
  deviceId: string; // full ID
  decision: Extract<HealthCheckDecision, { allowed: true }>;
  jobData: CustomPinJobData | { pin: string };
  actor: string;
  api: Pick<IgloohomeClient, "createPinJob">;
  db: Db;
  now: Date;
  onRow?: (id: number) => Promise<void>;
}): Promise<SubmitResult> {
  const { kind, decision, jobData, db } = input;
  const [{ id }] = await db
    .insert(providerJobs)
    .values({
      createdAt: input.now,
      actor: input.actor,
      kind,
      jobType: decision.jobType,
      deviceId: input.deviceId,
      bridgeId: decision.bridgeId,
      state: "requested",
      pinFingerprint: pinFingerprint(jobData.pin, getWebhookConfig().fingerprintKey),
      experimental: Boolean(decision.experimental),
    })
    .returning({ id: providerJobs.id });
  await input.onRow?.(id);
  try {
    const created = await input.api.createPinJob(
      input.deviceId,
      decision.bridgeId,
      kind === "pin_create" ? { jobType: 4, jobData } : { jobType: 5, jobData: { pin: jobData.pin } },
    );
    await db
      .update(providerJobs)
      .set({ state: "queued", providerJobId: created.jobId, httpStatus: 200 })
      .where(eq(providerJobs.id, id));
    return { ok: true, id };
  } catch (error) {
    const e = error instanceof ProviderError ? error : new ProviderError("unavailable", (error as Error).message);
    await db
      .update(providerJobs)
      .set({
        state: e.status === undefined ? "unknown" : "rejected",
        httpStatus: e.status ?? null,
        errorCode: e.code,
        errorMessage: e.message,
        retryAfterS: e.retryAfterSeconds ?? null,
      })
      .where(eq(providerJobs.id, id));
    return { ok: false, id, reason: e.message, code: e.code, status: e.status };
  }
}

export async function createCustomPin(input: {
  deviceRef: string;
  draft: CustomPinDraft;
  caller: Caller;
  actor: string;
  confirm?: Confirmation;
  uid?: number;
}): Promise<PinJobResult> {
  const rows = await decide("pin_create", input.caller);
  const tz = rows?.find((r) => r.ref === input.deviceRef)?.timeZone ?? "Asia/Jakarta";
  const check = checkCustomPin(input.draft, { now: Date.now(), timeZone: tz });
  if (!check.jobData) return { ok: false, reason: "The request breaks a custom PIN rule", fieldErrors: check.errors };
  const data = Object.fromEntries(
    Object.entries(check.jobData).filter(([, v]) => v !== undefined),
  ) as typeof check.jobData;
  return send("pin_create", input, data);
}

export async function deletePin(input: {
  deviceRef: string;
  pin: string;
  caller: Caller;
  actor: string;
  confirm?: Confirmation;
  uid?: number;
}): Promise<PinJobResult> {
  const check = checkDeletePin(input.pin);
  if (check.error) return { ok: false, reason: check.error, fieldErrors: { pin: check.error } };
  return send("pin_delete", input, { pin: input.pin });
}
