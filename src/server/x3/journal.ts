import "server-only";

import { randomUUID } from "node:crypto";

import { asc, gt, sql } from "drizzle-orm";

import type { Db } from "../storage/db";
import { x3Events } from "../storage/schema";
import { x3Error, type X3Reply } from "./http";

// The Access Platform journal (docs/contracts/access-platform-v1.md §5): written in the same transaction as the change it reports, read by
// Bobobox AU with GET /events?after=<seq>. The feed never skips an event (tests/concurrency/x3-journal-order.test.ts).

export interface X3EventInput {
  type: string;
  credentialId?: string;
  cabinRef?: string;
  data: Record<string, unknown>; // never a PIN value
}

// Any constant works; it only has to be the same for every writer of x3_events.
const JOURNAL_LOCK = 7_431_003;

/**
 * Appends inside `tx`. The advisory lock is held until commit, so writers commit in `seq` order and a reader at
 * position N never skips a row that commits later.
 * ponytail: serializes journal writers for the rest of their transaction; fine at one cabin's pace, revisit if it shows.
 */
export async function appendX3Events(tx: Db, events: X3EventInput[], occurredAt: Date): Promise<void> {
  if (events.length === 0) return;
  await tx.execute(sql`select pg_advisory_xact_lock(${JOURNAL_LOCK})`);
  await tx.insert(x3Events).values(
    events.map((e) => ({ id: `evt_${randomUUID()}`, type: e.type, credentialId: e.credentialId ?? null, cabinRef: e.cabinRef ?? null, data: e.data, occurredAt })),
  );
}

/** GET /events?after=<seq>&limit=<1–500, default 100>. */
export async function readX3Feed(db: Db, params: URLSearchParams): Promise<X3Reply> {
  const after = params.get("after") ?? "0";
  const limit = params.get("limit") ?? "100";
  if (!/^\d{1,15}$/.test(after)) return x3Error(400, "VALIDATION", "after: a whole number ≥ 0");
  if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 500) return x3Error(400, "VALIDATION", "limit: 1–500");
  const rows = await db.select().from(x3Events).where(gt(x3Events.seq, Number(after))).orderBy(asc(x3Events.seq)).limit(Number(limit));
  return {
    status: 200,
    body: {
      events: rows.map((r) => ({ seq: r.seq, id: r.id, type: r.type, occurredAt: r.occurredAt.toISOString(), credentialId: r.credentialId, cabinRef: r.cabinRef, data: r.data })),
      next: rows.at(-1)?.seq ?? Number(after),
    },
  };
}
