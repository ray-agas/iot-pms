import { describe, expect, test } from "bun:test";

import { newestBridgeSignals, type BridgeSignalRow } from "@/lib/bridge-status";

const row = (bridgeId: string, online: boolean, iso: string, signal: BridgeSignalRow["signal"]): BridgeSignalRow => ({
  bridgeId,
  online,
  at: new Date(iso),
  signal,
  verified: false,
});

describe("newestBridgeSignals", () => {
  test("a 406 refusal after the last 'online' connection event marks the Bridge offline (2026-09-29 bug)", () => {
    const got = newestBridgeSignals([
      row("B1", true, "2026-09-28T02:30:23Z", "connection_event"),
      row("B1", true, "2026-09-28T06:01:10Z", "lock_logs"),
      row("B1", false, "2026-09-29T03:05:22Z", "rejected_offline"),
    ]);
    expect(got.get("B1")).toMatchObject({ online: false, signal: "rejected_offline" });
  });

  test("lock logs uploaded after a refusal mean the Bridge is back online", () => {
    const got = newestBridgeSignals([
      row("B1", false, "2026-09-29T03:05:22Z", "rejected_offline"),
      row("B1", true, "2026-09-29T04:00:00Z", "lock_logs"),
    ]);
    expect(got.get("B1")?.online).toBe(true);
  });

  test("keeps Bridges apart", () => {
    const got = newestBridgeSignals([
      row("B1", false, "2026-09-29T03:00:00Z", "rejected_offline"),
      row("B2", true, "2026-09-29T01:00:00Z", "connection_event"),
    ]);
    expect([got.get("B1")?.online, got.get("B2")?.online]).toEqual([false, true]);
  });
});
