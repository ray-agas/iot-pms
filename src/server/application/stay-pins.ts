import "server-only";

import { and, asc, count, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";

import { credentialStatus } from "../access-platform/credentials";
import { getDb, iso, type Db } from "../storage/db";
import { accessCredentials, accessEvents, accessPoints, cabins } from "../storage/schema";

// R5 (the user, 2026-10-09): the PINs Bobobox PMS asked for, for staff: by cabin, then by booking code (the credential's label).
// No device IDs, no PIN values and no PMS reference (holder_ref) leave this file.

export interface StayPin {
  credentialId: string;
  status: ReturnType<typeof credentialStatus>;
  validFrom: string;
  validUntil: string;
  createdAt: string;
  createdBy: string;
  revokeAt: string | null; // asked to end with the stay
  revokedAt: string | null;
  revokeReason: string | null;
  accessPoints: {
    accessPoint: "door" | "bed";
    status: string;
    method: "standard" | "offline";
    attempts: number;
    failures: number;
    uses: number; // successful entries reported to the PMS (credential.used)
    firstUsedAt?: string;
    lastUsedAt?: string;
  }[];
}

export interface CabinPins {
  cabinId: number; // a cabin has one group, even without a code
  cabinCode: string;
  cabinName: string;
  siteName?: string;
  timeZone: string;
  bookings: { bookingCode: string; pmsUrl?: string; pins: StayPin[] }[];
}

const LIMIT = 200; // ponytail: the newest 200 PINs, and the page says so; page or filter by date once a site holds more

/** A cabin's heading on the PINs page. */
export const cabinHeading = (c: { cabinId: number; cabinName: string; cabinCode: string }) =>
  c.cabinCode ? `${c.cabinName} · ${c.cabinCode}` : `${c.cabinName} · no code (cabin #${c.cabinId})`;

/** What the PINs page says when the list was cut. */
export const cutNote = (q: string | undefined) =>
  q
    ? "Showing the newest 200 PINs. Type more of the code to narrow the search."
    : "Showing the newest 200 PINs. Search by booking code or cabin code to find an older one.";

/** `s` as a LIKE pattern that matches exactly `s`: % and _ are not wildcards and a trailing backslash is not an error. */
const exactly = (s: string) => s.replace(/[\\%_]/g, "\\$&");

/**
 * The newest PINs, grouped by cabin (by site, then cabin code) and booking code (newest first). `q`: a booking or cabin code, as
 * typed. At most `limit` PINs (200); `truncated` says there were more.
 */
export async function pinsByCabin(
  db?: Db,
  opts: { q?: string; pmsAdminUrl?: string; limit?: number } = {},
): Promise<{ cabins: CabinPins[]; truncated: boolean }> {
  const limit = opts.limit ?? LIMIT;
  const d = db ?? (await getDb());
  const q = opts.q?.replaceAll("\0", "").trim() || undefined; // Postgres refuses a NUL in a parameter
  const found = await d
    .select({
      c: accessCredentials,
      cabinId: cabins.id,
      cabinCode: cabins.cabinCode,
      cabinName: cabins.name,
      siteName: cabins.siteName,
      timeZone: cabins.timeZone,
    })
    .from(accessCredentials)
    .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
    .where(q ? or(ilike(accessCredentials.label, exactly(q)), ilike(cabins.cabinCode, exactly(q))) : undefined)
    .orderBy(desc(accessCredentials.createdAt))
    .limit(limit + 1);
  const truncated = found.length > limit;
  const rows = found.slice(0, limit);
  if (rows.length === 0) return { cabins: [], truncated };
  const ids = rows.map((r) => r.c.id);
  const aps = await d
    .select()
    .from(accessPoints)
    .where(inArray(accessPoints.credentialId, ids))
    .orderBy(asc(accessPoints.id));
  const point = sql<string>`${accessEvents.data}->>'accessPoint'`;
  const uses = await d
    .select({ credentialId: accessEvents.credentialId, accessPoint: point, n: count() })
    .from(accessEvents)
    .where(and(eq(accessEvents.type, "credential.used"), inArray(accessEvents.credentialId, ids)))
    .groupBy(accessEvents.credentialId, point);
  const usesOf = (id: string, ap: string) => uses.find((u) => u.credentialId === id && u.accessPoint === ap)?.n ?? 0;

  const byCabin = new Map<number, CabinPins>();
  for (const r of rows) {
    const cabinCode = r.cabinCode ?? "";
    const cabin = byCabin.get(r.cabinId) ?? {
      cabinId: r.cabinId,
      cabinCode,
      cabinName: r.cabinName,
      siteName: r.siteName ?? undefined,
      timeZone: r.timeZone ?? "UTC",
      bookings: [],
    };
    byCabin.set(r.cabinId, cabin);
    let booking = cabin.bookings.find((b) => b.bookingCode === r.c.label);
    if (!booking)
      cabin.bookings.push(
        (booking = { bookingCode: r.c.label, pmsUrl: pmsUrl(opts.pmsAdminUrl, cabinCode, r.c.label), pins: [] }),
      );
    const mine = aps.filter((a) => a.credentialId === r.c.id);
    booking.pins.push({
      credentialId: r.c.id,
      status: credentialStatus(mine),
      validFrom: r.c.validFrom.toISOString(),
      validUntil: r.c.validUntil.toISOString(),
      createdAt: r.c.createdAt.toISOString(),
      createdBy: r.c.createdBy,
      revokeAt: r.c.revokeWhen === "at_end" ? r.c.validUntil.toISOString() : null,
      revokedAt: iso(r.c.revokedAt) ?? null,
      revokeReason: r.c.revokeReason,
      accessPoints: mine.map((a) => ({
        accessPoint: a.accessPoint,
        status: a.status,
        method: a.method,
        attempts: a.attempts,
        failures: a.failures,
        uses: usesOf(r.c.id, a.accessPoint),
        firstUsedAt: iso(a.firstUsedAt),
        lastUsedAt: iso(a.lastUsedAt),
      })),
    });
  }
  const cabinsShown = [...byCabin.values()].sort(
    (a, b) =>
      (a.siteName ?? "~").localeCompare(b.siteName ?? "~") ||
      a.cabinCode.localeCompare(b.cabinCode) ||
      a.cabinId - b.cabinId,
  );
  return { cabins: cabinsShown, truncated };
}

/** The booking's reservations on the PMS admin website. The site code is the cabin code's start (glossary: SITE-C + number). */
function pmsUrl(base: string | undefined, cabinCode: string, bookingCode: string) {
  const dash = cabinCode.lastIndexOf("-");
  if (!base || dash < 1) return undefined;
  return `${base.replace(/\/+$/, "")}/sites/${encodeURIComponent(cabinCode.slice(0, dash))}/reservations?q=${encodeURIComponent(bookingCode)}`;
}
