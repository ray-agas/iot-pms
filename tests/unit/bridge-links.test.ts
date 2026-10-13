import { describe, expect, test } from "bun:test";

import { cabinChoices, groupByBridge, linkedTo } from "@/lib/bridge-links";

// Manage devices lists Bridges only (user, 2026-10-13): each managed device shows under the Bridge igloohome links it
// to; the cabin picker offers only cabins without a Bridge.

const LINKS = {
  "EB1X…01": ["EK2X…01"], // the Bridge reports the keypad
  "EK2X…01": ["IGB4…01", "EB1X…01"], // the keypad reports its lock (and the Bridge)
  "EB1X…02": ["SW1X…02"],
};

describe("Bridge links", () => {
  test("a Bridge's links, plus what a linked keypad reports, one level deep, without itself", () => {
    expect(linkedTo("EB1X…01", LINKS).sort()).toEqual(["EK2X…01", "IGB4…01"]);
    expect(linkedTo("EB1X…09", LINKS)).toEqual([]);
  });

  test("managed devices are grouped under their managed Bridge; the rest are not linked to one", () => {
    const m = (ref: string, kind: string) => ({ ref, kind });
    const managed = [
      m("EB1X…01", "bridge"),
      m("IGB4…01", "lock"),
      m("EK2X…01", "keypad"),
      m("SW1X…02", "switch"), // its Bridge is not managed
      m("IGB4…09", "lock"), // linked to nothing
      m("EB1X…03", "bridge"), // no links reported
    ];
    const { bridges, unlinked } = groupByBridge(managed, LINKS);
    expect(bridges.map((g) => [g.bridge.ref, g.linked.map((x) => x.ref)])).toEqual([
      ["EB1X…01", ["IGB4…01", "EK2X…01"]],
      ["EB1X…03", []],
    ]);
    expect(unlinked.map((x) => x.ref)).toEqual(["SW1X…02", "IGB4…09"]);
  });

  test("the cabin picker offers on-sale PMS cabins without a Bridge, plus the Bridge's own cabin, by site", () => {
    const c = (id: number, siteName: string | undefined, bridges: number, more: object = {}) => ({
      id,
      name: `Cabin ${id}`,
      cabinCode: `SYD01-C0${id}`,
      siteName,
      onSale: true,
      bridges,
      ...more,
    });
    const cabins = [
      c(1, "Sydney", 0),
      c(2, "Sydney", 1), // has a Bridge
      c(3, "Melbourne", 0),
      c(4, "Sydney", 0, { onSale: false }),
      c(5, "Sydney", 0, { cabinCode: undefined }), // not from Bobobox PMS
      c(6, "Melbourne", 1),
    ];
    const ids = (groups: ReturnType<typeof cabinChoices<(typeof cabins)[number]>>) =>
      groups.map(([site, list]) => [site, list.map((x) => x.id)]);
    expect(ids(cabinChoices(cabins))).toEqual([
      ["Sydney", [1]],
      ["Melbourne", [3]],
    ]);
    expect(ids(cabinChoices(cabins, 6))).toEqual([
      ["Sydney", [1]],
      ["Melbourne", [3, 6]],
    ]);
  });
});
