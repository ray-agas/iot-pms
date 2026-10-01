import "server-only";

import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";

import { latestBridgeStatus } from "../application/dashboard";
import type { Db } from "../storage/db";
import { managedDevices, spaces } from "../storage/schema";

// GET /cabins (docs/contracts/access-platform-v1.md §4.1–4.2): spaces with an Access Platform name, in vendor-neutral words. Only enabled
// managed devices count. `door` = a door lock; `bed` = a keypad plus a switch (a PIN typed on the keypad opens the
// switch, HW EXP-20260928-01; plan decision the Access Platform).
// ponytail: the bed comes from registry roles only; the keypad → switch link is checked live when a PIN is sent (step 5).

export type AccessPoint = "door" | "bed";
export interface AccessCabin {
  cabinRef: string;
  timeZone: string;
  accessPoints: AccessPoint[];
  connectivity: { state: "online" | "offline" | "unknown"; since: string | null };
}

/** Vendor-neutral names for how Access Platform learned the link state (contract §6). */
const SIGNAL = { connection_event: "link_report", lock_logs: "lock_activity", rejected_offline: "command_refused" } as const;

export async function listAccessCabins(db: Db, onlyRef?: string): Promise<AccessCabin[]> {
  return (await loadCabins(db, onlyRef)).map(({ cabinRef, timeZone, accessPoints, connectivity: { state, since } }) => ({ cabinRef, timeZone, accessPoints, connectivity: { state, since } }));
}

/** Every Access Platform cabin's link state and the signal it came from; the worker compares it with the last one it reported. */
export async function accessCabinLinks(db: Db) {
  return (await loadCabins(db)).map((c) => ({ spaceId: c.spaceId, cabinRef: c.cabinRef, ...c.connectivity }));
}

async function loadCabins(db: Db, onlyRef?: string) {
  const rows = await db
    .select({ id: spaces.id, ref: spaces.ref, timeZone: spaces.timeZone })
    .from(spaces)
    .where(and(eq(spaces.active, true), onlyRef === undefined ? isNotNull(spaces.ref) : eq(spaces.ref, onlyRef.toUpperCase())))
    .orderBy(asc(spaces.ref));
  if (rows.length === 0) return [];
  const devices = await db
    .select({ spaceId: managedDevices.spaceId, deviceId: managedDevices.deviceId, role: managedDevices.role })
    .from(managedDevices)
    .where(and(inArray(managedDevices.spaceId, rows.map((r) => r.id)), eq(managedDevices.status, "enabled")));
  const bridges = await latestBridgeStatus(db);

  return rows.map((space) => {
    const mine = devices.filter((d) => d.spaceId === space.id);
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
      spaceId: space.id,
      cabinRef: space.ref!,
      timeZone: space.timeZone!, // required with a ref (spaces_ref_needs_time_zone)
      accessPoints,
      connectivity: newest
        ? { state: newest.online ? ("online" as const) : ("offline" as const), since: newest.since, signal: SIGNAL[newest.signal] as string | null }
        : { state: "unknown" as const, since: null, signal: null },
    };
  });
}

export async function getAccessCabin(db: Db, cabinRef: string): Promise<AccessCabin | null> {
  return (await listAccessCabins(db, cabinRef))[0] ?? null;
}
