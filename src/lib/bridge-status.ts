// A Bridge's online state is the newest of several signals, because igloohome does not always send a connection
// event (type 10) when a Bridge drops: on 2026-09-29 the last type 10 said online while every job got 406 offline.
//   - type 10 connection event: isOnline as sent;
//   - type 5 activity logs: only an online Bridge can upload them (DOC), so online;
//   - a job refused with 406 "Bridge offline": offline.

export type BridgeSignal = "connection_event" | "lock_logs" | "rejected_offline";

export interface BridgeSignalRow {
  bridgeId: string;
  online: boolean;
  at: Date;
  signal: BridgeSignal;
  verified: boolean;
}

export const SIGNAL_NOTE: Record<BridgeSignal, string> = {
  connection_event: "From igloohome's last Bridge connection event (webhook type 10).",
  lock_logs: "The Bridge uploaded lock logs (webhook type 5), which it can only do while online.",
  rejected_offline:
    'igloohome refused a job for this Bridge with 406 "Unable to contact bridge as it appears to be offline".',
};

/** Newest signal per Bridge. */
export function newestBridgeSignals(rows: BridgeSignalRow[]): Map<string, BridgeSignalRow> {
  const map = new Map<string, BridgeSignalRow>();
  for (const row of rows) {
    const seen = map.get(row.bridgeId);
    if (!seen || row.at > seen.at) map.set(row.bridgeId, row);
  }
  return map;
}
