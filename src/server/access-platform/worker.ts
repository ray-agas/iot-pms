import "server-only";

import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";

import { isoInZone } from "@/lib/pin-job-rules";

import { managedAllowlist } from "../application/device-registry";
import { recentJobs } from "../application/health-check";
import { submitPinJob } from "../application/pin-jobs";
import { checkHealthCheck, DEFAULT_JOB_WINDOW_MS } from "../application/safety";
import { machineCaller } from "../application/scopes";
import { getPinKey } from "../config";
import { vaultRow } from "../application/pin-vault";
import { decryptPin } from "../crypto/pin-cipher";
import type { IgloohomeClient } from "../igloohome/client";
import { eventOf } from "../igloohome/webhooks";
import type { Db } from "../storage/db";
import { jobCompleteEvent } from "../storage/events";
import {
  managedDevices,
  pins,
  providerJobs,
  cabins,
  accessPoints,
  accessCabinLinks,
  accessCredentials,
} from "../storage/schema";
import { appendAccessEvents } from "./journal";
import { cabinDevices, freshPin } from "./credentials";
import {
  backoffMs,
  failAccessPoint,
  finishRevokeIfDone,
  MAX_FAILURES,
  windowChangedIfDone,
  type FailReason,
} from "./lifecycle";
import { offlineFallback } from "./offline";
import { checkConnectivity, readWebhooks } from "./reader";

// The Access Platform worker (docs/plans/access-platform-implementation-plan.md §5), one tick about every second (`bun run worker`):
//   1. ends: an at_end revoke whose end has passed becomes revoked (the lock enforces the end, HW E-X6);
//   2. settle: a job the lock answered (type-3 webhook) moves its access point on: a write (job 4, result 0) installs
//      it, a delete (job 5, result 0 or 3) removes it; events go to the journal in the same transaction;
//   3. read: stored webhooks become credential.used, and Bridge signals cabin.connectivity_changed (reader.ts);
//   4. offline: an access point whose standard PIN can't reach the lock through a Bridge (no Bridge, link offline, or the standard PIN
//      gave up for good) gets an offline PIN from 30 min before the stay (an hourly algoPIN, offline.ts; the backup ladder, step 11);
//   5. send: every access point with a next action (create = job 4, delete = job 5) and nothing in flight becomes a job,
//      through the same guard and core as the staff forms, as the machine caller, at most one open job per Bridge.
// A window change is delete + write the same value (igloohome can't edit a PIN, HW EXP-20260929-01).
// Rule 1 (decision X1): a refused job (it did not run) is tried again later as a new job; a job with no answer is
// never sent again blindly: once its job window is over it is checked by sending the same action again (step 9).
// One refusal is different: igloohome's 406 "already taken" at the POST (the value is on the lock, or was just sent) cannot be answered
// by sending it again, so a door still being set up gets a new value at once (`newValue`), counted and, after two, spaced out.

const WORKER_ACTOR = "access:worker";
const MINUTE = 60_000;
const OPEN = ["requested", "queued", "unknown"];

export interface TickDeps {
  db: Db;
  now: Date;
  enabled: boolean; // IGLOOHOME_ENABLE_PIN_JOBS
  algoPin?: boolean; // IGLOOHOME_ENABLE_ALGOPIN: the offline PIN fallback (offline.ts)
  api?: Pick<IgloohomeClient, "createPinJob"> & Partial<Pick<IgloohomeClient, "createAlgoPin">>; // the machine caller's token; undefined = not configured
}

export async function runAccessTick(deps: TickDeps): Promise<{
  ended: number;
  settled: number;
  used: number;
  links: number;
  offline: number;
  stuck: number;
  sent: number;
}> {
  const ended = await endAtEnd(deps);
  const settled = await settle(deps);
  const used = await readWebhooks(deps);
  const links = await checkConnectivity(deps);
  const offline = await offlineFallback({ ...deps, algoPin: Boolean(deps.algoPin) });
  const stuck = await sweepStuck(deps);
  const sent = await send(deps);
  return { ended, settled, used, links, offline, stuck, sent };
}

/** Retry delay after the n-th refused attempt: 30 s, 60 s, 120 s … capped at 5 minutes. */

/** The window a job gives the lock: a start already past becomes the current minute (HW EXP-20260929-01). */
function jobWindow(c: { validFrom: Date; validUntil: Date }, at: Date) {
  return {
    from: new Date(Math.max(c.validFrom.getTime(), Math.floor(at.getTime() / MINUTE) * MINUTE)),
    until: c.validUntil,
  };
}

/** at_end revokes (§4.6): no lock work; at the end the lock refuses the PIN on its own, so the credential is revoked. */
async function endAtEnd({ db, now }: TickDeps): Promise<number> {
  const ended = await db
    .select({ id: accessCredentials.id })
    .from(accessCredentials)
    .where(
      and(
        eq(accessCredentials.revokeWhen, "at_end"),
        isNull(accessCredentials.revokedAt),
        lte(accessCredentials.validUntil, now),
      ),
    );
  for (const { id } of ended) {
    await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      await tx
        .update(accessPoints)
        .set({ status: "revoked", nextAction: null, since: now })
        .where(and(eq(accessPoints.credentialId, id), ne(accessPoints.status, "revoked")));
      await finishRevokeIfDone(tx, id, now, "end_enforced_by_lock"); // the vault keeps the value held: the lock still stores it
    });
  }
  return ended.length;
}

/**
 * The standard PIN will not get onto this lock (step 11, contract §4.3). A pending standard access point is handed over to the offline PIN
 * (offline.ts), which fails it with `reason` only if that is impossible too; nothing more is sent for it. Any other access point (a window
 * change, a revoke) fails as before: the lock already holds a PIN for it, and an offline PIN cannot change that.
 */
async function handOverOrFail(tx: Db, ap: typeof accessPoints.$inferSelect, reason: FailReason, now: Date) {
  if (ap.status !== "pending" || ap.method !== "standard") return failAccessPoint(tx, ap, reason, now);
  await tx
    .update(accessPoints)
    .set({ fallbackReason: reason, nextAction: null, nextTryAt: null, confirming: false })
    .where(eq(accessPoints.id, ap.id));
}

type Outcome = "done" | "wait" | "retry" | "check" | "taken" | "full";

/**
 * What a job's answer means (decision X1; results: EXP-20260926-04, research 05). A webhook result is final; a result
 * the staff pages polled (GET /jobs) is final once the job window is over. No result by then = unknown: check it by
 * sending the same action once more (the lock can't hold a value twice, 9, nor delete one twice, 3).
 */
function outcomeOf(
  isWrite: boolean,
  result: number | undefined,
  final: boolean,
  windowOver: boolean,
  confirming: boolean,
): Outcome {
  if (result !== undefined && (final || windowOver)) {
    if (isWrite) {
      if (result === 0) return "done";
      if (result === 9) return confirming ? "done" : "taken"; // on the lock already: ours (a check) or someone else's
      if (result === 12) return "full";
    } else if (result === 0 || result === 3) return "done";
    return "retry"; // 2 = busy, or another result: it did not run
  }
  return windowOver ? "check" : "wait";
}

async function settle({ db, now }: TickDeps): Promise<number> {
  // Waiting for the lock = no next action, a job sent, and a transitional status. Not filtered on the job's state: the
  // staff pages may already have marked the same job completed from the same webhook. A refused job is handled when
  // it is sent (it did not run).
  const rows = await db
    .select({ ap: accessPoints, job: providerJobs, credential: accessCredentials, cabinCode: cabins.cabinCode })
    .from(accessPoints)
    .innerJoin(providerJobs, eq(providerJobs.id, accessPoints.lastJobId))
    .innerJoin(accessCredentials, eq(accessCredentials.id, accessPoints.credentialId))
    .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
    .where(
      and(
        isNull(accessPoints.nextAction),
        isNull(accessPoints.fallbackReason), // handed over to the offline PIN: nothing more is waited for
        inArray(accessPoints.status, ["pending", "updating", "revoking"]),
        ne(providerJobs.state, "rejected"),
      ),
    );
  let settled = 0;
  for (const r of rows) {
    const webhook = r.job.providerJobId
      ? eventOf((await jobCompleteEvent(db, r.job.providerJobId))?.body)?.data?.jobStatus
      : undefined;
    const result = typeof webhook === "number" ? webhook : (r.job.rawJobStatus ?? undefined);
    const windowOver =
      now.getTime() > (r.job.expiresAt ?? new Date(r.job.createdAt.getTime() + DEFAULT_JOB_WINDOW_MS)).getTime() ||
      r.job.state === "expired";
    const isWrite = r.job.kind === "pin_create";
    const outcome = outcomeOf(isWrite, result, typeof webhook === "number", windowOver, r.ap.confirming);
    if (outcome === "wait") continue;
    const done = await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      // Only if nobody moved this access point on since the job was sent.
      const mine = and(
        eq(accessPoints.id, r.ap.id),
        eq(accessPoints.lastJobId, r.job.id),
        isNull(accessPoints.nextAction),
      );
      const [current] = await tx.select().from(accessPoints).where(mine).for("update");
      if (!current) return false;
      if (result !== undefined)
        await tx.update(providerJobs).set({ state: "completed", completed: 1 }).where(eq(providerJobs.id, r.job.id));
      if (outcome === "done") {
        if (isWrite) await wrote(tx, current, r, now);
        else await deleted(tx, current, r.job.id, now);
      } else if (outcome === "full") {
        await handOverOrFail(tx, current, "LOCK_STORAGE_FULL", now);
      } else if (outcome === "taken" && (await mayTakeNewValue(tx, current))) {
        await newValue(tx, current, now);
      } else if (isWrite && outcome === "retry" && current.status === "revoking") {
        // The write did not run, so the PIN is not on the lock: nothing to delete.
        await tx
          .update(accessPoints)
          .set({ status: "revoked", since: now, confirming: false })
          .where(eq(accessPoints.id, current.id));
        await tx.update(pins).set({ revokedAt: now, revokedBy: WORKER_ACTOR }).where(eq(pins.id, current.pinId));
        await finishRevokeIfDone(tx, current.credentialId, now, "removed");
      } else {
        // Again: the same action (a write, or a delete while revoking or after an unknown write under a revoke). A "taken" value
        // during a change is cleared by deleting it first (the access point is "updating": the delete is followed by the write). A
        // "taken" value on a first write that must keep its value (a bed, a door whose bed went first) is tried again as it is, counted:
        // a delete would remove a value that is not ours and `deleted()` would then mark the pending access point removed (review 3, M4).
        const next =
          isWrite && current.status !== "revoking" && (outcome !== "taken" || current.status === "pending")
            ? "create"
            : "delete";
        await again(
          tx,
          current,
          next,
          outcome === "check" ? "UNCONFIRMED" : "PROVIDER_ERROR",
          outcome === "check",
          now,
        );
      }
      return true;
    });
    if (done) settled++;
  }
  return settled;
}

/**
 * One more counted try of `action`. A check goes at once (the job window is already over); a retry waits 30 s, 60 s …
 * After MAX_FAILURES: credential.failed with `reason`, except while revoking: a revoke keeps trying (at most every
 * 5 minutes) until the end, when the lock enforces it anyway (sweepStuck).
 */
async function again(
  tx: Db,
  ap: typeof accessPoints.$inferSelect,
  action: "create" | "delete",
  reason: FailReason,
  check: boolean,
  now: Date,
) {
  const failures = ap.failures + 1;
  if (failures >= MAX_FAILURES && ap.status !== "revoking") return handOverOrFail(tx, ap, reason, now);
  const wait = check ? 0 : backoffMs(failures);
  await tx
    .update(accessPoints)
    .set({ nextAction: action, failures, confirming: check, nextTryAt: wait ? new Date(now.getTime() + wait) : null })
    .where(eq(accessPoints.id, ap.id));
}

/**
 * True for a door still being set up whose siblings (the bed) have not been sent: only then may its value change without splitting door and
 * bed. A sibling that is already sent, installed or failed (e.g. a bed whose lock storage is full) blocks it: the door then keeps its value
 * and takes the counted retry, so it ends in credential.failed after MAX_FAILURES instead of getting a value the bed does not have.
 */
async function mayTakeNewValue(tx: Db, ap: typeof accessPoints.$inferSelect): Promise<boolean> {
  if (ap.status !== "pending" || ap.accessPoint !== "door") return false;
  const siblings = await tx
    .select()
    .from(accessPoints)
    .where(
      and(
        eq(accessPoints.credentialId, ap.credentialId),
        eq(accessPoints.method, "standard"),
        ne(accessPoints.id, ap.id),
      ),
    );
  return siblings.every((a) => a.status === "pending" && a.nextAction === "create" && a.lastJobId === null);
}

/**
 * A new value for a door still being set up, after the lock answered 9 on a first write (not a check: the value is on that lock already,
 * but not ours, a PIN made outside Access Platform) or igloohome refused the POST as 406 "already taken". Sibling access points not sent
 * yet take it too, so door and bed keep the same value. Callers use it only when `mayTakeNewValue`: the custom PIN is the same value on the
 * door and the bed at every moment (the user, 2026-10-12), so a value already on a lock is never changed here.
 */
async function newValue(tx: Db, ap: typeof accessPoints.$inferSelect, now: Date) {
  const key = getPinKey();
  const [credential] = await tx.select().from(accessCredentials).where(eq(accessCredentials.id, ap.credentialId));
  const devices = await cabinDevices(tx, credential.cabinId);
  if (!key) return;
  const pin = await freshPin(tx, devices.all);
  const siblings = await tx
    .select()
    .from(accessPoints)
    .where(and(eq(accessPoints.credentialId, ap.credentialId), eq(accessPoints.method, "standard")));
  for (const sib of siblings.filter((a) => a.id === ap.id || (a.nextAction === "create" && a.lastJobId === null))) {
    const [old] = await tx.select().from(pins).where(eq(pins.id, sib.pinId));
    const [row] = await tx
      .insert(pins)
      .values(
        vaultRow(
          {
            deviceId: sib.deviceId,
            kind: "custom",
            pinType: old.pinType,
            pin,
            accessName: old.accessName ?? undefined,
            startAt: old.startAt ?? undefined,
            endAt: old.endAt ?? undefined,
            actor: WORKER_ACTOR,
          },
          key,
        ),
      )
      .returning({ id: pins.id });
    await tx.update(pins).set({ revokedAt: now, revokedBy: WORKER_ACTOR }).where(eq(pins.id, old.id)); // never ours on that lock
    await tx
      .update(accessPoints)
      .set({ pinId: row.id, nextAction: "create", nextTryAt: null, confirming: false })
      .where(eq(accessPoints.id, sib.id));
  }
}

/**
 * Access points the cabin's link can't serve any more (contract §7.2):
 *   - a PIN still not on the lock when the stay starts, with the cabin offline or with no Bridge, when no offline PIN can be issued at all
 *     (algoPINs are off): LOCK_UNREACHABLE. When they are on, offline.ts owns that decision (step 11);
 *   - a window change still not done when the old end passes, offline: LOCK_UNREACHABLE;
 *   - a revoke still not done at the credential's end: the lock refuses the PIN on its own now (HW E-X6).
 */
async function sweepStuck({ db, now, algoPin, api }: TickDeps): Promise<number> {
  const offlinePinPossible = Boolean(algoPin && api?.createAlgoPin);
  const rows = await db
    .select({ ap: accessPoints, credential: accessCredentials, link: accessCabinLinks.state })
    .from(accessPoints)
    .innerJoin(accessCredentials, eq(accessCredentials.id, accessPoints.credentialId))
    .leftJoin(accessCabinLinks, eq(accessCabinLinks.cabinId, accessCredentials.cabinId))
    .where(inArray(accessPoints.status, ["pending", "updating", "revoking"]));
  let swept = 0;
  for (const { ap, credential, link } of rows) {
    const pendingAtStart =
      !offlinePinPossible &&
      ap.status === "pending" &&
      ap.nextAction === "create" &&
      now >= credential.validFrom &&
      (link === "offline" || !(await bridgeOf(db, credential.cabinId)));
    const unreachable =
      pendingAtStart ||
      (link === "offline" && ap.status === "updating" && ap.effectiveUntil !== null && now >= ap.effectiveUntil);
    const ended = ap.status === "revoking" && now >= credential.validUntil;
    if (!unreachable && !ended) continue;
    await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      if (unreachable) return failAccessPoint(tx, ap, "LOCK_UNREACHABLE", now);
      await tx
        .update(accessPoints)
        .set({ status: "revoked", nextAction: null, nextTryAt: null, confirming: false, since: now })
        .where(eq(accessPoints.id, ap.id));
      await finishRevokeIfDone(tx, ap.credentialId, now, "end_enforced_by_lock");
    });
    swept++;
  }
  return swept;
}

type Row = {
  credential: typeof accessCredentials.$inferSelect;
  cabinCode: string | null;
  job: typeof providerJobs.$inferSelect;
};

/** Job 4 confirmed: the PIN is on the lock with the window the job carried. */
async function wrote(tx: Db, ap: typeof accessPoints.$inferSelect, r: Row, now: Date) {
  await tx.update(pins).set({ createJobId: r.job.id }).where(eq(pins.id, ap.pinId)); // the staff vault shows it active
  // Read the credential again: the window may have changed while the job was in flight.
  const [credential] = await tx.select().from(accessCredentials).where(eq(accessCredentials.id, ap.credentialId));
  const window = {
    from: ap.jobFrom ?? jobWindow(r.credential, r.job.createdAt).from,
    until: ap.jobUntil ?? r.credential.validUntil,
  };
  if (ap.status === "revoking") {
    await tx
      .update(accessPoints)
      .set({
        nextAction: "delete",
        effectiveFrom: window.from,
        effectiveUntil: window.until,
        failures: 0,
        confirming: false,
      })
      .where(eq(accessPoints.id, ap.id));
    return;
  }
  const stale = window.until.getTime() !== credential.validUntil.getTime();
  await tx
    .update(accessPoints)
    .set({
      status: stale ? "updating" : "installed",
      nextAction: stale ? "delete" : null,
      since: now,
      effectiveFrom: window.from,
      effectiveUntil: window.until,
      failures: 0,
      confirming: false,
    })
    .where(eq(accessPoints.id, ap.id));
  if (ap.status === "pending") {
    const data = {
      accessPoint: ap.accessPoint,
      method: ap.method,
      effectiveFrom: window.from.toISOString(),
      effectiveUntil: window.until.toISOString(),
    };
    await appendAccessEvents(
      tx,
      [{ type: "credential.installed", credentialId: ap.credentialId, cabinCode: r.cabinCode ?? undefined, data }],
      now,
    );
  }
  if (!stale) await windowChangedIfDone(tx, ap.credentialId, now);
}

/** Job 5 confirmed: the PIN is off the lock. For a revoke that is the end; for a window change, write it again. */
async function deleted(tx: Db, ap: typeof accessPoints.$inferSelect, jobId: number, now: Date) {
  if (ap.status === "updating") {
    await tx
      .update(accessPoints)
      .set({ nextAction: "create", failures: 0, confirming: false })
      .where(eq(accessPoints.id, ap.id));
    return;
  }
  await tx
    .update(accessPoints)
    .set({ status: "revoked", since: now, failures: 0, confirming: false })
    .where(eq(accessPoints.id, ap.id));
  await tx
    .update(pins)
    .set({ revokeJobId: jobId, revokedAt: now, revokedBy: WORKER_ACTOR })
    .where(eq(pins.id, ap.pinId)); // the value is free again
  await finishRevokeIfDone(tx, ap.credentialId, now, "removed");
}

async function send({ db, now, enabled, api }: TickDeps): Promise<number> {
  const key = getPinKey();
  if (!enabled || !api || !key) return 0;
  const due = await db
    .select({ ap: accessPoints, credential: accessCredentials, timeZone: cabins.timeZone })
    .from(accessPoints)
    .innerJoin(accessCredentials, eq(accessCredentials.id, accessPoints.credentialId))
    .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
    .where(
      and(isNotNull(accessPoints.nextAction), or(isNull(accessPoints.nextTryAt), lte(accessPoints.nextTryAt, now))),
    )
    // Urgent work first (decision X5): taking a PIN away, then changing it, then new PINs.
    .orderBy(
      sql`case ${accessPoints.status} when 'revoking' then 0 when 'updating' then 1 else 2 end`,
      asc(accessPoints.since),
      asc(accessPoints.id),
    );
  if (due.length === 0) return 0;

  const [caller, allowlist, jobs] = await Promise.all([machineCaller(db), managedAllowlist(db), recentJobs(db, now)]);
  // One open job per Bridge (decision X5), whoever sent it: staff forms included.
  const busy = new Set(
    jobs
      .filter(
        (j) =>
          OPEN.includes(j.state) &&
          now.getTime() < (j.expiresAt ? Date.parse(j.expiresAt) : Date.parse(j.createdAt) + DEFAULT_JOB_WINDOW_MS),
      )
      .map((j) => j.bridgeId),
  );
  let sent = 0;
  for (const row of due) {
    const bridgeId = await bridgeOf(db, row.credential.cabinId);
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
      await db
        .update(accessPoints)
        .set({ nextTryAt: decision.retryAt ? new Date(decision.retryAt) : new Date(now.getTime() + backoffMs(1)) })
        .where(eq(accessPoints.id, row.ap.id));
      console.warn(`[access] access point #${row.ap.id} not sent: ${decision.reason}`);
      continue;
    }
    const [vault] = await db.select().from(pins).where(eq(pins.id, row.ap.pinId));
    const pin = decryptPin(vault.ciphertext, vault.deviceId, key);
    const window = jobWindow(row.credential, now);
    const tz = row.timeZone!; // required with a ref (cabins_ref_needs_time_zone)
    const jobData =
      kind === "pin_create"
        ? {
            accessName: row.credential.label,
            pin,
            pinType: 4 as const,
            startDate: isoInZone(window.from.getTime(), tz),
            endDate: isoInZone(window.until.getTime(), tz),
          } // 4 = duration
        : { pin };
    busy.add(bridgeId);
    const result = await submitPinJob({
      kind,
      deviceId: row.ap.deviceId,
      decision,
      jobData,
      actor: WORKER_ACTOR,
      api,
      db,
      now,
    });
    const attempts = row.ap.attempts + 1;
    if (kind === "pin_create" && !result.ok && result.code === "pin_taken" && (await mayTakeNewValue(db, row.ap))) {
      // The value is already there or was just sent (a check after an unanswered job, EXP-20260929-01), and sending it again cannot
      // be accepted: a new value. Each new value is a counted try: the first two go at once (a guest may be waiting), the next wait
      // 30 s, 60 s …, and after MAX_FAILURES the access point fails instead of a POST every second for ever. A PIN that did land stays
      // unknown to us and ends with its window. Any other state (a bed, an installed PIN under a window change) keeps its value and
      // takes the counted retry below.
      const failures = row.ap.failures + 1;
      await db.transaction(async (t) => {
        const tx = t as unknown as Db;
        await tx.update(accessPoints).set({ lastJobId: result.id, attempts }).where(eq(accessPoints.id, row.ap.id));
        if (failures >= MAX_FAILURES) return handOverOrFail(tx, row.ap, "PROVIDER_ERROR", now);
        await newValue(tx, row.ap, now);
        await tx
          .update(accessPoints)
          .set({ failures, nextTryAt: failures > 2 ? new Date(now.getTime() + backoffMs(failures - 2)) : null })
          .where(eq(accessPoints.id, row.ap.id));
      });
      sent++;
      continue;
    }
    const refused = !result.ok && result.status !== undefined; // igloohome answered no: the job did not run
    // An offline Bridge is not counted: the offline PIN and sweepStuck handle it. Any other refusal is.
    const counted = refused && result.code !== "bridge_offline";
    const failures = row.ap.failures + (counted ? 1 : 0);
    await db
      .update(accessPoints)
      .set({
        lastJobId: result.id,
        attempts,
        failures,
        nextAction: refused ? row.ap.nextAction : null,
        nextTryAt: refused ? new Date(now.getTime() + backoffMs(counted ? failures : attempts)) : null,
        ...(kind === "pin_create" && { jobFrom: window.from, jobUntil: window.until }),
      })
      .where(eq(accessPoints.id, row.ap.id));
    if (counted && failures >= MAX_FAILURES && row.ap.status !== "revoking") {
      const [ap] = await db.select().from(accessPoints).where(eq(accessPoints.id, row.ap.id));
      await db.transaction((t) => handOverOrFail(t as unknown as Db, ap, "PROVIDER_ERROR", now));
    }
    sent++;
  }
  return sent;
}

/** The cabin's Bridge from the registry. ponytail: the first enabled one; the live link is checked by igloohome itself. */
async function bridgeOf(db: Db, cabinId: number): Promise<string | undefined> {
  const [row] = await db
    .select({ deviceId: managedDevices.deviceId })
    .from(managedDevices)
    .where(
      and(eq(managedDevices.cabinId, cabinId), eq(managedDevices.role, "bridge"), eq(managedDevices.status, "enabled")),
    )
    .orderBy(asc(managedDevices.id))
    .limit(1);
  return row?.deviceId;
}
