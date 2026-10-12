import { afterEach, beforeAll, describe, expect, test } from "bun:test";

import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { DELETE as deleteCabin, GET as getCabin, PUT as putCabin } from "@/app/api/access/v1/cabins/[cabinCode]/route";
import { adoptDevice, listCabins, removeCabin } from "@/server/application/device-registry";
import { issueCredential } from "@/server/access-platform/credentials";
import { appendAccessEvents } from "@/server/access-platform/journal";
import { setAccessDb } from "@/server/access-platform/http";
import { createKey } from "@/server/access-platform/keys";
import type { Db } from "@/server/storage/db";
import { accessCredentials, accessEvents, accessPoints, managedDevices, pins } from "@/server/storage/schema";
import { listAudit } from "@/server/users";

import { openTestDb } from "../helpers/db";

// Admin sites and cabins plan, step 4 (bobobox-pms docs/plans/admin-sites-cabins-plan.md; contract §4.1b): Bobobox PMS
// deletes a cabin. The Access Platform unattaches the cabin's devices and removes the cabin, but refuses while a PIN on
// it is live. Repeating a delete is safe, so the PMS can retry. The event journal is never changed.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});
afterEach(() => setAccessDb(undefined));

const CABIN = { name: "Cabin 01", siteName: "Bobobox Sydney", timeZone: "Australia/Sydney", onSale: true };
const ctx = (cabinCode: string) => ({ params: Promise.resolve({ cabinCode }) }) as never;

async function setup() {
  const db = await openTestDb();
  setAccessDb(db);
  const key = await createKey({ client: "pms", scopes: ["cabins:read", "cabins:write"] }, "cli", db);
  if (!key.ok) throw new Error(key.reason);
  const headers = {
    authorization: `Bearer ${key.key}`,
    "content-type": "application/json",
    "x-actor": "staff:owner@bobobox.test",
  };
  for (const code of ["SYD01-C01", "SYD01-C02"])
    await putCabin(
      new Request(`http://localhost/x/${code}`, { method: "PUT", headers, body: JSON.stringify(CABIN) }),
      ctx(code),
    );
  const [c1, c2] = (await listCabins(db)).sort((a, b) => a.cabinCode!.localeCompare(b.cabinCode!));
  await adoptDevice({ deviceId: "IGB401door01", kind: "lock", cabinId: c1!.id, role: "door_lock" }, "root", db);
  await adoptDevice({ deviceId: "EK2X01keypad", kind: "keypad", cabinId: c1!.id, role: "keypad" }, "root", db);
  await adoptDevice({ deviceId: "IGB401door02", kind: "lock", cabinId: c2!.id, role: "door_lock" }, "root", db);
  return { db, headers };
}

const del = (headers: Record<string, string>, cabinCode: string) =>
  deleteCabin(
    new Request(`http://localhost/api/access/v1/cabins/${cabinCode}`, { method: "DELETE", headers }),
    ctx(cabinCode),
  );
const iso = (days: number) => new Date(Math.floor((Date.now() + days * 86_400_000) / 60_000) * 60_000).toISOString(); // whole minutes (§3)
const issue = (db: Db, cabinCode: string, validFrom: string, validUntil: string, now = new Date()) =>
  issueCredential(
    db,
    {
      id: randomUUID(),
      body: { cabinCode, holderRef: "res_1", label: "K7M3PQ", validFrom, validUntil, accessPoints: ["door"] },
      actor: "client:pms/scheduler",
      client: "pms",
    },
    { now },
  );
const devicesOf = async (db: Db) =>
  (await db.select({ deviceId: managedDevices.deviceId, cabinId: managedDevices.cabinId }).from(managedDevices)).sort(
    (a, b) => a.deviceId.localeCompare(b.deviceId),
  );

describe("DELETE /cabins/{cabinCode} (§4.1b)", () => {
  test("removes the cabin and unattaches its devices, which stay in the registry; other cabins are untouched", async () => {
    const { db, headers } = await setup();
    const res = await del(headers, "SYD01-C01");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cabinCode: "SYD01-C01", removed: true, devicesUnattached: 2 });
    expect((await listCabins(db)).map((c) => c.cabinCode)).toEqual(["SYD01-C02"]);
    const [c2] = await listCabins(db);
    expect(await devicesOf(db)).toEqual([
      { deviceId: "EK2X01keypad", cabinId: null },
      { deviceId: "IGB401door01", cabinId: null },
      { deviceId: "IGB401door02", cabinId: c2!.id },
    ]);
    expect((await getCabin(new Request("http://localhost/x", { headers }), ctx("SYD01-C01"))).status).toBe(404);
  });

  test("repeating is safe, so the PMS can retry; a cabin it never had is just 'not removed'", async () => {
    const { headers } = await setup();
    await del(headers, "SYD01-C01");
    const again = await del(headers, "SYD01-C01");
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ cabinCode: "SYD01-C01", removed: false, devicesUnattached: 0 });
    expect(await (await del(headers, "SYD01-C77")).json()).toEqual({
      cabinCode: "SYD01-C77",
      removed: false,
      devicesUnattached: 0,
    });
  });

  test("is refused while a PIN on the cabin is live, and changes nothing", async () => {
    const { db, headers } = await setup();
    expect((await issue(db, "SYD01-C01", iso(1), iso(3))).status).toBe(202);
    const res = await del(headers, "SYD01-C01");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string; retryable: boolean } }).error).toMatchObject({
      code: "CABIN_IN_USE",
      retryable: false,
    });
    expect((await listCabins(db)).map((c) => c.cabinCode)).toEqual(["SYD01-C01", "SYD01-C02"]);
    expect((await devicesOf(db)).filter((d) => d.cabinId !== null)).toHaveLength(3);
    expect(await db.select().from(accessCredentials)).toHaveLength(1);
  });

  test("a PIN that has ended or been revoked does not stop it, and goes with the cabin; the journal stays", async () => {
    const { db, headers } = await setup();
    await issue(db, "SYD01-C01", iso(-3), iso(-1), new Date(Date.now() - 4 * 86_400_000)); // its stay is over
    await issue(db, "SYD01-C02", iso(1), iso(3));
    await db.transaction((tx) =>
      appendAccessEvents(
        tx as unknown as Db,
        [{ type: "credential.revoked", cabinCode: "SYD01-C01", data: { how: "end_enforced_by_lock" } }],
        new Date(),
      ),
    );
    const eventsBefore = (await db.select().from(accessEvents)).length;
    expect(eventsBefore).toBe(1);
    expect((await del(headers, "SYD01-C01")).status).toBe(200);
    const left = await db.select().from(accessCredentials);
    expect(left).toHaveLength(1); // the other cabin's PIN
    expect(await db.select().from(accessPoints).where(eq(accessPoints.credentialId, left[0]!.id))).toHaveLength(1);
    expect(await db.select().from(pins)).toHaveLength(1);
    expect((await db.select().from(accessEvents)).length).toBe(eventsBefore);
  });

  test("a revoked PIN does not stop it either", async () => {
    const { db } = await setup();
    await issue(db, "SYD01-C01", iso(1), iso(3));
    await db.update(accessCredentials).set({ revokedAt: new Date() });
    expect(await removeCabin("SYD01-C01", "client:pms", db)).toEqual({ ok: true, removed: true, devicesUnattached: 2 });
  });

  test("a PIN that never got onto a lock (failed) is not live, so it does not stop the delete (code review of step 4)", async () => {
    const { db } = await setup();
    await issue(db, "SYD01-C01", iso(1), iso(3));
    await db.update(accessPoints).set({ status: "failed" }); // the lock never took it; the PMS does not count it as live either
    expect(await removeCabin("SYD01-C01", "client:pms", db)).toEqual({ ok: true, removed: true, devicesUnattached: 2 });
    expect(await db.select().from(accessCredentials)).toHaveLength(0);
  });

  test("is audited with who asked, and needs cabins:write and a well-formed code", async () => {
    const { db, headers } = await setup();
    await del(headers, "SYD01-C01");
    expect(
      (await listAudit(20, db)).filter((a) => a.action === "cabin.removed").map((a) => [a.actor, a.target]),
    ).toEqual([["client:pms/staff:owner@bobobox.test", "SYD01-C01"]]);
    expect((await del(headers, "cabin 1")).status).toBe(400);
    const reader = await createKey({ client: "reader", scopes: ["cabins:read"] }, "cli", db);
    if (!reader.ok) throw new Error(reader.reason);
    expect((await del({ ...headers, authorization: `Bearer ${reader.key}` }, "SYD01-C02")).status).toBe(403);
  });
});
