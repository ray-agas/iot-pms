import "server-only";

import { and, asc, desc, eq, gt, lte } from "drizzle-orm";

import { PIN_SUCCESS } from "../application/access-codes";
import { eventOf } from "../igloohome/webhooks";
import type { Db } from "../storage/db";
import {
  pins,
  cabins,
  webhookEvents,
  accessPoints,
  accessCabinLinks,
  accessCredentials,
  accessCursors,
} from "../storage/schema";
import { accessCabinLinks as cabinLinksNow } from "./cabins";
import { appendAccessEvents } from "./journal";

// The Access Platform worker's readers (plan step 7). Webhook intake only stores (rule 12); these interpret, for Bobobox PMS:
//   credential.used: a successful PIN entry (lock log 19–26) whose fingerprint is an Access Platform credential's PIN on the same
//     lock, not older than the credential (rule 10: PIN values repeat across locks and time);
//   cabin.connectivity_changed: an Access Platform cabin's newest Bridge signal (the same rule as GET /cabins) moved to another state.

const CURSOR = "webhooks";
const BATCH = 200;
// Webhooks are read a little after they arrive, so an insert still committing under a lower id is not skipped.
// ponytail: a fixed 2 s lag; an intake insert is one short row. Filter on an xid snapshot if that ever shows.
const SETTLE_MS = 2_000;
const CLOCK_SLACK_S = 60; // a lock's clock may lag a little (same slack as firstUse)

export async function readWebhooks({ db, now }: { db: Db; now: Date }): Promise<number> {
  const [cursor] = await db.select().from(accessCursors).where(eq(accessCursors.name, CURSOR));
  const rows = await db
    .select()
    .from(webhookEvents)
    .where(
      and(
        gt(webhookEvents.id, cursor?.position ?? 0),
        lte(webhookEvents.receivedAt, new Date(now.getTime() - SETTLE_MS)),
      ),
    )
    .orderBy(asc(webhookEvents.id))
    .limit(BATCH);
  if (rows.length === 0) return 0;
  let reported = 0;
  await db.transaction(async (t) => {
    const tx = t as unknown as Db;
    for (const row of rows) if (row.eventType === 5 && row.productId) reported += await usesIn(tx, row, now);
    // The events and the new position commit together: each webhook is read exactly once.
    const position = rows.at(-1)!.id;
    await tx
      .insert(accessCursors)
      .values({ name: CURSOR, position })
      .onConflictDoUpdate({ target: accessCursors.name, set: { position } });
  });
  return reported;
}

async function usesIn(tx: Db, row: typeof webhookEvents.$inferSelect, now: Date): Promise<number> {
  const logs: { pinFingerprint?: string; entryDate?: number; logType?: number }[] =
    eventOf(row.body)?.data?.activityLogs ?? [];
  let reported = 0;
  for (const log of logs) {
    if (!log.pinFingerprint || !PIN_SUCCESS.has(Number(log.logType)) || typeof log.entryDate !== "number") continue;
    const usedAt = new Date(log.entryDate * 1000);
    const [hit] = await tx
      .select({ ap: accessPoints, cabinCode: cabins.cabinCode })
      .from(accessPoints)
      .innerJoin(pins, eq(pins.id, accessPoints.pinId))
      .innerJoin(accessCredentials, eq(accessCredentials.id, accessPoints.credentialId))
      .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
      .where(
        and(
          eq(accessPoints.deviceId, row.productId!),
          eq(pins.fingerprint, log.pinFingerprint),
          lte(accessCredentials.createdAt, new Date(usedAt.getTime() + CLOCK_SLACK_S * 1000)),
        ),
      )
      .orderBy(desc(accessCredentials.createdAt))
      .limit(1);
    if (!hit || (hit.ap.lastUsedAt && usedAt <= hit.ap.lastUsedAt)) continue; // not ours, or already reported
    const firstUse = hit.ap.firstUsedAt === null;
    await tx
      .update(accessPoints)
      .set({ lastUsedAt: usedAt, ...(firstUse && { firstUsedAt: usedAt }) })
      .where(eq(accessPoints.id, hit.ap.id));
    // verified: the webhook's signature checked out; false until igloohome gives us the signing key (contract §8).
    const data = {
      accessPoint: hit.ap.accessPoint,
      usedAt: usedAt.toISOString(),
      firstUse,
      verified: row.verification === "valid",
    };
    await appendAccessEvents(
      tx,
      [{ type: "credential.used", credentialId: hit.ap.credentialId, cabinCode: hit.cabinCode ?? undefined, data }],
      now,
    );
    reported++;
  }
  return reported;
}

/** An offline must last this long before it is reported, so a Bridge blip (1.7 s in bench B1) is not news. */
const OFFLINE_HOLD_MS = 60_000;

/**
 * cabin.connectivity_changed when an Access Platform cabin's link state differs from the last one reported. On first sight only
 * "offline" is reported (a start-up "online" or "unknown" is not news). An offline is held for OFFLINE_HOLD_MS and
 * dropped if the link is back first; the worker's own offline handling reads the reported state, so it waits too.
 * ponytail: recomputed every tick from the stored signals; cheap at a few cabins, cache it if the fleet grows.
 */
export async function checkConnectivity({ db, now }: { db: Db; now: Date }): Promise<number> {
  const known = new Map((await db.select().from(accessCabinLinks)).map((r) => [r.cabinId, r]));
  let reported = 0;
  for (const cabin of await cabinLinksNow(db)) {
    const before = known.get(cabin.cabinId);
    if (before?.state === cabin.state) continue;
    if (cabin.state === "offline" && now.getTime() - Date.parse(cabin.since!) < OFFLINE_HOLD_MS) continue;
    await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      const values = {
        state: cabin.state,
        since: cabin.since ? new Date(cabin.since) : null,
        signal: cabin.signal,
        updatedAt: now,
      };
      await tx
        .insert(accessCabinLinks)
        .values({ cabinId: cabin.cabinId, ...values })
        .onConflictDoUpdate({ target: accessCabinLinks.cabinId, set: values });
      if (before || cabin.state === "offline") {
        await appendAccessEvents(
          tx,
          [
            {
              type: "cabin.connectivity_changed",
              cabinCode: cabin.cabinCode,
              data: { state: cabin.state, since: cabin.since, signal: cabin.signal },
            },
          ],
          now,
        );
        reported++;
      }
    });
  }
  return reported;
}
