import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes } from "node:crypto";

import { outwardHours } from "@/lib/algopin-rules";
import type { Db } from "@/server/storage/db";
import { accessPoints, algopinRequests, pins } from "@/server/storage/schema";
import { addAccessPoint, revokeCredential } from "@/server/access-platform/credentials";
import { showcaseEnabled, showcaseOfflinePins } from "@/server/access-platform/showcase-offline-pins";

import {
  DOOR,
  KEYPAD,
  algoPinOf,
  errorCode,
  events,
  fakeIgloohome,
  installedDoor,
  issue,
  later,
  lockAnswers,
  tick,
  accessCabin,
} from "../helpers/access-platform";

// SHOWCASE ONLY (offline PIN), docs/plans/showcase-offline-pin.md: next to the custom PIN, PMS can ask for the offline
// PIN of every access point that has the custom PIN on its lock, so the guest can try both. Nothing is stored: an offline PIN is
// deterministic (the same lock, hours and variance give the same value, EXP-20260928-01 K8), so asking again gives the same answer.
// The hours round OUTWARD (the user, 2026-10-08): showcase stays are minutes long, and an offline PIN covers whole hours only.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

const iso = (s: string) => Date.parse(s);
const HOUR = 3_600_000;
const ACTOR = "client:pms/guest";
const ask = (db: Db, id: string, api: object, now = later(60), enabled = true) =>
  showcaseOfflinePins(db, id, ACTOR, { now, enabled, api });
type Body = {
  credentialId: string;
  values: { accessPoint: string; pin: string; effectiveFrom: string; effectiveUntil: string }[];
  missing: { accessPoint: string; reason: string }[];
};

describe("outwardHours", () => {
  test("the start rounds down and the end rounds up, in the cabin's time: a 5-minute showcase stay gets one whole hour", () => {
    expect(
      outwardHours(iso("2026-10-08T10:50:00+11:00"), iso("2026-10-08T10:56:00+11:00"), "Australia/Sydney"),
    ).toEqual({
      startMs: iso("2026-10-08T10:00:00+11:00"),
      endMs: iso("2026-10-08T11:00:00+11:00"),
    });
    expect(
      outwardHours(iso("2026-10-08T10:50:00+11:00"), iso("2026-10-08T11:01:00+11:00"), "Australia/Sydney"),
    ).toEqual({
      startMs: iso("2026-10-08T10:00:00+11:00"),
      endMs: iso("2026-10-08T12:00:00+11:00"),
    });
  });

  test("whole hours stay as they are; more than 672 hours is capped at 672", () => {
    expect(
      outwardHours(iso("2026-10-08T10:00:00+11:00"), iso("2026-10-08T12:00:00+11:00"), "Australia/Sydney"),
    ).toEqual({
      startMs: iso("2026-10-08T10:00:00+11:00"),
      endMs: iso("2026-10-08T12:00:00+11:00"),
    });
    const long = outwardHours(iso("2026-10-02T15:10:00+10:00"), iso("2026-11-15T11:00:00+11:00"), "Australia/Sydney");
    expect((long.endMs - long.startMs) / HOUR).toBe(672);
  });
});

describe("showcaseEnabled", () => {
  test("only in development, and only with offline PINs switched on", () => {
    expect(showcaseEnabled({ environment: "development", algoPin: true })).toBe(true);
    expect(showcaseEnabled({ environment: "development", algoPin: false })).toBe(false);
    expect(showcaseEnabled({ environment: "production", algoPin: true })).toBe(false);
  });
});

describe("POST /credentials/{id}/showcase-offline-pins", () => {
  test("the door's offline PIN, for the stay's hours rounded outward, with no change to the credential", async () => {
    const db = await accessCabin();
    const { api, algoCalls } = fakeIgloohome();
    const id = await installedDoor(db, api);
    const before = {
      aps: await db.select().from(accessPoints),
      vault: await db.select().from(pins),
      events: await events(db),
    };

    const reply = await ask(db, id, api);

    expect(reply.status).toBe(200);
    // The stay is 15:00 (+10:00) to 11:15 on 4 Oct, after the change to daylight saving (+11:00): 12:15 local rounds up to 13:00.
    expect(algoCalls).toEqual([
      [
        DOOR,
        "hourly",
        {
          accessName: "K7M3PQ",
          variance: 1,
          startDate: "2026-10-02T15:00:00+10:00",
          endDate: "2026-10-04T13:00:00+11:00",
        },
      ],
    ]);
    expect(reply.body).toEqual({
      credentialId: id,
      values: [
        {
          accessPoint: "door",
          pin: algoPinOf(DOOR, "2026-10-02T15:00:00+10:00", 1),
          effectiveFrom: "2026-10-02T05:00:00.000Z",
          effectiveUntil: "2026-10-04T02:00:00.000Z",
        },
      ],
      missing: [],
    });
    // Nothing kept: no vault row, the access point untouched, no event. Only the audit row every offline PIN gets.
    expect({
      aps: await db.select().from(accessPoints),
      vault: await db.select().from(pins),
      events: await events(db),
    }).toEqual(before);
    const [code] = await db.select().from(algopinRequests);
    expect(code).toMatchObject({ deviceId: DOOR, pinType: "hourly", state: "issued", actor: ACTOR });
  });

  test("asking again gives the same value (it is computed, not kept)", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    const first = (await ask(db, id, api)).body as Body;
    const again = (await ask(db, id, api, later(600))).body as Body;
    expect(again.values).toEqual(first.values);
  });

  test("the bed, once its lock has the custom PIN, gets its own offline PIN from its own lock", async () => {
    const db = await accessCabin();
    const { api, algoCalls } = fakeIgloohome();
    const id = await installedDoor(db, api);
    await addAccessPoint(db, { id, accessPoint: "bed", actor: ACTOR }, { now: later(60) });
    expect(((await ask(db, id, api)).body as Body).values.map((v) => v.accessPoint)).toEqual(["door"]); // the bed is not on its lock yet

    await tick(db, api, later(60));
    await lockAnswers(db, "job-2", 0);
    await tick(db, api, later(90));
    const body = (await ask(db, id, api, later(120))).body as Body;
    expect(body.values.map((v) => v.accessPoint)).toEqual(["door", "bed"]);
    expect(algoCalls.at(-1)?.[0]).toBe(KEYPAD);
    expect(body.values[1].pin).toBe(algoPinOf(KEYPAD, "2026-10-02T15:00:00+10:00", 1));
  });

  test("a start more than 1 hour ago can't be asked for any more (igloohome's rule): that access point is listed as missing", async () => {
    const db = await accessCabin();
    const { api, algoCalls } = fakeIgloohome();
    const id = await installedDoor(db, api);
    const reply = await ask(db, id, api, new Date("2026-10-02T06:00:01Z")); // 16:00:01 in Sydney: 15:00 is past by more than 1 hour
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      values: [],
      missing: [{ accessPoint: "door", reason: "Start cannot be more than 1 hour in the past" }],
    });
    expect(algoCalls).toEqual([]);
  });

  test("a refusal from igloohome is listed as missing, never an error for the whole call", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome();
    const id = await installedDoor(db, api);
    const refusing = { createAlgoPin: async () => Promise.reject(new Error("unavailable")) };
    const reply = await ask(db, id, refusing);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ values: [], missing: [{ accessPoint: "door", reason: "refused" }] });
  });

  test("off unless the showcase is on; 404, 409 and 410 as for the PIN value", async () => {
    const db = await accessCabin();
    const { api, algoCalls } = fakeIgloohome();
    const pending = await issue(db, { holderRef: "res_2", cabinCode: "SYD01-C02", label: "PEND01" });
    const id = await installedDoor(db, api);

    expect(errorCode(await ask(db, id, api, later(60), false))).toBe("SHOWCASE_OFF");
    expect(errorCode(await ask(db, "00000000-0000-4000-8000-000000000000", api))).toBe("CREDENTIAL_NOT_FOUND");
    expect(errorCode(await ask(db, pending, api))).toBe("NOT_INSTALLED");
    // A credential that never reached a lock is revoked at once (one on a lock stays "revoking" until the lock confirms: 409).
    await revokeCredential(
      db,
      { id: pending, body: { reason: "checkout", when: "now" }, actor: ACTOR },
      { now: later(60) },
    );
    expect(errorCode(await ask(db, pending, api, later(120)))).toBe("CREDENTIAL_REVOKED");
    expect(algoCalls).toEqual([]);
  });
});
