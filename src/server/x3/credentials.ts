import "server-only";

import { createHash, randomInt } from "node:crypto";

import { and, asc, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";

import { isEasyPin } from "@/lib/pin-job-rules";

import { getPinKey } from "../config";
import { decryptPin } from "../crypto/pin-cipher";
import { vaultFingerprint, vaultRow } from "../application/pin-vault";
import { isUniqueViolation, type Db } from "../storage/db";
import { managedDevices, pins, spaces, x3AccessPoints, x3Credentials, type X3AccessPointName, type X3Status } from "../storage/schema";
import { audit } from "../users";
import { x3Error, type X3Reply } from "./http";
import { finishRevokeIfDone } from "./lifecycle";

// PUT /credentials/{id} and GET /credentials/{id} (docs/contracts/access-platform-v1.md §3, §4.3, §4.8). Accepting a credential
// only writes intent: the credential, one access point row per lock (status pending) and the PIN in the vault. The
// worker (plan step 5) does the lock work and reports it as events.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOLDER = /^[\w.:-]{1,100}$/;
const LABEL = /^[A-Za-z0-9 _.-]{1,32}$/; // becomes the lock's access name: a booking code, never a guest name
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/; // RFC 3339 with an offset
const ORDER: X3AccessPointName[] = ["door", "bed"];
const MINUTE = 60_000;
const MIN_WINDOW = 5 * MINUTE;
const CABIN_LOCK = 7_431_004; // with the space id: one issue at a time per cabin, so two overlapping stays can't both pass

export interface IssueDeps {
  now: Date;
  randomPin?: () => string; // tests
}

interface IssueRequest {
  cabinRef: string;
  holderRef: string;
  label: string;
  validFrom: Date;
  validUntil: Date;
  accessPoints: X3AccessPointName[];
}

export async function issueCredential(db: Db, input: { id: string; body: unknown; actor: string; client: string }, deps: IssueDeps): Promise<X3Reply> {
  if (!UUID.test(input.id)) return x3Error(400, "VALIDATION", "credentialId must be a UUID");
  const parsed = parse(input.body);
  if (typeof parsed === "string") return x3Error(400, "VALIDATION", parsed);
  const windowError = checkWindow(parsed, deps.now);
  if (windowError) return x3Error(422, "WINDOW_INVALID", windowError);
  const key = getPinKey();
  if (!key) return x3Error(503, "UNAVAILABLE", "The PIN vault is not configured", true);

  const id = input.id.toLowerCase();
  const hash = requestHash(parsed);
  const repeat = await existing(db, id, hash);
  if (repeat) return repeat;

  const [space] = await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.ref, parsed.cabinRef));
  if (!space) return x3Error(404, "CABIN_NOT_FOUND", "No such cabin");
  const devices = await cabinDevices(db, space.id);
  const missing = parsed.accessPoints.find((ap) => !devices.accessPoints[ap]);
  if (missing) return x3Error(422, "ACCESS_POINT_MISSING", `This cabin has no ${missing} lock`);

  try {
    const outcome = await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      await tx.execute(sql`select pg_advisory_xact_lock(${CABIN_LOCK}, ${space.id})`);
      const overlap = await tx
        .select({ id: x3Credentials.id })
        .from(x3Credentials)
        .where(and(eq(x3Credentials.spaceId, space.id), isNull(x3Credentials.revokedAt), lt(x3Credentials.validFrom, parsed.validUntil), gt(x3Credentials.validUntil, parsed.validFrom)));
      if (overlap.length > 0) return "overlap" as const;

      const pin = await freshPin(tx, devices.all, deps.randomPin);
      await tx.insert(x3Credentials).values({
        id,
        spaceId: space.id,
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
          .values(vaultRow({ deviceId, kind: "custom", pinType: "4", pin, accessName: parsed.label, startAt: parsed.validFrom.toISOString(), endAt: parsed.validUntil.toISOString(), actor: input.actor }, key))
          .returning({ id: pins.id });
        await tx.insert(x3AccessPoints).values({ credentialId: id, accessPoint: ap, deviceId, pinId: row.id, status: "pending", nextAction: "create", since: deps.now });
      }
      return "created" as const;
    });
    if (outcome === "overlap") return x3Error(409, "CABIN_HAS_ACTIVE_CREDENTIAL", "This cabin already has a credential in that window");
  } catch (error) {
    // The same id sent twice at once: the loser reads the winner's row.
    if (isUniqueViolation(error)) return (await existing(db, id, hash)) ?? x3Error(409, "CREDENTIAL_CONFLICT", "This credential id is taken");
    throw error;
  }
  return { status: 202, body: await view(db, id) };
}

export async function getCredential(db: Db, id: string): Promise<X3Reply> {
  const found = UUID.test(id) ? await view(db, id.toLowerCase()) : null;
  return found ? { status: 200, body: found } : x3Error(404, "CREDENTIAL_NOT_FOUND", "No such credential");
}

async function findCredential(db: Db, id: string) {
  if (!UUID.test(id)) return undefined;
  const [c] = await db.select({ credential: x3Credentials, cabinRef: spaces.ref }).from(x3Credentials).innerJoin(spaces, eq(spaces.id, x3Credentials.spaceId)).where(eq(x3Credentials.id, id.toLowerCase()));
  return c;
}

/** Revoked, or a revoke-now in progress: no more changes (§4.4, §4.5). An at_end revoke still allows them until the end. */
const closed = (c: typeof x3Credentials.$inferSelect) => c.revokedAt !== null || c.revokeWhen === "now";

/**
 * PUT /credentials/{id}/access-points/{accessPoint} (§4.4): the bed gets the door's value, from now until the
 * credential's end (the worker sends it after the door; one job per Bridge). Adding what is already there is a no-op.
 */
export async function addAccessPoint(db: Db, input: { id: string; accessPoint: string; actor: string }, deps: { now: Date }): Promise<X3Reply> {
  if (!ORDER.includes(input.accessPoint as X3AccessPointName)) return x3Error(400, "VALIDATION", 'accessPoint: "door" or "bed"');
  const ap = input.accessPoint as X3AccessPointName;
  const c = await findCredential(db, input.id);
  if (!c) return x3Error(404, "CREDENTIAL_NOT_FOUND", "No such credential");
  if (closed(c.credential)) return x3Error(409, "CREDENTIAL_REVOKED", "This credential is revoked");
  const id = c.credential.id;
  const has = async (d: Db) => (await d.select({ id: x3AccessPoints.id }).from(x3AccessPoints).where(and(eq(x3AccessPoints.credentialId, id), eq(x3AccessPoints.accessPoint, ap)))).length > 0;
  if (await has(db)) return { status: 200, body: await view(db, id) };
  const deviceId = (await cabinDevices(db, c.credential.spaceId)).accessPoints[ap];
  if (!deviceId) return x3Error(422, "ACCESS_POINT_MISSING", `This cabin has no ${ap} lock`);
  const key = getPinKey();
  if (!key) return x3Error(503, "UNAVAILABLE", "The PIN vault is not configured", true);

  await db.transaction(async (t) => {
    const tx = t as unknown as Db;
    await tx.execute(sql`select pg_advisory_xact_lock(${CABIN_LOCK}, ${c.credential.spaceId})`);
    if (await has(tx)) return;
    // Same value as the door (AU decision 2026-09-29). An offline door PIN, or a cabin offline now, is plan step 8.
    const [door] = await tx
      .select({ ciphertext: pins.ciphertext, deviceId: pins.deviceId })
      .from(x3AccessPoints)
      .innerJoin(pins, eq(pins.id, x3AccessPoints.pinId))
      .where(and(eq(x3AccessPoints.credentialId, id), eq(x3AccessPoints.accessPoint, "door")));
    const pin = decryptPin(door.ciphertext, door.deviceId, key);
    const [row] = await tx
      .insert(pins)
      .values(vaultRow({ deviceId, kind: "custom", pinType: "4", pin, accessName: c.credential.label, startAt: deps.now.toISOString(), endAt: c.credential.validUntil.toISOString(), actor: input.actor }, key))
      .returning({ id: pins.id });
    await tx.insert(x3AccessPoints).values({ credentialId: id, accessPoint: ap, deviceId, pinId: row.id, status: "pending", nextAction: "create", since: deps.now });
  });
  return { status: 202, body: await view(db, id) };
}

/**
 * PUT /credentials/{id}/window (§4.5): a new end for every access point. An installed PIN is deleted and written again
 * with the same value (igloohome can't edit one, HW EXP-20260929-01); one not sent yet simply goes with the new end.
 * credential.window_changed follows once every access point holds it.
 */
export async function changeWindow(db: Db, input: { id: string; body: unknown; actor: string }, deps: { now: Date }): Promise<X3Reply> {
  const raw = (input.body as { validUntil?: unknown } | null)?.validUntil;
  if (typeof raw !== "string" || !TIME.test(raw) || Number.isNaN(Date.parse(raw))) return x3Error(400, "VALIDATION", "validUntil: RFC 3339 with an offset");
  const c = await findCredential(db, input.id);
  if (!c) return x3Error(404, "CREDENTIAL_NOT_FOUND", "No such credential");
  if (closed(c.credential)) return x3Error(409, "CREDENTIAL_REVOKED", "This credential is revoked");
  const { credential } = c;
  const validUntil = new Date(raw);
  const windowError = checkWindow({ validFrom: credential.validFrom, validUntil } as IssueRequest, deps.now);
  if (windowError) return x3Error(422, "WINDOW_INVALID", windowError);
  if (validUntil.getTime() === credential.validUntil.getTime()) return { status: 200, body: await view(db, credential.id) };
  // An offline PIN can't be shortened while the cabin is offline: its window is fixed by the vendor (§4.9).
  const offlinePins = await db.select({ until: x3AccessPoints.effectiveUntil }).from(x3AccessPoints).where(and(eq(x3AccessPoints.credentialId, credential.id), eq(x3AccessPoints.method, "offline"), eq(x3AccessPoints.status, "installed")));
  if (offlinePins.some((p) => p.until && validUntil < p.until)) return x3Error(422, "WINDOW_INVALID", "An offline PIN's end can't be moved earlier than it already covers");

  const outcome = await db.transaction(async (t) => {
    const tx = t as unknown as Db;
    await tx.execute(sql`select pg_advisory_xact_lock(${CABIN_LOCK}, ${credential.spaceId})`);
    const overlap = await tx
      .select({ id: x3Credentials.id })
      .from(x3Credentials)
      .where(and(eq(x3Credentials.spaceId, credential.spaceId), ne(x3Credentials.id, credential.id), isNull(x3Credentials.revokedAt), lt(x3Credentials.validFrom, validUntil), gt(x3Credentials.validUntil, credential.validFrom)));
    if (overlap.length > 0) return "overlap" as const;
    await tx.update(x3Credentials).set({ validUntil, windowChangeOpen: true }).where(eq(x3Credentials.id, credential.id));
    const aps = await tx.select().from(x3AccessPoints).where(eq(x3AccessPoints.credentialId, credential.id));
    if (aps.length) await tx.update(pins).set({ endAt: validUntil.toISOString() }).where(inArray(pins.id, aps.map((a) => a.pinId)));
    // Installed: delete, then write again. Pending or already updating: the next write reads the new end, and a write
    // in flight with the old end is rewritten once the lock answers (worker `wrote`).
    // An offline PIN stays as it is; the worker adds the next part before it ends (offline.ts).
    await tx
      .update(x3AccessPoints)
      .set({ status: "updating", nextAction: "delete", nextTryAt: null, since: deps.now })
      .where(and(eq(x3AccessPoints.credentialId, credential.id), eq(x3AccessPoints.status, "installed"), eq(x3AccessPoints.method, "standard")));
    return "changed" as const;
  });
  if (outcome === "overlap") return x3Error(409, "CABIN_HAS_ACTIVE_CREDENTIAL", "This cabin already has a credential in that window");
  return { status: 202, body: await view(db, credential.id) };
}

const REASONS = ["checkout", "cancel", "lost_pin", "other"];

/**
 * POST /credentials/{id}/revoke (§4.6). `now`: every lock that holds the PIN deletes it; an access point that never got
 * it is revoked at once. `at_end`: nothing is sent; the lock refuses the PIN after its end on its own (HW E-X6), and
 * the worker marks it revoked then. A `now` within a minute of the end is treated as `at_end`; `now` upgrades `at_end`.
 */
export async function revokeCredential(db: Db, input: { id: string; body: unknown; actor: string }, deps: { now: Date }): Promise<X3Reply> {
  const b = (input.body ?? {}) as { reason?: unknown; when?: unknown };
  if (typeof b.reason !== "string" || !REASONS.includes(b.reason)) return x3Error(400, "VALIDATION", `reason: ${REASONS.join(", ")}`);
  if (b.when !== "now" && b.when !== "at_end") return x3Error(400, "VALIDATION", 'when: "now" or "at_end"');
  const c = await findCredential(db, input.id);
  if (!c) return x3Error(404, "CREDENTIAL_NOT_FOUND", "No such credential");
  const { credential } = c;
  const when = b.when === "now" && credential.validUntil.getTime() - deps.now.getTime() <= MINUTE ? "at_end" : b.when;
  if (credential.revokedAt || credential.revokeWhen === "now" || (when === "at_end" && credential.revokeWhen === "at_end")) return { status: 200, body: await view(db, credential.id) };

  await db.transaction(async (t) => {
    const tx = t as unknown as Db;
    await tx.update(x3Credentials).set({ revokeWhen: when, revokeReason: b.reason as string }).where(eq(x3Credentials.id, credential.id));
    if (when === "at_end") {
      if (credential.validUntil <= deps.now) {
        await tx.update(x3AccessPoints).set({ status: "revoked", nextAction: null, since: deps.now }).where(and(eq(x3AccessPoints.credentialId, credential.id), ne(x3AccessPoints.status, "revoked")));
        await finishRevokeIfDone(tx, credential.id, deps.now, "end_enforced_by_lock");
      }
      return;
    }
    for (const ap of await tx.select().from(x3AccessPoints).where(eq(x3AccessPoints.credentialId, credential.id))) {
      if (ap.status === "revoked") continue;
      // Next action "create" = the PIN is not on the lock (never sent, refused, or deleted for a window change).
      if (ap.nextAction === "create" || ap.status === "failed") {
        await tx.update(x3AccessPoints).set({ status: "revoked", nextAction: null, since: deps.now }).where(eq(x3AccessPoints.id, ap.id));
        await tx.update(pins).set({ revokedAt: deps.now, revokedBy: input.actor }).where(eq(pins.id, ap.pinId));
        continue;
      }
      // On the lock, or a job in flight: delete it (after the lock answers, if a job is in flight).
      await tx
        .update(x3AccessPoints)
        .set({ status: "revoking", nextAction: ap.status === "installed" ? "delete" : ap.nextAction, nextTryAt: null, since: deps.now })
        .where(eq(x3AccessPoints.id, ap.id));
    }
    await finishRevokeIfDone(tx, credential.id, deps.now, "removed");
  });
  return { status: 202, body: await view(db, credential.id) };
}

/**
 * GET /credentials/{id}/secret (§4.7): the PIN of every access point the lock confirmed. Scope credentials:reveal;
 * every call is audited with the actor (never the value). AU reads it once, after credential.installed.
 */
export async function revealCredential(db: Db, id: string, actor: string): Promise<X3Reply> {
  const [c] = UUID.test(id)
    ? await db.select({ credential: x3Credentials, cabinRef: spaces.ref }).from(x3Credentials).innerJoin(spaces, eq(spaces.id, x3Credentials.spaceId)).where(eq(x3Credentials.id, id.toLowerCase()))
    : [];
  if (!c) return x3Error(404, "CREDENTIAL_NOT_FOUND", "No such credential");
  if (c.credential.revokedAt) return x3Error(410, "CREDENTIAL_REVOKED", "This credential is revoked");
  const aps = await db
    .select({ accessPoint: x3AccessPoints.accessPoint, method: x3AccessPoints.method, ciphertext: pins.ciphertext, deviceId: pins.deviceId })
    .from(x3AccessPoints)
    .innerJoin(pins, eq(pins.id, x3AccessPoints.pinId))
    .where(and(eq(x3AccessPoints.credentialId, c.credential.id), inArray(x3AccessPoints.status, ["installed", "updating"])))
    .orderBy(asc(x3AccessPoints.id));
  if (aps.length === 0) return x3Error(409, "NOT_INSTALLED", "No access point has confirmed the PIN yet; wait for credential.installed", true);
  const key = getPinKey();
  if (!key) return x3Error(503, "UNAVAILABLE", "The PIN vault is not configured", true);
  const values = aps.map((a) => ({ accessPoint: a.accessPoint, pin: decryptPin(a.ciphertext, a.deviceId, key), method: a.method }));
  await audit(actor, "x3.reveal", c.cabinRef ?? undefined, `credential ${c.credential.id}: ${aps.map((a) => a.accessPoint).join(", ")}`, db);
  return { status: 200, body: { credentialId: c.credential.id, values } };
}

function parse(body: unknown): IssueRequest | string {
  if (typeof body !== "object" || body === null) return "The body must be a JSON object";
  const b = body as Record<string, unknown>;
  if (typeof b.cabinRef !== "string" || !b.cabinRef) return "cabinRef is required";
  if (typeof b.holderRef !== "string" || !HOLDER.test(b.holderRef)) return "holderRef: 1–100 letters, digits or . : _ -";
  if (typeof b.label !== "string" || !LABEL.test(b.label)) return "label: 1–32 letters, digits, spaces or . _ - (a booking code, never a guest name)";
  if (typeof b.validFrom !== "string" || !TIME.test(b.validFrom) || Number.isNaN(Date.parse(b.validFrom))) return "validFrom: RFC 3339 with an offset";
  if (typeof b.validUntil !== "string" || !TIME.test(b.validUntil) || Number.isNaN(Date.parse(b.validUntil))) return "validUntil: RFC 3339 with an offset";
  const aps = b.accessPoints;
  if (!Array.isArray(aps) || aps.some((a) => !ORDER.includes(a)) || new Set(aps).size !== aps.length || !aps.includes("door"))
    return 'accessPoints: "door", optionally with "bed"';
  return {
    cabinRef: b.cabinRef.toUpperCase(),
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
  if (r.validUntil.getTime() - effectiveStart < MIN_WINDOW) return "The window must be at least 5 minutes from its effective start";
  return undefined;
}

const requestHash = (r: IssueRequest) =>
  createHash("sha256")
    .update(JSON.stringify([r.cabinRef, r.holderRef, r.label, r.validFrom.toISOString(), r.validUntil.toISOString(), r.accessPoints]))
    .digest("hex");

async function existing(db: Db, id: string, hash: string): Promise<X3Reply | undefined> {
  const [row] = await db.select({ hash: x3Credentials.requestHash }).from(x3Credentials).where(eq(x3Credentials.id, id));
  if (!row) return undefined;
  if (row.hash !== hash) return x3Error(409, "CREDENTIAL_CONFLICT", "This credential id was issued with a different body");
  return { status: 200, body: await view(db, id) };
}

/** Enabled devices of the cabin, and which of them is each access point (the same rule as GET /cabins). */
export async function cabinDevices(db: Db, spaceId: number) {
  const rows = await db
    .select({ deviceId: managedDevices.deviceId, role: managedDevices.role })
    .from(managedDevices)
    .where(and(eq(managedDevices.spaceId, spaceId), eq(managedDevices.status, "enabled")))
    .orderBy(asc(managedDevices.id));
  const first = (role: string) => rows.find((r) => r.role === role)?.deviceId;
  const accessPoints: Partial<Record<X3AccessPointName, string>> = { door: first("door_lock") };
  if (first("switch")) accessPoints.bed = first("keypad");
  return { all: rows.map((r) => r.deviceId), accessPoints };
}

/**
 * D5: iot-pms picks the value. 6 random digits, not easy to guess, and held by no device of the cabin (vault rows not
 * revoked), so adding the bed later can't collide with a value already on the keypad.
 */
export async function freshPin(tx: Db, deviceIds: string[], random = () => String(randomInt(0, 1_000_000)).padStart(6, "0")): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const pin = random();
    if (isEasyPin(pin)) continue;
    const taken = await tx
      .select({ id: pins.id })
      .from(pins)
      .where(and(inArray(pins.deviceId, deviceIds), eq(pins.fingerprint, vaultFingerprint(pin)), isNull(pins.revokedAt)))
      .limit(1);
    if (taken.length === 0) return pin;
  }
  throw new Error("No free PIN value after 20 tries");
}

// Contract §4.8: the credential's status is its least advanced access point's.
const ADVANCE: X3Status[] = ["failed", "unknown", "pending", "updating", "installed", "revoking", "revoked"];

async function view(db: Db, id: string) {
  const [c] = await db
    .select({ credential: x3Credentials, cabinRef: spaces.ref })
    .from(x3Credentials)
    .innerJoin(spaces, eq(spaces.id, x3Credentials.spaceId))
    .where(eq(x3Credentials.id, id));
  if (!c) return null;
  const aps = await db.select().from(x3AccessPoints).where(eq(x3AccessPoints.credentialId, id)).orderBy(asc(x3AccessPoints.id));
  const status = ADVANCE.find((s) => aps.some((a) => a.status === s)) ?? "pending";
  return {
    credentialId: c.credential.id,
    cabinRef: c.cabinRef,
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
    lastUsedAt: aps.reduce<Date | null>((newest, a) => (a.lastUsedAt && (!newest || a.lastUsedAt > newest) ? a.lastUsedAt : newest), null)?.toISOString() ?? null,
  };
}
