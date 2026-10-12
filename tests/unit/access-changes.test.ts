import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import type { Db } from "@/server/storage/db";
import { listAudit } from "@/server/users";
import { pins, providerJobs } from "@/server/storage/schema";
import {
  addAccessPoint,
  changeWindow,
  getCredential,
  revealCredential,
  revokeCredential,
} from "@/server/access-platform/credentials";

import {
  DOOR,
  KEYPAD,
  NOW,
  errorCode,
  events,
  fakeIgloohome,
  installedDoor,
  issue,
  later,
  lockAnswers,
  tick,
  vaultPin,
  accessCabin,
} from "../helpers/access-platform";

// Plan step 6 (docs/contracts/access-platform-v1.md §4.4–§4.6): add the bed, change the window, revoke now or at the end. The API
// only writes intent (each access point's next action); the worker does the lock work, one job per Bridge.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

const ACTOR = "client:pms/scheduler";
const bed = (db: Db, id: string, now = later(60), accessPoint = "bed") =>
  addAccessPoint(db, { id, accessPoint, actor: ACTOR }, { now });
const extend = (db: Db, id: string, validUntil: unknown, now = later(60)) =>
  changeWindow(db, { id, body: { validUntil }, actor: ACTOR }, { now });
const revoke = (db: Db, id: string, body: unknown, now = later(60)) =>
  revokeCredential(db, { id, body, actor: ACTOR }, { now });
const view = async (db: Db, id: string) =>
  (await getCredential(db, id)).body as {
    status: string;
    revokeAt: string | null;
    accessPoints: { accessPoint: string; status: string; effectiveUntil?: string }[];
  };
const types = async (db: Db) => (await events(db)).map((e) => [e.type, e.data.accessPoint ?? null]);

describe("PUT /credentials/{id}/access-points/bed (§4.4)", () => {
  test("the bed gets the door's value, from now (or the stay's start, if later) until the credential's end, then credential.installed for the bed", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    const reply = await bed(db, id);
    expect(reply.status).toBe(202);
    expect(
      (reply.body as { accessPoints: { accessPoint: string; status: string }[] }).accessPoints.map((a) => [
        a.accessPoint,
        a.status,
      ]),
    ).toEqual([
      ["door", "installed"],
      ["bed", "pending"],
    ]);
    expect(await vaultPin(db, KEYPAD)).toBe(await vaultPin(db, DOOR));

    await tick(db, api, later(60));
    expect(calls[1]).toEqual([
      KEYPAD,
      expect.any(String),
      {
        jobType: 4,
        jobData: expect.objectContaining({
          pin: await vaultPin(db, DOOR),
          startDate: "2026-10-02T15:00:00+10:00",
          endDate: "2026-10-04T12:15:00+11:00",
        }),
      },
    ]);
    await lockAnswers(db, "job-2", 0);
    await tick(db, api, later(90));
    expect((await view(db, id)).accessPoints.map((a) => [a.accessPoint, a.status])).toEqual([
      ["door", "installed"],
      ["bed", "installed"],
    ]);
    expect(await types(db)).toEqual([
      ["credential.installed", "door"],
      ["credential.installed", "bed"],
    ]);
  });

  test("again is a no-op (200); a cabin without a bed 422; another name 400; unknown 404; revoked 409", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    expect((await bed(db, id)).status).toBe(202);
    expect((await bed(db, id)).status).toBe(200);
    expect((await bed(db, id, later(60), "door")).status).toBe(200); // the door is already there
    expect(errorCode(await bed(db, id, later(60), "window"))).toBe("VALIDATION");
    expect(errorCode(await bed(db, randomUUID()))).toBe("CREDENTIAL_NOT_FOUND");
    const noBed = await issue(db, { cabinCode: "SYD01-C02" });
    const missing = await bed(db, noBed);
    expect([missing.status, errorCode(missing)]).toEqual([422, "ACCESS_POINT_MISSING"]);
    await revoke(db, noBed, { reason: "cancel", when: "now" });
    expect(errorCode(await bed(db, noBed))).toBe("CREDENTIAL_REVOKED");
  });
});

describe("PUT /credentials/{id}/window (§4.5)", () => {
  test("an installed PIN is deleted and written again with the same value and the new end; window_changed once", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    const pin = await vaultPin(db, DOOR);
    const reply = await extend(db, id, "2026-10-05T11:15:00+11:00");
    expect(reply.status).toBe(202);
    expect((reply.body as { status: string }).status).toBe("updating");

    await tick(db, api, later(60));
    expect(calls[1]).toEqual([DOOR, expect.any(String), { jobType: 5, jobData: { pin } }]);
    await lockAnswers(db, "job-2", 0);
    await tick(db, api, later(75));
    expect(calls[2]).toEqual([
      DOOR,
      expect.any(String),
      {
        jobType: 4,
        jobData: expect.objectContaining({
          pin,
          startDate: "2026-10-02T15:00:00+10:00",
          endDate: "2026-10-05T11:15:00+11:00",
        }),
      },
    ]);
    await lockAnswers(db, "job-3", 0);
    await tick(db, api, later(90));

    const v = await view(db, id);
    expect(v.status).toBe("installed");
    expect(v.accessPoints[0].effectiveUntil).toBe("2026-10-05T00:15:00.000Z");
    expect(await types(db)).toEqual([
      ["credential.installed", "door"],
      ["credential.window_changed", null],
    ]);
    expect((await events(db))[1].data).toEqual({
      validFrom: "2026-10-02T05:00:00.000Z",
      validUntil: "2026-10-05T00:15:00.000Z",
    });
    await tick(db, api, later(120));
    expect(calls).toHaveLength(3);
  });

  test("a door never sent yet just goes with the new end", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await issue(db);
    await extend(db, id, "2026-10-05T11:15:00+11:00", NOW);
    await tick(db, api);
    expect(calls.map((c) => [c[2].jobType, c[2].jobData.endDate])).toEqual([[4, "2026-10-05T11:15:00+11:00"]]);
    await lockAnswers(db, "job-1", 0);
    await tick(db, api, later(30));
    expect(await types(db)).toEqual([
      ["credential.installed", "door"],
      ["credential.window_changed", null],
    ]);
  });

  test("a change while the first write is still in flight is applied once the lock answers", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await issue(db);
    await tick(db, api); // job-1 goes with the old end
    await extend(db, id, "2026-10-05T11:15:00+11:00", later(10));
    await lockAnswers(db, "job-1", 0);
    await tick(db, api, later(30));
    expect(calls.map((c) => c[2].jobType)).toEqual([4, 5]); // installed with the old end, so it is rewritten
    await lockAnswers(db, "job-2", 0);
    await tick(db, api, later(45)); // the Bridge's third job in a minute waits until 60 s
    expect(calls.map((c) => c[2].jobType)).toEqual([4, 5]);
    await tick(db, api, later(60));
    await lockAnswers(db, "job-3", 0);
    await tick(db, api, later(75));
    expect(calls.map((c) => c[2].jobType)).toEqual([4, 5, 4]);
    expect((await view(db, id)).accessPoints[0].effectiveUntil).toBe("2026-10-05T00:15:00.000Z");
  });

  test("the same end is a no-op; bad, past or overlapping ends are refused; a revoked credential is 409", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    expect((await extend(db, id, "2026-10-04T11:15:00+10:00")).status).toBe(200);
    expect(errorCode(await extend(db, id, "2026-10-05T11:15:30+11:00"))).toBe("WINDOW_INVALID");
    expect(errorCode(await extend(db, id, "2026-10-02T12:00:00+10:00"))).toBe("WINDOW_INVALID");
    expect(errorCode(await extend(db, id, "tomorrow"))).toBe("VALIDATION");
    await issue(db, { validFrom: "2026-10-04T11:15:00+10:00", validUntil: "2026-10-06T11:00:00+11:00" }); // the next stay
    expect(errorCode(await extend(db, id, "2026-10-05T11:15:00+11:00"))).toBe("CABIN_HAS_ACTIVE_CREDENTIAL");
    await revoke(db, id, { reason: "cancel", when: "now" });
    expect(errorCode(await extend(db, id, "2026-10-04T11:00:00+10:00"))).toBe("CREDENTIAL_REVOKED");
    expect(errorCode(await extend(db, randomUUID(), "2026-10-04T11:00:00+10:00"))).toBe("CREDENTIAL_NOT_FOUND");
  });
});

describe("the Bridge's 2 jobs per minute", () => {
  test("an extend with the bed (4 jobs) keeps each lock's delete and rewrite together, 2 per minute", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await installedDoor(db, api); // job-1 at 0 s
    await bed(db, id, later(30));
    await tick(db, api, later(30)); // job-2: the bed
    await lockAnswers(db, "job-2", 0);
    await tick(db, api, later(40));

    await extend(db, id, "2026-10-05T11:15:00+11:00", later(100));
    const answerAll = async (at: number) => {
      for (let n = 1; n <= calls.length; n++) await lockAnswers(db, `job-${n}`, 0).catch(() => undefined); // already answered: same dedupe key
      await tick(db, api, later(at));
    };
    for (const at of [100, 110, 120, 150, 160, 170, 180]) await answerAll(at);

    const jobs = await db.select().from(providerJobs).orderBy(providerJobs.id);
    expect(jobs.map((j) => [(j.createdAt.getTime() - NOW.getTime()) / 1000, j.kind, j.deviceId])).toEqual([
      [0, "pin_create", DOOR],
      [30, "pin_create", KEYPAD],
      [100, "pin_delete", DOOR],
      [110, "pin_create", DOOR], // the door's gap stays one job
      [160, "pin_delete", KEYPAD], // the Bridge's third start waits until the 100 s job is a minute old
      [170, "pin_create", KEYPAD],
    ]);
    expect((await view(db, id)).status).toBe("installed");
  });
});

describe("POST /credentials/{id}/revoke (§4.6)", () => {
  test("now: every lock that holds it deletes it; then credential.revoked (removed), the vault released, the cabin free", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    await bed(db, id);
    await tick(db, api, later(60));
    await lockAnswers(db, "job-2", 0);
    await tick(db, api, later(90));

    const reply = await revoke(db, id, { reason: "lost_pin", when: "now" }, later(100));
    expect([reply.status, (reply.body as { status: string }).status]).toEqual([202, "revoking"]);
    await tick(db, api, later(100));
    await lockAnswers(db, "job-3", 0);
    await tick(db, api, later(115)); // the Bridge started jobs at 60 s and 100 s: the bed's delete waits until 120 s
    await tick(db, api, later(120));
    await lockAnswers(db, "job-4", 3); // 3 = not on the lock: counts as deleted (EXP-20260926-04)
    await tick(db, api, later(135));
    expect(calls.slice(2).map((c) => [c[0], c[2].jobType])).toEqual([
      [DOOR, 5],
      [KEYPAD, 5],
    ]);

    expect((await view(db, id)).status).toBe("revoked");
    const last = (await events(db)).at(-1)!;
    expect([last.type, last.data]).toEqual(["credential.revoked", { reason: "lost_pin", how: "removed" }]);
    expect((await db.select().from(pins)).every((p) => p.revokedAt !== null)).toBe(true);
    expect((await revealCredential(db, id, ACTOR)).status).toBe(410);
    expect((await revoke(db, id, { reason: "lost_pin", when: "now" })).status).toBe(200);
    await issue(db, { validFrom: "2026-10-03T15:00:00+10:00", validUntil: "2026-10-04T11:00:00+10:00" }); // the cabin is free
  });

  test("now on a PIN never sent: revoked at once, nothing sent", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await issue(db);
    expect((await revoke(db, id, { reason: "cancel", when: "now" }, NOW)).status).toBe(202);
    await tick(db, api);
    expect(calls).toEqual([]);
    expect(await types(db)).toEqual([["credential.revoked", null]]);
    expect((await view(db, id)).status).toBe("revoked");
  });

  test("at_end: nothing is sent; at its end the lock enforces it (end_enforced_by_lock); the value stays held", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await installedDoor(db, api, { validUntil: "2026-10-02T16:00:00+10:00" });
    const reply = await revoke(db, id, { reason: "checkout", when: "at_end" });
    expect([reply.status, (reply.body as { revokeAt: string }).revokeAt]).toEqual([202, "2026-10-02T06:00:00.000Z"]);
    await tick(db, api, new Date("2026-10-02T05:59:00Z"));
    expect((await view(db, id)).status).toBe("installed");
    await tick(db, api, new Date("2026-10-02T06:00:00Z"));
    expect(calls).toHaveLength(1);
    expect((await view(db, id)).status).toBe("revoked");
    const last = (await events(db)).at(-1)!;
    expect([last.type, last.data]).toEqual(["credential.revoked", { reason: "checkout", how: "end_enforced_by_lock" }]);
    expect((await db.select().from(pins))[0].revokedAt).toBeNull(); // the lock still stores the expired PIN
  });

  test("now after at_end upgrades it; now within a minute of the end is at_end; bad bodies 400; unknown 404", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    await revoke(db, id, { reason: "checkout", when: "at_end" });
    expect((await revoke(db, id, { reason: "lost_pin", when: "now" })).status).toBe(202);
    await tick(db, api, later(60));
    expect(calls.map((c) => c[2].jobType)).toEqual([4, 5]);
    expect(await db.select().from(providerJobs).where(eq(providerJobs.kind, "pin_delete"))).toHaveLength(1);
    for (const body of [null, { reason: "bored", when: "now" }, { reason: "cancel", when: "later" }])
      expect(errorCode(await revoke(db, id, body))).toBe("VALIDATION");
    expect(errorCode(await revoke(db, randomUUID(), { reason: "cancel", when: "now" }))).toBe("CREDENTIAL_NOT_FOUND");

    // openTestDb wipes the one in-process database, so the second cabin comes last.
    const db2 = await accessCabin();
    const second = fakeIgloohome();
    const soon = await installedDoor(db2, second.api, {
      validFrom: "2026-10-02T14:00:00+10:00",
      validUntil: "2026-10-02T14:10:00+10:00",
    });
    const late = await revoke(db2, soon, { reason: "checkout", when: "now" }, new Date("2026-10-02T04:09:30Z"));
    expect((late.body as { revokeAt: string }).revokeAt).toBe("2026-10-02T04:10:00.000Z");
    await tick(db2, second.api, new Date("2026-10-02T04:09:40Z"));
    expect(second.calls).toHaveLength(1);
  });
});

test("a window change and a revoke are audited with who asked (FR-1402, contract §2 X-Actor)", async () => {
  const db = await accessCabin();
  const { api } = fakeIgloohome();
  const id = await installedDoor(db, api);
  expect((await extend(db, id, "2026-10-04T13:15:00+11:00")).status).toBe(202);
  expect((await revoke(db, id, { reason: "checkout", when: "now" })).status).toBe(202);
  const rows = (await listAudit(10, db)).filter((a) => a.action.startsWith("credential."));
  expect(rows.map((a) => [a.action, a.actor]).sort()).toEqual([
    ["credential.revoke_requested", ACTOR],
    ["credential.window_change_requested", ACTOR],
  ]);
});
