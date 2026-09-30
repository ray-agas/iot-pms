import "server-only";

import { and, eq, isNull } from "drizzle-orm";

import { localHourStart } from "@/lib/algopin-rules";

import type { Db } from "../storage/db";
import { spaces, x3AccessPoints, x3Credentials } from "../storage/schema";
import { audit } from "../users";
import { appendX3Events } from "./journal";

// Credential-level outcomes that depend on every access point (docs/contracts/access-platform-v1.md §4.5, §4.6). Both the API and
// the worker call these inside the transaction that changed an access point.

async function load(tx: Db, credentialId: string) {
  const [c] = await tx.select({ credential: x3Credentials, cabinRef: spaces.ref, timeZone: spaces.timeZone }).from(x3Credentials).innerJoin(spaces, eq(spaces.id, x3Credentials.spaceId)).where(eq(x3Credentials.id, credentialId));
  const aps = await tx.select().from(x3AccessPoints).where(eq(x3AccessPoints.credentialId, credentialId));
  return { ...c, aps };
}

/** Once every access point is revoked: the credential is revoked and credential.revoked goes to the journal (once). */
export async function finishRevokeIfDone(tx: Db, credentialId: string, now: Date, how: "removed" | "end_enforced_by_lock"): Promise<void> {
  const { credential, cabinRef, aps } = await load(tx, credentialId);
  if (credential.revokedAt || aps.some((a) => a.status !== "revoked")) return;
  const [done] = await tx
    .update(x3Credentials)
    .set({ revokedAt: now })
    .where(and(eq(x3Credentials.id, credentialId), isNull(x3Credentials.revokedAt)))
    .returning({ id: x3Credentials.id });
  if (done) await appendX3Events(tx, [{ type: "credential.revoked", credentialId, cabinRef: cabinRef ?? undefined, data: { reason: credential.revokeReason, how } }], now);
}

/** Once every access point holds the new window: credential.window_changed (once per change). */
export async function windowChangedIfDone(tx: Db, credentialId: string, now: Date): Promise<void> {
  const { credential, cabinRef, timeZone, aps } = await load(tx, credentialId);
  if (!credential.windowChangeOpen) return;
  const live = aps.filter((a) => a.status !== "revoked");
  // An offline PIN covers whole hours only (§4.9): it holds the new end once it reaches the end's hour.
  const target = (a: (typeof aps)[number]) => (a.method === "offline" ? localHourStart(credential.validUntil.getTime(), timeZone!) : credential.validUntil.getTime());
  if (live.length === 0 || live.some((a) => a.status !== "installed" || a.effectiveUntil?.getTime() !== target(a))) return;
  await tx.update(x3Credentials).set({ windowChangeOpen: false }).where(eq(x3Credentials.id, credentialId));
  const data = { validFrom: credential.validFrom.toISOString(), validUntil: credential.validUntil.toISOString() };
  await appendX3Events(tx, [{ type: "credential.window_changed", credentialId, cabinRef: cabinRef ?? undefined, data }], now);
}

export type FailReason = "LOCK_UNREACHABLE" | "OFFLINE_WINDOW_TOO_SHORT" | "LOCK_STORAGE_FULL" | "UNCONFIRMED" | "PROVIDER_ERROR";

/**
 * credential.failed (contract §7.2): this access point will not get the PIN; nothing more is sent for it. An audit
 * row tells staff (the Registry and Access activity show it). AU's reaction is the FR-505 ladder (an ops alert in the slice).
 */
export async function failAccessPoint(tx: Db, ap: { id: number; credentialId: string; accessPoint: string }, reason: FailReason, now: Date): Promise<void> {
  const [c] = await tx.select({ cabinRef: spaces.ref }).from(x3Credentials).innerJoin(spaces, eq(spaces.id, x3Credentials.spaceId)).where(eq(x3Credentials.id, ap.credentialId));
  await tx.update(x3AccessPoints).set({ status: "failed", nextAction: null, nextTryAt: null, confirming: false, since: now }).where(eq(x3AccessPoints.id, ap.id));
  await appendX3Events(tx, [{ type: "credential.failed", credentialId: ap.credentialId, cabinRef: c?.cabinRef ?? undefined, data: { accessPoint: ap.accessPoint, reason } }], now);
  await audit("x3:worker", "x3.failed", c?.cabinRef ?? undefined, `${ap.accessPoint}: ${reason}`, tx);
}
