import "server-only";

import { and, eq, inArray, isNotNull, max } from "drizzle-orm";

import { newestBridgeSignals, SIGNAL_NOTE, type BridgeSignal, type BridgeSignalRow } from "@/lib/bridge-status";

import type { Evidence } from "../domain/models";
import { eventOf } from "../igloohome/webhooks";
import { getDb, type Db } from "../storage/db";
import { providerJobs, webhookEvents } from "../storage/schema";

// A Bridge's online state, read by the staff pages and by the Access Platform's GET /cabins and worker (moved out of
// dashboard.ts, consistency plan C3).

export type BridgeStatus =
  { online: boolean; since: string; evidence: Evidence; note: string; signal: BridgeSignal } | undefined;

/** Online state per Bridge (full ID), from the newest signal (lib/bridge-status.ts). Also read by the Access Platform's GET /cabins. */
export async function latestBridgeStatus(database?: Db): Promise<Map<string, BridgeStatus>> {
  const db = database ?? (await getDb());
  const signals: BridgeSignalRow[] = [];
  // Latest connection event (type 10) per Bridge.
  const latest = db
    .select({ id: max(webhookEvents.id) })
    .from(webhookEvents)
    .where(eq(webhookEvents.eventType, 10))
    .groupBy(webhookEvents.productId);
  for (const row of await db
    .select()
    .from(webhookEvents)
    .where(and(eq(webhookEvents.eventType, 10), inArray(webhookEvents.id, latest)))) {
    const online = eventOf(row.body)?.data?.isOnline;
    if (typeof online === "boolean" && row.productId)
      signals.push({
        bridgeId: row.productId,
        online,
        at: row.receivedAt,
        signal: "connection_event",
        verified: row.verification === "valid",
      });
  }
  // Latest lock-log upload (type 5) per Bridge: proof it was online.
  const latestLogs = db
    .select({ id: max(webhookEvents.id) })
    .from(webhookEvents)
    .where(and(eq(webhookEvents.eventType, 5), isNotNull(webhookEvents.bridgeId)))
    .groupBy(webhookEvents.bridgeId);
  for (const row of await db.select().from(webhookEvents).where(inArray(webhookEvents.id, latestLogs)))
    if (row.bridgeId)
      signals.push({
        bridgeId: row.bridgeId,
        online: true,
        at: row.receivedAt,
        signal: "lock_logs",
        verified: row.verification === "valid",
      });
  // Latest 406 "Bridge offline" refusal per Bridge.
  const refused = await db
    .select({ bridgeId: providerJobs.bridgeId, at: max(providerJobs.createdAt) })
    .from(providerJobs)
    .where(eq(providerJobs.errorCode, "bridge_offline"))
    .groupBy(providerJobs.bridgeId);
  for (const row of refused)
    if (row.at)
      signals.push({ bridgeId: row.bridgeId, online: false, at: row.at, signal: "rejected_offline", verified: true });

  const map = new Map<string, BridgeStatus>();
  for (const [id, s] of newestBridgeSignals(signals))
    map.set(id, {
      online: s.online,
      since: s.at.toISOString(),
      evidence: s.verified ? "API" : "UNVERIFIED",
      note: SIGNAL_NOTE[s.signal],
      signal: s.signal,
    });
  return map;
}
