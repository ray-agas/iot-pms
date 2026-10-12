import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes } from "node:crypto";

import { asc, eq } from "drizzle-orm";

import { getPinKey } from "@/server/config";
import { decryptPin } from "@/server/crypto/pin-cipher";
import { ProviderError } from "@/server/igloohome/errors";
import type { Db } from "@/server/storage/db";
import { pins, providerJobs, accessPoints } from "@/server/storage/schema";
import { listAudit } from "@/server/users";
import { addAccessPoint, changeWindow, getCredential, revokeCredential } from "@/server/access-platform/credentials";

import {
  DOOR,
  events,
  KEYPAD,
  fakeIgloohome,
  installedDoor,
  issue,
  later,
  lockAnswers,
  tick,
  accessCabin,
} from "../helpers/access-platform";

// Plan step 9 (docs/contracts/access-platform-v1.md §7.2; decision X1): what the worker does with each answer from the lock, and when
// it gives up. A job that did not run is tried again as a new job. A job whose outcome is unknown is checked by sending
// the same action once more: the lock can't hold a value twice (9 = it is there) and can't delete one twice (3).

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

const jobs = (db: Db) => db.select().from(providerJobs).orderBy(asc(providerJobs.id));
const status = async (db: Db, id: string) => ((await getCredential(db, id)).body as { status: string }).status;
const failed = async (db: Db) => (await events(db)).filter((e) => e.type === "credential.failed").map((e) => e.data);

describe("an unknown outcome is checked, never guessed", () => {
  test("no answer within the job window: nothing more is sent; after it, the same write once more; 9 = it was there", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await issue(db);
    await tick(db, api); // job-1: igloohome took it, the lock never answers
    await tick(db, api, later(110));
    expect(calls).toHaveLength(1);
    await tick(db, api, later(130)); // the 2-minute job window is over
    expect(calls).toHaveLength(2);
    expect(calls[1][2].jobData.pin).toBe(calls[0][2].jobData.pin); // the same value: a check, not a new PIN
    await lockAnswers(db, "job-2", 9); // "already on the lock": job-1 did install it
    await tick(db, api, later(150));
    expect(await status(db, id)).toBe("installed");
    expect((await events(db)).filter((e) => e.type === "credential.installed")).toHaveLength(1);
  });

  // The showcase, 9 Oct (SGAH2H): the Bridge dropped off Wi-Fi after the first send, so the lock's answer never came. The check re-sent the same
  // value and igloohome's cloud refused it at the POST with 406 "already taken" (EXP-20260929-01: it cannot prove "installed"). The worker
  // counted that as a failure and re-sent the same value every time, so the guest never had a PIN.
  test("the check is refused at the POST as 'already taken': it is a counted try, and the access point gets a new PIN at once", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome(async (n) => {
      if (n === 2)
        throw new ProviderError("pin_taken", "PIN (••••) is already taken. Please try a different pin", {
          status: 406,
        });
      return { jobId: `job-${n}` };
    });
    const id = await issue(db);
    await tick(db, api); // job-1: igloohome took it, the lock never answers
    await tick(db, api, later(130)); // the job window is over: the same value once more, refused
    expect(calls[1][2].jobData.pin).toBe(calls[0][2].jobData.pin);
    const [point] = await db.select().from(accessPoints);
    expect(point).toMatchObject({ failures: 2, nextAction: "create", status: "pending", nextTryAt: null }); // the unconfirmed try and the refusal; the new value waits for nothing (review 2, M1: every new value counts, so it ends)
    await tick(db, api, later(131));
    expect(calls).toHaveLength(3);
    expect(calls[2][2].jobData.pin).not.toBe(calls[0][2].jobData.pin); // a new value
    await lockAnswers(db, "job-3", 0);
    await tick(db, api, later(160));
    expect(await status(db, id)).toBe("installed");
    expect(await failed(db)).toEqual([]);
    expect(
      (await db.select().from(pins).where(eq(pins.deviceId, DOOR))).filter((p) => p.revokedAt === null),
    ).toHaveLength(1); // the old value is released: only the new one is live
  });

  test("no answer to the POST at all (it may have reached the Bridge): the same, after the job window", async () => {
    const db = await accessCabin();
    let dropped = true;
    const { calls, api } = fakeIgloohome(async (n) => {
      if (dropped) throw new Error("socket hang up");
      return { jobId: `job-${n}` };
    });
    const id = await issue(db);
    await tick(db, api);
    dropped = false;
    await tick(db, api, later(60));
    expect(calls).toHaveLength(1);
    await tick(db, api, later(130));
    expect(calls).toHaveLength(2);
    await lockAnswers(db, "job-2", 0); // the first never reached the lock; this one did
    await tick(db, api, later(150));
    expect(await status(db, id)).toBe("installed");
  });

  test("a job the staff pages already polled as busy (result 2, expired, job 191's shape) did not run: tried again", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    await issue(db);
    await tick(db, api);
    await db
      .update(providerJobs)
      .set({ state: "expired", rawJobStatus: 2, completed: 0 })
      .where(eq(providerJobs.providerJobId, "job-1"));
    await tick(db, api, later(20));
    await tick(db, api, later(51)); // after a 30 s pause
    expect(calls).toHaveLength(2);
  });
});

describe("the lock's answers", () => {
  test("2 (busy): tried again as a new job after a pause", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    await issue(db);
    await tick(db, api);
    await lockAnswers(db, "job-1", 2);
    await tick(db, api, later(10));
    await tick(db, api, later(30));
    expect(calls).toHaveLength(1);
    await tick(db, api, later(41));
    expect(calls).toHaveLength(2);
    expect((await jobs(db)).map((j) => j.state)).toEqual(["completed", "queued"]);
  });

  test("12 (storage full): credential.failed LOCK_STORAGE_FULL, an audit row for staff, nothing more sent", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await issue(db);
    await tick(db, api);
    await lockAnswers(db, "job-1", 12);
    await tick(db, api, later(10), true, false); // algoPINs off
    await tick(db, api, later(600), true, false);
    expect(calls).toHaveLength(1);
    expect(await status(db, id)).toBe("failed");
    expect(await failed(db)).toEqual([{ accessPoint: "door", reason: "LOCK_STORAGE_FULL" }]);
    expect((await listAudit(20, db)).find((e) => e.action === "credential.failed")).toMatchObject({
      actor: "access:worker",
      target: "SYD01-C01",
      detail: "door: LOCK_STORAGE_FULL",
    });
  });

  test("9 on a first write: the value is someone else's on that lock; a new value is picked and sent", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    await issue(db);
    await tick(db, api);
    const first = calls[0][2].jobData.pin;
    await lockAnswers(db, "job-1", 9);
    await tick(db, api, later(10));
    expect(calls).toHaveLength(2);
    expect(calls[1][2].jobData.pin).not.toBe(first);
    const vault = await db.select().from(pins).where(eq(pins.deviceId, DOOR)).orderBy(asc(pins.id));
    expect(vault.map((p) => p.revokedAt !== null)).toEqual([true, false]); // the first released, the new one held
  });
});

describe("giving up", () => {
  test("refused again and again (not offline): credential.failed PROVIDER_ERROR after 6 tries", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome(async () => {
      throw new ProviderError("rate_limited", "Too many requests", { status: 429 });
    });
    const id = await issue(db);
    for (let s = 0; s <= 3600; s += 30) await tick(db, api, later(s), true, false); // algoPINs off: no offline PIN can follow
    expect(calls).toHaveLength(6);
    expect(await status(db, id)).toBe("failed");
    expect(await failed(db)).toEqual([{ accessPoint: "door", reason: "PROVIDER_ERROR" }]);
  });

  test("never an answer, even to the checks: credential.failed UNCONFIRMED", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    await issue(db);
    for (let s = 0; s <= 7200; s += 30) await tick(db, api, later(s), true, false); // algoPINs off
    expect(calls).toHaveLength(6);
    expect(await failed(db)).toEqual([{ accessPoint: "door", reason: "UNCONFIRMED" }]);
  }, 20_000); // 241 ticks on the in-memory database: past bun's 5 s default on a busy machine

  test("offline refusals don't count; still not on the lock when the stay starts (no offline PIN): LOCK_UNREACHABLE", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome(async () => {
      throw new ProviderError("bridge_offline", "offline", { status: 406 });
    });
    const id = await issue(db);
    for (let s = 0; s < 3570; s += 60) await tick(db, api, later(s), true, false); // algoPINs off; the stay starts at 3570 s
    expect(await status(db, id)).toBe("pending");
    await tick(db, api, later(3570), true, false);
    expect(await status(db, id)).toBe("failed");
    expect(await failed(db)).toEqual([{ accessPoint: "door", reason: "LOCK_UNREACHABLE" }]);
  });

  test("a revoke that can't reach the lock never fails: at the end the lock enforces it (end_enforced_by_lock)", async () => {
    const db = await accessCabin();
    let down = false;
    const { api } = fakeIgloohome(async (n) => {
      if (down) throw new ProviderError("bridge_offline", "offline", { status: 406 });
      return { jobId: `job-${n}` };
    });
    const id = await installedDoor(db, api, { validUntil: "2026-10-02T17:00:00+10:00" });
    down = true;
    await revokeCredential(
      db,
      { id, body: { reason: "lost_pin", when: "now" }, actor: "client:pms" },
      { now: later(60) },
    );
    for (let s = 60; s < 10770; s += 300) await tick(db, api, later(s));
    expect(await status(db, id)).toBe("revoking");
    await tick(db, api, new Date("2026-10-02T07:00:00Z")); // 17:00, the end
    expect(await status(db, id)).toBe("revoked");
    const last = (await events(db)).at(-1)!;
    expect([last.type, last.data]).toEqual(["credential.revoked", { reason: "lost_pin", how: "end_enforced_by_lock" }]);
    expect(await failed(db)).toEqual([]);
    expect((await db.select().from(accessPoints))[0].status).toBe("revoked");
  });
});

// Code review 2 (2026-10-12, H2 and M1): igloohome's 406 "already taken" at the POST gets a new value only for a door that is still
// being set up, and only while no other access point of the credential has been sent: the custom PIN is the same value on the door and
// the bed at every moment (the user, 2026-10-12). In every other state the value is kept and the refusal is a counted, spaced-out try.
// Each new value counts as a try, so a lock that keeps refusing ends in credential.failed instead of a POST every second for ever.
/** The PIN value live on this device: the newest vault row that is not released (the shared vaultPin reads the first row). */
async function live(db: Db, deviceId: string) {
  const rows = (await db.select().from(pins).where(eq(pins.deviceId, deviceId)).orderBy(asc(pins.id))).filter(
    (p) => p.revokedAt === null,
  );
  expect(rows).toHaveLength(1);
  return decryptPin(rows[0].ciphertext, deviceId, getPinKey()!);
}
const taken = () =>
  new ProviderError("pin_taken", "PIN (••••) is already taken. Please try a different pin", { status: 406 });

describe("igloohome's 'already taken' at the POST, in every state", () => {
  test("a bed refused as taken keeps the door's value: a counted try, not a new value", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome(async (n) => {
      if (n === 2) throw taken(); // the bed's create
      return { jobId: `job-${n}` };
    });
    const id = await installedDoor(db, api);
    const door = await live(db, DOOR);
    expect(
      (await addAccessPoint(db, { id, accessPoint: "bed", actor: "client:pms/scheduler" }, { now: later(60) })).status,
    ).toBe(202);
    await tick(db, api, later(61)); // the bed's create: refused
    expect(calls).toHaveLength(2);
    expect(await live(db, KEYPAD)).toBe(door); // door = bed
    expect(await live(db, DOOR)).toBe(door);
    const bed = (await db.select().from(accessPoints)).find((a) => a.accessPoint === "bed")!;
    expect(bed).toMatchObject({ failures: 1, nextAction: "create", status: "pending" });
    expect((await events(db)).filter((e) => e.type === "credential.value_changed")).toEqual([]);
  });

  test("a window change whose create is refused as taken keeps the installed value", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome(async (n) => {
      if (n === 3) throw taken(); // the create after the window change's delete
      return { jobId: `job-${n}` };
    });
    const id = await installedDoor(db, api);
    const value = await live(db, DOOR);
    await changeWindow(
      db,
      { id, body: { validUntil: "2026-10-05T11:15:00+10:00" }, actor: "client:pms/scheduler" },
      { now: later(60) },
    );
    await tick(db, api, later(61)); // the delete (job-2)
    await lockAnswers(db, "job-2", 0);
    await tick(db, api, later(90)); // deleted: the create goes, refused
    expect(calls).toHaveLength(3);
    expect(await live(db, DOOR)).toBe(value); // an installed value is final (contract §4.7)
    const [door] = await db.select().from(accessPoints);
    expect(door).toMatchObject({ failures: 1, nextAction: "create", status: "updating" });
    expect((await events(db)).filter((e) => e.type === "credential.value_changed")).toEqual([]);
  });

  test("a door and a bed not sent yet both take the new value: door = bed", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome(async (n) => {
      if (n === 1) throw taken();
      return { jobId: `job-${n}` };
    });
    await issue(db, { accessPoints: ["door", "bed"] });
    await tick(db, api); // the door's create: refused at once
    const first = calls[0][2].jobData.pin;
    expect(await live(db, DOOR)).not.toBe(first);
    expect(await live(db, KEYPAD)).toBe(await live(db, DOOR));
  });

  test("a lock that keeps refusing: the first new values go at once, then they wait, and after MAX_FAILURES the access point fails", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome(async () => {
      throw taken();
    });
    const id = await issue(db);
    await tick(db, api); // try 1: refused, a new value at once
    await tick(db, api, later(1)); // try 2: refused, a new value at once
    await tick(db, api, later(2)); // try 3: refused; from here the new values wait
    expect(calls).toHaveLength(3);
    await tick(db, api, later(3)); // the pause is not over
    expect(calls).toHaveLength(3);
    for (let i = 1; i <= 20; i++) await tick(db, api, later(i * 400), true, false); // algoPINs off
    expect(calls).toHaveLength(6); // MAX_FAILURES tries, then nothing more is sent
    expect(await status(db, id)).toBe("failed");
    expect(await failed(db)).toHaveLength(1);
  });
});

// Code review 3 (2026-10-12, M4): a lock's answer 9 ("already on the lock") on a first write that does not get a new value (a bed, or a door whose
// bed was sent first) is a counted try with the same value, never a delete: deleting a value that is not ours and marking the access point removed
// would be worse than failing loudly after MAX_FAILURES.
describe("the lock's answer 9 on a first write, when the value must not change", () => {
  test("a door whose bed went first: counted, the same value again, nothing deleted, the door not removed", async () => {
    const db = await accessCabin();
    let doorWorks = false;
    const f = fakeIgloohome(async (n) => {
      const [deviceId] = f.calls[n - 1];
      if (deviceId === DOOR && !doorWorks) throw new ProviderError("bridge_offline", "Bridge offline", { status: 406 });
      return { jobId: `job-${n}` };
    });
    const { calls, api } = f;
    await issue(db, { accessPoints: ["door", "bed"] });
    await tick(db, api); // the door's create is refused: Bridge offline
    await tick(db, api, later(1)); // the bed goes first (call 2)
    expect(calls[1][0]).toBe(KEYPAD);
    await lockAnswers(db, "job-2", 0);
    doorWorks = true;
    await tick(db, api, later(40)); // the bed is installed; the door's create goes (call 3)
    expect(calls[2][0]).toBe(DOOR);
    await lockAnswers(db, "job-3", 9); // the door's value is on the lock already
    await tick(db, api, later(80));
    const door = (await db.select().from(accessPoints)).find((a) => a.accessPoint === "door")!;
    expect(door).toMatchObject({ status: "pending", nextAction: "create", failures: 1 });
    expect(calls.every((c) => c[2].jobType === 4)).toBe(true); // creates only: no delete of a value that is not ours
    expect(await live(db, DOOR)).toBe(await live(db, KEYPAD)); // door = bed
  });

  test("a bed: counted, the same value again, nothing deleted, the bed not removed", async () => {
    const db = await accessCabin();
    const { calls, api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    await addAccessPoint(db, { id, accessPoint: "bed", actor: "client:pms/scheduler" }, { now: later(60) });
    await tick(db, api, later(61)); // the bed's create (call 2)
    await lockAnswers(db, "job-2", 9);
    await tick(db, api, later(90));
    const bed = (await db.select().from(accessPoints)).find((a) => a.accessPoint === "bed")!;
    expect(bed).toMatchObject({ status: "pending", nextAction: "create", failures: 1 });
    expect(calls.every((c) => c[2].jobType === 4)).toBe(true);
  });
});

// Step 14, LOW 26: a create the Bridge side refuses (a 406 that is not "already taken") behaves as before the backup ladder: tried again as a new
// job after a pause; an offline Bridge is not counted as a failure, a lock not linked to the Bridge is.
describe("a create refused by igloohome with 406", () => {
  const refusedWith = (code: "bridge_offline" | "lock_not_linked") =>
    fakeIgloohome(async () => {
      throw new ProviderError(code, "refused", { status: 406 });
    });

  test("bridge_offline: not counted, still to create, tried again after a pause", async () => {
    const db = await accessCabin();
    const { calls, api } = refusedWith("bridge_offline");
    await issue(db);
    await tick(db, api);
    const [point] = await db.select().from(accessPoints);
    expect(point).toMatchObject({ failures: 0, nextAction: "create", status: "pending" });
    expect(point.nextTryAt).not.toBeNull();
    expect(calls).toHaveLength(1);
  });

  test("lock_not_linked: a counted failure, still to create, tried again after a pause", async () => {
    const db = await accessCabin();
    const { calls, api } = refusedWith("lock_not_linked");
    await issue(db);
    await tick(db, api);
    const [point] = await db.select().from(accessPoints);
    expect(point).toMatchObject({ failures: 1, nextAction: "create", status: "pending" });
    expect(point.nextTryAt).not.toBeNull();
    expect(calls).toHaveLength(1);
  });
});
