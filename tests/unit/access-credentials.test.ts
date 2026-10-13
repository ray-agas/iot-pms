import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes, randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import { adoptDevice, createCabin, listCabins, updateCabin } from "@/server/application/device-registry";
import { getPinKey } from "@/server/config";
import { decryptPin } from "@/server/crypto/pin-cipher";
import type { Db } from "@/server/storage/db";
import { pins, accessPoints, accessEvents, cabins as cabinTable } from "@/server/storage/schema";
import { getCredential, issueCredential } from "@/server/access-platform/credentials";
import { appendAccessEvents, readAccessFeed } from "@/server/access-platform/journal";

import { openTestDb } from "../helpers/db";

// Access Platform v1 step 3 (docs/contracts/access-platform-v1.md §3, §4.3, §4.8, §5): credentials are accepted and stored, with the PIN in the
// vault; no lock work yet (that is the worker, step 5). The journal feed is ordered and append-only.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40); // the vault fingerprint key derives from it
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

const NOW = new Date("2026-10-02T04:00:30Z"); // 14:00:30 in Sydney
const DOOR = "IGB401door01";
const KEYPAD = "EK2X01keypad";
const DOOR2 = "IGB401door02";

async function cabins() {
  const db = await openTestDb();
  await createCabin({ name: "Cabin-01" }, "root", db);
  await createCabin({ name: "Cabin-02" }, "root", db);
  const [c1, c2] = await listCabins(db);
  await updateCabin(c1.id, { cabinCode: "SYD01-C01", timeZone: "Australia/Sydney" }, "root", db);
  await updateCabin(c2.id, { cabinCode: "SYD01-C02", timeZone: "Australia/Sydney" }, "root", db);
  await adoptDevice({ deviceId: DOOR, kind: "lock", cabinId: c1.id, role: "door_lock" }, "root", db);
  await adoptDevice({ deviceId: KEYPAD, kind: "keypad", cabinId: c1.id, role: "keypad" }, "root", db);
  await adoptDevice({ deviceId: "SW1X01switch", kind: "switch", cabinId: c1.id, role: "switch" }, "root", db);
  await adoptDevice({ deviceId: DOOR2, kind: "lock", cabinId: c2.id, role: "door_lock" }, "root", db);
  return db;
}

const stay = (over: Record<string, unknown> = {}) => ({
  cabinCode: "SYD01-C01",
  holderRef: "res_01J8Z",
  label: "K7M3PQ",
  validFrom: "2026-10-02T15:00:00+10:00",
  validUntil: "2026-10-04T11:15:00+10:00",
  accessPoints: ["door"],
  ...over,
});

const issue = (db: Db, body: unknown, id: string = randomUUID(), now = NOW, randomPin?: () => string) =>
  issueCredential(db, { id, body, actor: "client:pms/scheduler", client: "pms" }, { now, randomPin });

const errorCode = (reply: { body: unknown }) => (reply.body as { error?: { code: string } }).error?.code;

async function vaultValues(db: Db) {
  const key = getPinKey()!;
  return (await db.select().from(pins).orderBy(pins.id)).map((p) => ({
    deviceId: p.deviceId,
    pin: decryptPin(p.ciphertext, p.deviceId, key),
  }));
}

describe("PUT /credentials/{id} (§4.3)", () => {
  test("accepted as pending on the door; the PIN is 4 digits, hard to guess, and only in the vault", async () => {
    const db = await cabins();
    const id = randomUUID();
    const reply = await issue(db, stay(), id);
    expect(reply.status).toBe(202);
    expect(reply.body).toEqual({
      credentialId: id,
      cabinCode: "SYD01-C01",
      holderRef: "res_01J8Z",
      validFrom: "2026-10-02T05:00:00.000Z",
      validUntil: "2026-10-04T01:15:00.000Z",
      status: "pending",
      accessPoints: [{ accessPoint: "door", status: "pending", method: "standard", since: NOW.toISOString() }],
      revokeAt: null,
      lastUsedAt: null,
    });
    const [vault] = await vaultValues(db);
    expect(vault.deviceId).toBe(DOOR);
    expect(vault.pin).toMatch(/^\d{4}$/); // the standard PIN is 4 digits (CEO decision, 2026-10-13)
    expect(vault.pin).not.toMatch(/^(\d)\1+$/);
    expect(JSON.stringify(reply.body)).not.toContain(vault.pin);
  });

  test("the same request again changes nothing (200); a different body with the same id is a conflict", async () => {
    const db = await cabins();
    const id = randomUUID();
    await issue(db, stay(), id);
    const again = await issue(db, stay({ validFrom: "2026-10-02T05:00:00Z" }), id); // same instant, other offset
    expect(again.status).toBe(200);
    expect((again.body as { status: string }).status).toBe("pending");
    expect(await vaultValues(db)).toHaveLength(1);
    const other = await issue(db, stay({ label: "OTHER1" }), id);
    expect(other.status).toBe(409);
    expect(errorCode(other)).toBe("CREDENTIAL_CONFLICT");
  });

  test("the same request after its window has ended is still answered as the same (200), not refused (§1.2)", async () => {
    const db = await cabins();
    const id = randomUUID();
    await issue(db, stay(), id);
    const late = await issue(db, stay(), id, new Date("2026-10-05T00:00:00Z")); // after validUntil
    expect(late.status).toBe(200);
  });

  test("one credential per cabin per time: an overlap is refused, back-to-back and another cabin are fine", async () => {
    const db = await cabins();
    await issue(db, stay());
    const overlap = await issue(
      db,
      stay({ validFrom: "2026-10-04T10:00:00+10:00", validUntil: "2026-10-05T11:00:00+10:00" }),
    );
    expect(overlap.status).toBe(409);
    expect(errorCode(overlap)).toBe("CABIN_HAS_ACTIVE_CREDENTIAL");
    expect(
      (await issue(db, stay({ validFrom: "2026-10-04T11:15:00+10:00", validUntil: "2026-10-05T11:00:00+10:00" })))
        .status,
    ).toBe(202);
    expect((await issue(db, stay({ cabinCode: "SYD01-C02" }))).status).toBe(202);
  });

  test("window rules: whole minutes, end after start, at least 5 minutes from the effective start, end not past", async () => {
    const db = await cabins();
    const invalid = async (over: Record<string, unknown>) => errorCode(await issue(db, stay(over)));
    expect(await invalid({ validFrom: "2026-10-02T15:00:30+10:00" })).toBe("WINDOW_INVALID");
    expect(await invalid({ validUntil: "2026-10-02T15:00:00+10:00" })).toBe("WINDOW_INVALID");
    expect(await invalid({ validUntil: "2026-10-02T15:04:00+10:00" })).toBe("WINDOW_INVALID");
    expect(await invalid({ validFrom: "2026-10-01T15:00:00+10:00", validUntil: "2026-10-02T12:00:00+10:00" })).toBe(
      "WINDOW_INVALID",
    ); // ended
    // A past start means "from now" (the current minute, 14:00): 14:04 is too short, 14:05 is enough.
    expect(await invalid({ validFrom: "2026-10-02T09:00:00+10:00", validUntil: "2026-10-02T14:04:00+10:00" })).toBe(
      "WINDOW_INVALID",
    );
    expect(
      (await issue(db, stay({ validFrom: "2026-10-02T09:00:00+10:00", validUntil: "2026-10-02T14:05:00+10:00" })))
        .status,
    ).toBe(202);
  });

  test("malformed requests are 400 VALIDATION; unknown cabin 404; a bed the cabin lacks 422", async () => {
    const db = await cabins();
    const code = async (body: unknown, id?: string) => {
      const reply = await issue(db, body, id);
      return [reply.status, errorCode(reply)];
    };
    expect(await code(stay(), "not-a-uuid")).toEqual([400, "VALIDATION"]);
    expect(await code(null)).toEqual([400, "VALIDATION"]);
    expect(await code(stay({ holderRef: "" }))).toEqual([400, "VALIDATION"]);
    expect(await code(stay({ label: "A guest name that is far too long for a lock" }))).toEqual([400, "VALIDATION"]);
    expect(await code(stay({ validFrom: "2 October" }))).toEqual([400, "VALIDATION"]);
    expect(await code(stay({ validFrom: "2026-10-02T15:00:00" }))).toEqual([400, "VALIDATION"]); // no offset
    expect(await code(stay({ accessPoints: ["bed"] }))).toEqual([400, "VALIDATION"]); // the door comes first
    expect(await code(stay({ accessPoints: ["door", "window"] }))).toEqual([400, "VALIDATION"]);
    expect(await code(stay({ cabinCode: "SYD01-C99" }))).toEqual([404, "CABIN_NOT_FOUND"]);
    expect(await code(stay({ cabinCode: "SYD01-C02", accessPoints: ["door", "bed"] }))).toEqual([
      422,
      "ACCESS_POINT_MISSING",
    ]);
  });

  test("a cabin taken off sale gets no new credential: 404 CABIN_NOT_FOUND (§4.1a)", async () => {
    const db = await cabins();
    await db.update(cabinTable).set({ onSale: false }).where(eq(cabinTable.cabinCode, "SYD01-C01"));
    const reply = await issue(db, stay());
    expect([reply.status, errorCode(reply)]).toEqual([404, "CABIN_NOT_FOUND"]);
  });

  test("door and bed at once get the same value, one vault row per device", async () => {
    const db = await cabins();
    const reply = await issue(db, stay({ accessPoints: ["door", "bed"] }));
    expect(reply.status).toBe(202);
    expect((reply.body as { accessPoints: { accessPoint: string }[] }).accessPoints.map((a) => a.accessPoint)).toEqual([
      "door",
      "bed",
    ]);
    const [door, bed] = await vaultValues(db);
    expect([door.deviceId, bed.deviceId]).toEqual([DOOR, KEYPAD]);
    expect(bed.pin).toBe(door.pin);
  });

  test("a value already held on a device of the cabin, or an easy one, is never chosen", async () => {
    const db = await cabins();
    const first = ["482913"];
    await issue(db, stay({ validUntil: "2026-10-02T16:00:00+10:00" }), randomUUID(), NOW, () => first.shift()!);
    const next = ["482913", "111111", "123456", "739204"];
    await issue(
      db,
      stay({ validFrom: "2026-10-03T15:00:00+10:00", validUntil: "2026-10-04T11:00:00+10:00" }),
      randomUUID(),
      NOW,
      () => next.shift()!,
    );
    expect((await vaultValues(db)).map((v) => v.pin)).toEqual(["482913", "739204"]);
  });

  test("without the vault key nothing is accepted (503, retryable)", async () => {
    const db = await cabins();
    const saved = process.env.ACCESS_PLATFORM_PIN_KEY;
    delete process.env.ACCESS_PLATFORM_PIN_KEY;
    try {
      const reply = await issue(db, stay());
      expect(reply.status).toBe(503);
      expect(reply.body).toMatchObject({ error: { code: "UNAVAILABLE", retryable: true } });
    } finally {
      process.env.ACCESS_PLATFORM_PIN_KEY = saved;
    }
    expect(await db.select().from(accessPoints)).toEqual([]);
  });

  test("a cabin with a live credential keeps its cabin code", async () => {
    const db = await cabins();
    await issue(db, stay());
    const [c1] = await listCabins(db);
    expect(await updateCabin(c1.id, { cabinCode: "SYD01-C77" }, "root", db)).toEqual({
      ok: false,
      reason: "SYD01-C01 has live Access Platform credentials; its cabin code can't change",
    });
    expect(await updateCabin(c1.id, { cabinCode: null }, "root", db)).toMatchObject({ ok: false });
    expect(await updateCabin(c1.id, { timeZone: "Australia/Melbourne" }, "root", db)).toEqual({ ok: true }); // the name stays
  });
});

describe("GET /credentials/{id} (§4.8)", () => {
  test("reads the current state; an unknown id is 404", async () => {
    const db = await cabins();
    const id = randomUUID();
    await issue(db, stay(), id);
    expect(await getCredential(db, id)).toMatchObject({ status: 200, body: { credentialId: id, status: "pending" } });
    const missing = await getCredential(db, randomUUID());
    expect([missing.status, errorCode(missing)]).toEqual([404, "CREDENTIAL_NOT_FOUND"]);
    expect(errorCode(await getCredential(db, "nope"))).toBe("CREDENTIAL_NOT_FOUND");
  });
});

describe("GET /events (§5.1)", () => {
  const append = (db: Db, type: string) =>
    db.transaction((tx) =>
      appendAccessEvents(tx as unknown as Db, [{ type, cabinCode: "SYD01-C01", data: { accessPoint: "door" } }], NOW),
    );

  test("ordered by seq, after a position, with next; ids are unique", async () => {
    const db = await openTestDb();
    await append(db, "credential.installed");
    await append(db, "credential.used");
    await append(db, "credential.revoked");
    const all = await readAccessFeed(db, new URLSearchParams());
    expect(all.status).toBe(200);
    const body = all.body as { events: Record<string, unknown>[]; next: number };
    expect(body.events.map((e) => [e.seq, e.type])).toEqual([
      [1, "credential.installed"],
      [2, "credential.used"],
      [3, "credential.revoked"],
    ]);
    expect(body.events[0]).toEqual({
      seq: 1,
      id: expect.stringMatching(/^evt_[0-9a-f-]{36}$/),
      type: "credential.installed",
      occurredAt: NOW.toISOString(),
      credentialId: null,
      cabinCode: "SYD01-C01",
      data: { accessPoint: "door" },
    });
    expect(new Set(body.events.map((e) => e.id)).size).toBe(3);
    expect(body.next).toBe(3);

    const page = (await readAccessFeed(db, new URLSearchParams({ after: "1", limit: "1" }))).body as typeof body;
    expect([page.events.map((e) => e.seq), page.next]).toEqual([[2], 2]);
    const empty = (await readAccessFeed(db, new URLSearchParams({ after: "3" }))).body as typeof body;
    expect([empty.events, empty.next]).toEqual([[], 3]);
  });

  test("after and limit are checked", async () => {
    const db = await openTestDb();
    for (const q of ["after=-1", "after=x", "limit=0", "limit=501"])
      expect(errorCode(await readAccessFeed(db, new URLSearchParams(q)))).toBe("VALIDATION");
  });

  test("the journal is append-only", async () => {
    const db = await openTestDb();
    await append(db, "credential.installed");
    await expect(
      db.update(accessEvents).set({ type: "x" }).where(eq(accessEvents.seq, 1)).execute(),
    ).rejects.toBeDefined();
    await expect(db.delete(accessEvents).execute()).rejects.toBeDefined();
    await expect((async () => db.execute(sql`TRUNCATE access_events`))()).rejects.toBeDefined();
    expect(await db.select().from(accessEvents)).toHaveLength(1);
  });
});
