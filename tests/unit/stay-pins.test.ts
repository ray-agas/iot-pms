import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes } from "node:crypto";

import { eq } from "drizzle-orm";

import { cabinHeading, cutNote, pinsByCabin } from "@/server/application/stay-pins";
import type { Db } from "@/server/storage/db";
import { accessPoints, cabins } from "@/server/storage/schema";
import { revokeCredential } from "@/server/access-platform/credentials";
import { appendAccessEvents } from "@/server/access-platform/journal";

import { accessCabin, fakeIgloohome, installedDoor, issue, later } from "../helpers/access-platform";

// R5 (the user, 2026-10-09): the PINs Bobobox PMS asked for, on a staff page: grouped by cabin, then by booking code (the
// credential's label), each with its access points, custom or offline, window, attempts, door uses and removal. Found by
// booking code; each booking links to its reservations on the PMS admin website, found by the same booking code.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

async function world() {
  const db = await accessCabin(); // SYD01-C01 (door, bed), SYD01-C02 (door)
  await db.update(cabins).set({ siteName: "Bobobox Sydney" });
  return db;
}

const used = (db: Db, credentialId: string, accessPoint: "door" | "bed", seconds: number) =>
  appendAccessEvents(
    db,
    [
      {
        type: "credential.used",
        credentialId,
        cabinCode: "SYD01-C01",
        data: { accessPoint, usedAt: later(seconds).toISOString() },
      },
    ],
    later(seconds),
  );

describe("PINs by cabin, then booking code", () => {
  test("each cabin with its site, its bookings newest first, each PIN with its access points", async () => {
    const db = await world();
    await issue(db, { label: "AAA111", holderRef: "res_1" });
    await issue(
      db,
      {
        label: "BBB222",
        holderRef: "res_2",
        accessPoints: ["door", "bed"],
        validFrom: "2026-10-05T15:00:00+10:00",
        validUntil: "2026-10-06T11:15:00+10:00",
      },
      later(60),
    );
    await issue(db, { label: "CCC333", holderRef: "res_3", cabinCode: "SYD01-C02" });

    const { cabins: shown } = await pinsByCabin(db);
    expect(shown.map((c) => [c.cabinCode, c.siteName, c.bookings.map((b) => b.bookingCode)])).toEqual([
      ["SYD01-C01", "Bobobox Sydney", ["BBB222", "AAA111"]],
      ["SYD01-C02", "Bobobox Sydney", ["CCC333"]],
    ]);
    const [pin] = shown[0].bookings[0].pins;
    expect(pin).toMatchObject({
      status: "pending",
      validFrom: "2026-10-05T05:00:00.000Z",
      validUntil: "2026-10-06T01:15:00.000Z",
      createdBy: "client:pms/scheduler",
      revokeAt: null,
      revokedAt: null,
    });
    expect(pin.accessPoints.map((a) => [a.accessPoint, a.status, a.method])).toEqual([
      ["door", "pending", "standard"],
      ["bed", "pending", "standard"],
    ]);
    expect(JSON.stringify(shown)).not.toMatch(/IGB401|EK2X01|ciphertext|res_\d/); // no device IDs, no PIN, no PMS reference
  });

  test("attempts, failures and door uses per access point, with the first and last use", async () => {
    const db = await world();
    const { api } = fakeIgloohome();
    const id = await installedDoor(db, api, { label: "AAA111" });
    await db
      .update(accessPoints)
      .set({ failures: 1, firstUsedAt: later(100), lastUsedAt: later(200) })
      .where(eq(accessPoints.credentialId, id));
    await used(db, id, "door", 100);
    await used(db, id, "door", 200);

    const [door] = (await pinsByCabin(db)).cabins[0].bookings[0].pins[0].accessPoints;
    expect(door).toMatchObject({
      status: "installed",
      attempts: 1,
      failures: 1,
      uses: 2,
      firstUsedAt: later(100).toISOString(),
      lastUsedAt: later(200).toISOString(),
    });
  });

  test("removal: asked for at the stay's end, or now, with the reason", async () => {
    const db = await world();
    const atEnd = await issue(db, { label: "AAA111" });
    const now = await issue(
      db,
      {
        label: "BBB222",
        holderRef: "res_2",
        validFrom: "2026-10-05T15:00:00+10:00",
        validUntil: "2026-10-06T11:15:00+10:00",
      },
      later(60),
    );
    await revokeCredential(
      db,
      { id: atEnd, body: { reason: "checkout", when: "at_end" }, actor: "client:pms/scheduler" },
      { now: later(120) },
    );
    await revokeCredential(
      db,
      { id: now, body: { reason: "cancel", when: "now" }, actor: "client:pms/staff" },
      { now: later(120) },
    );

    const bookings = (await pinsByCabin(db)).cabins[0].bookings;
    expect(bookings.find((b) => b.bookingCode === "AAA111")!.pins[0]).toMatchObject({
      revokeAt: "2026-10-04T01:15:00.000Z",
      revokedAt: null,
      revokeReason: "checkout",
    });
    expect(bookings.find((b) => b.bookingCode === "BBB222")!.pins[0]).toMatchObject({
      status: "revoked",
      revokedAt: later(120).toISOString(),
      revokeReason: "cancel",
    });
  });

  test("found by booking code in any letters' case, or by cabin code; nothing found is an empty list", async () => {
    const db = await world();
    await issue(db, { label: "AAA111" });
    await issue(db, { label: "BBB222", holderRef: "res_2", cabinCode: "SYD01-C02" });
    const codes = async (q: string) =>
      (await pinsByCabin(db, { q })).cabins.flatMap((c) => c.bookings.map((b) => b.bookingCode));
    expect(await codes("bbb222")).toEqual(["BBB222"]);
    expect(await codes(" syd01-c01 ")).toEqual(["AAA111"]);
    expect(await codes("ZZZ999")).toEqual([]);
  });

  test("each booking links to its reservations on the PMS admin website, when that address is set", async () => {
    const db = await world();
    await issue(db, { label: "AAA111" });
    expect((await pinsByCabin(db, { pmsAdminUrl: "https://admin.pms.test/" })).cabins[0].bookings[0].pmsUrl).toBe(
      "https://admin.pms.test/sites/SYD01/reservations?q=AAA111",
    );
    expect((await pinsByCabin(db)).cabins[0].bookings[0].pmsUrl).toBeUndefined();
  });
  test("what is typed is searched as typed: % and _ are not wildcards, and a trailing backslash is not an error (code review R1–R7)", async () => {
    const db = await world();
    await issue(db, { label: "AAA111" });
    for (const q of ["%", "AAA_11", "AAA11_", "A%1", "AAA111\\", "\\"])
      expect((await pinsByCabin(db, { q })).cabins).toEqual([]);
    expect((await pinsByCabin(db, { q: "AAA111" })).cabins).toHaveLength(1);
  });

  test("a % or _ in what is typed is no wildcard in the cabin code either, and the exact cabin code is found, in any case (step 14, LOW 27)", async () => {
    const db = await world();
    await issue(db, { label: "AAA111" }); // the API refuses a label holding % or _, so the cabin code column is where a wildcard could still bite
    for (const q of ["SYD01-C%", "SYD01_C01", "%C01", "SYD01-C0_"])
      expect((await pinsByCabin(db, { q })).cabins).toEqual([]);
    expect((await pinsByCabin(db, { q: "SYD01-C01" })).cabins).toHaveLength(1);
    expect((await pinsByCabin(db, { q: "syd01-c01" })).cabins).toHaveLength(1);
  });

  test("a NUL byte in what is typed finds nothing and is not an error (step 14, LOW 30)", async () => {
    const db = await world();
    await issue(db, { label: "AAA111" });
    expect((await pinsByCabin(db, { q: "AAA\u0000111" })).cabins).toHaveLength(1); // the NUL is dropped
    expect((await pinsByCabin(db, { q: "\u0000" })).cabins).toHaveLength(1); // nothing left to search: all
  });

  test("a limit of 0 still says there were PINs it did not show (step 14, LOW 29)", async () => {
    const db = await world();
    await issue(db, { label: "AAA111" });
    expect(await pinsByCabin(db, { limit: 0 })).toEqual({ cabins: [], truncated: true });
  });

  test("says when it shows only the newest PINs", async () => {
    const db = await world();
    await issue(db, { label: "AAA111", holderRef: "res_1" });
    await issue(db, { label: "BBB222", holderRef: "res_2", cabinCode: "SYD01-C02" }, later(60));
    await issue(
      db,
      {
        label: "CCC333",
        holderRef: "res_3",
        validFrom: "2026-10-05T15:00:00+10:00",
        validUntil: "2026-10-06T11:15:00+10:00",
      },
      later(120),
    );
    const two = await pinsByCabin(db, { limit: 2 });
    expect(two.truncated).toBe(true);
    expect(two.cabins.flatMap((c) => c.bookings.map((b) => b.bookingCode)).sort()).toEqual(["BBB222", "CCC333"]);
    expect((await pinsByCabin(db, { limit: 3 })).truncated).toBe(false);
    expect((await pinsByCabin(db)).truncated).toBe(false);
  });

  test("cabins that have no code each keep their own group", async () => {
    const db = await world();
    await issue(db, { label: "AAA111", holderRef: "res_1" });
    await issue(db, { label: "CCC333", holderRef: "res_3", cabinCode: "SYD01-C02" });
    await db.update(cabins).set({ cabinCode: null });
    const { cabins: shown } = await pinsByCabin(db);
    expect(shown).toHaveLength(2);
    expect(shown.flatMap((c) => c.bookings.map((b) => b.bookingCode)).sort()).toEqual(["AAA111", "CCC333"]);
  });
});

describe("the PINs page's words (step 14, LOW 17, 28)", () => {
  test("a cabin without a code is told apart by its number", () => {
    expect(cabinHeading({ cabinId: 7, cabinName: "Cabin 01", cabinCode: "SYD01-C01" })).toBe("Cabin 01 · SYD01-C01");
    expect(cabinHeading({ cabinId: 7, cabinName: "Cabin 01", cabinCode: "" })).toBe("Cabin 01 · no code (cabin #7)");
  });

  test("a cut list says to type more of the code while searching, and to search otherwise", () => {
    expect(cutNote(undefined)).toBe(
      "Showing the newest 200 PINs. Search by booking code or cabin code to find an older one.",
    );
    expect(cutNote("AAA")).toBe("Showing the newest 200 PINs. Type more of the code to narrow the search.");
  });
});
