import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { adoptDevice, createSpace, listSpaces } from "@/server/application/device-registry";
import type { Db } from "@/server/storage/db";
import { pins, providerJobs, webhookEvents } from "@/server/storage/schema";
import { addAccessPoint, getCredential } from "@/server/x3/credentials";

import { BRIDGE, DOOR, KEYPAD, NOW, events, fakeIgloohome, installedDoor, later, lockAnswers, tick, x3Cabin } from "../helpers/x3";

// Plan step 7 (docs/contracts/x3-v1.md §5.2, §6): the worker reads stored webhooks (intake only stores, rule 12) and
// reports credential.used from lock logs, and cabin.connectivity_changed from the Bridge's signals.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.IOT_PMS_PIN_KEY = randomBytes(32).toString("base64");
});

const fingerprintOf = async (db: Db, deviceId: string) => (await db.select().from(pins).where(eq(pins.deviceId, deviceId)))[0].fingerprint;
const at = (seconds: number) => Math.floor(later(seconds).getTime() / 1000);

/** A lock-log upload (webhook type 5) as the intake stores it: PINs already replaced by fingerprints. */
function lockLogs(db: Db, deviceId: string, logs: Record<string, unknown>[], opts: { verification?: string; receivedAt?: Date } = {}) {
  return db.insert(webhookEvents).values({
    receivedAt: opts.receivedAt ?? later(200),
    dedupeKey: randomUUID(),
    eventType: 5,
    productId: deviceId,
    productType: 1,
    bridgeId: BRIDGE,
    verification: opts.verification ?? "no_key",
    body: { payload: { event: { id: randomUUID(), type: 5, data: { activityLogs: logs }, proxyId: BRIDGE }, product: { id: deviceId, type: 1 } } },
  });
}
const used = async (db: Db) => (await events(db)).filter((e) => e.type === "credential.used");
const links = async (db: Db) => (await events(db)).filter((e) => e.type === "cabin.connectivity_changed");

describe("credential.used (§5.2)", () => {
  test("a successful entry with the PIN on the same lock is reported once, with firstUse on the first one only", async () => {
    const db = await x3Cabin();
    const { api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    const fp = await fingerprintOf(db, DOOR);
    await lockLogs(db, DOOR, [{ keyId: 1, logType: 13, entryDate: at(100) }, { keyId: 0, logType: 19, entryDate: at(100), pinFingerprint: fp }]);
    await tick(db, api, later(210));
    await tick(db, api, later(220)); // read once
    await lockLogs(db, DOOR, [{ keyId: 0, logType: 19, entryDate: at(300), pinFingerprint: fp }], { verification: "valid" });
    await tick(db, api, later(310));

    expect((await used(db)).map((e) => [e.credentialId, e.data])).toEqual([
      [id, { accessPoint: "door", usedAt: later(100).toISOString(), firstUse: true, verified: false }],
      [id, { accessPoint: "door", usedAt: later(300).toISOString(), firstUse: false, verified: true }],
    ]);
    expect(((await getCredential(db, id)).body as { lastUsedAt: string }).lastUsedAt).toBe(later(300).toISOString());
  });

  test("refusals, other PINs, another lock and entries from before the credential don't count", async () => {
    const db = await x3Cabin();
    const { api } = fakeIgloohome();
    await installedDoor(db, api);
    const fp = await fingerprintOf(db, DOOR);
    await lockLogs(db, DOOR, [
      { logType: 16, entryDate: at(100), pinFingerprint: fp }, // refused entry
      { logType: 19, entryDate: at(100), pinFingerprint: "0000000000000000" }, // another PIN
      { logType: 19, entryDate: Math.floor(Date.parse("2026-09-01T00:00:00Z") / 1000), pinFingerprint: fp }, // before it existed
    ]);
    await lockLogs(db, KEYPAD, [{ logType: 19, entryDate: at(100), pinFingerprint: fp }]); // the bed was never added
    await tick(db, api, later(210));
    expect(await used(db)).toEqual([]);
  });

  test("the bed: an entry on the keypad is a use of the bed", async () => {
    const db = await x3Cabin();
    const { api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    await addAccessPoint(db, { id, accessPoint: "bed", actor: "client:au" }, { now: later(40) });
    await tick(db, api, later(40));
    await lockAnswers(db, "job-2", 0);
    await tick(db, api, later(60));
    await lockLogs(db, KEYPAD, [{ logType: 19, entryDate: at(120), pinFingerprint: await fingerprintOf(db, KEYPAD) }]);
    await tick(db, api, later(210));
    expect((await used(db)).map((e) => e.data)).toEqual([{ accessPoint: "bed", usedAt: later(120).toISOString(), firstUse: true, verified: false }]);
  });
});

describe("cabin.connectivity_changed (§6)", () => {
  test("changes of the Bridge's newest signal are reported; an unknown first sight is not", async () => {
    const db = await x3Cabin();
    const { api } = fakeIgloohome();
    await tick(db, api); // no signal yet: unknown, nothing reported
    await lockLogs(db, DOOR, [{ logType: 13, entryDate: at(5) }], { receivedAt: later(10) }); // lock logs = online
    await tick(db, api, later(20));
    await tick(db, api, later(30)); // unchanged: nothing more
    await db.insert(providerJobs).values({ createdAt: later(40), actor: "root", kind: "lock_status", jobType: 10, deviceId: DOOR, bridgeId: BRIDGE, state: "rejected", errorCode: "bridge_offline" });
    await tick(db, api, later(50));

    const reported = await links(db);
    expect(reported.map((e) => e.data)).toEqual([
      { state: "online", since: later(10).toISOString(), signal: "lock_activity" },
      { state: "offline", since: later(40).toISOString(), signal: "command_refused" },
    ]);
    expect(reported.every((e) => e.credentialId === null)).toBe(true);
  });

  test("an X3 cabin seen offline the first time is reported; cabins without an X3 name never are", async () => {
    const db = await x3Cabin();
    await createSpace({ name: "Lab", kind: "room" }, "root", db);
    const lab = (await listSpaces(db)).find((s) => s.name === "Lab")!;
    await adoptDevice({ deviceId: "EB1X01labbrg", kind: "bridge", spaceId: lab.id, role: "bridge" }, "root", db);
    for (const bridgeId of [BRIDGE, "EB1X01labbrg"])
      await db.insert(providerJobs).values({ createdAt: NOW, actor: "root", kind: "lock_status", jobType: 10, deviceId: DOOR, bridgeId, state: "rejected", errorCode: "bridge_offline" });
    const { api } = fakeIgloohome();
    await tick(db, api, later(5));
    const reported = await links(db);
    expect(reported.map((e) => [(e as unknown as { cabinRef: string }).cabinRef, e.data])).toEqual([["SYD01-C01", { state: "offline", since: NOW.toISOString(), signal: "command_refused" }]]);
  });
});
