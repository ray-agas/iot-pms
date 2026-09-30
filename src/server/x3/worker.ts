import "server-only";

import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";

import { isoInZone } from "@/lib/pin-job-rules";

import { managedAllowlist } from "../application/device-registry";
import { recentJobs } from "../application/health-check";
import { submitPinJob } from "../application/pin-jobs";
import { checkHealthCheck, DEFAULT_JOB_WINDOW_MS } from "../application/safety";
import { machineCaller } from "../application/scopes";
import { getPinKey } from "../config";
import { decryptPin } from "../crypto/pin-cipher";
import type { IgloohomeClient } from "../igloohome/client";
import { eventOf } from "../igloohome/webhooks";
import type { Db } from "../storage/db";
import { jobCompleteEvent } from "../storage/events";
import { managedDevices, pins, providerJobs, spaces, x3AccessPoints, x3Credentials } from "../storage/schema";
import { appendX3Events } from "./journal";
import { finishRevokeIfDone, windowChangedIfDone } from "./lifecycle";
import { offlineFallback } from "./offline";
import { checkConnectivity, readWebhooks } from "./reader";

// The X3 worker (docs/plans/x3-v1-implementation-plan.md §5), one tick about every second (`bun run worker`):
//   1. ends: an at_end revoke whose end has passed becomes revoked (the lock enforces the end, HW E-X6);
//   2. settle: a job the lock answered (type-3 webhook) moves its access point on: a write (job 4, result 0) installs
//      it, a delete (job 5, result 0 or 3) removes it; events go to the journal in the same transaction;
//   3. read: stored webhooks become credential.used, and Bridge signals cabin.connectivity_changed (reader.ts);
//   4. offline: an access point still not written 30 min before the stay, with the cabin offline, gets an offline
//      PIN (an hourly algoPIN, offline.ts);
//   5. send: every access point with a next action (create = job 4, delete = job 5) and nothing in flight becomes a job,
//      through the same guard and core as the staff forms, as the machine caller, at most one open job per Bridge.
// A window change is delete + write the same value (igloohome can't edit a PIN, HW EXP-20260929-01).
// Rule 1 (decision X1): a refused job (it did not run) is tried again later as a new job; a job with no answer is
// never sent again blindly. Other lock results, expiry and give-up come in plan step 9.

export const WORKER_ACTOR = "x3:worker";
const MINUTE = 60_000;
const OPEN = ["requested", "queued", "unknown"];

export interface TickDeps {
  db: Db;
  now: Date;
  enabled: boolean; // IGLOOHOME_ENABLE_PIN_JOBS
  algoPin?: boolean; // IGLOOHOME_ENABLE_ALGOPIN: the offline PIN fallback (offline.ts)
  api?: Pick<IgloohomeClient, "createPinJob"> & Partial<Pick<IgloohomeClient, "createAlgoPin">>; // the machine caller's token; undefined = not configured
}

export async function runX3Tick(deps: TickDeps): Promise<{ ended: number; settled: number; used: number; links: number; offline: number; sent: number }> {
  const ended = await endAtEnd(deps);
  const settled = await settle(deps);
  const used = await readWebhooks(deps);
  const links = await checkConnectivity(deps);
  const offline = await offlineFallback({ ...deps, algoPin: Boolean(deps.algoPin) });
  const sent = await send(deps);
  return { ended, settled, used, links, offline, sent };
}

/** Retry delay after the n-th refused attempt: 30 s, 60 s, 120 s … capped at 5 minutes. */
export const backoffMs = (attempts: number) => Math.min(30_000 * 2 ** (attempts - 1), 5 * MINUTE);

/** The window a job gives the lock: a start already past becomes the current minute (HW EXP-20260929-01). */
function jobWindow(c: { validFrom: Date; validUntil: Date }, at: Date) {
  return { from: new Date(Math.max(c.validFrom.getTime(), Math.floor(at.getTime() / MINUTE) * MINUTE)), until: c.validUntil };
}

/** at_end revokes (§4.6): no lock work; at the end the lock refuses the PIN on its own, so the credential is revoked. */
async function endAtEnd({ db, now }: TickDeps): Promise<number> {
  const ended = await db
    .select({ id: x3Credentials.id })
    .from(x3Credentials)
    .where(and(eq(x3Credentials.revokeWhen, "at_end"), isNull(x3Credentials.revokedAt), lte(x3Credentials.validUntil, now)));
  for (const { id } of ended) {
    await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      await tx.update(x3AccessPoints).set({ status: "revoked", nextAction: null, since: now }).where(and(eq(x3AccessPoints.credentialId, id), ne(x3AccessPoints.status, "revoked")));
      await finishRevokeIfDone(tx, id, now, "end_enforced_by_lock"); // the vault keeps the value held: the lock still stores it
    });
  }
  return ended.length;
}

async function settle({ db, now }: TickDeps): Promise<number> {
  // Waiting for the lock = no next action, a job sent, and a transitional status. Not filtered on the job's state: the
  // staff pages may already have marked the same job completed from the same webhook.
  const rows = await db
    .select({ ap: x3AccessPoints, job: providerJobs, credential: x3Credentials, cabinRef: spaces.ref })
    .from(x3AccessPoints)
    .innerJoin(providerJobs, eq(providerJobs.id, x3AccessPoints.lastJobId))
    .innerJoin(x3Credentials, eq(x3Credentials.id, x3AccessPoints.credentialId))
    .innerJoin(spaces, eq(spaces.id, x3Credentials.spaceId))
    .where(
      and(
        isNull(x3AccessPoints.nextAction),
        inArray(x3AccessPoints.status, ["pending", "updating", "revoking"]),
        isNotNull(providerJobs.providerJobId),
        ne(providerJobs.state, "rejected"),
      ),
    );
  let settled = 0;
  for (const r of rows) {
    const result = eventOf((await jobCompleteEvent(db, r.job.providerJobId!))?.body)?.data?.jobStatus;
    const isWrite = r.job.kind === "pin_create";
    // A write succeeded with 0; a delete with 0, or 3 = the PIN was not on the lock (EXP-20260926-04 R3).
    if (isWrite ? result !== 0 : result !== 0 && result !== 3) continue;
    const done = await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      // Only if nobody moved this access point on since the job was sent.
      const mine = and(eq(x3AccessPoints.id, r.ap.id), eq(x3AccessPoints.lastJobId, r.job.id), isNull(x3AccessPoints.nextAction));
      const [current] = await tx.select().from(x3AccessPoints).where(mine).for("update");
      if (!current) return false;
      await tx.update(providerJobs).set({ state: "completed", completed: 1 }).where(eq(providerJobs.id, r.job.id));
      if (isWrite) await wrote(tx, current, r, now);
      else await deleted(tx, current, r.job.id, now);
      return true;
    });
    if (done) settled++;
  }
  return settled;
}

type Row = { credential: typeof x3Credentials.$inferSelect; cabinRef: string | null; job: typeof providerJobs.$inferSelect };

/** Job 4 confirmed: the PIN is on the lock with the window the job carried. */
async function wrote(tx: Db, ap: typeof x3AccessPoints.$inferSelect, r: Row, now: Date) {
  await tx.update(pins).set({ createJobId: r.job.id }).where(eq(pins.id, ap.pinId)); // the staff vault shows it active
  // Read the credential again: the window may have changed while the job was in flight.
  const [credential] = await tx.select().from(x3Credentials).where(eq(x3Credentials.id, ap.credentialId));
  const window = { from: ap.jobFrom ?? jobWindow(r.credential, r.job.createdAt).from, until: ap.jobUntil ?? r.credential.validUntil };
  if (ap.status === "revoking") {
    await tx.update(x3AccessPoints).set({ nextAction: "delete", effectiveFrom: window.from, effectiveUntil: window.until }).where(eq(x3AccessPoints.id, ap.id));
    return;
  }
  const stale = window.until.getTime() !== credential.validUntil.getTime();
  await tx
    .update(x3AccessPoints)
    .set({ status: stale ? "updating" : "installed", nextAction: stale ? "delete" : null, since: now, effectiveFrom: window.from, effectiveUntil: window.until })
    .where(eq(x3AccessPoints.id, ap.id));
  if (ap.status === "pending") {
    const data = { accessPoint: ap.accessPoint, method: ap.method, effectiveFrom: window.from.toISOString(), effectiveUntil: window.until.toISOString() };
    await appendX3Events(tx, [{ type: "credential.installed", credentialId: ap.credentialId, cabinRef: r.cabinRef ?? undefined, data }], now);
  }
  if (!stale) await windowChangedIfDone(tx, ap.credentialId, now);
}

/** Job 5 confirmed: the PIN is off the lock. For a revoke that is the end; for a window change, write it again. */
async function deleted(tx: Db, ap: typeof x3AccessPoints.$inferSelect, jobId: number, now: Date) {
  if (ap.status === "updating") {
    await tx.update(x3AccessPoints).set({ nextAction: "create" }).where(eq(x3AccessPoints.id, ap.id));
    return;
  }
  await tx.update(x3AccessPoints).set({ status: "revoked", since: now }).where(eq(x3AccessPoints.id, ap.id));
  await tx.update(pins).set({ revokeJobId: jobId, revokedAt: now, revokedBy: WORKER_ACTOR }).where(eq(pins.id, ap.pinId)); // the value is free again
  await finishRevokeIfDone(tx, ap.credentialId, now, "removed");
}

async function send({ db, now, enabled, api }: TickDeps): Promise<number> {
  const key = getPinKey();
  if (!enabled || !api || !key) return 0;
  const due = await db
    .select({ ap: x3AccessPoints, credential: x3Credentials, timeZone: spaces.timeZone })
    .from(x3AccessPoints)
    .innerJoin(x3Credentials, eq(x3Credentials.id, x3AccessPoints.credentialId))
    .innerJoin(spaces, eq(spaces.id, x3Credentials.spaceId))
    .where(and(isNotNull(x3AccessPoints.nextAction), or(isNull(x3AccessPoints.nextTryAt), lte(x3AccessPoints.nextTryAt, now))))
    // Urgent work first (decision X5): taking a PIN away, then changing it, then new PINs.
    .orderBy(sql`case ${x3AccessPoints.status} when 'revoking' then 0 when 'updating' then 1 else 2 end`, asc(x3AccessPoints.since), asc(x3AccessPoints.id));
  if (due.length === 0) return 0;

  const [caller, allowlist, jobs] = await Promise.all([machineCaller(db), managedAllowlist(db), recentJobs(db, now)]);
  // One open job per Bridge (decision X5), whoever sent it: staff forms included.
  const busy = new Set(
    jobs.filter((j) => OPEN.includes(j.state) && now.getTime() < (j.expiresAt ? Date.parse(j.expiresAt) : Date.parse(j.createdAt) + DEFAULT_JOB_WINDOW_MS)).map((j) => j.bridgeId),
  );
  let sent = 0;
  for (const row of due) {
    const bridgeId = await bridgeOf(db, row.credential.spaceId);
    if (!bridgeId || busy.has(bridgeId)) continue;
    const kind = row.ap.nextAction === "create" ? "pin_create" : "pin_delete";
    const decision = checkHealthCheck({
      role: caller.role,
      enabled,
      allowlist,
      kind,
      device: { id: row.ap.deviceId, kind: row.ap.accessPoint === "door" ? "lock" : "keypad" },
      bridgeId,
      grantedScopes: caller.scopes,
      ceiling: caller.ceiling,
      experiments: caller.experiments,
      recentJobs: jobs,
      now,
    });
    if (!decision.allowed) {
      // Nothing was sent, so waiting is always safe. The reason is for the log; it never holds a device ID.
      await db.update(x3AccessPoints).set({ nextTryAt: decision.retryAt ? new Date(decision.retryAt) : new Date(now.getTime() + backoffMs(1)) }).where(eq(x3AccessPoints.id, row.ap.id));
      console.warn(`[x3] access point #${row.ap.id} not sent: ${decision.reason}`);
      continue;
    }
    const [vault] = await db.select().from(pins).where(eq(pins.id, row.ap.pinId));
    const pin = decryptPin(vault.ciphertext, vault.deviceId, key);
    const window = jobWindow(row.credential, now);
    const tz = row.timeZone!; // required with a ref (spaces_ref_needs_time_zone)
    const jobData =
      kind === "pin_create"
        ? { accessName: row.credential.label, pin, pinType: 4 as const, startDate: isoInZone(window.from.getTime(), tz), endDate: isoInZone(window.until.getTime(), tz) } // 4 = duration
        : { pin };
    busy.add(bridgeId);
    const result = await submitPinJob({ kind, deviceId: row.ap.deviceId, decision, jobData, actor: WORKER_ACTOR, api, db, now });
    const attempts = row.ap.attempts + 1;
    const refused = !result.ok && result.status !== undefined; // igloohome answered no: the job did not run
    await db
      .update(x3AccessPoints)
      .set({
        lastJobId: result.id,
        attempts,
        nextAction: refused ? row.ap.nextAction : null,
        nextTryAt: refused ? new Date(now.getTime() + backoffMs(attempts)) : null,
        ...(kind === "pin_create" && { jobFrom: window.from, jobUntil: window.until }),
      })
      .where(eq(x3AccessPoints.id, row.ap.id));
    sent++;
  }
  return sent;
}

/** The cabin's Bridge from the registry. ponytail: the first enabled one; the live link is checked by igloohome itself. */
async function bridgeOf(db: Db, spaceId: number): Promise<string | undefined> {
  const [row] = await db
    .select({ deviceId: managedDevices.deviceId })
    .from(managedDevices)
    .where(and(eq(managedDevices.spaceId, spaceId), eq(managedDevices.role, "bridge"), eq(managedDevices.status, "enabled")))
    .orderBy(asc(managedDevices.id))
    .limit(1);
  return row?.deviceId;
}
