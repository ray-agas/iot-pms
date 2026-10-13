// Which devices belong to which Bridge, and which cabins can take a Bridge (user, 2026-10-13: one Bridge per cabin).
// Shared by the registry (full IDs) and the Manage devices console (display IDs): it only sees IDs and their links.

type Links = Readonly<Record<string, readonly string[]>>;

/**
 * What a Bridge brings along: its linked devices, plus devices linked to those (a keypad reports its lock), one
 * level deep. Links are reported on Bridge and keypad records, not on locks (EXP-20260925-01).
 */
export function linkedTo(bridgeId: string, links: Links): string[] {
  const ids = new Set<string>();
  for (const id of links[bridgeId] ?? []) {
    ids.add(id);
    for (const next of links[id] ?? []) ids.add(next);
  }
  ids.delete(bridgeId);
  return [...ids];
}

/** Each managed Bridge with the managed devices linked to it; devices linked to no managed Bridge are `unlinked`. */
export function groupByBridge<T extends { ref: string; kind: string }>(managed: T[], links: Links) {
  const claimed = new Set<string>();
  const bridges = managed
    .filter((m) => m.kind === "bridge")
    .map((bridge) => {
      const ids = new Set(linkedTo(bridge.ref, links));
      const linked = managed.filter((m) => m.kind !== "bridge" && ids.has(m.ref) && !claimed.has(m.ref));
      for (const m of linked) claimed.add(m.ref);
      return { bridge, linked };
    });
  const unlinked = managed.filter((m) => m.kind !== "bridge" && !claimed.has(m.ref));
  return { bridges, unlinked };
}

/**
 * Cabins a Bridge can go to, by site: on-sale cabins from Bobobox PMS that have no Bridge yet, plus the Bridge's own
 * cabin (so the current choice is never lost).
 */
export function cabinChoices<
  C extends { id: number; cabinCode?: string; onSale?: boolean; siteName?: string; bridges: number },
>(cabins: C[], current?: number): [site: string, cabins: C[]][] {
  const sites = new Map<string, C[]>();
  for (const c of cabins) {
    if (c.id !== current && !(c.cabinCode && c.onSale !== false && c.bridges === 0)) continue;
    const site = c.siteName ?? "Not from Bobobox PMS";
    sites.set(site, [...(sites.get(site) ?? []), c]);
  }
  return [...sites];
}
