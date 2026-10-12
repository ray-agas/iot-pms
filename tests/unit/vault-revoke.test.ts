import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes } from "node:crypto";

import { eq } from "drizzle-orm";

import { markRevoking, revokeBlocked, revokeState, storePin } from "@/server/application/pin-vault";
import type { Db } from "@/server/storage/db";
import { pins, providerJobs, webhookEvents } from "@/server/storage/schema";

import { openTestDb } from "../helpers/db";

// Bug found 2026-09-30 (job 191): a vault revoke whose delete job the lock refused with result 2 ("another operation
// is in progress") and that then expired stayed "revoking" forever, and the Revoke button never came back. A revoke
// that did not happen must show as failed, with the reason, and a new revoke must be possible.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

const NOW = Date.parse("2026-09-30T05:20:00Z");
const OPEN_UNTIL = "2026-09-30T05:21:00Z"; // the job window has not ended
const ENDED = "2026-09-30T05:18:39Z"; // job 191's expiry

describe("revokeState", () => {
  test("result 0 or 3 is revoked", () => {
    expect(revokeState({ state: "completed", result: 0, pollUntil: ENDED }, NOW).status).toBe("revoked");
    expect(revokeState({ state: "completed", result: 3, pollUntil: ENDED }, NOW).status).toBe("revoked");
  });

  test("result 2 is still waiting while the job window is open, then failed: the lock was busy, nothing was deleted (job 191)", () => {
    expect(revokeState({ state: "queued", result: 2, pollUntil: OPEN_UNTIL }, NOW).status).toBe("revoking");
    const failed = revokeState({ state: "expired", result: 2, pollUntil: ENDED }, NOW);
    expect(failed.status).toBe("revoke_failed");
    expect(failed.note).toContain("busy");
    expect(failed.note).toContain("nothing was deleted");
  });

  test("no answer by the end of the job window is failed: never confirmed, the PIN may still be on the lock", () => {
    for (const state of ["expired", "queued", "unknown"]) {
      const failed = revokeState({ state, pollUntil: ENDED }, NOW);
      expect(failed.status).toBe("revoke_failed");
      expect(failed.note).toContain("may still be on the lock");
    }
    expect(revokeState({ state: "queued", pollUntil: OPEN_UNTIL }, NOW).status).toBe("revoking");
  });

  test("a refused job, or another final result, is failed", () => {
    expect(revokeState({ state: "rejected", pollUntil: OPEN_UNTIL, error: "Unable to contact bridge" }, NOW)).toEqual({
      status: "revoke_failed",
      note: "Unable to contact bridge",
    });
    expect(revokeState({ state: "completed", result: 1, pollUntil: OPEN_UNTIL }, NOW).status).toBe("revoke_failed");
  });
});

describe("revoking again after a failed revoke", () => {
  const LOCK = "IGB401lock01";

  async function stored() {
    const db = await openTestDb();
    const id = await storePin(
      { deviceId: LOCK, kind: "algopin", pinType: "hourly", pin: "4829135", actor: "root" },
      db,
    );
    return { db, id: id! };
  }
  const job = async (db: Db, over: Partial<typeof providerJobs.$inferInsert>) => {
    const [row] = await db
      .insert(providerJobs)
      .values({
        createdAt: new Date(NOW - 180_000),
        actor: "root",
        kind: "pin_delete",
        jobType: 5,
        deviceId: LOCK,
        bridgeId: "EB1X01bridge",
        state: "queued",
        providerJobId: `pj-${Math.random()}`,
        ...over,
      })
      .returning();
    return row;
  };
  const row = async (db: Db, id: number) => (await db.select().from(pins).where(eq(pins.id, id)))[0];

  test("a failed revoke (result 2, expired) no longer blocks: the next delete is linked to the row", async () => {
    const { db, id } = await stored();
    const first = await job(db, { state: "expired", rawJobStatus: 2, expiresAt: new Date(ENDED) });
    await markRevoking(LOCK, "4829135", first.id, "root", db, new Date(NOW));
    expect(await revokeBlocked(await row(db, id), db, new Date(NOW))).toBeUndefined();

    const second = await job(db, { createdAt: new Date(NOW), expiresAt: new Date(NOW + 120_000) });
    await markRevoking(LOCK, "4829135", second.id, "root", db, new Date(NOW));
    expect((await row(db, id)).revokeJobId).toBe(second.id);
  });

  test("a revoke still waiting, or one that worked, blocks a second delete", async () => {
    const { db, id } = await stored();
    const waiting = await job(db, { expiresAt: new Date(OPEN_UNTIL) });
    await markRevoking(LOCK, "4829135", waiting.id, "root", db, new Date(NOW));
    expect(await revokeBlocked(await row(db, id), db, new Date(NOW))).toBe("A delete is still waiting for the lock");

    await db.insert(webhookEvents).values({
      receivedAt: new Date(NOW),
      dedupeKey: "wh-1",
      eventType: 3,
      verification: "no_key",
      body: { event: { data: { jobId: waiting.providerJobId, jobStatus: 0 } } },
    });
    expect(await revokeBlocked(await row(db, id), db, new Date(NOW))).toBe(
      "This PIN was already deleted from the lock",
    );
    const later = await job(db, { createdAt: new Date(NOW), expiresAt: new Date(NOW + 120_000) });
    await markRevoking(LOCK, "4829135", later.id, "root", db, new Date(NOW));
    expect((await row(db, id)).revokeJobId).toBe(waiting.id); // the confirmed delete stays
  });
});
