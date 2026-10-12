import "server-only";

import { and, desc, eq, inArray } from "drizzle-orm";

import { ALGOPIN_TYPES, type AlgoPinType } from "@/lib/algopin-rules";

import { getPinKey, getWebhookConfig } from "../config";
import { decryptPin, encryptPin, KEY_VERSION } from "../crypto/pin-cipher";
import { redactDeviceId } from "../igloohome/redaction";
import { eventOf, pinFingerprint } from "../igloohome/webhooks";
import { getDb, iso, type Db } from "../storage/db";
import { jobCompleteEvent } from "../storage/events";
import { pins, providerJobs } from "../storage/schema";
import { audit } from "../users";
import { firstUse, listAccessCodes } from "./access-codes";
import { getJob } from "./health-check";
import { DEFAULT_JOB_WINDOW_MS } from "./safety";

// PIN vault (plan F4). Every PIN the Access Platform creates is stored encrypted. Operators see it once, at creation; a
// super-admin can reveal any stored PIN and revoke it with one click (job 5). Reveals and revokes are audited.
// With no ACCESS_PLATFORM_PIN_KEY the vault is off: nothing is stored (startup refuses that while PIN creation is on).

export const vaultEnabled = () => Boolean(getPinKey());

export interface StoreInput {
  deviceId: string;
  kind: "algopin" | "custom";
  pinType: string;
  pin: string;
  accessName?: string;
  startAt?: string;
  endAt?: string;
  algopinRequestId?: number;
  createJobId?: number;
  actor: string;
}

/** The encrypted vault row for a PIN. storePin inserts it after igloohome accepted a PIN; Access Platform before its first job. */
export function vaultRow(input: StoreInput, key: Buffer): typeof pins.$inferInsert {
  return {
    createdBy: input.actor,
    deviceId: input.deviceId,
    kind: input.kind,
    pinType: input.pinType,
    accessName: input.accessName ?? null,
    startAt: input.startAt ?? null,
    endAt: input.endAt ?? null,
    ciphertext: encryptPin(input.pin, input.deviceId, key),
    keyVersion: KEY_VERSION,
    fingerprint: vaultFingerprint(input.pin),
    algopinRequestId: input.algopinRequestId ?? null,
    createJobId: input.createJobId ?? null,
  };
}

/** The same fingerprint webhook_events uses, so a vault row links to lock activity. */
export const vaultFingerprint = (pin: string) => pinFingerprint(pin, getWebhookConfig().fingerprintKey);

/** Called right after igloohome accepted a PIN. A vault failure never undoes the PIN: it is logged instead. */
export async function storePin(input: StoreInput, db?: Db): Promise<number | undefined> {
  const key = getPinKey();
  if (!key) return undefined;
  try {
    const [row] = await (db ?? (await getDb())).insert(pins).values(vaultRow(input, key)).returning({ id: pins.id });
    return row.id;
  } catch (error) {
    // Never the message: a database error quotes the row, device ID included (ai-context invariants).
    console.error(
      "[access-platform] PIN vault insert failed (the PIN itself was created):",
      (error as Error)?.name ?? "error",
    );
    return undefined;
  }
}

/**
 * A delete job (typed or from the vault) was accepted: link it to every stored PIN it matches that has no revoke yet,
 * or whose earlier revoke failed (job 191: refused as "busy", then expired). A confirmed or still waiting revoke stays.
 */
export async function markRevoking(
  deviceId: string,
  pin: string,
  revokeJobId: number,
  actor: string,
  db?: Db,
  now = new Date(),
) {
  if (!vaultEnabled()) return;
  const d = db ?? (await getDb());
  const fingerprint = pinFingerprint(pin, getWebhookConfig().fingerprintKey);
  const rows = await d
    .select({ id: pins.id, revokeJobId: pins.revokeJobId })
    .from(pins)
    .where(and(eq(pins.deviceId, deviceId), eq(pins.fingerprint, fingerprint)));
  const ids: number[] = [];
  for (const r of rows) {
    if (r.revokeJobId === revokeJobId) continue;
    if (!r.revokeJobId || (await revokeOutcome(d, r.revokeJobId, now)).status === "revoke_failed") ids.push(r.id);
  }
  if (ids.length)
    await d.update(pins).set({ revokeJobId, revokedBy: actor, revokedAt: now }).where(inArray(pins.id, ids));
}

export interface RevokeJobFacts {
  state: string; // provider_jobs.state
  result?: number; // the lock's job result: the job-complete webhook's, else the one GET /jobs reported
  pollUntil: string; // end of the job window
  error?: string;
}

/**
 * Did a delete job remove the PIN? 0 = deleted; 3 = it was not on the lock (released anyway, EXP-20260926-04 R3).
 * Result 2 ("another operation is in progress") can still change while the job window is open; once it has ended with
 * no 0 or 3, nothing was deleted, or it was never confirmed: the revoke failed and may be tried again.
 */
export function revokeState(
  job: RevokeJobFacts,
  now: number,
): { status: "revoked" | "revoke_failed" | "revoking"; note?: string } {
  if (job.result === 0) return { status: "revoked", note: "The lock confirmed the delete (result 0)." };
  if (job.result === 3)
    return {
      status: "revoked",
      note: "The lock no longer had this PIN; igloohome released it anyway (delete result 3).",
    };
  if (job.state === "rejected") return { status: "revoke_failed", note: job.error ?? "igloohome refused the delete." };
  if (job.result !== undefined && job.result !== 2)
    return { status: "revoke_failed", note: job.error ?? `The delete did not complete (result ${job.result}).` };
  if (job.state !== "expired" && now <= Date.parse(job.pollUntil))
    return { status: "revoking", note: "Delete sent; waiting for the lock through the Bridge." };
  if (job.result === 2)
    return {
      status: "revoke_failed",
      note: "The lock was busy (another operation in progress, result 2), so nothing was deleted. Revoke again.",
    };
  return {
    status: "revoke_failed",
    note: "The lock never confirmed the delete; the PIN may still be on the lock. Revoke again.",
  };
}

async function revokeOutcome(db: Db, jobId: number, now: Date) {
  const [job] = await db.select().from(providerJobs).where(eq(providerJobs.id, jobId));
  if (!job) return { status: "revoke_failed" as const, note: "The delete job is missing." };
  const answer = job.providerJobId ? await jobCompleteEvent(db, job.providerJobId) : undefined;
  const webhook = eventOf(answer?.body)?.data?.jobStatus;
  const pollUntil = job.expiresAt ?? new Date(job.createdAt.getTime() + DEFAULT_JOB_WINDOW_MS);
  return revokeState(
    {
      state: job.state,
      result: typeof webhook === "number" ? webhook : (job.rawJobStatus ?? undefined),
      pollUntil: pollUntil.toISOString(),
      error: job.errorMessage ?? undefined,
    },
    now.getTime(),
  );
}

/** Why a vault PIN can't be revoked again now (the action's guard); undefined = it can. */
export async function revokeBlocked(
  row: typeof pins.$inferSelect,
  db?: Db,
  now = new Date(),
): Promise<string | undefined> {
  if (!row.revokeJobId) return undefined;
  const outcome = await revokeOutcome(db ?? (await getDb()), row.revokeJobId, now);
  if (outcome.status === "revoke_failed") return undefined;
  return outcome.status === "revoked"
    ? "This PIN was already deleted from the lock"
    : "A delete is still waiting for the lock";
}

/** Decrypts one stored PIN. The caller must be a super-admin (checked in the action). Audited. */
export async function revealPin(
  id: number,
  actor: string,
  db?: Db,
): Promise<{ ok: true; pin: string } | { ok: false; reason: string }> {
  const key = getPinKey();
  if (!key) return { ok: false, reason: "The PIN vault is off (ACCESS_PLATFORM_PIN_KEY is not set)" };
  const d = db ?? (await getDb());
  const [row] = await d.select().from(pins).where(eq(pins.id, id));
  if (!row) return { ok: false, reason: "No such PIN" };
  try {
    const pin = decryptPin(row.ciphertext, row.deviceId, key);
    await audit(
      actor,
      "pin.revealed",
      redactDeviceId(row.deviceId),
      `vault #${row.id} ${row.accessName ?? ""}`.trim(),
      d,
    );
    return { ok: true, pin };
  } catch {
    return { ok: false, reason: "This PIN cannot be decrypted with the current key" };
  }
}

/** Server-side only: the PIN and device for a revoke (job 5). */
export async function pinForRevoke(id: number, db?: Db) {
  const key = getPinKey();
  if (!key) return undefined;
  const [row] = await (db ?? (await getDb())).select().from(pins).where(eq(pins.id, id));
  if (!row) return undefined;
  return { row, pin: decryptPin(row.ciphertext, row.deviceId, key) };
}

export type VaultStatus =
  | "pending"
  | "active"
  | "upcoming"
  | "needs_activation"
  | "used"
  | "expired"
  | "previously_deleted"
  | "failed"
  | "revoking"
  | "revoked"
  | "revoke_failed"
  | "unknown";

export interface VaultEntry {
  id: number;
  createdAt: string;
  createdBy: string;
  deviceRef: string;
  kind: "algopin" | "custom";
  typeLabel: string;
  accessName?: string;
  startAt?: string;
  endAt?: string;
  status: VaultStatus;
  /** Why the status is what it is, in plain words (shown on hover). */
  statusNote?: string;
  revokedBy?: string;
  revokedAt?: string;
  revokeJobId?: number;
}

const CUSTOM_TYPE: Record<string, string> = { "1": "One-time custom", "2": "Permanent custom", "4": "Duration custom" };

/** The vault list (no PINs in it). ponytail: one job lookup per row; batch it if the vault grows past a few hundred. */
export async function listVault(limit = 100, db?: Db): Promise<VaultEntry[]> {
  const d = db ?? (await getDb());
  const rows = await d.select().from(pins).orderBy(desc(pins.id)).limit(limit);
  const codes = rows.some((r) => r.algopinRequestId)
    ? new Map((await listAccessCodes(200)).map((c) => [c.id, c]))
    : new Map();
  const now = Date.now();

  return Promise.all(
    rows.map(async (r): Promise<VaultEntry> => {
      let status: VaultStatus = "unknown";
      let statusNote: string | undefined;
      // One-time custom PINs are used up by their first successful entry (EXP-20260926-04 R1).
      const used =
        r.kind === "custom" && r.pinType === "1"
          ? await firstUse(r.fingerprint, { deviceId: r.deviceId, since: r.createdAt })
          : undefined;
      if (r.revokeJobId) {
        const job = await getJob(r.revokeJobId);
        const result = job?.webhook?.jobStatus ?? job?.polledJobStatus;
        const outcome = job
          ? revokeState(
              { state: job.state, result, pollUntil: job.pollUntil, error: job.errorMessage ?? job.webhook?.meaning },
              now,
            )
          : { status: "revoke_failed" as const, note: "The delete job is missing." };
        status = outcome.status;
        statusNote =
          result === 3 && used
            ? "It had already been used once on the lock; igloohome released it (delete result 3)."
            : outcome.note;
      } else if (used) {
        status = "used";
        statusNote = `One-time PIN, used on the lock at ${new Date(used.at).toLocaleString("en-GB", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" })}.`;
      } else if (r.kind === "algopin") {
        const code = r.algopinRequestId ? codes.get(r.algopinRequestId) : undefined;
        // A delete from the device is a revoke, not an expiry; "same PIN deleted before" keeps its own status.
        status = code
          ? code.status === "deleted"
            ? "revoked"
            : code.status === "activation_missed"
              ? "expired"
              : code.status === "rejected"
                ? "failed"
                : (code.status as VaultStatus)
          : "unknown";
        statusNote = code?.statusNote;
      } else {
        const job = r.createJobId ? await getJob(r.createJobId) : undefined;
        const result = job?.webhook?.jobStatus;
        const ended = r.endAt ? Date.parse(r.endAt) < now : false;
        // No result by the end of the job window: the PIN never reached the device (e.g. a switch, G1).
        const noResult =
          result === undefined && job !== undefined && (job.state === "expired" || now > Date.parse(job.pollUntil));
        status =
          result === 0
            ? ended
              ? "expired"
              : "active"
            : job?.state === "rejected" || noResult || (result !== undefined && result !== 2)
              ? "failed"
              : "pending";
        if (noResult)
          statusNote =
            "Never reached the device: no result from the Bridge job. It is not on the device, so there is nothing to revoke.";
        else if (status === "failed")
          statusNote = job?.errorMessage ?? job?.webhook?.meaning ?? "The device did not accept the PIN.";
      }
      return {
        id: r.id,
        createdAt: r.createdAt.toISOString(),
        createdBy: r.createdBy,
        deviceRef: redactDeviceId(r.deviceId),
        kind: r.kind,
        typeLabel:
          r.kind === "algopin"
            ? `algoPIN ${ALGOPIN_TYPES[r.pinType as AlgoPinType]?.label.toLowerCase() ?? r.pinType}`
            : (CUSTOM_TYPE[r.pinType] ?? `Custom ${r.pinType}`),
        accessName: r.accessName ?? undefined,
        startAt: r.startAt ?? undefined,
        endAt: r.endAt ?? undefined,
        status,
        statusNote,
        revokedBy: r.revokedBy ?? undefined,
        revokedAt: iso(r.revokedAt),
        revokeJobId: r.revokeJobId ?? undefined,
      };
    }),
  );
}
