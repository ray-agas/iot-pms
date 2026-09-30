import "server-only";

import { and, asc, eq, isNotNull, isNull, lte, ne, or } from "drizzle-orm";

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

// The X3 worker (docs/plans/x3-v1-implementation-plan.md §5), one tick about every second (`bun run worker`):
//   1. settle: a pending access point whose job the lock confirmed (type-3 webhook, jobStatus 0) becomes installed,
//      with credential.installed in the journal, in one transaction;
//   2. send: due pending access points become PIN jobs (job 4) through the same guard and core as the staff forms,
//      as the machine caller, at most one open job per Bridge.
// Rule 1 (decision X1): a refused job (it did not run) is tried again later as a new job; a job with no answer is
// never sent again blindly. Other lock results, expiry and give-up come in plan step 9.

export const WORKER_ACTOR = "x3:worker";
const MINUTE = 60_000;
const OPEN = ["requested", "queued", "unknown"];

export interface TickDeps {
  db: Db;
  now: Date;
  enabled: boolean; // IGLOOHOME_ENABLE_PIN_JOBS
  api?: Pick<IgloohomeClient, "createPinJob">; // a token with the machine caller's scopes; undefined = not configured
}

export async function runX3Tick(deps: TickDeps): Promise<{ installed: number; sent: number }> {
  const installed = await settle(deps);
  const sent = await send(deps);
  return { installed, sent };
}

/** Retry delay after the n-th refused attempt: 30 s, 60 s, 120 s … capped at 5 minutes. */
export const backoffMs = (attempts: number) => Math.min(30_000 * 2 ** (attempts - 1), 5 * MINUTE);

/** The window a job gives the lock: a start already past becomes the current minute (HW EXP-20260929-01). */
function jobWindow(c: { validFrom: Date; validUntil: Date }, at: Date) {
  return { from: new Date(Math.max(c.validFrom.getTime(), Math.floor(at.getTime() / MINUTE) * MINUTE)), until: c.validUntil };
}

async function settle({ db, now }: TickDeps): Promise<number> {
  // Not filtered on the job's state: the staff pages may already have marked it completed from the same webhook.
  const rows = await db
    .select({ ap: x3AccessPoints, job: providerJobs, credential: x3Credentials, cabinRef: spaces.ref })
    .from(x3AccessPoints)
    .innerJoin(providerJobs, eq(providerJobs.id, x3AccessPoints.lastJobId))
    .innerJoin(x3Credentials, eq(x3Credentials.id, x3AccessPoints.credentialId))
    .innerJoin(spaces, eq(spaces.id, x3Credentials.spaceId))
    .where(and(eq(x3AccessPoints.status, "pending"), isNotNull(providerJobs.providerJobId), ne(providerJobs.state, "rejected")));
  let installed = 0;
  for (const r of rows) {
    const answer = await jobCompleteEvent(db, r.job.providerJobId!);
    if (eventOf(answer?.body)?.data?.jobStatus !== 0) continue;
    const window = jobWindow(r.credential, r.job.createdAt);
    const done = await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      const [row] = await tx
        .update(x3AccessPoints)
        .set({ status: "installed", since: now, effectiveFrom: window.from, effectiveUntil: window.until })
        .where(and(eq(x3AccessPoints.id, r.ap.id), eq(x3AccessPoints.status, "pending")))
        .returning({ id: x3AccessPoints.id });
      if (!row) return false;
      await tx.update(providerJobs).set({ state: "completed", completed: 1 }).where(eq(providerJobs.id, r.job.id));
      await tx.update(pins).set({ createJobId: r.job.id }).where(eq(pins.id, r.ap.pinId)); // the staff vault shows it active
      const data = { accessPoint: r.ap.accessPoint, method: r.ap.method, effectiveFrom: window.from.toISOString(), effectiveUntil: window.until.toISOString() };
      await appendX3Events(tx, [{ type: "credential.installed", credentialId: r.credential.id, cabinRef: r.cabinRef ?? undefined, data }], now);
      return true;
    });
    if (done) installed++;
  }
  return installed;
}

async function send({ db, now, enabled, api }: TickDeps): Promise<number> {
  const key = getPinKey();
  if (!enabled || !api || !key) return 0;
  const due = await db
    .select({ ap: x3AccessPoints, credential: x3Credentials, timeZone: spaces.timeZone })
    .from(x3AccessPoints)
    .innerJoin(x3Credentials, eq(x3Credentials.id, x3AccessPoints.credentialId))
    .innerJoin(spaces, eq(spaces.id, x3Credentials.spaceId))
    .where(and(eq(x3AccessPoints.status, "pending"), or(isNull(x3AccessPoints.lastJobId), lte(x3AccessPoints.nextTryAt, now))))
    .orderBy(asc(x3AccessPoints.since), asc(x3AccessPoints.id));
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
    const decision = checkHealthCheck({
      role: caller.role,
      enabled,
      allowlist,
      kind: "pin_create",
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
    const window = jobWindow(row.credential, now);
    const tz = row.timeZone!; // required with a ref (spaces_ref_needs_time_zone)
    const jobData = {
      accessName: row.credential.label,
      pin: decryptPin(vault.ciphertext, vault.deviceId, key),
      pinType: 4 as const, // duration (lib/pin-job-rules.ts)
      startDate: isoInZone(window.from.getTime(), tz),
      endDate: isoInZone(window.until.getTime(), tz),
    };
    busy.add(bridgeId);
    const result = await submitPinJob({ kind: "pin_create", deviceId: row.ap.deviceId, decision, jobData, actor: WORKER_ACTOR, api, db, now });
    const attempts = row.ap.attempts + 1;
    const refused = !result.ok && result.status !== undefined; // igloohome answered no: the job did not run
    await db
      .update(x3AccessPoints)
      .set({ lastJobId: result.id, attempts, nextTryAt: refused ? new Date(now.getTime() + backoffMs(attempts)) : null })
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
