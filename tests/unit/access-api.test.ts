import { describe, expect, test } from "bun:test";

import {
  adoptDevice,
  createCabin,
  listManaged,
  listCabins,
  updateManaged,
  updateCabin,
} from "@/server/application/device-registry";
import type { Db } from "@/server/storage/db";
import { providerJobs, webhookEvents, accessKeys } from "@/server/storage/schema";
import { listAudit } from "@/server/users";
import { getAccessCabin, listAccessCabins } from "@/server/access-platform/cabins";
import { accessHandle } from "@/server/access-platform/http";
import { authenticate, createKey, listKeys, revokeKey, type AccessScope } from "@/server/access-platform/keys";

import { openTestDb } from "../helpers/db";

// Access Platform v1 (docs/contracts/access-platform-v1.md) step 2: machine keys (§2), the error envelope (§7.1) and GET /cabins (§4.1–4.2).

const ALL = ["cabins:read", "credentials:write", "credentials:read", "credentials:reveal", "events:read"];

const call = (
  db: Db,
  headers: Record<string, string>,
  scope: AccessScope,
  fn = async () => ({ status: 200, body: { ok: true } }),
) => accessHandle(new Request("http://localhost/api/access/v1/cabins", { headers }), scope, fn, { db });
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

describe("Access Platform machine keys", () => {
  test("a key is shown once, stored only as a hash, and signs in with its scopes", async () => {
    const db = await openTestDb();
    const created = await createKey({ client: "pms", scopes: ALL }, "cli", db);
    if (!created.ok) throw new Error(created.reason);
    expect(created.key).toMatch(/^access_[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(await db.select().from(accessKeys))).not.toContain(created.key.slice(3));
    expect(await authenticate(db, `Bearer ${created.key}`)).toMatchObject({ client: "pms", scopes: ALL });
    expect(await authenticate(db, `Bearer ${created.key}x`)).toBeUndefined();
    expect(await authenticate(db, created.key)).toBeUndefined(); // no "Bearer "
    expect(await authenticate(db, null)).toBeUndefined();
  });

  test("scopes and client names are checked; at most two active keys per client (rotation)", async () => {
    const db = await openTestDb();
    expect(await createKey({ client: "pms", scopes: ["cabins:read", "doors:open"] }, "cli", db)).toEqual({
      ok: false,
      reason: "Unknown scope: doors:open",
    });
    expect(await createKey({ client: "pms", scopes: [] }, "cli", db)).toEqual({
      ok: false,
      reason: "At least one scope",
    });
    expect(await createKey({ client: "PMS app", scopes: ALL }, "cli", db)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Client name"),
    });
    const first = await createKey({ client: "pms", scopes: ALL }, "cli", db);
    expect(await createKey({ client: "pms", scopes: ALL }, "cli", db)).toMatchObject({ ok: true });
    expect(await createKey({ client: "pms", scopes: ALL }, "cli", db)).toEqual({
      ok: false,
      reason: "pms already has 2 active keys; revoke one first",
    });
    if (!first.ok) throw new Error(first.reason);
    expect(await revokeKey(first.id, "cli", db)).toEqual({ ok: true });
    expect(await revokeKey(first.id, "cli", db)).toEqual({ ok: false, reason: "No such active key" });
    expect(await authenticate(db, `Bearer ${first.key}`)).toBeUndefined();
    expect(await createKey({ client: "pms", scopes: ALL }, "cli", db)).toMatchObject({ ok: true });
    expect((await listKeys(db)).filter((k) => !k.revokedAt)).toHaveLength(2);
  });

  test("creating and revoking are audited without the key", async () => {
    const db = await openTestDb();
    const created = await createKey({ client: "pms", scopes: ["cabins:read"] }, "cli", db);
    if (!created.ok) throw new Error(created.reason);
    await revokeKey(created.id, "cli", db);
    const events = await listAudit(10, db);
    expect(events.map((e) => [e.action, e.target])).toEqual([
      ["api_key.revoked", "pms"],
      ["api_key.created", "pms"],
    ]);
    expect(JSON.stringify(events)).not.toContain(created.key.slice(3));
  });
});

describe("Access Platform request handling (§2, §7.1)", () => {
  test("missing or wrong keys get 401, a key without the scope gets 403, in the contract's envelope", async () => {
    const db = await openTestDb();
    const created = await createKey({ client: "pms", scopes: ["events:read"] }, "cli", db);
    if (!created.ok) throw new Error(created.reason);

    const none = await call(db, { "x-request-id": "req-1" }, "cabins:read");
    expect(none.status).toBe(401);
    expect(none.headers.get("x-request-id")).toBe("req-1");
    expect(await none.json()).toEqual({
      error: { code: "UNAUTHENTICATED", message: expect.any(String), retryable: false, requestId: "req-1" },
    });

    expect((await call(db, bearer("access_wrong"), "cabins:read")).status).toBe(401);

    const scope = await call(db, bearer(created.key), "cabins:read");
    expect(scope.status).toBe(403);
    expect(await scope.json()).toMatchObject({ error: { code: "SCOPE_MISSING", retryable: false } });
  });

  test("a good request passes the client and actor on, echoes or makes a request id, and never caches", async () => {
    const db = await openTestDb();
    const created = await createKey({ client: "pms", scopes: ["cabins:read"] }, "cli", db);
    if (!created.ok) throw new Error(created.reason);
    let seen: unknown;
    const res = await accessHandle(
      new Request("http://localhost/api/access/v1/cabins", {
        headers: { ...bearer(created.key), "x-actor": "scheduler" },
      }),
      "cabins:read",
      async (ctx) => {
        seen = { client: ctx.client, actor: ctx.actor };
        return { status: 200, body: { cabins: [] } };
      },
      { db },
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual({ client: "pms", actor: "client:pms/scheduler" });
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("an unexpected failure is a retryable 503 that says nothing about the cause", async () => {
    const db = await openTestDb();
    const created = await createKey({ client: "pms", scopes: ["cabins:read"] }, "cli", db);
    if (!created.ok) throw new Error(created.reason);
    const res = await call(db, bearer(created.key), "cabins:read", async () => {
      throw new Error("connection to 10.0.0.5 refused");
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; retryable: boolean; message: string } };
    expect(body.error).toMatchObject({ code: "UNAVAILABLE", retryable: true });
    expect(body.error.message).not.toContain("10.0.0.5");
  });
});

describe("GET /cabins (§4.1, §4.2)", () => {
  const DOOR = "IGB401door01";
  const KEYPAD = "EK2X01keypad";
  const SWITCH = "SW1X01switch";
  const BRIDGE = "EB1X01bridge";
  const DOOR2 = "IGB401door02";
  const BRIDGE2 = "EB1X01bridg2";

  async function registry() {
    const db = await openTestDb();
    await createCabin({ name: "Cabin-01" }, "root", db);
    await createCabin({ name: "Cabin-02" }, "root", db);
    await createCabin({ name: "Lab" }, "root", db); // no Access Platform name: not listed
    const [c1, c2, lab] = await listCabins(db);
    await updateCabin(c1.id, { cabinCode: "SYD01-C01", timeZone: "Australia/Sydney" }, "root", db);
    await updateCabin(c2.id, { cabinCode: "SYD01-C02", timeZone: "Australia/Sydney" }, "root", db);
    await adoptDevice({ deviceId: DOOR, kind: "lock", cabinId: c1.id, role: "door_lock" }, "root", db);
    await adoptDevice({ deviceId: KEYPAD, kind: "keypad", cabinId: c1.id, role: "keypad" }, "root", db);
    await adoptDevice({ deviceId: SWITCH, kind: "switch", cabinId: c1.id, role: "switch" }, "root", db);
    await adoptDevice({ deviceId: BRIDGE, kind: "bridge", cabinId: c1.id, role: "bridge" }, "root", db);
    await adoptDevice({ deviceId: DOOR2, kind: "lock", cabinId: c2.id, role: "door_lock" }, "root", db);
    await adoptDevice({ deviceId: BRIDGE2, kind: "bridge", cabinId: c2.id, role: "bridge" }, "root", db);
    await adoptDevice({ deviceId: "IGB401lab001", kind: "lock", cabinId: lab.id, role: "door_lock" }, "root", db);
    return db;
  }

  test("lists Access Platform cabins only: door = its door lock, bed = a keypad with a switch; unknown connectivity without signals", async () => {
    const db = await registry();
    expect(await listAccessCabins(db)).toEqual([
      {
        cabinCode: "SYD01-C01",
        timeZone: "Australia/Sydney",
        accessPoints: ["door", "bed"],
        connectivity: { state: "unknown", since: null, signal: null },
      },
      {
        cabinCode: "SYD01-C02",
        timeZone: "Australia/Sydney",
        accessPoints: ["door"],
        connectivity: { state: "unknown", since: null, signal: null },
      },
    ]);
  });

  test("connectivity is the newest Bridge signal, named as in contract §6: lock logs = online, a 406 refusal = offline", async () => {
    const db = await registry();
    await db.insert(webhookEvents).values({
      receivedAt: new Date("2026-09-30T08:00:00Z"),
      dedupeKey: "e1",
      eventType: 5,
      bridgeId: BRIDGE,
      verification: "no_key",
      body: {},
    });
    await db.insert(webhookEvents).values({
      receivedAt: new Date("2026-09-30T07:00:00Z"),
      dedupeKey: "e2",
      eventType: 5,
      bridgeId: BRIDGE2,
      verification: "no_key",
      body: {},
    });
    await db.insert(providerJobs).values({
      createdAt: new Date("2026-09-30T09:00:00Z"),
      actor: "root",
      kind: "lock_status",
      jobType: 10,
      deviceId: DOOR2,
      bridgeId: BRIDGE2,
      state: "rejected",
      errorCode: "bridge_offline",
    });
    const [c1, c2] = await listAccessCabins(db);
    expect(c1.connectivity).toEqual({ state: "online", since: "2026-09-30T08:00:00.000Z", signal: "lock_activity" });
    expect(c2.connectivity).toEqual({ state: "offline", since: "2026-09-30T09:00:00.000Z", signal: "command_refused" });
  });

  test("disabled devices don't count; a keypad without a switch is no bed", async () => {
    const db = await registry();
    const managed = await listManaged(db);
    const byId = (id: string) => managed.find((m) => m.deviceId === id)!.id;
    await updateManaged(byId(SWITCH), { status: "disabled" }, "root", db);
    await updateManaged(byId(DOOR2), { status: "disabled" }, "root", db);
    const [c1, c2] = await listAccessCabins(db);
    expect(c1.accessPoints).toEqual(["door"]);
    expect(c2.accessPoints).toEqual([]);
  });

  test("one cabin by its Access Platform name (any case); an unknown name is null", async () => {
    const db = await registry();
    expect(await getAccessCabin(db, "syd01-c02")).toMatchObject({ cabinCode: "SYD01-C02", accessPoints: ["door"] });
    expect(await getAccessCabin(db, "SYD01-C99")).toBeNull();
  });

  test("the answer never carries device IDs", async () => {
    const db = await registry();
    const text = JSON.stringify(await listAccessCabins(db));
    for (const id of [DOOR, KEYPAD, SWITCH, BRIDGE, DOOR2, BRIDGE2]) expect(text).not.toContain(id);
  });
});
