import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes, randomUUID } from "node:crypto";

import { assertTestDatabase, createHarness } from "@/server/access-platform/harness";

import { openTestDb } from "../helpers/db";

// Plan step 10 (docs/plans/access-platform-implementation-plan.md): the contract harness. The real /api/access/v1 route files on a
// test database, the real worker on a clock the harness moves, and a scripted igloohome, so Bobobox PMS's contract suite
// can run against the real Access Platform without touching a lock. Controls live under /__harness/.
// openTestDb is one shared in-process database: each test starts one harness and finishes with it.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

const H = "http://harness.test";
type Harness = ReturnType<typeof createHarness>;
const call = (h: Harness, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  h.fetch(
    new Request(`${H}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
const json = async (r: Response) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> });

async function started(cabins?: unknown) {
  const h = createHarness({ openDb: openTestDb });
  const { body } = await json(await call(h, "POST", "/__harness/reset", cabins ? { cabins } : {}));
  const key = body.clientKey as string;
  const access = (method: string, path: string, b?: unknown, actor = "guest:acc-1") =>
    call(h, method, `/api/access/v1${path}`, b, { authorization: `Bearer ${key}`, "x-actor": actor });
  const control = async (name: string, b: unknown = {}) => json(await call(h, "POST", `/__harness/${name}`, b));
  return { h, access, control };
}

const soon = (hours: number) => new Date(Math.ceil(Date.now() / 60_000) * 60_000 + hours * 3_600_000).toISOString();
const stay = () => ({
  cabinCode: "SYD01-C01",
  holderRef: "res-1",
  label: "K7M3PQ",
  validFrom: soon(1),
  validUntil: soon(49),
  accessPoints: ["door"],
});

describe("the harness guard", () => {
  test("only a database whose name ends in _test", () => {
    expect(() => assertTestDatabase("postgres://u:p@127.0.0.1:5432/access_platform_test")).not.toThrow();
    for (const url of [
      "postgres://u:p@127.0.0.1:5432/access_platform",
      "postgres://u:p@127.0.0.1:5432/access_platform_test_copy",
      undefined,
      "not a url",
    ])
      expect(() => assertTestDatabase(url)).toThrow();
  });
});

describe("the real routes behind the harness", () => {
  test("reset seeds the cabin and gives a client key; the routes answer as in production; other paths are 404", async () => {
    const { h, access } = await started();
    expect(await json(await access("GET", "/cabins"))).toMatchObject({
      status: 200,
      body: { cabins: [{ cabinCode: "SYD01-C01", accessPoints: ["door", "bed"] }] },
    });
    expect((await access("GET", "/cabins")).headers.get("x-request-id")).toBeTruthy();
    expect((await call(h, "GET", "/api/access/v1/nothing-here")).status).toBe(404);
    expect((await call(h, "GET", "/devices")).status).toBe(404); // nothing of the staff dashboard
  });

  test("reset can seed a cabin without a bed", async () => {
    const { access } = await started([
      { cabinCode: "SYD01-C01", timeZone: "Australia/Sydney", accessPoints: ["door"] },
    ]);
    expect(await json(await access("GET", "/cabins"))).toMatchObject({
      body: { cabins: [{ cabinCode: "SYD01-C01", accessPoints: ["door"] }] },
    });
  });

  test("install runs the worker with the scripted lock: installed, credential.installed, the secret is the vault's value", async () => {
    const { access, control } = await started();
    const id = randomUUID();
    expect((await access("PUT", `/credentials/${id}`, stay())).status).toBe(202);
    await control("install", { credentialId: id });
    expect(await json(await access("GET", `/credentials/${id}`))).toMatchObject({ body: { status: "installed" } });
    const { body: pin } = await control("pinOf", { credentialId: id, accessPoint: "door" });
    expect(await json(await access("GET", `/credentials/${id}/secret`))).toMatchObject({
      status: 200,
      body: { values: [{ accessPoint: "door", pin: pin.pin, method: "standard" }] },
    });
    const feed = await json(await access("GET", "/events?after=0"));
    expect((feed.body.events as { type: string }[]).map((e) => e.type)).toContain("credential.installed");
  });

  test("the bed, a lock-log use, the window, and the end passing", async () => {
    const { access, control } = await started();
    const id = randomUUID();
    const s = stay();
    await access("PUT", `/credentials/${id}`, s);
    await control("install", { credentialId: id });
    await access("PUT", `/credentials/${id}/access-points/bed`);
    await control("install", { credentialId: id, accessPoint: "bed" });
    expect((await control("pinOf", { credentialId: id, accessPoint: "bed" })).body.pin).toBe(
      (await control("pinOf", { credentialId: id, accessPoint: "door" })).body.pin,
    );

    await control("emitUse", { credentialId: id, accessPoint: "door" });
    await access("POST", `/credentials/${id}/revoke`, { reason: "checkout", when: "at_end" });
    expect((await control("windowOf", { credentialId: id })).body).toEqual({
      validFrom: new Date(s.validFrom).toISOString(),
      validUntil: new Date(s.validUntil).toISOString(),
    });
    await control("endPassed", { credentialId: id });
    const feed = await json(await access("GET", "/events?after=0"));
    const kinds = (feed.body.events as { type: string; data: Record<string, unknown> }[])
      .filter((e) => e.type.startsWith("credential."))
      .map((e) => [e.type, e.data.how ?? e.data.accessPoint]);
    expect(kinds).toEqual([
      ["credential.installed", "door"],
      ["credential.installed", "bed"],
      ["credential.used", "door"],
      ["credential.revoked", "end_enforced_by_lock"],
    ]);
  });

  test("the last Access Platform request and its actor are logged, like the fake's", async () => {
    const { access, control } = await started();
    const id = randomUUID();
    await access("PUT", `/credentials/${id}`, stay(), "guest:acc-9");
    expect((await control("lastRequest")).body).toEqual({
      method: "PUT",
      path: `/credentials/${id}`,
      actor: "guest:acc-9",
    });
  });
});
