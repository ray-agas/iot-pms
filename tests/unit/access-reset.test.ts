import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes } from "node:crypto";

import { listManaged, listCabins } from "@/server/application/device-registry";
import { accessCredentials, accessEvents, accessKeys, accessPoints, pins, providerJobs } from "@/server/storage/schema";
import { cabinResetPlan, resetCabins } from "@/server/access-platform/reset";
import { createKey } from "@/server/access-platform/keys";

import { accessCabin, fakeIgloohome, installedDoor } from "../helpers/access-platform";

// Catalog plan step 6: the one-time dev reset before cabins come from Bobobox PMS. It clears the hand-made cabins and every
// Access Platform record, and keeps what is needed to connect the hardware again: the devices, their kinds, Bridge links
// and status, the job and webhook history, and the machine keys. Devices are left without a cabin.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

describe("resetCabins", () => {
  test("says what it will delete before it does anything", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome();
    await installedDoor(db, api);
    const [cabinsBefore, devices] = [await listCabins(db), await listManaged(db)];
    const plan = await cabinResetPlan(db);
    expect(plan).toEqual({
      cabins: cabinsBefore.length,
      credentials: 1,
      accessPoints: 1,
      pins: 1,
      events: expect.any(Number),
      devicesUnassigned: devices.filter((d) => d.cabinId !== null).length,
    });
    expect(await listCabins(db)).toEqual(cabinsBefore); // nothing changed yet
  });

  test("clears cabins and the Access Platform records; keeps devices (unassigned), keys, and the job history", async () => {
    const db = await accessCabin();
    const { api } = fakeIgloohome();
    await installedDoor(db, api);
    await createKey({ client: "pms", scopes: ["cabins:read"] }, "cli", db);
    const devicesBefore = await listManaged(db);
    const jobsBefore = (await db.select().from(providerJobs)).length;

    await resetCabins(db, "cli");

    expect(await listCabins(db)).toEqual([]);
    for (const table of [accessCredentials, accessPoints, accessEvents, pins])
      expect(await db.select().from(table)).toEqual([]);
    const devicesAfter = await listManaged(db);
    expect(devicesAfter.map((d) => [d.deviceId, d.kind, d.role, d.status, d.cabinId])).toEqual(
      devicesBefore.map((d) => [d.deviceId, d.kind, d.role, d.status, null]),
    );
    expect((await db.select().from(providerJobs)).length).toBe(jobsBefore);
    expect((await db.select().from(accessKeys)).length).toBe(1);
  });
});
