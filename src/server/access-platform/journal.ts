import "server-only";

import { randomUUID } from "node:crypto";

import { asc, gt, sql } from "drizzle-orm";

import type { Db } from "../storage/db";
import { accessEvents } from "../storage/schema";
import { accessError, type AccessReply } from "./http";

// The Access Platform journal (docs/contracts/access-platform-v1.md §5): written in the same transaction as the change it reports, read by
// Bobobox PMS with GET /events?after=<seq>. The feed never skips an event (tests/concurrency/access-journal-order.test.ts).

export interface AccessEventInput {
  type: string;
  credentialId?: string;
  cabinCode?: string;
  data: Record<string, unknown>; // never a PIN value
}

// Any constant works; it only has to be the same for every writer of access_events.
const JOURNAL_LOCK = 7_431_003;

/**
 * Appends inside `tx`. The advisory lock is held until commit, so writers commit in `seq` order and a reader at
 * position N never skips a row that commits later.
 * ponytail: serializes journal writers for the rest of their transaction; fine at one cabin's pace, revisit if it shows.
 */
export async function appendAccessEvents(tx: Db, events: AccessEventInput[], occurredAt: Date): Promise<void> {
  if (events.length === 0) return;
  await tx.execute(sql`select pg_advisory_xact_lock(${JOURNAL_LOCK})`);
  await tx.insert(accessEvents).values(
    events.map((e) => ({
      id: `evt_${randomUUID()}`,
      type: e.type,
      credentialId: e.credentialId ?? null,
      cabinCode: e.cabinCode ?? null,
      data: e.data,
      occurredAt,
    })),
  );
}

/** GET /events?after=<seq>&limit=<1–500, default 100>. */
export async function readAccessFeed(db: Db, params: URLSearchParams): Promise<AccessReply> {
  const after = params.get("after") ?? "0";
  const limit = params.get("limit") ?? "100";
  if (!/^\d{1,15}$/.test(after)) return accessError(400, "VALIDATION", "after: a whole number ≥ 0");
  if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 500)
    return accessError(400, "VALIDATION", "limit: 1–500");
  const rows = await db
    .select()
    .from(accessEvents)
    .where(gt(accessEvents.seq, Number(after)))
    .orderBy(asc(accessEvents.seq))
    .limit(Number(limit));
  // The journal's name: its first event's id. The journal is never deleted from, so it lasts as long as the journal does, and a
  // journal that started over (a reset) has another one. null while it has no events (contract §5.1).
  const [first] = await db.select({ id: accessEvents.id }).from(accessEvents).orderBy(asc(accessEvents.seq)).limit(1);
  return {
    status: 200,
    body: {
      events: rows.map((r) => ({
        seq: r.seq,
        id: r.id,
        type: r.type,
        occurredAt: r.occurredAt.toISOString(),
        credentialId: r.credentialId,
        cabinCode: r.cabinCode,
        data: r.data,
      })),
      next: rows.at(-1)?.seq ?? Number(after),
      epoch: first?.id ?? null,
    },
  };
}
