import "server-only";

import { createHash, randomInt } from "node:crypto";

import { and, asc, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";

import { isEasyPin } from "@/lib/pin-job-rules";

import { getPinKey } from "../config";
import { decryptPin } from "../crypto/pin-cipher";
import { vaultFingerprint, vaultRow } from "../application/pin-vault";
import { isUniqueViolation, type Db } from "../storage/db";
import {
  managedDevices,
  pins,
  cabins,
  accessPoints,
  accessCredentials,
  type AccessPointName,
  type AccessStatus,
} from "../storage/schema";
import { audit } from "../users";
import { accessError, type AccessReply } from "./http";
import { finishRevokeIfDone } from "./lifecycle";

// PUT /credentials/{id} and GET /credentials/{id} (docs/contracts/access-platform-v1.md §3, §4.3, §4.8). Accepting a credential
// only writes intent: the credential, one access point row per lock (status pending) and the PIN in the vault. The
// worker (plan step 5) does the lock work and reports it as events.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOLDER = /^[\w.:-]{1,100}$/;
const LABEL = /^[A-Za-z0-9 _.-]{1,32}$/; // becomes the lock's access name: a booking code, never a guest name
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/; // RFC 3339 with an offset
const ORDER: AccessPointName[] = ["door", "bed"];
const MINUTE = 60_000;
const MIN_WINDOW = 5 * MINUTE;
const CABIN_LOCK = 7_431_004; // with the cabin id: one issue at a time per cabin, so two overlapping stays can't both pass

export interface IssueDeps {
  now: Date;
  randomPin?: () => string; // tests
}

interface IssueRequest {
  cabinCode: string;
  holderRef: string;
  label: string;
  validFrom: Date;
  validUntil: Date;
  accessPoints: AccessPointName[];
}

export async function issueCredential(
  db: Db,
  input: { id: string; body: unknown; actor: string; client: string },
  deps: IssueDeps,
): Promise<AccessReply> {
  if (!UUID.test(input.id)) return accessError(400, "VALIDATION", "credentialId must be a UUID");
  const parsed = parse(input.body);
  if (typeof parsed === "string") return accessError(400, "VALIDATION", parsed);
  const id = input.id.toLowerCase();
  const hash = requestHash(parsed);
  // A repeat is answered before the window check: the same request late (after its end) is still the same (§1.2).
  const repeat = await existing(db, id, hash);
  if (repeat) return repeat;
  const windowError = checkWindow(parsed, deps.now);
  if (windowError) return accessError(422, "WINDOW_INVALID", windowError);
  const key = getPinKey();
  if (!key) return accessError(503, "UNAVAILABLE", "The PIN vault is not configured", true);

  // An off-sale cabin keeps its devices but gets no new credential (§4.1a).
  const [cabin] = await db
    .select({ id: cabins.id })
    .from(cabins)
    .where(and(eq(cabins.cabinCode, parsed.cabinCode), eq(cabins.onSale, true)));
  if (!cabin) return accessError(404, "CABIN_NOT_FOUND", "No such cabin");
  const devices = await cabinDevices(db, cabin.id);
  const missing = parsed.accessPoints.find((ap) => !devices.accessPoints[ap]);
  if (missing) return accessError(422, "ACCESS_POINT_MISSING", `This cabin has no ${missing} lock`);

  try {
    const outcome = await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      await tx.execute(sql`select pg_advisory_xact_lock(${CABIN_LOCK}, ${cabin.id})`);
      const overlap = await tx
        .select({ id: accessCredentials.id })
        .from(accessCredentials)
        .where(
          and(
            eq(accessCredentials.cabinId, cabin.id),
            isNull(accessCredentials.revokedAt),
            lt(accessCredentials.validFrom, parsed.validUntil),
            gt(accessCredentials.validUntil, parsed.validFrom),
          ),
        );
      if (overlap.length > 0) return "overlap" as const;

      const pin = await freshPin(tx, devices.all, deps.randomPin);
      await tx.insert(accessCredentials).values({
        id,
        cabinId: cabin.id,
        client: input.client,
        holderRef: parsed.holderRef,
        label: parsed.label,
        validFrom: parsed.validFrom,
        validUntil: parsed.validUntil,
        requestHash: hash,
        createdAt: deps.now,
        createdBy: input.actor,
      });
      for (const ap of parsed.accessPoints) {
        const deviceId = devices.accessPoints[ap]!;
        // Custom PIN type 4 = duration (lib/pin-job-rules.ts). The vault row is written before any job, and a failure
        // here fails the whole request (unlike storePin, which must never undo a PIN igloohome already accepted).
        const [row] = await tx
          .insert(pins)
          .values(
            vaultRow(
              {
                deviceId,
                kind: "custom",
                pinType: "4",
                pin,
                accessName: parsed.label,
                startAt: parsed.validFrom.toISOString(),
                endAt: parsed.validUntil.toISOString(),
                actor: input.actor,
              },
              key,
            ),
          )
          .returning({ id: pins.id });
        await tx.insert(accessPoints).values({
          credentialId: id,
          accessPoint: ap,
          deviceId,
          pinId: row.id,
          status: "pending",
          nextAction: "create",
          since: deps.now,
        });
      }
      return "created" as const;
    });
    if (outcome === "overlap")
      return accessError(409, "CABIN_HAS_ACTIVE_CREDENTIAL", "This cabin already has a credential in that window");
  } catch (error) {
    // The same id sent twice at once: the loser reads the winner's row.
    if (isUniqueViolation(error))
      return (await existing(db, id, hash)) ?? accessError(409, "CREDENTIAL_CONFLICT", "This credential id is taken");
    throw error;
  }
  return { status: 202, body: await view(db, id) };
}

export async function getCredential(db: Db, id: string): Promise<AccessReply> {
  const found = UUID.test(id) ? await view(db, id.toLowerCase()) : null;
  return found ? { status: 200, body: found } : accessError(404, "CREDENTIAL_NOT_FOUND", "No such credential");
}

async function findCredential(db: Db, id: string) {
  if (!UUID.test(id)) return undefined;
  const [c] = await db
    .select({ credential: accessCredentials, cabinCode: cabins.cabinCode })
    .from(accessCredentials)
    .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
    .where(eq(accessCredentials.id, id.toLowerCase()));
  return c;
}

/** Revoked, or a revoke-now in progress: no more changes (§4.4, §4.5). An at_end revoke still allows them until the end. */
const closed = (c: typeof accessCredentials.$inferSelect) => c.revokedAt !== null || c.revokeWhen === "now";

/**
 * PUT /credentials/{id}/access-points/{accessPoint} (§4.4): the bed gets the door's value, from now until the
 * credential's end (the worker sends it after the door; one job per Bridge). Adding what is already there is a no-op.
 */
export async function addAccessPoint(
  db: Db,
  input: { id: string; accessPoint: string; actor: string },
  deps: { now: Date },
): Promise<AccessReply> {
  if (!ORDER.includes(input.accessPoint as AccessPointName))
    return accessError(400, "VALIDATION", 'accessPoint: "door" or "bed"');
  const ap = input.accessPoint as AccessPointName;
  const c = await findCredential(db, input.id);
  if (!c) return accessError(404, "CREDENTIAL_NOT_FOUND", "No such credential");
  if (closed(c.credential)) return accessError(409, "CREDENTIAL_REVOKED", "This credential is revoked");
  const id = c.credential.id;
  const has = async (d: Db) =>
    (
      await d
        .select({ id: accessPoints.id })
        .from(accessPoints)
        .where(and(eq(accessPoints.credentialId, id), eq(accessPoints.accessPoint, ap)))
    ).length > 0;
  if (await has(db)) return { status: 200, body: await view(db, id) };
  const deviceId = (await cabinDevices(db, c.credential.cabinId)).accessPoints[ap];
  if (!deviceId) return accessError(422, "ACCESS_POINT_MISSING", `This cabin has no ${ap} lock`);
  const key = getPinKey();
  if (!key) return accessError(503, "UNAVAILABLE", "The PIN vault is not configured", true);

  await db.transaction(async (t) => {
    const tx = t as unknown as Db;
    await tx.execute(sql`select pg_advisory_xact_lock(${CABIN_LOCK}, ${c.credential.cabinId})`);
    if (await has(tx)) return;
    // Same value as the door (PMS decision 2026-09-29). An offline door PIN, or a cabin offline now, is plan step 8.
    const [door] = await tx
      .select({ ciphertext: pins.ciphertext, deviceId: pins.deviceId })
      .from(accessPoints)
      .innerJoin(pins, eq(pins.id, accessPoints.pinId))
      .where(and(eq(accessPoints.credentialId, id), eq(accessPoints.accessPoint, "door")));
    const pin = decryptPin(door.ciphertext, door.deviceId, key);
    const [row] = await tx
      .insert(pins)
      .values(
        vaultRow(
          {
            deviceId,
            kind: "custom",
            pinType: "4",
            pin,
            accessName: c.credential.label,
            startAt: deps.now.toISOString(),
            endAt: c.credential.validUntil.toISOString(),
            actor: input.actor,
          },
          key,
        ),
      )
      .returning({ id: pins.id });
    await tx.insert(accessPoints).values({
      credentialId: id,
      accessPoint: ap,
      deviceId,
      pinId: row.id,
      status: "pending",
      nextAction: "create",
      since: deps.now,
    });
  });
  return { status: 202, body: await view(db, id) };
}

/**
 * PUT /credentials/{id}/window (§4.5): a new end for every access point. An installed PIN is deleted and written again
 * with the same value (igloohome can't edit one, HW EXP-20260929-01); one not sent yet simply goes with the new end.
 * credential.window_changed follows once every access point holds it.
 */
export async function changeWindow(
  db: Db,
  input: { id: string; body: unknown; actor: string },
  deps: { now: Date },
): Promise<AccessReply> {
  const raw = (input.body as { validUntil?: unknown } | null)?.validUntil;
  if (typeof raw !== "string" || !TIME.test(raw) || Number.isNaN(Date.parse(raw)))
    return accessError(400, "VALIDATION", "validUntil: RFC 3339 with an offset");
  const c = await findCredential(db, input.id);
  if (!c) return accessError(404, "CREDENTIAL_NOT_FOUND", "No such credential");
  if (closed(c.credential)) return accessError(409, "CREDENTIAL_REVOKED", "This credential is revoked");
  const { credential } = c;
  const validUntil = new Date(raw);
  const windowError = checkWindow({ validFrom: credential.validFrom, validUntil } as IssueRequest, deps.now);
  if (windowError) return accessError(422, "WINDOW_INVALID", windowError);
  if (validUntil.getTime() === credential.validUntil.getTime())
    return { status: 200, body: await view(db, credential.id) };
  // An offline PIN can't be shortened while the cabin is offline: its window is fixed by the vendor (§4.9).
  const offlinePins = await db
    .select({ until: accessPoints.effectiveUntil })
    .from(accessPoints)
    .where(
      and(
        eq(accessPoints.credentialId, credential.id),
        eq(accessPoints.method, "offline"),
        eq(accessPoints.status, "installed"),
      ),
    );
  if (offlinePins.some((p) => p.until && validUntil < p.until))
    return accessError(422, "WINDOW_INVALID", "An offline PIN's end can't be moved earlier than it already covers");

  const outcome = await db.transaction(async (t) => {
    const tx = t as unknown as Db;
    await tx.execute(sql`select pg_advisory_xact_lock(${CABIN_LOCK}, ${credential.cabinId})`);
    const overlap = await tx
      .select({ id: accessCredentials.id })
      .from(accessCredentials)
      .where(
        and(
          eq(accessCredentials.cabinId, credential.cabinId),
          ne(accessCredentials.id, credential.id),
          isNull(accessCredentials.revokedAt),
          lt(accessCredentials.validFrom, validUntil),
          gt(accessCredentials.validUntil, credential.validFrom),
        ),
      );
    if (overlap.length > 0) return "overlap" as const;
    await tx
      .update(accessCredentials)
      .set({ validUntil, windowChangeOpen: true })
      .where(eq(accessCredentials.id, credential.id));
    const aps = await tx.select().from(accessPoints).where(eq(accessPoints.credentialId, credential.id));
    if (aps.length)
      await tx
        .update(pins)
        .set({ endAt: validUntil.toISOString() })
        .where(
          inArray(
            pins.id,
            aps.map((a) => a.pinId),
          ),
        );
    // Installed: delete, then write again. Pending or already updating: the next write reads the new end, and a write
    // in flight with the old end is rewritten once the lock answers (worker `wrote`).
    // An offline PIN stays as it is; the worker adds the next part before it ends (offline.ts).
    await tx
      .update(accessPoints)
      .set({ status: "updating", nextAction: "delete", nextTryAt: null, since: deps.now })
      .where(
        and(
          eq(accessPoints.credentialId, credential.id),
          eq(accessPoints.status, "installed"),
          eq(accessPoints.method, "standard"),
        ),
      );
    await audit(
      input.actor,
      "credential.window_change_requested",
      c.cabinCode ?? undefined,
      `credential ${credential.id}: until ${validUntil.toISOString()}`,
      tx,
    );
    return "changed" as const;
  });
  if (outcome === "overlap")
    return accessError(409, "CABIN_HAS_ACTIVE_CREDENTIAL", "This cabin already has a credential in that window");
  return { status: 202, body: await view(db, credential.id) };
}

const REASONS = ["checkout", "cancel", "lost_pin", "other"];

/**
 * POST /credentials/{id}/revoke (§4.6). `now`: every lock that holds the PIN deletes it; an access point that never got
 * it is revoked at once. `at_end`: nothing is sent; the lock refuses the PIN after its end on its own (HW E-X6), and
 * the worker marks it revoked then. A `now` within a minute of the end is treated as `at_end`; `now` upgrades `at_end`.
 */
export async function revokeCredential(
  db: Db,
  input: { id: string; body: unknown; actor: string },
  deps: { now: Date },
): Promise<AccessReply> {
  const b = (input.body ?? {}) as { reason?: unknown; when?: unknown };
  if (typeof b.reason !== "string" || !REASONS.includes(b.reason))
    return accessError(400, "VALIDATION", `reason: ${REASONS.join(", ")}`);
  if (b.when !== "now" && b.when !== "at_end") return accessError(400, "VALIDATION", 'when: "now" or "at_end"');
  const c = await findCredential(db, input.id);
  if (!c) return accessError(404, "CREDENTIAL_NOT_FOUND", "No such credential");
  const { credential } = c;
  const when = b.when === "now" && credential.validUntil.getTime() - deps.now.getTime() <= MINUTE ? "at_end" : b.when;
  if (
    credential.revokedAt ||
    credential.revokeWhen === "now" ||
    (when === "at_end" && credential.revokeWhen === "at_end")
  )
    return { status: 200, body: await view(db, credential.id) };

  await db.transaction(async (t) => {
    const tx = t as unknown as Db;
    await tx
      .update(accessCredentials)
      .set({ revokeWhen: when, revokeReason: b.reason as string })
      .where(eq(accessCredentials.id, credential.id));
    await audit(
      input.actor,
      "credential.revoke_requested",
      c.cabinCode ?? undefined,
      `credential ${credential.id}: ${b.reason as string}, ${when}`,
      tx,
    );
    if (when === "at_end") {
      if (credential.validUntil <= deps.now) {
        await tx
          .update(accessPoints)
          .set({ status: "revoked", nextAction: null, since: deps.now })
          .where(and(eq(accessPoints.credentialId, credential.id), ne(accessPoints.status, "revoked")));
        await finishRevokeIfDone(tx, credential.id, deps.now, "end_enforced_by_lock");
      }
      return;
    }
    for (const ap of await tx.select().from(accessPoints).where(eq(accessPoints.credentialId, credential.id))) {
      if (ap.status === "revoked") continue;
      // Next action "create" = the PIN is not on the lock (never sent, refused, or deleted for a window change). A pending access point
      // handed over to the offline PIN is ended like a failed one: nothing more is sent for it, and the offline PIN is not issued yet.
      if (ap.nextAction === "create" || ap.status === "failed" || (ap.status === "pending" && ap.fallbackReason)) {
        await tx
          .update(accessPoints)
          .set({ status: "revoked", nextAction: null, since: deps.now })
          .where(eq(accessPoints.id, ap.id));
        await tx.update(pins).set({ revokedAt: deps.now, revokedBy: input.actor }).where(eq(pins.id, ap.pinId));
        continue;
      }
      // On the lock, or a job in flight: delete it (after the lock answers, if a job is in flight).
      await tx
        .update(accessPoints)
        .set({
          status: "revoking",
          nextAction: ap.status === "installed" ? "delete" : ap.nextAction,
          nextTryAt: null,
          since: deps.now,
        })
        .where(eq(accessPoints.id, ap.id));
    }
    await finishRevokeIfDone(tx, credential.id, deps.now, "removed");
  });
  return { status: 202, body: await view(db, credential.id) };
}

/**
 * GET /credentials/{id}/secret (§4.7): the PIN of every access point the lock confirmed. Scope credentials:reveal;
 * every call is audited with the actor (never the value). PMS reads it once, after credential.installed.
 */
export async function revealCredential(db: Db, id: string, actor: string): Promise<AccessReply> {
  const [c] = UUID.test(id)
    ? await db
        .select({ credential: accessCredentials, cabinCode: cabins.cabinCode })
        .from(accessCredentials)
        .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
        .where(eq(accessCredentials.id, id.toLowerCase()))
    : [];
  if (!c) return accessError(404, "CREDENTIAL_NOT_FOUND", "No such credential");
  if (c.credential.revokedAt) return accessError(410, "CREDENTIAL_REVOKED", "This credential is revoked");
  const aps = await db
    .select({
      accessPoint: accessPoints.accessPoint,
      method: accessPoints.method,
      ciphertext: pins.ciphertext,
      deviceId: pins.deviceId,
    })
    .from(accessPoints)
    .innerJoin(pins, eq(pins.id, accessPoints.pinId))
    .where(and(eq(accessPoints.credentialId, c.credential.id), inArray(accessPoints.status, ["installed", "updating"])))
    .orderBy(asc(accessPoints.id));
  if (aps.length === 0)
    return accessError(
      409,
      "NOT_INSTALLED",
      "No access point has confirmed the PIN yet; wait for credential.installed",
      true,
    );
  const key = getPinKey();
  if (!key) return accessError(503, "UNAVAILABLE", "The PIN vault is not configured", true);
  const values = aps.map((a) => ({
    accessPoint: a.accessPoint,
    pin: decryptPin(a.ciphertext, a.deviceId, key),
    method: a.method,
  }));
  await audit(
    actor,
    "credential.revealed",
    c.cabinCode ?? undefined,
    `credential ${c.credential.id}: ${aps.map((a) => a.accessPoint).join(", ")}`,
    db,
  );
  return { status: 200, body: { credentialId: c.credential.id, values } };
}

function parse(body: unknown): IssueRequest | string {
  if (typeof body !== "object" || body === null) return "The body must be a JSON object";
  const b = body as Record<string, unknown>;
  if (typeof b.cabinCode !== "string" || !b.cabinCode) return "cabinCode is required";
  if (typeof b.holderRef !== "string" || !HOLDER.test(b.holderRef))
    return "holderRef: 1–100 letters, digits or . : _ -";
  if (typeof b.label !== "string" || !LABEL.test(b.label))
    return "label: 1–32 letters, digits, blanks or . _ - (a booking code, never a guest name)";
  if (typeof b.validFrom !== "string" || !TIME.test(b.validFrom) || Number.isNaN(Date.parse(b.validFrom)))
    return "validFrom: RFC 3339 with an offset";
  if (typeof b.validUntil !== "string" || !TIME.test(b.validUntil) || Number.isNaN(Date.parse(b.validUntil)))
    return "validUntil: RFC 3339 with an offset";
  const aps = b.accessPoints;
  if (
    !Array.isArray(aps) ||
    aps.some((a) => !ORDER.includes(a)) ||
    new Set(aps).size !== aps.length ||
    !aps.includes("door")
  )
    return 'accessPoints: "door", optionally with "bed"';
  return {
    cabinCode: b.cabinCode.toUpperCase(),
    holderRef: b.holderRef,
    label: b.label,
    validFrom: new Date(b.validFrom),
    validUntil: new Date(b.validUntil),
    accessPoints: ORDER.filter((ap) => aps.includes(ap)),
  };
}

/** Contract §3: whole minutes; a past start means the current minute; at least 5 minutes left; the end not past. */
function checkWindow(r: IssueRequest, now: Date): string | undefined {
  if (r.validFrom.getTime() % MINUTE !== 0 || r.validUntil.getTime() % MINUTE !== 0) return "Windows are whole minutes";
  if (r.validUntil <= r.validFrom) return "validUntil must be after validFrom";
  if (r.validUntil <= now) return "validUntil is in the past";
  const effectiveStart = Math.max(r.validFrom.getTime(), Math.floor(now.getTime() / MINUTE) * MINUTE);
  if (r.validUntil.getTime() - effectiveStart < MIN_WINDOW)
    return "The window must be at least 5 minutes from its effective start";
  return undefined;
}

const requestHash = (r: IssueRequest) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        r.cabinCode,
        r.holderRef,
        r.label,
        r.validFrom.toISOString(),
        r.validUntil.toISOString(),
        r.accessPoints,
      ]),
    )
    .digest("hex");

async function existing(db: Db, id: string, hash: string): Promise<AccessReply | undefined> {
  const [row] = await db
    .select({ hash: accessCredentials.requestHash })
    .from(accessCredentials)
    .where(eq(accessCredentials.id, id));
  if (!row) return undefined;
  if (row.hash !== hash)
    return accessError(409, "CREDENTIAL_CONFLICT", "This credential id was issued with a different body");
  return { status: 200, body: await view(db, id) };
}

/** Enabled devices of the cabin, and which of them is each access point (the same rule as GET /cabins). */
export async function cabinDevices(db: Db, cabinId: number) {
  const rows = await db
    .select({ deviceId: managedDevices.deviceId, role: managedDevices.role })
    .from(managedDevices)
    .where(and(eq(managedDevices.cabinId, cabinId), eq(managedDevices.status, "enabled")))
    .orderBy(asc(managedDevices.id));
  const first = (role: string) => rows.find((r) => r.role === role)?.deviceId;
  const accessPoints: Partial<Record<AccessPointName, string>> = { door: first("door_lock") };
  if (first("switch")) accessPoints.bed = first("keypad");
  return { all: rows.map((r) => r.deviceId), accessPoints, bridge: first("bridge") };
}

/** The standard PIN's length (CEO decision, 2026-10-13); igloohome's Bridge job takes 4–6 digits (DOC, research D7). */
const STANDARD_PIN_DIGITS = 4;

/**
 * D5: The Access Platform picks the value. STANDARD_PIN_DIGITS random digits, not easy to guess, and held by no device of the cabin
 * (vault rows not revoked), so adding the bed later can't collide with a value already on the keypad.
 */
export async function freshPin(
  tx: Db,
  deviceIds: string[],
  random = () => String(randomInt(0, 10 ** STANDARD_PIN_DIGITS)).padStart(STANDARD_PIN_DIGITS, "0"),
): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const pin = random();
    if (isEasyPin(pin)) continue;
    const taken = await tx
      .select({ id: pins.id })
      .from(pins)
      .where(
        and(inArray(pins.deviceId, deviceIds), eq(pins.fingerprint, vaultFingerprint(pin)), isNull(pins.revokedAt)),
      )
      .limit(1);
    if (taken.length === 0) return pin;
  }
  throw new Error("No free PIN value after 20 tries");
}

// Contract §4.8: the credential's status is its least advanced access point's.
const ADVANCE: AccessStatus[] = ["failed", "unknown", "pending", "updating", "installed", "revoking", "revoked"];
export const credentialStatus = (aps: { status: AccessStatus }[]) =>
  ADVANCE.find((s) => aps.some((a) => a.status === s)) ?? "pending";

async function view(db: Db, id: string) {
  const [c] = await db
    .select({ credential: accessCredentials, cabinCode: cabins.cabinCode })
    .from(accessCredentials)
    .innerJoin(cabins, eq(cabins.id, accessCredentials.cabinId))
    .where(eq(accessCredentials.id, id));
  if (!c) return null;
  const aps = await db
    .select()
    .from(accessPoints)
    .where(eq(accessPoints.credentialId, id))
    .orderBy(asc(accessPoints.id));
  const status = credentialStatus(aps);
  return {
    credentialId: c.credential.id,
    cabinCode: c.cabinCode,
    holderRef: c.credential.holderRef,
    validFrom: c.credential.validFrom.toISOString(),
    validUntil: c.credential.validUntil.toISOString(),
    status,
    accessPoints: aps.map((a) => ({
      accessPoint: a.accessPoint,
      status: a.status,
      method: a.method,
      ...(a.effectiveFrom && { effectiveFrom: a.effectiveFrom.toISOString() }),
      ...(a.effectiveUntil && { effectiveUntil: a.effectiveUntil.toISOString() }),
      since: a.since.toISOString(),
    })),
    revokeAt: c.credential.revokeWhen === "at_end" ? c.credential.validUntil.toISOString() : null,
    lastUsedAt:
      aps
        .reduce<Date | null>(
          (newest, a) => (a.lastUsedAt && (!newest || a.lastUsedAt > newest) ? a.lastUsedAt : newest),
          null,
        )
        ?.toISOString() ?? null,
  };
}
