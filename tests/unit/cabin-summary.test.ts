import { describe, expect, test } from "bun:test";

import {
  type CabinSummary,
  filterCabins,
  groupBySite,
  inSiteOrder,
  PAGE_SIZE,
  pageOf,
  parseWatch,
  sitesOf,
  summarize,
} from "@/lib/cabin-summary";
import type { DeviceGroupView } from "@/server/application/dashboard";

// Compact Devices rows (plan F7b): summary, filters and the watch list.

const bridge = (id: string, online?: boolean) =>
  ({
    id,
    name: `bridge-${id}`,
    kind: "bridge",
    linked: [],
    status: online === undefined ? undefined : { online, since: "2026-09-27T01:00:00Z" },
  }) as unknown as DeviceGroupView["bridges"][number];
const lock = (id: string, battery?: number) =>
  ({
    id,
    name: `lock-${id}`,
    kind: "lock",
    batteryPercent: battery,
    managed: { status: "enabled" },
  }) as unknown as DeviceGroupView["devices"][number];
const room = (
  id: number,
  name: string,
  bridges: DeviceGroupView["bridges"],
  devices: DeviceGroupView["devices"],
): DeviceGroupView => ({
  id: `cabin-${id}`,
  cabinId: id,
  name,
  bridges,
  devices,
});

describe("cabin summary", () => {
  const rows = [
    summarize(room(1, "Cabin A-01", [bridge("b1", true)], [lock("l1", 80)]), {
      l1: { label: "Unlocked with PIN", tone: "access", occurredAt: "2026-09-27T02:00:00Z" },
    }),
    summarize(room(2, "Cabin A-02", [bridge("b2", false)], [lock("l2", 12)]), {}),
    summarize(room(3, "Cabin B-01", [], []), {}),
  ];

  test("rows carry the latest event and what needs attention", () => {
    expect(rows[0]).toMatchObject({
      devices: 1,
      lastEvent: { label: "Unlocked with PIN", device: "lock-l1" },
      attention: [],
    });
    expect(rows[1].attention).toEqual(["1 Bridge offline", "1 low battery"]);
    expect(rows[2].attention).toEqual(["No Bridge"]);
  });

  test("filters by text, Bridge status and attention", () => {
    const names = (f: Parameters<typeof filterCabins>[1]) => filterCabins(rows, f).map((r) => r.name);
    expect(names({ q: "a-0" })).toEqual(["Cabin A-01", "Cabin A-02"]);
    expect(names({ q: "lock-l2" })).toEqual(["Cabin A-02"]); // device names are searchable
    expect(names({ bridge: "online" })).toEqual(["Cabin A-01"]);
    expect(names({ bridge: "offline" })).toEqual(["Cabin A-02"]);
    expect(names({ bridge: "none" })).toEqual(["Cabin B-01"]);
    expect(names({ attention: true })).toEqual(["Cabin A-02", "Cabin B-01"]);
  });

  test("the watch list keeps known ids only, without duplicates, capped and sorted", () => {
    expect(parseWatch("5,2,x,2,9,3", [2, 3, 5, 7], 3)).toEqual([2, 3, 5]);
    expect(parseWatch("7,5,3,2", [2, 3, 5, 7], 2)).toEqual([5, 7]);
    expect(parseWatch(undefined, [1], 3)).toEqual([]);
  });
});

// R4 (the user, 2026-10-09): cabins grouped by the Bobobox PMS site they belong to (the site name the PMS sends with each cabin,
// contract §4.1a); the Access Platform keeps no sites of its own.
describe("cabins by site", () => {
  const at = (id: number, name: string, siteName?: string): DeviceGroupView => ({
    ...room(id, name, [], []),
    siteName,
  });
  const rows = [
    summarize(at(1, "Cabin 01 · NAG01-C01", "Bobobox Nagambie"), {}),
    summarize(at(2, "Cabin 01 · MEL01-C01", "Bobobox Melbourne"), {}),
    summarize(at(3, "Cabin 02 · NAG01-C02", "Bobobox Nagambie"), {}),
    summarize({ id: "no-cabin", name: "No cabin yet", bridges: [], devices: [] }, {}),
  ];

  test("each row says its site; a cabin without one, or devices in no cabin, are under No site", () => {
    expect(rows.map((r) => r.site)).toEqual(["Bobobox Nagambie", "Bobobox Melbourne", "Bobobox Nagambie", "No site"]);
  });

  test("the sites to filter by, by name, No site last", () => {
    expect(sitesOf(rows)).toEqual(["Bobobox Melbourne", "Bobobox Nagambie", "No site"]);
  });

  test("filtering by a site keeps only its cabins; search finds a site by name too", () => {
    expect(filterCabins(rows, { site: "Bobobox Nagambie" }).map((r) => r.cabinId)).toEqual([1, 3]);
    expect(filterCabins(rows, { q: "melbourne" }).map((r) => r.cabinId)).toEqual([2]);
  });

  test("grouped under each site, in the same order as the filter, each group keeping the list's order", () => {
    expect(groupBySite(rows).map((g) => [g.site, g.rows.map((r) => r.id)])).toEqual([
      ["Bobobox Melbourne", ["cabin-2"]],
      ["Bobobox Nagambie", ["cabin-1", "cabin-3"]],
      ["No site", ["no-cabin"]],
    ]);
  });
  test("in site order before it is cut into pages: each site's cabins together, the list's order kept inside a site (code review R1–R7)", () => {
    expect(inSiteOrder(rows).map((r) => r.id)).toEqual(["cabin-2", "cabin-1", "cabin-3", "no-cabin"]);
  });
});

describe("pageOf (step 14, LOW 31, 32): the rows of one page, in site order", () => {
  const many = Array.from({ length: PAGE_SIZE + 3 }, (_, i) => ({ id: `c${i}`, site: "S" }) as unknown as CabinSummary);
  test("cuts the list into pages and says how many there are", () => {
    expect(pageOf(many, 1)).toMatchObject({ page: 1, pages: 2 });
    expect(pageOf(many, 1).shown).toHaveLength(PAGE_SIZE);
    expect(pageOf(many, 2).shown).toHaveLength(3);
  });
  test("a page that is not a whole number in range is the nearest page: 1.5 is 1, 0 and NaN are 1, 99 is the last", () => {
    expect(pageOf(many, 1.5).page).toBe(1);
    expect(pageOf(many, 0).page).toBe(1);
    expect(pageOf(many, Number.NaN).page).toBe(1);
    expect(pageOf(many, 99).page).toBe(2);
    expect(pageOf([], 3)).toMatchObject({ page: 1, pages: 1, shown: [] });
  });
});
