import "server-only";

import { and, eq, isNull } from "drizzle-orm";

import { localHourStart } from "@/lib/algopin-rules";

import type { Db } from "../storage/db";
import { cabins, accessPoints, accessCredentials } from "../storage/schema";
import { audit } from "../users";
import { appendAccessEvents } from "./journal";

/** Counted failures of one action before the standard PIN gives up (step 9), and refusals of the offline PIN in a row before it does (step 11). */
export const MAX_FAILURES = 6;

/** Retry delay after the n-th failure in a row: 30 s, 60 s, 120 s … capped at 5 min (worker jobs and offline PINs). */
export const backoffMs = (attempts: number) => Math.min(30_000 * 2 ** (attempts - 1), 5 * 60_000);

// Credential-level outcomes that depend on every access point (docs/contracts/access-platform-v1.md §4.5, §4.6). Both the API and
// the worker call these inside the transaction that changed an access point.

async function load(tx: Db, credentialId: string) {
  const [c] = await tx
    .select({ credential: accessCredentials, cabinCode: cabins.cabinCode, timeZone: cabins.timeZone })
    .from(accessCredentials)
    .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
    .where(eq(accessCredentials.id, credentialId));
  const aps = await tx.select().from(accessPoints).where(eq(accessPoints.credentialId, credentialId));
  return { ...c, aps };
}

/** Once every access point is revoked: the credential is revoked and credential.revoked goes to the journal (once). */
export async function finishRevokeIfDone(
  tx: Db,
  credentialId: string,
  now: Date,
  how: "removed" | "end_enforced_by_lock",
): Promise<void> {
  const { credential, cabinCode, aps } = await load(tx, credentialId);
  if (credential.revokedAt || aps.some((a) => a.status !== "revoked")) return;
  const [done] = await tx
    .update(accessCredentials)
    .set({ revokedAt: now })
    .where(and(eq(accessCredentials.id, credentialId), isNull(accessCredentials.revokedAt)))
    .returning({ id: accessCredentials.id });
  if (done)
    await appendAccessEvents(
      tx,
      [
        {
          type: "credential.revoked",
          credentialId,
          cabinCode: cabinCode ?? undefined,
          data: { reason: credential.revokeReason, how },
        },
      ],
      now,
    );
}

/** Once every access point holds the new window: credential.window_changed (once per change). */
export async function windowChangedIfDone(tx: Db, credentialId: string, now: Date): Promise<void> {
  const { credential, cabinCode, timeZone, aps } = await load(tx, credentialId);
  if (!credential.windowChangeOpen) return;
  const live = aps.filter((a) => a.status !== "revoked");
  // An offline PIN covers whole hours only (§4.9): it holds the new end once it reaches the end's hour.
  const target = (a: (typeof aps)[number]) =>
    a.method === "offline"
      ? localHourStart(credential.validUntil.getTime(), timeZone!)
      : credential.validUntil.getTime();
  if (live.length === 0 || live.some((a) => a.status !== "installed" || a.effectiveUntil?.getTime() !== target(a)))
    return;
  await tx.update(accessCredentials).set({ windowChangeOpen: false }).where(eq(accessCredentials.id, credentialId));
  const data = { validFrom: credential.validFrom.toISOString(), validUntil: credential.validUntil.toISOString() };
  await appendAccessEvents(
    tx,
    [{ type: "credential.window_changed", credentialId, cabinCode: cabinCode ?? undefined, data }],
    now,
  );
}

export type FailReason =
  "LOCK_UNREACHABLE" | "OFFLINE_WINDOW_TOO_SHORT" | "LOCK_STORAGE_FULL" | "UNCONFIRMED" | "PROVIDER_ERROR";

/**
 * credential.failed (contract §7.2): this access point will not get the PIN; nothing more is sent for it. An audit
 * row tells staff (the Registry and Access activity show it). PMS's reaction is the FR-505 ladder (an ops alert in the slice).
 */
export async function failAccessPoint(
  tx: Db,
  ap: { id: number; credentialId: string; accessPoint: string },
  reason: FailReason,
  now: Date,
): Promise<void> {
  const [c] = await tx
    .select({ cabinCode: cabins.cabinCode })
    .from(accessCredentials)
    .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
    .where(eq(accessCredentials.id, ap.credentialId));
  await tx
    .update(accessPoints)
    .set({ status: "failed", nextAction: null, nextTryAt: null, confirming: false, since: now })
    .where(eq(accessPoints.id, ap.id));
  await appendAccessEvents(
    tx,
    [
      {
        type: "credential.failed",
        credentialId: ap.credentialId,
        cabinCode: c?.cabinCode ?? undefined,
        data: { accessPoint: ap.accessPoint, reason },
      },
    ],
    now,
  );
  await audit("access:worker", "credential.failed", c?.cabinCode ?? undefined, `${ap.accessPoint}: ${reason}`, tx);
}
