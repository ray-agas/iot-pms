import { afterEach, describe, expect, test } from "bun:test";

import { GET as getCabins } from "@/app/api/access/v1/cabins/route";
import { GET as getCabin, PUT as putCabin } from "@/app/api/access/v1/cabins/[cabinRef]/route";
import { listSpaces } from "@/server/application/device-registry";
import { listAudit } from "@/server/users";
import { setAccessDb } from "@/server/access-platform/http";
import { createKey } from "@/server/access-platform/keys";

import { openTestDb } from "../helpers/db";

// Catalog plan step 6 (bobobox-au docs/plans/catalog-plan.md; contract §4.1a): cabins come from Bobobox PMS. PMS puts each
// cabin by its code; Access Platform keeps one space per code and staff only attach devices to it. The Access Platform creates no cabins.

afterEach(() => setAccessDb(undefined));

async function setup(scopes = ["cabins:read", "cabins:write"]) {
  const db = await openTestDb();
  setAccessDb(db);
  const key = await createKey({ client: "pms", scopes }, "cli", db);
  if (!key.ok) throw new Error(key.reason);
  return { db, headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json", "x-actor": "staff:owner@bobobox.test" } };
}
const ctx = (cabinRef: string) => ({ params: Promise.resolve({ cabinRef }) }) as never;
const put = (headers: Record<string, string>, cabinRef: string, body: unknown) =>
  putCabin(new Request(`http://localhost/api/access/v1/cabins/${cabinRef}`, { method: "PUT", headers, body: JSON.stringify(body) }), ctx(cabinRef));
const list = async (headers: Record<string, string>) => (await (await getCabins(new Request("http://localhost/api/access/v1/cabins", { headers }))).json()) as { cabins: { cabinRef: string }[] };
const CABIN = { name: "Cabin 01", siteName: "Bobobox Sydney", timeZone: "Australia/Sydney", active: true };

describe("PUT /cabins/{cabinRef}", () => {
  test("creates the cabin: one space by its code, named so two sites' 'Cabin 01' never clash; PMS then sees it", async () => {
    const { db, headers } = await setup();
    const res = await put(headers, "SYD01-C01", CABIN);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cabinRef: "SYD01-C01", ...CABIN });
    expect((await listSpaces(db)).map((s) => [s.ref, s.name, s.timeZone, s.siteName])).toEqual([["SYD01-C01", "Cabin 01 · SYD01-C01", "Australia/Sydney", "Bobobox Sydney"]]);
    expect((await list(headers)).cabins.map((c) => c.cabinRef)).toEqual(["SYD01-C01"]);
  });

  test("repeating is safe; a changed name, site or time zone is updated in place", async () => {
    const { db, headers } = await setup();
    await put(headers, "SYD01-C01", CABIN);
    await put(headers, "SYD01-C01", CABIN);
    await put(headers, "SYD01-C01", { ...CABIN, name: "Pod 1", siteName: "Bobobox Sydney CBD", timeZone: "Australia/Brisbane" });
    expect((await listSpaces(db)).map((s) => [s.ref, s.name, s.timeZone, s.siteName])).toEqual([["SYD01-C01", "Pod 1 · SYD01-C01", "Australia/Brisbane", "Bobobox Sydney CBD"]]);
  });

  test("a cabin switched off is kept, but hidden from the PMS and refused for new PINs", async () => {
    const { db, headers } = await setup();
    await put(headers, "SYD01-C01", CABIN);
    await put(headers, "SYD01-C01", { ...CABIN, active: false });
    expect((await listSpaces(db)).map((s) => [s.ref, s.active])).toEqual([["SYD01-C01", false]]);
    expect((await list(headers)).cabins).toEqual([]);
    expect((await getCabin(new Request("http://localhost/api/access/v1/cabins/SYD01-C01", { headers }), ctx("SYD01-C01"))).status).toBe(404);
  });

  test("refuses a bad code, name or time zone; the change is audited with who made it", async () => {
    const { db, headers } = await setup();
    expect((await put(headers, "cabin 1", CABIN)).status).toBe(400);
    expect((await put(headers, "SYD01-C01", { ...CABIN, name: "" })).status).toBe(400);
    expect((await put(headers, "SYD01-C01", { ...CABIN, timeZone: "Mars/Olympus" })).status).toBe(400);
    expect((await put(headers, "SYD01-C01", { ...CABIN, active: "yes" })).status).toBe(400);
    await put(headers, "SYD01-C01", CABIN);
    expect((await listAudit(10, db)).filter((a) => a.action === "access.cabin_put").map((a) => [a.actor, a.target])).toEqual([["client:pms/staff:owner@bobobox.test", "SYD01-C01"]]);
  });

  test("needs cabins:write", async () => {
    const { headers } = await setup(["cabins:read"]);
    expect((await put(headers, "SYD01-C01", CABIN)).status).toBe(403);
  });
});
