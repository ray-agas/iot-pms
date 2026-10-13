import "server-only";

import { and, asc, count, eq, gt, inArray, isNull, sql } from "drizzle-orm";

import { linkedTo } from "@/lib/bridge-links";
import { DEVICE_ROLES, defaultRole, type DeviceRole } from "@/lib/device-roles";

import type { DeviceKind } from "../domain/models";
import { toDeviceSnapshot } from "../igloohome/mapping";
import type { VendorDevice } from "../igloohome/schemas";
import { redactDeviceId } from "../igloohome/redaction";
import { getDb, isUniqueViolation, type Db } from "../storage/db";
import { auditEvents, managedDevices, cabins, accessCredentials, accessPoints, pins } from "../storage/schema";
import { audit } from "../users";

// Device registry (plan F7): cabins, and the devices Access Platform manages. Enabled devices are the allowlist
// every safety guard reads. Changes are super-admin only (Q9; checked in the server actions) and always audited.
// Audit targets carry display IDs only: the audit panel is shown in the browser.

export type ManagedRow = typeof managedDevices.$inferSelect;
export type { DeviceRole };

export type RegistryResult = { ok: true } | { ok: false; reason: string };

/** Full IDs of enabled managed devices: the allowlist for health checks, PIN jobs and algoPINs. */
export async function managedAllowlist(db?: Db): Promise<string[]> {
  const rows = await (db ?? (await getDb()))
    .select({ deviceId: managedDevices.deviceId })
    .from(managedDevices)
    .where(eq(managedDevices.status, "enabled"));
  return rows.map((r) => r.deviceId);
}

export async function listManaged(db?: Db): Promise<ManagedRow[]> {
  return (db ?? (await getDb())).select().from(managedDevices).orderBy(asc(managedDevices.id));
}

export async function listCabins(db?: Db) {
  const d = db ?? (await getDb());
  return d
    .select({
      id: cabins.id,
      name: cabins.name,
      vendorPropertyId: cabins.vendorPropertyId,
      timeZone: cabins.timeZone,
      cabinCode: cabins.cabinCode,
      notes: cabins.notes,
      siteName: cabins.siteName,
      onSale: cabins.onSale,
      devices: count(managedDevices.id),
    })
    .from(cabins)
    .leftJoin(managedDevices, eq(managedDevices.cabinId, cabins.id))
    .groupBy(cabins.id)
    .orderBy(sql`lower(${cabins.name})`);
}

export async function createCabin(
  input: { name: string; vendorPropertyId?: string; timeZone?: string; notes?: string },
  actor: string,
  db?: Db,
): Promise<RegistryResult> {
  const d = db ?? (await getDb());
  const name = input.name.trim();
  if (name.length < 1 || name.length > 60) return { ok: false, reason: "Name: 1–60 characters" };
  if (input.timeZone && !validTimeZone(input.timeZone)) return { ok: false, reason: "Unknown time zone" };
  try {
    await d.insert(cabins).values({
      name,
      vendorPropertyId: input.vendorPropertyId || null,
      timeZone: input.timeZone || null,
      notes: input.notes?.trim() || null,
      createdBy: actor,
    });
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, reason: `A cabin named "${name}" already exists` };
    throw error;
  }
  await audit(actor, "cabin.created", name, "", d);
  return { ok: true };
}

const CABIN_CODE = /^[A-Z0-9][A-Z0-9-]{1,39}$/;

/**
 * Sets the Access Platform cabin name (the `cabinCode` agreed with Bobobox PMS, stored upper-case) and the time zone; undefined =
 * unchanged, null or "" = cleared. An Access Platform cabin needs its own zone: Access Platform windows are shown in the cabin's time, and the
 * property fallback is not good enough (the database checks this too).
 */
export async function updateCabin(
  id: number,
  change: { cabinCode?: string | null; timeZone?: string | null },
  actor: string,
  db?: Db,
): Promise<RegistryResult> {
  const d = db ?? (await getDb());
  const [cabin] = await d.select().from(cabins).where(eq(cabins.id, id));
  if (!cabin) return { ok: false, reason: "No such cabin" };
  const cabinCode = change.cabinCode === undefined ? cabin.cabinCode : change.cabinCode?.trim().toUpperCase() || null;
  const timeZone = change.timeZone === undefined ? cabin.timeZone : change.timeZone?.trim() || null;
  if (cabinCode && !CABIN_CODE.test(cabinCode))
    return { ok: false, reason: "Cabin code: 2–40 capital letters, digits or hyphens, e.g. SYD01-C07" };
  if (timeZone && !validTimeZone(timeZone)) return { ok: false, reason: "Unknown time zone" };
  if (cabinCode && !timeZone) return { ok: false, reason: "An Access Platform cabin needs its own time zone" };
  if (cabin.cabinCode && cabinCode !== cabin.cabinCode) {
    // Bobobox PMS knows the cabin by this name; renaming it under a live stay would lose that stay's cabin.
    const [live] = await d
      .select({ id: accessCredentials.id })
      .from(accessCredentials)
      .where(and(eq(accessCredentials.cabinId, id), isNull(accessCredentials.revokedAt)))
      .limit(1);
    if (live)
      return {
        ok: false,
        reason: `${cabin.cabinCode} has live Access Platform credentials; its cabin code can't change`,
      };
  }
  try {
    await d.update(cabins).set({ cabinCode, timeZone }).where(eq(cabins.id, id));
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, reason: `Cabin code "${cabinCode}" is already used` };
    throw error;
  }
  const detail = [
    cabinCode !== cabin.cabinCode && (cabinCode ? `Cabin code ${cabinCode}` : "Cabin code removed"),
    timeZone !== cabin.timeZone && (timeZone ? `time zone ${timeZone}` : "time zone removed"),
  ].filter(Boolean);
  if (detail.length) await audit(actor, "cabin.updated", cabin.name, detail.join(", "), d);
  return { ok: true };
}

export interface CabinFromPms {
  cabinCode: string;
  name: string;
  siteName: string;
  timeZone: string;
  onSale: boolean;
}

/**
 * A cabin as Bobobox PMS sends it (catalog plan step 6; contract §4.1a): the only way a cabin comes to exist in the Access Platform.
 * One cabin per cabin code, named "name · code" so two sites' "Cabin 01" never clash. Repeating is safe. A cabin switched
 * off keeps its row and devices (they and any stay refer to it) but is hidden from the PMS.
 */
export async function syncCabin(
  input: CabinFromPms,
  actor: string,
  db?: Db,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const d = db ?? (await getDb());
  const name = input.name.trim();
  const siteName = input.siteName.trim();
  if (!CABIN_CODE.test(input.cabinCode))
    return { ok: false, reason: "Cabin code: 2–40 capital letters, digits or hyphens, e.g. SYD01-C07" };
  if (name.length < 1 || name.length > 60) return { ok: false, reason: "name: 1–60 characters" };
  if (siteName.length < 1 || siteName.length > 80) return { ok: false, reason: "siteName: 1–80 characters" };
  if (!validTimeZone(input.timeZone)) return { ok: false, reason: "Unknown time zone" };
  const values = { name: `${name} · ${input.cabinCode}`, siteName, timeZone: input.timeZone, onSale: input.onSale };
  const [before] = await d.select().from(cabins).where(eq(cabins.cabinCode, input.cabinCode));
  if (before) await d.update(cabins).set(values).where(eq(cabins.id, before.id));
  else await d.insert(cabins).values({ ...values, cabinCode: input.cabinCode, createdBy: actor });
  const changed =
    !before ||
    before.name !== values.name ||
    before.siteName !== siteName ||
    before.timeZone !== input.timeZone ||
    before.onSale !== input.onSale;
  if (changed)
    await audit(
      actor,
      "cabin.synced",
      input.cabinCode,
      `${values.name}, ${siteName}, ${input.timeZone}${input.onSale ? "" : ", off sale"}`,
      d,
    );
  return { ok: true };
}

/**
 * Bobobox PMS deletes a cabin (contract §4.1b). Its devices are unattached (they stay in the registry); its ended or revoked
 * PINs go with it (their access points and vault entries); the event journal is never changed. Refused while a PIN on it is
 * live (not revoked, not past its end, and on a lock or going onto one). Repeating is safe: a cabin that is gone is "not removed". All or nothing.
 * ponytail: a PIN past its end that is not yet marked revoked is left to the lock, which enforces the end itself.
 */
export async function removeCabin(
  cabinCode: string,
  actor: string,
  db?: Db,
  now = new Date(),
): Promise<
  | { ok: true; removed: boolean; devicesUnattached: number }
  | { ok: false; reason: "invalid_code" }
  | { ok: false; reason: "live_credential"; live: number }
> {
  const d = db ?? (await getDb());
  if (!CABIN_CODE.test(cabinCode)) return { ok: false, reason: "invalid_code" };
  return d.transaction(async (t) => {
    const tx = t as unknown as Db;
    const [cabin] = await tx.select().from(cabins).where(eq(cabins.cabinCode, cabinCode));
    if (!cabin) return { ok: true as const, removed: false, devicesUnattached: 0 };
    // Live: not revoked, not past its end, and on (or going onto) at least one lock. One that failed everywhere never worked.
    const [{ live }] = await tx
      .select({ live: count() })
      .from(accessCredentials)
      .where(
        and(
          eq(accessCredentials.cabinId, cabin.id),
          isNull(accessCredentials.revokedAt),
          gt(accessCredentials.validUntil, now),
          sql`exists (select 1 from ${accessPoints} where ${accessPoints.credentialId} = ${accessCredentials.id} and ${accessPoints.status} not in ('revoked', 'failed'))`,
        ),
      );
    if (live > 0) return { ok: false as const, reason: "live_credential" as const, live };
    const credentialIds = (
      await tx
        .select({ id: accessCredentials.id })
        .from(accessCredentials)
        .where(eq(accessCredentials.cabinId, cabin.id))
    ).map((r) => r.id);
    if (credentialIds.length > 0) {
      const pinIds = (
        await tx
          .select({ id: accessPoints.pinId })
          .from(accessPoints)
          .where(inArray(accessPoints.credentialId, credentialIds))
      ).map((r) => r.id);
      await tx.delete(accessPoints).where(inArray(accessPoints.credentialId, credentialIds));
      if (pinIds.length > 0) await tx.delete(pins).where(inArray(pins.id, pinIds));
      await tx.delete(accessCredentials).where(inArray(accessCredentials.id, credentialIds));
    }
    const unattached = await tx
      .update(managedDevices)
      .set({ cabinId: null })
      .where(eq(managedDevices.cabinId, cabin.id))
      .returning({ id: managedDevices.id });
    await tx.delete(cabins).where(eq(cabins.id, cabin.id)); // its link state goes with it (cascade)
    await audit(
      actor,
      "cabin.removed",
      cabinCode,
      `${unattached.length} device${unattached.length === 1 ? "" : "s"} unattached, ${credentialIds.length} ended PIN${credentialIds.length === 1 ? "" : "s"} removed`,
      tx,
    );
    return { ok: true as const, removed: true, devicesUnattached: unattached.length };
  });
}

/** Only an empty cabin can be deleted, so no device silently loses its place. */
export async function deleteCabin(id: number, actor: string, db?: Db): Promise<RegistryResult> {
  const d = db ?? (await getDb());
  const [cabin] = await d.select().from(cabins).where(eq(cabins.id, id));
  if (!cabin) return { ok: false, reason: "No such cabin" };
  const [{ n }] = await d.select({ n: count() }).from(managedDevices).where(eq(managedDevices.cabinId, id));
  if (n > 0) return { ok: false, reason: `Move or remove its ${n} device${n === 1 ? "" : "s"} first` };
  await d.delete(cabins).where(eq(cabins.id, id));
  await audit(actor, "cabin.deleted", cabin.name, "", d);
  return { ok: true };
}

/** Adopts a device that is already paired in the igloohome app (the REST API has no pairing call). */
export async function adoptDevice(
  input: { deviceId: string; name?: string; kind?: DeviceKind; model?: string; cabinId?: number; role?: DeviceRole },
  actor: string,
  db?: Db,
): Promise<RegistryResult> {
  const d = db ?? (await getDb());
  if (input.role && !(input.role in DEVICE_ROLES)) return { ok: false, reason: "Unknown device role" };
  if (input.cabinId !== undefined) {
    const refused = await refuseCabin(d, input.cabinId, input.kind === "bridge" ? input.deviceId : undefined);
    if (refused) return refused;
  }
  try {
    await d.insert(managedDevices).values({
      deviceId: input.deviceId,
      name: input.name ?? null,
      kind: input.kind ?? null,
      model: input.model ?? null,
      cabinId: input.cabinId ?? null,
      role: input.role ?? (input.kind ? defaultRole(input.kind) : null),
      addedBy: actor,
    });
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, reason: "This device is already managed" };
    throw error;
  }
  await audit(actor, "device.added", redactDeviceId(input.deviceId), await placeOf(d, input.cabinId), d);
  return { ok: true };
}

export type BundleItem = { deviceId: string; name?: string; kind: DeviceKind; model?: string; role: DeviceRole };
export type BundleResult = { ok: true; added: number; moved: number } | { ok: false; reason: string };

/**
 * Adds a Bridge and the devices linked to it to one cabin, in one transaction (plan F7b).
 * Devices already managed are moved here; nothing is duplicated. A cabin that already has another Bridge is
 * refused: one Bridge per cabin (user, 2026-10-13).
 */
export async function adoptBundle(
  bridge: BundleItem,
  linked: BundleItem[],
  cabinId: number,
  actor: string,
  db?: Db,
): Promise<BundleResult> {
  const d = db ?? (await getDb());
  if (bridge.kind !== "bridge") return { ok: false, reason: "Start from a Bridge" };
  if (![bridge, ...linked].every((i) => i.role in DEVICE_ROLES)) return { ok: false, reason: "Unknown device role" };
  const [cabin] = await d.select().from(cabins).where(eq(cabins.id, cabinId));
  if (!cabin) return { ok: false, reason: "No such cabin" };
  const refused = await refuseCabin(d, cabinId, bridge.deviceId);
  if (refused) return refused;

  let added = 0;
  let moved = 0;
  await d.transaction(async (tx) => {
    for (const item of [bridge, ...linked]) {
      const [existing] = await tx.select().from(managedDevices).where(eq(managedDevices.deviceId, item.deviceId));
      if (existing) {
        if (existing.cabinId === cabinId) continue;
        await tx
          .update(managedDevices)
          .set({ cabinId, updatedAt: sql`now()` })
          .where(eq(managedDevices.id, existing.id));
        await audit(
          actor,
          "device.updated",
          redactDeviceId(item.deviceId),
          `moved to cabin ${cabin.name} (with its Bridge)`,
          tx as unknown as Db,
        );
        moved++;
      } else {
        await tx.insert(managedDevices).values({
          deviceId: item.deviceId,
          name: item.name ?? null,
          kind: item.kind,
          model: item.model ?? null,
          cabinId,
          role: item.role,
          addedBy: actor,
        });
        await audit(
          actor,
          "device.added",
          redactDeviceId(item.deviceId),
          `cabin ${cabin.name} (with its Bridge)`,
          tx as unknown as Db,
        );
        added++;
      }
    }
    await audit(
      actor,
      "cabin.bridge_adopted",
      redactDeviceId(bridge.deviceId),
      `cabin ${cabin.name}: ${added} added, ${moved} moved`,
      tx as unknown as Db,
    );
  });
  return { ok: true, added, moved };
}

/** What a Bridge brings along (see `linkedTo`), from the live igloohome device list. */
export function bundleOf(bridgeId: string, devices: VendorDevice[]): VendorDevice[] {
  const byId = new Map(devices.map((d) => [d.deviceId, d]));
  if (!byId.has(bridgeId)) return [];
  const links = Object.fromEntries(
    devices.map((d) => [d.deviceId, d.linkedDevices.flatMap((l) => (l.deviceId ? [l.deviceId] : []))]),
  );
  return linkedTo(bridgeId, links).flatMap((id) => byId.get(id) ?? []);
}

/**
 * Why a cabin can't take this device, or undefined if it can: the cabin must exist, and a Bridge (`bridgeId`) only
 * goes where no other Bridge is (one Bridge per cabin, user 2026-10-13: a Bridge reaches one cabin). The database
 * enforces the same with `managed_devices_one_bridge_per_cabin`.
 */
async function refuseCabin(
  d: Db,
  cabinId: number,
  bridgeId?: string,
): Promise<{ ok: false; reason: string } | undefined> {
  const [cabin] = await d.select({ name: cabins.name }).from(cabins).where(eq(cabins.id, cabinId));
  if (!cabin) return { ok: false, reason: "No such cabin" };
  if (!bridgeId) return undefined;
  const [other] = await d
    .select({ id: managedDevices.id })
    .from(managedDevices)
    .where(
      and(
        eq(managedDevices.cabinId, cabinId),
        eq(managedDevices.kind, "bridge"),
        sql`${managedDevices.deviceId} <> ${bridgeId}`,
      ),
    )
    .limit(1);
  return other ? { ok: false, reason: `${cabin.name} already has a Bridge` } : undefined;
}

/**
 * Moves a managed Bridge to another cabin (null = none) and, in the same transaction, the managed devices linked to it
 * as the live igloohome list (`devices`) reports them. Other devices stay where they are.
 */
export async function moveBridge(
  id: number,
  cabinId: number | null,
  devices: VendorDevice[],
  actor: string,
  db?: Db,
): Promise<{ ok: true; moved: number } | { ok: false; reason: string }> {
  const d = db ?? (await getDb());
  const [bridge] = await d.select().from(managedDevices).where(eq(managedDevices.id, id));
  if (!bridge) return { ok: false, reason: "No such managed device" };
  if (bridge.kind !== "bridge") return { ok: false, reason: "Not a Bridge" };
  if (cabinId !== null) {
    const refused = await refuseCabin(d, cabinId, bridge.deviceId);
    if (refused) return refused;
  }
  const place = await placeOf(d, cabinId ?? undefined);
  const linkedIds = bundleOf(bridge.deviceId, devices).map((x) => x.deviceId);
  let moved = 0;
  await d.transaction(async (t) => {
    const tx = t as unknown as Db;
    if (bridge.cabinId !== cabinId) {
      await tx
        .update(managedDevices)
        .set({ cabinId, updatedAt: sql`now()` })
        .where(eq(managedDevices.id, id));
      await audit(actor, "device.updated", redactDeviceId(bridge.deviceId), `moved to ${place}`, tx);
    }
    const linked = linkedIds.length
      ? await tx.select().from(managedDevices).where(inArray(managedDevices.deviceId, linkedIds))
      : [];
    for (const row of linked) {
      if (row.kind === "bridge" || row.cabinId === cabinId) continue;
      await tx
        .update(managedDevices)
        .set({ cabinId, updatedAt: sql`now()` })
        .where(eq(managedDevices.id, row.id));
      await audit(actor, "device.updated", redactDeviceId(row.deviceId), `moved to ${place} (with its Bridge)`, tx);
      moved++;
    }
  });
  return { ok: true, moved };
}

/** Move to another cabin (null = none), change the role, enable or disable. */
export async function updateManaged(
  id: number,
  change: { cabinId?: number | null; role?: DeviceRole; status?: "enabled" | "disabled" },
  actor: string,
  db?: Db,
): Promise<RegistryResult> {
  const d = db ?? (await getDb());
  const [row] = await d.select().from(managedDevices).where(eq(managedDevices.id, id));
  if (!row) return { ok: false, reason: "No such managed device" };
  if (change.role && !(change.role in DEVICE_ROLES)) return { ok: false, reason: "Unknown device role" };
  if (change.status && change.status !== "enabled" && change.status !== "disabled")
    return { ok: false, reason: "Unknown status" };
  if (typeof change.cabinId === "number") {
    const refused = await refuseCabin(d, change.cabinId, row.kind === "bridge" ? row.deviceId : undefined);
    if (refused) return refused;
  }
  await d
    .update(managedDevices)
    .set({ cabinId: change.cabinId, role: change.role, status: change.status, updatedAt: sql`now()` }) // undefined = unchanged
    .where(eq(managedDevices.id, id));
  const what = [
    change.cabinId !== undefined && `moved to ${await placeOf(d, change.cabinId ?? undefined)}`,
    change.role && `role ${change.role}`,
    change.status && `status ${change.status}`,
  ]
    .filter(Boolean)
    .join(", ");
  await audit(actor, "device.updated", redactDeviceId(row.deviceId), what, d);
  return { ok: true };
}

/** Stops managing a device. Nothing changes on igloohome; guards refuse it from now on. */
export async function removeManaged(id: number, actor: string, db?: Db): Promise<RegistryResult> {
  const d = db ?? (await getDb());
  const [row] = await d.delete(managedDevices).where(eq(managedDevices.id, id)).returning();
  if (!row) return { ok: false, reason: "No such managed device" };
  await audit(actor, "device.removed", redactDeviceId(row.deviceId), undefined, d);
  return { ok: true };
}

/**
 * One-time hand-over from IGLOOHOME_ALLOWED_DEVICE_IDS (plan F7). Runs only while the registry has never been
 * imported, so removing every device later does not bring the env list back.
 */
export async function importAllowlist(ids: string[], db?: Db): Promise<number | "done_before"> {
  const d = db ?? (await getDb());
  const [{ n }] = await d.select({ n: count() }).from(auditEvents).where(eq(auditEvents.action, "registry.imported"));
  if (n > 0) return "done_before";
  const unique = [...new Set(ids)];
  if (unique.length) {
    await d
      .insert(managedDevices)
      .values(unique.map((deviceId) => ({ deviceId, addedBy: "import" })))
      .onConflictDoNothing();
  }
  await audit(
    "bootstrap",
    "registry.imported",
    undefined,
    `${unique.length} device(s) from IGLOOHOME_ALLOWED_DEVICE_IDS`,
    d,
  );
  return unique.length;
}

/** Fills name, kind, model and role for rows imported without them, from the live device list. */
export async function backfillFromAccount(devices: VendorDevice[], db?: Db) {
  const d = db ?? (await getDb());
  const missing = await d
    .select()
    .from(managedDevices)
    .where(sql`${managedDevices.kind} IS NULL`);
  for (const row of missing) {
    const device = devices.find((x) => x.deviceId === row.deviceId);
    if (!device) continue;
    const s = toDeviceSnapshot(device, new Date().toISOString());
    await d
      .update(managedDevices)
      .set({
        name: s.name ?? null,
        kind: s.kind,
        model: s.modelName ?? s.modelPrefix,
        role: row.role ?? defaultRole(s.kind),
      })
      .where(and(eq(managedDevices.id, row.id), sql`${managedDevices.kind} IS NULL`));
  }
}

async function placeOf(d: Db, cabinId?: number) {
  if (cabinId === undefined) return "no cabin";
  const [row] = await d.select({ name: cabins.name }).from(cabins).where(eq(cabins.id, cabinId));
  return row ? `cabin ${row.name}` : "no cabin";
}

function validTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
