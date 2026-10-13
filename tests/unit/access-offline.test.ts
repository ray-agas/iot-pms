import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes } from "node:crypto";

import { eq } from "drizzle-orm";

import { inwardHours } from "@/lib/algopin-rules";
import { ProviderError } from "@/server/igloohome/errors";
import type { Db } from "@/server/storage/db";
import { algopinRequests, pins, providerJobs, webhookEvents } from "@/server/storage/schema";
import { vaultFingerprint } from "@/server/application/pin-vault";
import {
  addAccessPoint,
  changeWindow,
  getCredential,
  revealCredential,
  revokeCredential,
} from "@/server/access-platform/credentials";

import {
  BRIDGE,
  DOOR,
  KEYPAD,
  NOW,
  algoPinOf,
  events,
  fakeIgloohome,
  issue,
  later,
  lockAnswers,
  tick,
  accessCabin,
} from "../helpers/access-platform";

// Plan step 8a (docs/contracts/access-platform-v1.md §4.9): when the cabin is offline 30 minutes before the stay (or already inside
// it), the worker stops retrying the standard PIN and issues an offline PIN (an hourly algoPIN): whole hours inward,
// its own value, installed at once (the vendor computes it; nothing has to reach the lock).

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

const HOUR = 3_600_000;
const iso = (s: string) => Date.parse(s);

describe("inwardHours", () => {
  test("the start rounds up and the end rounds down, in the cabin's time (contract example)", () => {
    expect(inwardHours(iso("2026-10-02T15:20:00+10:00"), iso("2026-10-03T11:40:00+10:00"), "Australia/Sydney")).toEqual(
      {
        startMs: iso("2026-10-02T16:00:00+10:00"),
        endMs: iso("2026-10-03T11:00:00+10:00"),
      },
    );
    expect(inwardHours(iso("2026-10-02T15:00:00+10:00"), iso("2026-10-02T17:00:00+10:00"), "Australia/Sydney")).toEqual(
      {
        startMs: iso("2026-10-02T15:00:00+10:00"),
        endMs: iso("2026-10-02T17:00:00+10:00"),
      },
    );
  });

  test("whole hours are local: a half-hour zone (Adelaide, +09:30) rounds to its own hours", () => {
    expect(
      inwardHours(iso("2026-10-01T15:20:00+09:30"), iso("2026-10-01T18:10:00+09:30"), "Australia/Adelaide"),
    ).toEqual({
      startMs: iso("2026-10-01T16:00:00+09:30"),
      endMs: iso("2026-10-01T18:00:00+09:30"),
    });
  });

  test("no whole hour inside is null; more than 672 hours is capped at 672 (the first part)", () => {
    expect(
      inwardHours(iso("2026-10-02T15:10:00+10:00"), iso("2026-10-02T15:50:00+10:00"), "Australia/Sydney"),
    ).toBeNull();
    expect(
      inwardHours(iso("2026-10-02T15:10:00+10:00"), iso("2026-10-02T16:50:00+10:00"), "Australia/Sydney"),
    ).toBeNull(); // 16:00–16:00
    const long = inwardHours(iso("2026-10-02T15:00:00+10:00"), iso("2026-11-15T11:00:00+11:00"), "Australia/Sydney")!;
    expect((long.endMs - long.startMs) / HOUR).toBe(672);
  });
});

/** The cabin's link is down: igloohome refuses every job for its Bridge with 406. */
const offline = () => async () => {
  throw new ProviderError("bridge_offline", "Unable to contact bridge as it appears to be offline", { status: 406 });
};
const doorView = async (db: Db, id: string) =>
  (await getCredential(db, id)).body as { status: string; accessPoints: Record<string, unknown>[] };
const T_MINUS_31 = later(1770 - 60); // 14:29:30
const T_MINUS_30 = later(1770); // 14:30:00, 30 minutes before the 15:00 start

describe("the offline fallback (§4.9)", () => {
  test("offline at T-30: an hourly algoPIN, whole hours inward, installed at once with method offline", async () => {
    const db = await accessCabin();
    const { calls, algoCalls, api } = fakeIgloohome(offline());
    const id = await issue(db);
    await tick(db, api); // standard PIN: refused, the cabin is offline
    await tick(db, api, T_MINUS_31);
    expect(algoCalls).toEqual([]); // not yet: keep trying the standard PIN
    await tick(db, api, T_MINUS_30);

    expect(algoCalls).toEqual([
      [
        DOOR,
        "hourly",
        {
          accessName: "K7M3PQ",
          variance: 1,
          startDate: "2026-10-02T15:00:00+10:00",
          endDate: "2026-10-04T12:00:00+11:00",
        },
      ],
    ]);
    const pin = algoPinOf(DOOR, "2026-10-02T15:00:00+10:00", 1);
    expect((await doorView(db, id)).accessPoints).toEqual([
      {
        accessPoint: "door",
        status: "installed",
        method: "offline",
        effectiveFrom: "2026-10-02T05:00:00.000Z",
        effectiveUntil: "2026-10-04T01:00:00.000Z",
        since: T_MINUS_30.toISOString(),
      },
    ]);
    const installed = (await events(db)).filter((e) => e.type === "credential.installed");
    expect(installed.map((e) => e.data)).toEqual([
      {
        accessPoint: "door",
        method: "offline",
        effectiveFrom: "2026-10-02T05:00:00.000Z",
        effectiveUntil: "2026-10-04T01:00:00.000Z",
      },
    ]);
    expect(await revealCredential(db, id, "client:pms")).toMatchObject({
      status: 200,
      body: { values: [{ accessPoint: "door", pin, method: "offline" }] },
    });

    // The standard value never reached the lock: released. The algoPIN shows on the staff Access page too.
    const vault = await db.select().from(pins).orderBy(pins.id);
    expect(vault.map((p) => [p.kind, p.revokedAt === null])).toEqual([
      ["custom", false],
      ["algopin", true],
    ]);
    const [code] = await db.select().from(algopinRequests);
    expect(code).toMatchObject({
      deviceId: DOOR,
      pinType: "hourly",
      state: "issued",
      actor: "access:worker",
      pinFingerprint: vaultFingerprint(pin),
    });

    const sent = calls.length;
    await tick(db, api, later(1800));
    expect([calls.length, algoCalls.length]).toEqual([sent, 1]); // never both methods, never twice
  });

  test("not while the cabin is online, and not while a standard write is in flight", async () => {
    const db = await accessCabin();
    const { algoCalls, api } = fakeIgloohome();
    await issue(db);
    await tick(db, api); // the job goes out and waits for the lock's answer
    await db.insert(providerJobs).values({
      createdAt: later(10),
      actor: "root",
      kind: "lock_status",
      jobType: 10,
      deviceId: DOOR,
      bridgeId: BRIDGE,
      state: "rejected",
      errorCode: "bridge_offline",
    });
    await tick(db, api, T_MINUS_30); // offline now, but a write is in flight: it may have reached the lock
    expect(algoCalls).toEqual([]);

    const db2 = await accessCabin();
    const online = fakeIgloohome(async () => {
      throw new ProviderError("rate_limited", "busy", { status: 429 });
    });
    await issue(db2);
    await db2
      .insert(webhookEvents)
      .values({ receivedAt: NOW, dedupeKey: "logs", eventType: 5, bridgeId: BRIDGE, verification: "no_key", body: {} }); // online
    await tick(db2, online.api);
    await tick(db2, online.api, T_MINUS_30);
    expect(online.algoCalls).toEqual([]);
  });

  test("an offline PIN igloohome refuses is retried with backoff (30 s, 60 s …), not every second", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome(offline());
    let refusals = 0;
    api.createAlgoPin = async () => {
      refusals++;
      throw new ProviderError("rate_limited", "busy", { status: 429 });
    };
    await issue(db);
    await tick(db, api);
    for (let s = 0; s < 120; s++) await tick(db, api, later(1770 + s)); // every second for two minutes from T-30
    expect(refusals).toBe(3); // at 0 s, 30 s and 90 s
    expect((await db.select().from(algopinRequests)).map((r) => r.state)).toEqual(["rejected", "rejected", "rejected"]);
  });

  test("a revoke that arrives while igloohome computes the offline PIN wins: the access point is not brought back", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome(offline());
    const id = await issue(db);
    const create = api.createAlgoPin;
    api.createAlgoPin = async (...args: Parameters<typeof create>) => {
      await revokeCredential(
        db,
        { id, body: { reason: "cancel", when: "now" }, actor: "client:pms/staff:x" },
        { now: T_MINUS_30 },
      );
      return create(...args);
    };
    await tick(db, api);
    await tick(db, api, T_MINUS_30);
    expect((await doorView(db, id)).status).toBe("revoked");
    expect((await events(db)).map((e) => e.type).filter((t) => t.startsWith("credential."))).toEqual([
      "credential.revoked",
    ]); // no credential.installed after it
  });

  test("no whole hour in the window: keep trying until it begins, then credential.failed (OFFLINE_WINDOW_TOO_SHORT)", async () => {
    const db = await accessCabin();
    const { algoCalls, api } = fakeIgloohome(offline());
    const id = await issue(db, { validFrom: "2026-10-02T15:10:00+10:00", validUntil: "2026-10-02T15:50:00+10:00" });
    await tick(db, api);
    await tick(db, api, later(2370)); // 14:40 = T-30: no whole hour, keep going
    expect((await doorView(db, id)).status).toBe("pending");
    await tick(db, api, later(4170)); // 15:10: the window began
    expect(algoCalls).toEqual([]);
    expect((await doorView(db, id)).status).toBe("failed");
    const failed = (await events(db)).filter((e) => e.type === "credential.failed");
    expect(failed.map((e) => e.data)).toEqual([{ accessPoint: "door", reason: "OFFLINE_WINDOW_TOO_SHORT" }]);
  });

  test("an algoPIN once deleted from this lock is dead there (K8): the next variance is used", async () => {
    const db = await accessCabin();
    const { algoCalls, api } = fakeIgloohome(offline());
    const dead = algoPinOf(DOOR, "2026-10-02T15:00:00+10:00", 1);
    const [del] = await db
      .insert(providerJobs)
      .values({
        createdAt: new Date("2026-09-20T00:00:00Z"),
        actor: "root",
        kind: "pin_delete",
        jobType: 5,
        deviceId: DOOR,
        bridgeId: BRIDGE,
        state: "completed",
        providerJobId: "old-delete",
        pinFingerprint: vaultFingerprint(dead),
      })
      .returning();
    await db.insert(webhookEvents).values({
      receivedAt: del.createdAt,
      dedupeKey: "old-delete",
      eventType: 3,
      verification: "no_key",
      body: { event: { data: { jobId: "old-delete", jobStatus: 0 } } },
    });
    const id = await issue(db);
    await tick(db, api);
    await tick(db, api, T_MINUS_30);
    expect(algoCalls.map((c) => c[2].variance)).toEqual([1, 2]);
    expect(await revealCredential(db, id, "client:pms")).toMatchObject({
      body: { values: [{ pin: algoPinOf(DOOR, "2026-10-02T15:00:00+10:00", 2) }] },
    });
  });

  test("the bed of an offline door gets its own offline PIN, from now, even if the cabin is back online", async () => {
    const db = await accessCabin();
    const { algoCalls, api } = fakeIgloohome(offline());
    const id = await issue(db);
    await tick(db, api);
    await tick(db, api, T_MINUS_30); // the door: offline PIN
    await db.insert(webhookEvents).values({
      receivedAt: later(4000),
      dedupeKey: "back",
      eventType: 5,
      bridgeId: BRIDGE,
      verification: "no_key",
      body: {},
    }); // online again
    const at = new Date("2026-10-02T06:10:00Z"); // 16:10, inside the stay
    await addAccessPoint(db, { id, accessPoint: "bed", actor: "client:pms" }, { now: at });
    await tick(db, api, at);
    expect(algoCalls[1]).toEqual([
      KEYPAD,
      "hourly",
      {
        accessName: "K7M3PQ",
        variance: 1,
        startDate: "2026-10-02T16:00:00+10:00",
        endDate: "2026-10-04T12:00:00+11:00",
      },
    ]);
    const values = (
      (await revealCredential(db, id, "client:pms")).body as {
        values: { accessPoint: string; pin: string; method: string }[];
      }
    ).values;
    expect(values.map((v) => [v.accessPoint, v.method])).toEqual([
      ["door", "offline"],
      ["bed", "offline"],
    ]);
    expect(values[1].pin).not.toBe(values[0].pin);
  });

  test("with algoPINs switched off (IGLOOHOME_ENABLE_ALGOPIN) nothing is issued; the standard PIN keeps being tried", async () => {
    const db = await accessCabin();
    const { algoCalls, api } = fakeIgloohome(offline());
    const id = await issue(db);
    await tick(db, api, NOW, true, false);
    await tick(db, api, T_MINUS_30, true, false);
    expect(algoCalls).toEqual([]);
    expect((await doorView(db, id)).status).toBe("pending");
    expect(await db.select().from(pins).where(eq(pins.kind, "algopin"))).toEqual([]);
  });
});

// Plan step 8b (§4.5, §4.9): an offline PIN's window can't change. An extend (or a stay longer than 672 h) gets a
// new offline PIN that starts when the current one ends, issued 30 minutes before that: credential.value_changed.
describe("the offline PIN's next part", () => {
  async function offlineDoor(over: Record<string, unknown> = {}) {
    const db = await accessCabin();
    const fake = fakeIgloohome(offline());
    const id = await issue(db, over);
    await tick(db, fake.api);
    await tick(db, fake.api, T_MINUS_30);
    return { db, id, ...fake };
  }
  const extendTo = (db: Db, id: string, validUntil: string, now = new Date("2026-10-02T06:00:00Z")) =>
    changeWindow(db, { id, body: { validUntil }, actor: "client:pms" }, { now });

  test("an extend: the current PIN keeps working; 30 minutes before it ends, a new one from its end (value_changed, then window_changed)", async () => {
    const { db, id, algoCalls, api } = await offlineDoor();
    expect((await extendTo(db, id, "2026-10-05T12:15:00+11:00")).status).toBe(202);
    await tick(db, api, new Date("2026-10-04T00:29:00Z")); // 11:29, 31 minutes before the 12:00 end
    expect(algoCalls).toHaveLength(1);
    await tick(db, api, new Date("2026-10-04T00:30:00Z"));
    expect(algoCalls[1]).toEqual([
      DOOR,
      "hourly",
      {
        accessName: "K7M3PQ",
        variance: 1,
        startDate: "2026-10-04T12:00:00+11:00",
        endDate: "2026-10-05T12:00:00+11:00",
      },
    ]);

    const after = (await events(db))
      .filter((e) => e.type !== "cabin.connectivity_changed")
      .map((e) => [e.type, e.data]);
    expect(after.slice(1)).toEqual([
      [
        "credential.value_changed",
        {
          accessPoint: "door",
          method: "offline",
          effectiveFrom: "2026-10-04T01:00:00.000Z",
          effectiveUntil: "2026-10-05T01:00:00.000Z",
        },
      ], // the new value works from the old end
      ["credential.window_changed", { validFrom: "2026-10-02T05:00:00.000Z", validUntil: "2026-10-05T01:15:00.000Z" }],
    ]);
    expect((await doorView(db, id)).accessPoints[0]).toMatchObject({
      status: "installed",
      method: "offline",
      effectiveFrom: "2026-10-02T05:00:00.000Z",
      effectiveUntil: "2026-10-05T01:00:00.000Z",
    });
    expect(await revealCredential(db, id, "client:pms")).toMatchObject({
      body: { values: [{ pin: algoPinOf(DOOR, "2026-10-04T12:00:00+11:00", 1) }] },
    });
    await tick(db, api, new Date("2026-10-04T01:00:00Z"));
    expect(algoCalls).toHaveLength(2);
  });

  test("an offline PIN's end can't be moved earlier than it already covers", async () => {
    const { db, id } = await offlineDoor();
    const reply = await extendTo(db, id, "2026-10-03T11:00:00+10:00");
    expect([reply.status, (reply.body as { error: { code: string } }).error.code]).toEqual([422, "WINDOW_INVALID"]);
  });

  test("a stay longer than 672 hours is covered in parts, each issued 30 minutes before the previous one ends", async () => {
    const { db, algoCalls, api } = await offlineDoor({ validUntil: "2026-11-15T11:00:00+11:00" });
    expect(algoCalls[0][2]).toMatchObject({
      startDate: "2026-10-02T15:00:00+10:00",
      endDate: "2026-10-30T16:00:00+11:00",
    }); // 672 h
    await tick(db, api, new Date("2026-10-30T04:30:00Z"));
    expect(algoCalls[1][2]).toMatchObject({
      startDate: "2026-10-30T16:00:00+11:00",
      endDate: "2026-11-15T11:00:00+11:00",
    });
    expect((await events(db)).some((e) => e.type === "credential.window_changed")).toBe(false); // nothing was asked to change
  });

  test("revoke now deletes the offline PIN through the Bridge (job 5) once it is back", async () => {
    const db = await accessCabin();
    let down = true;
    const fake = fakeIgloohome(async (n) => {
      if (down) throw new ProviderError("bridge_offline", "offline", { status: 406 });
      return { jobId: `job-${n}` };
    });
    const id = await issue(db);
    await tick(db, fake.api);
    await tick(db, fake.api, T_MINUS_30);
    down = false;
    await revokeCredential(
      db,
      { id, body: { reason: "lost_pin", when: "now" }, actor: "client:pms" },
      { now: later(4000) },
    );
    await tick(db, fake.api, later(4000));
    const last = fake.calls.at(-1)!;
    expect([last[0], last[2]]).toEqual([
      DOOR,
      { jobType: 5, jobData: { pin: algoPinOf(DOOR, "2026-10-02T15:00:00+10:00", 1) } },
    ]);
  });
});

// Step 11, the backup ladder (contract §4.3, §4.9, §7.2): the standard PIN first, then the offline PIN on ANY lasting failure of the
// standard PIN (no gateway, link never reported, retries used up, lock storage full, outcome never confirmed), and only when no offline PIN
// is possible does credential.failed follow. Evidence label: INF (the fakes; no bench run yet).
describe("the backup ladder: the offline PIN for any lasting failure of the standard PIN", () => {
  const refused = () => async () => {
    throw new ProviderError("rate_limited", "Too many requests", { status: 429 });
  };
  const failedEvents = async (db: Db) => (await events(db)).filter((e) => e.type === "credential.failed");
  const door = async (db: Db, id: string) => (await doorView(db, id)).accessPoints[0];

  test("a cabin with no gateway: nothing can be sent, so the offline PIN comes 30 minutes before the stay", async () => {
    const db = await accessCabin();
    const { calls, algoCalls, api } = fakeIgloohome();
    const id = await issue(db, { cabinCode: "SYD01-C02" }); // cabin 2 has a door lock and no Bridge
    await tick(db, api);
    await tick(db, api, T_MINUS_31);
    expect(algoCalls).toEqual([]);
    await tick(db, api, T_MINUS_30);
    expect(calls).toEqual([]);
    expect(algoCalls.map((c) => c[0])).toEqual(["IGB401door02"]);
    expect(await door(db, id)).toMatchObject({ status: "installed", method: "offline" });
  });

  test("a link that was never reported: the standard PIN is tried until the stay starts, then the offline PIN", async () => {
    const db = await accessCabin();
    const { algoCalls, api } = fakeIgloohome(refused());
    const id = await issue(db);
    await tick(db, api);
    await tick(db, api, T_MINUS_31);
    await tick(db, api, T_MINUS_30);
    expect(algoCalls).toEqual([]); // not offline, only unknown: not yet
    await tick(db, api, later(3570)); // 15:00:00, the stay starts
    expect(algoCalls).toHaveLength(1);
    expect(await door(db, id)).toMatchObject({ status: "installed", method: "offline" });
  });

  test("a check-in after the stay began: the standard PIN goes first, the offline PIN never takes its place at once", async () => {
    const db = await accessCabin();
    const { calls, algoCalls, api } = fakeIgloohome();
    await issue(db, { validFrom: "2026-10-02T14:00:00+10:00", validUntil: "2026-10-02T17:30:00+10:00" }); // began 30 s ago
    await tick(db, api);
    expect(calls).toHaveLength(1);
    expect(algoCalls).toEqual([]);
  });

  test("the standard PIN's retries used up: handed over, not failed; the offline PIN follows at T-30", async () => {
    const db = await accessCabin();
    const { calls, algoCalls, api } = fakeIgloohome(refused());
    const id = await issue(db);
    for (let s = 0; s <= 1200; s += 30) await tick(db, api, later(s)); // 14:20:30, before T-30
    expect(calls).toHaveLength(6); // MAX_FAILURES tries, then nothing more is sent
    expect(await failedEvents(db)).toEqual([]);
    expect((await doorView(db, id)).status).toBe("pending");
    expect(algoCalls).toEqual([]);
    await tick(db, api, T_MINUS_30);
    expect(algoCalls).toHaveLength(1);
    expect(await door(db, id)).toMatchObject({ status: "installed", method: "offline" });
  });

  test("lock storage full (12): handed over, not failed; the offline PIN follows at T-30", async () => {
    const db = await accessCabin();
    const { algoCalls, api } = fakeIgloohome();
    const id = await issue(db);
    await tick(db, api);
    await lockAnswers(db, "job-1", 12);
    await tick(db, api, later(10));
    expect(await failedEvents(db)).toEqual([]);
    expect((await doorView(db, id)).status).toBe("pending");
    await tick(db, api, T_MINUS_30);
    expect(algoCalls).toHaveLength(1);
    expect(await door(db, id)).toMatchObject({ status: "installed", method: "offline" });
  });

  test("an outcome never confirmed (UNCONFIRMED): the offline PIN, and the standard value, which may be on the lock, is not released", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome();
    const id = await issue(db);
    for (let s = 0; s <= 7200; s += 30) await tick(db, api, later(s));
    expect(await failedEvents(db)).toEqual([]);
    expect(await door(db, id)).toMatchObject({ status: "installed", method: "offline" });
    const vault = await db.select().from(pins).orderBy(pins.id);
    expect(vault.map((p) => [p.kind, p.revokedAt === null])).toEqual([
      ["custom", true], // it ends with its window
      ["algopin", true],
    ]);
  }, 20_000);

  test("handed over, and the window holds no whole hour: OFFLINE_WINDOW_TOO_SHORT, not the standard PIN's reason", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome(refused());
    const id = await issue(db, { validFrom: "2026-10-02T15:10:00+10:00", validUntil: "2026-10-02T15:50:00+10:00" });
    for (let s = 0; s <= 1200; s += 30) await tick(db, api, later(s)); // the standard PIN's retries are used up
    expect((await doorView(db, id)).status).toBe("pending");
    await tick(db, api, later(4170)); // 15:10: the window began
    expect((await failedEvents(db)).map((e) => e.data)).toEqual([
      { accessPoint: "door", reason: "OFFLINE_WINDOW_TOO_SHORT" },
    ]);
  });

  test("the offline PIN is refused too: still tried after the stay began, and failed only after 6 refusals in a row", async () => {
    const db = await accessCabin();
    const { algoCalls, api } = fakeIgloohome(offline());
    api.createAlgoPin = async (...args: Parameters<typeof api.createAlgoPin>) => {
      algoCalls.push(args as never);
      throw new ProviderError("rate_limited", "busy", { status: 429 });
    };
    const id = await issue(db, { validFrom: "2026-10-02T14:10:00+10:00", validUntil: "2026-10-02T17:30:00+10:00" });
    for (let s = 0; s <= 810; s += 30) await tick(db, api, later(s)); // the stay began at 570 s; 5 refusals so far (at 90, 120, 180, 300, 540 s)
    expect(algoCalls).toHaveLength(5);
    expect((await doorView(db, id)).status).toBe("pending");
    await tick(db, api, later(840)); // the 6th
    expect(algoCalls).toHaveLength(6);
    expect((await failedEvents(db)).map((e) => e.data)).toEqual([{ accessPoint: "door", reason: "LOCK_UNREACHABLE" }]);
  });

  test("an unanswered write, then the Bridge drops: from the stay's start the offline PIN, and the standard value stays reserved", async () => {
    const db = await accessCabin();
    const { calls, algoCalls, api } = fakeIgloohome(async (n) => {
      if (n === 1) return { jobId: "job-1" }; // sent, never answered: its outcome is checked by sending it again
      throw new ProviderError("bridge_offline", "Bridge offline", { status: 406 }); // every check is refused, uncounted
    });
    const id = await issue(db);
    for (let s = 0; s < 3570; s += 60) await tick(db, api, later(s));
    expect(algoCalls).toEqual([]); // still being checked before the stay: it may be on the lock
    for (let s = 3570; s <= 3570 + 600; s += 60) await tick(db, api, later(s));
    expect(algoCalls).toHaveLength(1);
    expect(await door(db, id)).toMatchObject({ status: "installed", method: "offline" });
    expect(await failedEvents(db)).toEqual([]);
    const sent = calls.length;
    await tick(db, api, later(4500));
    expect(calls).toHaveLength(sent); // the check stops
    const vault = await db.select().from(pins).orderBy(pins.id);
    expect(vault.map((p) => [p.kind, p.revokedAt === null])).toEqual([
      ["custom", true], // may be on the lock: it ends with its window
      ["algopin", true],
    ]);
  });

  test("a revoke now on a handed-over access point ends at once: the standard PIN is not on the lock, and the cabin is free again", async () => {
    const db = await accessCabin();
    const { algoCalls, api } = fakeIgloohome();
    const id = await issue(db);
    await tick(db, api);
    await lockAnswers(db, "job-1", 12); // storage full: handed over
    await tick(db, api, later(10));
    await revokeCredential(
      db,
      { id, body: { reason: "cancel", when: "now" }, actor: "client:pms" },
      { now: later(20) },
    );
    expect((await doorView(db, id)).status).toBe("revoked");
    const last = (await events(db)).at(-1)!;
    expect([last.type, last.data]).toEqual(["credential.revoked", { reason: "cancel", how: "removed" }]);
    await tick(db, api, T_MINUS_30);
    expect(algoCalls).toEqual([]); // no offline PIN for a revoked stay
    await issue(db, {}, later(30)); // the same cabin and window: 202, not CABIN_HAS_ACTIVE_CREDENTIAL
  });
});
