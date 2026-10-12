import "server-only";

import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";

import { latestBridgeStatus } from "../application/bridge-status";
import type { Db } from "../storage/db";
import { managedDevices, cabins } from "../storage/schema";

// GET /cabins (docs/contracts/access-platform-v1.md §4.1–4.2): cabins with an Access Platform name, in vendor-neutral words. Only enabled
// managed devices count. `door` = a door lock; `bed` = a keypad plus a switch (a PIN typed on the keypad opens the
// switch, HW EXP-20260928-01; plan decision the Access Platform).
// ponytail: the bed comes from registry roles only; the keypad → switch link is checked live when a PIN is sent (step 5).

type AccessPoint = "door" | "bed";
export interface AccessCabin {
  cabinCode: string;
  timeZone: string;
  accessPoints: AccessPoint[];
  connectivity: { state: "online" | "offline" | "unknown"; since: string | null; signal: string | null }; // signal: contract §6
}

/** Vendor-neutral names for how Access Platform learned the link state (contract §6, which lists these values). */
export const CONNECTIVITY_SIGNALS = {
  connection_event: "link_report",
  lock_logs: "lock_activity",
  rejected_offline: "command_refused",
} as const;
const SIGNAL = CONNECTIVITY_SIGNALS;

export async function listAccessCabins(db: Db, onlyCode?: string): Promise<AccessCabin[]> {
  return (await loadCabins(db, onlyCode)).map(({ cabinCode, timeZone, accessPoints, connectivity }) => ({
    cabinCode,
    timeZone,
    accessPoints,
    connectivity,
  }));
}

/** Every Access Platform cabin's link state and the signal it came from; the worker compares it with the last one it reported. */
export async function accessCabinLinks(db: Db) {
  return (await loadCabins(db)).map((c) => ({ cabinId: c.cabinId, cabinCode: c.cabinCode, ...c.connectivity }));
}

async function loadCabins(db: Db, onlyCode?: string) {
  const rows = await db
    .select({ id: cabins.id, cabinCode: cabins.cabinCode, timeZone: cabins.timeZone })
    .from(cabins)
    .where(
      and(
        eq(cabins.onSale, true),
        onlyCode === undefined ? isNotNull(cabins.cabinCode) : eq(cabins.cabinCode, onlyCode.toUpperCase()),
      ),
    )
    .orderBy(asc(cabins.cabinCode));
  if (rows.length === 0) return [];
  const devices = await db
    .select({ cabinId: managedDevices.cabinId, deviceId: managedDevices.deviceId, role: managedDevices.role })
    .from(managedDevices)
    .where(
      and(
        inArray(
          managedDevices.cabinId,
          rows.map((r) => r.id),
        ),
        eq(managedDevices.status, "enabled"),
      ),
    );
  const bridges = await latestBridgeStatus(db);

  return rows.map((cabin) => {
    const mine = devices.filter((d) => d.cabinId === cabin.id);
    const has = (role: string) => mine.some((d) => d.role === role);
    const accessPoints: AccessPoint[] = [];
    if (has("door_lock")) accessPoints.push("door");
    if (has("keypad") && has("switch")) accessPoints.push("bed");
    const newest = mine
      .filter((d) => d.role === "bridge")
      .map((d) => bridges.get(d.deviceId))
      .filter((s) => s !== undefined)
      .sort((a, b) => b.since.localeCompare(a.since))[0];
    return {
      cabinId: cabin.id,
      cabinCode: cabin.cabinCode!,
      timeZone: cabin.timeZone!, // required with a cabin code (cabins_cabin_code_needs_time_zone)
      accessPoints,
      connectivity: newest
        ? {
            state: newest.online ? ("online" as const) : ("offline" as const),
            since: newest.since,
            signal: SIGNAL[newest.signal] as string | null,
          }
        : { state: "unknown" as const, since: null, signal: null },
    };
  });
}

export async function getAccessCabin(db: Db, cabinCode: string): Promise<AccessCabin | null> {
  return (await listAccessCabins(db, cabinCode))[0] ?? null;
}
