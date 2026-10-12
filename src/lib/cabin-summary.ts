import type { DeviceGroupView } from "@/server/application/dashboard";

// Compact cabin rows for the Devices page (plan F7b). Pure: built from the site view and the local event store,
// so a row costs no igloohome call.

const LOW_BATTERY = 20;
export const PAGE_SIZE = 25;

export type LastEvent = { label: string; tone: string; occurredAt: string };

export interface CabinSummary {
  id: string;
  cabinId?: number;
  name: string;
  site: string; // the Bobobox PMS site's name, or NO_SITE (R4)
  subtitle?: string;
  timezone?: string;
  bridges: { id: string; name?: string; online?: boolean; since?: string }[];
  devices: number;
  disabled: number;
  lowBattery: number;
  lastEvent?: LastEvent & { device: string };
  attention: string[];
  search: string;
}

export function summarize(room: DeviceGroupView, events: Record<string, LastEvent>): CabinSummary {
  const all = [...room.bridges, ...room.devices];
  const lastEvent = all
    .flatMap((d) => (events[d.id] ? [{ ...events[d.id], device: d.name ?? d.id }] : []))
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
  const lowBattery = all.filter((d) => d.batteryPercent !== undefined && d.batteryPercent <= LOW_BATTERY).length;
  const offline = room.bridges.filter((b) => b.status?.online === false).length;
  const attention = [
    offline && `${offline} Bridge${offline === 1 ? "" : "s"} offline`,
    lowBattery && `${lowBattery} low battery`,
    room.cabinId !== undefined && room.bridges.length === 0 && "No Bridge",
    room.bridges.length > 1 && `${room.bridges.length} Bridges`,
  ].filter((x): x is string => Boolean(x));
  return {
    id: room.id,
    cabinId: room.cabinId,
    name: room.name,
    site: room.siteName ?? NO_SITE,
    subtitle: room.subtitle,
    timezone: room.timezone,
    bridges: room.bridges.map((b) => ({ id: b.id, name: b.name, online: b.status?.online, since: b.status?.since })),
    devices: room.devices.length,
    disabled: all.filter((d) => d.managed?.status === "disabled").length,
    lowBattery,
    lastEvent,
    attention,
    search: [room.name, room.siteName, room.subtitle, ...all.map((d) => d.name), ...all.map((d) => d.id)]
      .filter(Boolean)
      .join(" ")
      .toLowerCase(),
  };
}

export interface CabinFilter {
  q?: string;
  site?: string; // a site's name, or NO_SITE (R4)
  bridge?: string; // online | offline | none (no connection event yet)
  attention?: boolean;
}

export function filterCabins(rows: CabinSummary[], f: CabinFilter): CabinSummary[] {
  const q = f.q?.trim().toLowerCase();
  return rows.filter((r) => {
    if (q && !r.search.includes(q)) return false;
    if (f.site && r.site !== f.site) return false;
    if (f.bridge === "online" && !r.bridges.some((b) => b.online === true)) return false;
    if (f.bridge === "offline" && !r.bridges.some((b) => b.online === false)) return false;
    if (f.bridge === "none" && !(r.bridges.length === 0 || r.bridges.every((b) => b.online === undefined)))
      return false;
    if (f.attention && r.attention.length === 0) return false;
    return true;
  });
}

/** R4 (the user, 2026-10-09): cabins by the Bobobox PMS site they belong to; the Access Platform keeps no sites of its own. */
const NO_SITE = "No site";

/** The sites among these rows, by name, No site last: what the Site filter offers. */
export function sitesOf(rows: CabinSummary[]): string[] {
  const named = [...new Set(rows.map((r) => r.site))].filter((s) => s !== NO_SITE).sort((a, b) => a.localeCompare(b));
  return rows.some((r) => r.site === NO_SITE) ? [...named, NO_SITE] : named;
}

/** The rows under each site, in sitesOf's order; each group keeps the rows' order. */
export function groupBySite(rows: CabinSummary[]): { site: string; rows: CabinSummary[] }[] {
  return sitesOf(rows).map((site) => ({ site, rows: rows.filter((r) => r.site === site) }));
}

/** The rows in site order (sitesOf's order; the list's order inside a site): cut into pages after this, a site's cabins stay together. */
export function inSiteOrder(rows: CabinSummary[]): CabinSummary[] {
  return groupBySite(rows).flatMap((g) => g.rows);
}

/** One page of the rows (`page` as typed: 1-based), in site order. */
export function pageOf(rows: CabinSummary[], page: number) {
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const at = Math.min(pages, Math.max(1, Math.trunc(page) || 1));
  return { page: at, pages, shown: inSiteOrder(rows).slice((at - 1) * PAGE_SIZE, at * PAGE_SIZE) };
}

/** Watch list from the URL: known, numeric cabin ids, first `max` only, sorted (a stable cache key). */
export function parseWatch(value: string | undefined, known: number[], max: number): number[] {
  const ids = (value ?? "")
    .split(",")
    .map(Number)
    .filter((id) => Number.isInteger(id) && known.includes(id));
  return [...new Set(ids)].slice(0, max).sort((a, b) => a - b);
}
