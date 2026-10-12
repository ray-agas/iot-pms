import { describe, expect, test } from "bun:test";

import { LOCK_STATE_OF_LOG } from "@/lib/codes";
import { latestLockEvidence } from "@/server/storage/events";
import { webhookEvents } from "@/server/storage/schema";

import { openTestDb } from "../helpers/db";

// 2026-09-29: igloohome's GET /devices kept the switch at UNLOCKED after it auto-relocked (log 48). The devices' own
// reports must win.

const at = (s: number) => new Date(Date.now() - 60_000 + s * 1000);
const logs = (key: string, s: number, types: number[]) => ({
  receivedAt: at(s),
  dedupeKey: key,
  eventType: 5,
  productId: "SW1",
  verification: "no_key",
  body: {
    payload: {
      event: { data: { activityLogs: types.map((logType, i) => ({ logType, entryDate: 1_000 + s * 10 + i })) } },
    },
  },
});

describe("latestLockEvidence", () => {
  test("auto-relock after an unlock in the same upload means locked", async () => {
    const db = await openTestDb();
    await db.insert(webhookEvents).values(logs("a", 1, [11, 13, 48]));
    expect((await latestLockEvidence(db, ["SW1"], LOCK_STATE_OF_LOG)).get("SW1")).toMatchObject({
      locked: true,
      logType: 48,
    });
  });

  test("a later unlock beats an earlier lock; a newer status check (lockOpen) beats both", async () => {
    const db = await openTestDb();
    await db.insert(webhookEvents).values([logs("a", 1, [37]), logs("b", 2, [19])]);
    expect((await latestLockEvidence(db, ["SW1"], LOCK_STATE_OF_LOG)).get("SW1")?.locked).toBe(false);
    await db.insert(webhookEvents).values({
      receivedAt: at(3),
      dedupeKey: "c",
      eventType: 3,
      productId: "SW1",
      verification: "no_key",
      body: { payload: { event: { data: { jobId: "j", lockOpen: false, jobStatus: 0 } } } },
    });
    expect((await latestLockEvidence(db, ["SW1"], LOCK_STATE_OF_LOG)).get("SW1")).toMatchObject({
      locked: true,
      logType: undefined,
    });
  });

  test("logs that do not move the bolt are ignored; other devices are not returned", async () => {
    const db = await openTestDb();
    await db.insert(webhookEvents).values(logs("a", 1, [13, 16]));
    const got = await latestLockEvidence(db, ["SW1", "OTHER"], LOCK_STATE_OF_LOG);
    expect(got.size).toBe(0);
  });
});
