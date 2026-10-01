import { count, inArray, isNotNull, sql } from "drizzle-orm";

import type { Db } from "../storage/db";
import { accessCabinLinks, accessCredentials, accessEvents, accessPoints, managedDevices, pins, spaces } from "../storage/schema";
import { audit } from "../users";

// The one-time dev reset before cabins come from Bobobox PMS (catalog plan step 6; `bun run access:reset-cabins`).
// Cleared: every cabin/room and every Access Platform record (credentials, their access points and vault PINs, the event
// journal, link states). Kept, to connect the hardware again: managed devices (kind, role, status, Bridge links) without a
// cabin, device state, the igloohome account, job and webhook history, and the machine keys. Event numbers carry on, so
// Bobobox PMS's feed position stays valid.

export async function cabinResetPlan(db: Db) {
  const n = async (q: Promise<{ n: number }[]>) => (await q)[0]!.n;
  return {
    spaces: await n(db.select({ n: count() }).from(spaces)),
    credentials: await n(db.select({ n: count() }).from(accessCredentials)),
    accessPoints: await n(db.select({ n: count() }).from(accessPoints)),
    pins: await n(db.select({ n: count(sql`distinct ${accessPoints.pinId}`) }).from(accessPoints)),
    events: await n(db.select({ n: count() }).from(accessEvents)),
    devicesUnassigned: await n(db.select({ n: count() }).from(managedDevices).where(isNotNull(managedDevices.spaceId))),
  };
}

export async function resetCabins(db: Db, actor: string) {
  const plan = await cabinResetPlan(db);
  await db.transaction(async (t) => {
    const tx = t as unknown as Db;
    const pinIds = (await tx.selectDistinct({ id: accessPoints.pinId }).from(accessPoints)).map((r) => r.id);
    await tx.update(managedDevices).set({ spaceId: null }).where(isNotNull(managedDevices.spaceId));
    await tx.delete(accessCabinLinks);
    await tx.delete(accessPoints);
    if (pinIds.length > 0) await tx.delete(pins).where(inArray(pins.id, pinIds));
    await tx.delete(accessCredentials);
    // The journal is append-only (its trigger); this reset is the one sanctioned exception, inside this transaction.
    await tx.execute(sql`ALTER TABLE access_events DISABLE TRIGGER access_events_no_change`);
    await tx.delete(accessEvents);
    await tx.execute(sql`ALTER TABLE access_events ENABLE TRIGGER access_events_no_change`);
    await tx.delete(spaces);
    await audit(actor, "access.cabin_reset", "all cabins", JSON.stringify(plan), tx);
  });
  return plan;
}
