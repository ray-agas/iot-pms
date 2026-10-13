import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import {
  adoptBundle,
  adoptDevice,
  bundleOf,
  backfillFromAccount,
  createCabin,
  deleteCabin,
  importAllowlist,
  listManaged,
  listCabins,
  managedAllowlist,
  moveBridge,
  removeManaged,
  updateManaged,
  updateCabin,
} from "@/server/application/device-registry";
import { checkAlgoPinIssue, checkHealthCheck } from "@/server/application/safety";
import type { VendorDevice } from "@/server/igloohome/schemas";
import { cabins, managedDevices } from "@/server/storage/schema";
import { listAudit } from "@/server/users";

import { openTestDb } from "../helpers/db";

// Device registry (plan F7) on PGlite: the registry is the allowlist, changes are audited, the env list is imported once.

const LOCK = "IGB401lock01";
const BRIDGE = "EB1X01bridge";
const NOW = new Date("2026-09-27T10:00:00Z");

const guard = (allowlist: string[]) =>
  checkHealthCheck({
    role: "super_admin",
    enabled: true,
    allowlist,
    kind: "lock_battery",
    device: { id: LOCK, kind: "lock" },
    bridgeId: BRIDGE,
    recentJobs: [],
    now: NOW,
  });

describe("device registry", () => {
  test("the env allowlist is imported once, then never again (even after removing everything)", async () => {
    const db = await openTestDb();
    expect(await importAllowlist([LOCK, BRIDGE, LOCK], db)).toBe(2);
    expect((await managedAllowlist(db)).sort()).toEqual([BRIDGE, LOCK]);
    for (const row of await listManaged(db)) await removeManaged(row.id, "root", db);
    expect(await importAllowlist([LOCK, BRIDGE], db)).toBe("done_before");
    expect(await managedAllowlist(db)).toEqual([]);
  });

  test("guards refuse unmanaged and disabled devices; enabled ones pass", async () => {
    const db = await openTestDb();
    expect(guard(await managedAllowlist(db))).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("not managed by the Access Platform"),
    });

    await adoptDevice({ deviceId: LOCK, kind: "lock" }, "root", db);
    expect(guard(await managedAllowlist(db))).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("Bridge is not managed"),
    });
    await adoptDevice({ deviceId: BRIDGE, kind: "bridge" }, "root", db);
    expect(guard(await managedAllowlist(db))).toMatchObject({ allowed: true });

    const lock = (await listManaged(db)).find((m) => m.deviceId === LOCK)!;
    await updateManaged(lock.id, { status: "disabled" }, "root", db);
    expect(guard(await managedAllowlist(db))).toMatchObject({ allowed: false });
    expect(
      checkAlgoPinIssue({
        role: "super_admin",
        enabled: true,
        allowlist: await managedAllowlist(db),
        deviceId: LOCK,
        algoPinCapable: true,
        grantedScopes: [],
      }),
    ).toMatchObject({ allowed: false });
  });

  test("adding, moving, disabling and removing are audited with display IDs only", async () => {
    const db = await openTestDb();
    expect(await createCabin({ name: "Cabin A-01" }, "root", db)).toEqual({ ok: true });
    const [cabin] = await listCabins(db);
    expect(await adoptDevice({ deviceId: LOCK, kind: "lock", cabinId: cabin.id }, "root", db)).toEqual({ ok: true });
    expect(await adoptDevice({ deviceId: LOCK, kind: "lock" }, "root", db)).toEqual({
      ok: false,
      reason: "This device is already managed",
    });
    const [row] = await listManaged(db);
    expect(row).toMatchObject({ role: "door_lock", status: "enabled", cabinId: cabin.id, addedBy: "root" });

    // The bed is the "bed" access point (keypad + switch), not a device role: the old role name is refused. language-allow(dead-bed-lock-role)
    expect(await updateManaged(row.id, { role: "bed_lock" as never }, "root", db)).toMatchObject({ ok: false }); // language-allow(dead-bed-lock-role)
    await updateManaged(row.id, { cabinId: null, role: "keypad" }, "root", db);
    await updateManaged(row.id, { status: "disabled" }, "root", db);
    await removeManaged(row.id, "root", db);

    const events = await listAudit(20, db);
    expect(events.map((e) => e.action)).toEqual([
      "device.removed",
      "device.updated",
      "device.updated",
      "device.added",
      "cabin.created",
    ]);
    expect(events.find((e) => e.action === "device.added")?.detail).toBe("cabin Cabin A-01");
    expect(JSON.stringify(events)).not.toContain(LOCK); // full device IDs never reach the audit panel
  });

  test("cabins: cabin only, names unique ignoring case, only empty ones can be deleted", async () => {
    const db = await openTestDb();
    expect(await createCabin({ name: "Room 101" }, "root", db)).toEqual({ ok: true });
    expect(await createCabin({ name: "room 101" }, "root", db)).toMatchObject({ ok: false });
    expect(await createCabin({ name: "Pod", timeZone: "Mars/Olympus" }, "root", db)).toMatchObject({
      ok: false,
      reason: "Unknown time zone",
    });

    const [room] = await listCabins(db);
    await adoptDevice({ deviceId: LOCK, kind: "lock", cabinId: room.id }, "root", db);
    expect(await deleteCabin(room.id, "root", db)).toMatchObject({
      ok: false,
      reason: "Move or remove its 1 device first",
    });
    await removeManaged((await listManaged(db))[0].id, "root", db);
    expect(await deleteCabin(room.id, "root", db)).toEqual({ ok: true });
  });

  test("Access Platform cabin code: capitals, unique, needs the cabin's own time zone, audited", async () => {
    const db = await openTestDb();
    await createCabin({ name: "Cabin-01" }, "root", db);
    await createCabin({ name: "Cabin-02", timeZone: "Australia/Sydney" }, "root", db);
    const [c1, c2] = await listCabins(db);
    const NEEDS_ZONE = { ok: false, reason: "An Access Platform cabin needs its own time zone" };

    expect(await updateCabin(c1.id, { cabinCode: "SYD01-C01" }, "root", db)).toEqual(NEEDS_ZONE); // the property's zone is not enough
    expect(await updateCabin(c1.id, { cabinCode: " syd01-c01 ", timeZone: "Australia/Sydney" }, "root", db)).toEqual({
      ok: true,
    });
    expect((await listCabins(db))[0]).toMatchObject({ cabinCode: "SYD01-C01", timeZone: "Australia/Sydney" });

    expect(await updateCabin(c2.id, { cabinCode: "SYD01-C01" }, "root", db)).toEqual({
      ok: false,
      reason: 'Cabin code "SYD01-C01" is already used',
    });
    expect(await updateCabin(c2.id, { cabinCode: "SYD 01" }, "root", db)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("capital letters, digits or hyphens"),
    });
    expect(await updateCabin(c1.id, { timeZone: null }, "root", db)).toEqual(NEEDS_ZONE);
    expect(await updateCabin(c1.id, { timeZone: "Mars/Olympus" }, "root", db)).toEqual({
      ok: false,
      reason: "Unknown time zone",
    });
    expect(await updateCabin(999, { cabinCode: "SYD01-C09" }, "root", db)).toEqual({
      ok: false,
      reason: "No such cabin",
    });

    expect(await updateCabin(c1.id, { cabinCode: null }, "root", db)).toEqual({ ok: true });
    expect(await updateCabin(c2.id, { cabinCode: "SYD01-C01" }, "root", db)).toEqual({ ok: true }); // free again

    const updates = (await listAudit(20, db)).filter((e) => e.action === "cabin.updated");
    expect(updates.map((e) => [e.target, e.detail])).toEqual([
      ["Cabin-02", "Cabin code SYD01-C01"],
      ["Cabin-01", "Cabin code removed"],
      ["Cabin-01", "Cabin code SYD01-C01, time zone Australia/Sydney"],
    ]);
  });

  test("the database also refuses an Access Platform cabin without a time zone", async () => {
    const db = await openTestDb();
    await createCabin({ name: "Cabin-01" }, "root", db);
    const [c1] = await listCabins(db);
    const bypass = db.update(cabins).set({ cabinCode: "SYD01-C01" }).where(eq(cabins.id, c1.id)).execute();
    await expect(bypass).rejects.toBeDefined();
  });

  test("imported rows get name, kind, model and role from the live device list", async () => {
    const db = await openTestDb();
    await importAllowlist([BRIDGE], db);
    await backfillFromAccount(
      [{ deviceId: BRIDGE, deviceName: "bridge-lab", type: "Bridge", linkedDevices: [] } as unknown as VendorDevice],
      db,
    );
    expect((await listManaged(db))[0]).toMatchObject({
      name: "bridge-lab",
      kind: "bridge",
      role: "bridge",
      addedBy: "import",
    });
  });

  test("a Bridge brings its linked devices and what a linked keypad reports, one level deep", () => {
    const d = (deviceId: string, type: string, links: string[] = []) =>
      ({ deviceId, type, linkedDevices: links.map((id) => ({ deviceId: id })) }) as unknown as VendorDevice;
    const devices = [
      d(BRIDGE, "Bridge", [LOCK, "EK2X01keypad"]),
      d("EK2X01keypad", "Keypad", ["IGB401lock02", BRIDGE]),
      d(LOCK, "Lock"),
      d("IGB401lock02", "Lock"),
      d("IGB401other", "Lock"),
    ];
    expect(
      bundleOf(BRIDGE, devices)
        .map((x) => x.deviceId)
        .sort(),
    ).toEqual(["EK2X01keypad", LOCK, "IGB401lock02"].sort());
    expect(bundleOf("missing", devices)).toEqual([]);
  });

  test("adopting a Bridge bundle adds new devices, moves managed ones, and refuses a second Bridge in the cabin", async () => {
    const db = await openTestDb();
    await createCabin({ name: "Cabin A" }, "root", db);
    await createCabin({ name: "Cabin B" }, "root", db);
    const [a, b] = await listCabins(db);
    await adoptDevice({ deviceId: LOCK, kind: "lock", cabinId: b.id }, "root", db); // already managed elsewhere

    const bridge = { deviceId: BRIDGE, kind: "bridge" as const, role: "bridge" as const, name: "bridge-a" };
    const linked = [
      { deviceId: LOCK, kind: "lock" as const, role: "door_lock" as const },
      { deviceId: "EK2X01keypad", kind: "keypad" as const, role: "keypad" as const },
    ];
    expect(await adoptBundle(bridge, linked, a.id, "root", db)).toEqual({ ok: true, added: 2, moved: 1 });
    const rows = await listManaged(db);
    expect(rows.every((r) => r.cabinId === a.id)).toBe(true);
    expect(rows).toHaveLength(3);
    expect(await adoptBundle(bridge, linked, a.id, "root", db)).toEqual({ ok: true, added: 0, moved: 0 }); // idempotent

    // One Bridge per cabin (user, 2026-10-13: a Bridge's range is one cabin).
    const TAKEN = { ok: false as const, reason: "Cabin A already has a Bridge" };
    expect(await adoptBundle({ ...bridge, deviceId: "EB1X02bridge" }, [], a.id, "root", db)).toEqual(TAKEN);
    expect(await adoptDevice({ deviceId: "EB1X03bridge", kind: "bridge", cabinId: a.id }, "root", db)).toEqual(TAKEN);
    expect(await listManaged(db)).toHaveLength(3); // nothing was added
    expect(await adoptBundle({ ...linked[0] }, [], a.id, "root", db)).toEqual({
      ok: false,
      reason: "Start from a Bridge",
    });

    const actions = (await listAudit(50, db)).map((e) => e.action);
    expect(actions.filter((x) => x === "cabin.bridge_adopted")).toHaveLength(2);
  });

  test("a Bridge can't be moved into a cabin that already has one", async () => {
    const db = await openTestDb();
    await createCabin({ name: "Cabin A" }, "root", db);
    await createCabin({ name: "Cabin B" }, "root", db);
    const [a, b] = await listCabins(db);
    await adoptDevice({ deviceId: BRIDGE, kind: "bridge", cabinId: a.id }, "root", db);
    await adoptDevice({ deviceId: "EB1X02bridge", kind: "bridge", cabinId: b.id }, "root", db);
    const second = (await listManaged(db)).find((m) => m.deviceId === "EB1X02bridge")!;

    const TAKEN = { ok: false as const, reason: "Cabin A already has a Bridge" };
    expect(await updateManaged(second.id, { cabinId: a.id }, "root", db)).toEqual(TAKEN);
    expect(await moveBridge(second.id, a.id, [], "root", db)).toEqual(TAKEN);
    expect((await listManaged(db)).find((m) => m.id === second.id)?.cabinId).toBe(b.id);
    expect(await moveBridge(second.id, b.id, [], "root", db)).toEqual({ ok: true, moved: 0 }); // its own cabin is fine
  });

  test("the database also refuses a second Bridge in one cabin", async () => {
    const db = await openTestDb();
    await createCabin({ name: "Cabin A" }, "root", db);
    const [a] = await listCabins(db);
    const row = (deviceId: string, cabinId: number | null) => ({ deviceId, kind: "bridge", cabinId, addedBy: "root" });
    await db.insert(managedDevices).values(row(BRIDGE, a.id));
    await expect(db.insert(managedDevices).values(row("EB1X02bridge", a.id)).execute()).rejects.toBeDefined();
    await db.insert(managedDevices).values([row("EB1X03bridge", null), row("EB1X04bridge", null)]); // no cabin: any number
  });

  test("moving a Bridge takes the managed devices linked to it along, and only those", async () => {
    const db = await openTestDb();
    await createCabin({ name: "Cabin A" }, "root", db);
    await createCabin({ name: "Cabin B" }, "root", db);
    const [a, b] = await listCabins(db);
    const KEYPAD = "EK2X01keypad";
    const OTHER = "IGB401other";
    for (const [deviceId, kind] of [
      [BRIDGE, "bridge"],
      [LOCK, "lock"],
      [KEYPAD, "keypad"],
      [OTHER, "lock"],
    ] as const)
      await adoptDevice({ deviceId, kind, cabinId: a.id }, "root", db);
    const d = (deviceId: string, type: string, links: string[] = []) =>
      ({ deviceId, type, linkedDevices: links.map((id) => ({ deviceId: id })) }) as unknown as VendorDevice;
    const live = [
      d(BRIDGE, "Bridge", [KEYPAD]),
      d(KEYPAD, "Keypad", [LOCK, BRIDGE]),
      d(LOCK, "Lock"),
      d(OTHER, "Lock"),
    ];
    const cabinOf = async () => Object.fromEntries((await listManaged(db)).map((m) => [m.deviceId, m.cabinId]));
    const bridge = (await listManaged(db)).find((m) => m.deviceId === BRIDGE)!;

    expect(await moveBridge(bridge.id, b.id, live, "root", db)).toEqual({ ok: true, moved: 2 });
    expect(await cabinOf()).toEqual({ [BRIDGE]: b.id, [LOCK]: b.id, [KEYPAD]: b.id, [OTHER]: a.id });

    expect(await moveBridge(bridge.id, null, live, "root", db)).toEqual({ ok: true, moved: 2 });
    expect(await cabinOf()).toEqual({ [BRIDGE]: null, [LOCK]: null, [KEYPAD]: null, [OTHER]: a.id });

    const events = (await listAudit(20, db)).filter((e) => e.action === "device.updated");
    expect(events.map((e) => e.detail)).toContain("moved to cabin Cabin B (with its Bridge)");
    expect(JSON.stringify(events)).not.toContain(LOCK); // display IDs only
    expect(
      await moveBridge((await listManaged(db)).find((m) => m.deviceId === LOCK)!.id, b.id, live, "root", db),
    ).toEqual({
      ok: false,
      reason: "Not a Bridge",
    });
  });
});
