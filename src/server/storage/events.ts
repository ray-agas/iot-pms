import "server-only";

import { and, asc, eq, inArray, or, sql } from "drizzle-orm";

import type { Db } from "./db";
import { webhookEvents } from "./schema";

// Webhook-event lookups shared by jobs and access codes. jsonb paths cover both envelope shapes (with/without payload).

const jobIdOf = sql<string>`coalesce(${webhookEvents.body}->'payload'->'event'->'data'->>'jobId', ${webhookEvents.body}->'event'->'data'->>'jobId')`;

/** Provider job ids (of those given) that already have a job-complete event (type 3). */
export async function completedJobIds(db: Db, providerJobIds: string[]): Promise<Set<string>> {
  if (providerJobIds.length === 0) return new Set();
  const rows = await db
    .select({ jobId: jobIdOf })
    .from(webhookEvents)
    .where(and(eq(webhookEvents.eventType, 3), inArray(jobIdOf, providerJobIds)));
  return new Set(rows.map((r) => r.jobId));
}

export interface LockEvidence {
  locked: boolean;
  at: Date;
  /** Log type, or undefined for a status-job result (lockOpen). */
  logType?: number;
}

/**
 * Newest lock state the devices reported themselves: an activity log that locks or unlocks (type 5), or a
 * status-job result with lockOpen (type 3). igloohome's own lockStatus can lag: the switch auto-relocks (log 48)
 * but GET /devices kept saying UNLOCKED (2026-09-29).
 * ponytail: expands the last 7 days of logs on every read; fold into device_state at intake if volume grows.
 */
export async function latestLockEvidence(
  db: Db,
  deviceIds: string[],
  stateOfLog: Record<number, "locked" | "unlocked">,
): Promise<Map<string, LockEvidence>> {
  const out = new Map<string, LockEvidence>();
  if (deviceIds.length === 0) return out;
  const locking = Object.entries(stateOfLog)
    .filter(([, s]) => s === "locked")
    .map(([t]) => Number(t));
  const all = Object.keys(stateOfLog).map(Number);
  // An ISO string, not a Date: postgres.js rejects Date parameters in raw SQL.
  const since = sql`${new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()}::timestamptz`;
  const data = sql`coalesce(${webhookEvents.body}->'payload'->'event'->'data', ${webhookEvents.body}->'event'->'data')`;
  const ids = sql.join(
    deviceIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const intArray = (xs: number[]) => sql.raw(`array[${xs.map((x) => Math.trunc(x)).join(",") || "null"}]::int[]`);
  type Row = { product_id: string; locked: boolean; at: string | Date; log_type: number | null };
  const result = await db.execute<Row>(sql`
    select distinct on (product_id) product_id, locked, at, log_type from (
      select ${webhookEvents.productId} as product_id, ${webhookEvents.receivedAt} as at, (l->>'entryDate')::bigint as entry,
             (l->>'logType')::int as log_type, (l->>'logType')::int = any(${intArray(locking)}) as locked
        from ${webhookEvents}, jsonb_array_elements(${data}->'activityLogs') l
       where ${webhookEvents.eventType} = 5 and ${webhookEvents.receivedAt} > ${since} and ${webhookEvents.productId} in (${ids})
         and (l->>'logType')::int = any(${intArray(all)})
      union all
      select ${webhookEvents.productId}, ${webhookEvents.receivedAt}, 0, null, not ((${data}->>'lockOpen')::boolean)
        from ${webhookEvents}
       where ${webhookEvents.eventType} = 3 and ${webhookEvents.receivedAt} > ${since} and ${webhookEvents.productId} in (${ids})
         and ${data} ? 'lockOpen'
    ) s order by product_id, at desc, entry desc`);
  // postgres.js returns the rows; PGlite (tests) returns { rows }.
  const rows = (Array.isArray(result) ? result : (result as unknown as { rows: Row[] }).rows) as Row[];
  for (const r of rows)
    out.set(r.product_id, { locked: r.locked, at: new Date(r.at), logType: r.log_type ?? undefined });
  return out;
}

/** First job-complete event (type 3) for a provider job id. */
export async function jobCompleteEvent(db: Db, providerJobId: string) {
  const [row] = await db
    .select()
    .from(webhookEvents)
    .where(
      and(
        eq(webhookEvents.eventType, 3),
        or(
          sql`(${webhookEvents.body}->'payload'->'event'->'data'->>'jobId') = ${providerJobId}`,
          sql`(${webhookEvents.body}->'event'->'data'->>'jobId') = ${providerJobId}`,
        ),
      ),
    )
    .orderBy(asc(webhookEvents.id))
    .limit(1);
  return row;
}
