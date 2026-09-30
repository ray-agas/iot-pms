import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { and, asc, count, eq, isNull } from "drizzle-orm";

import { getDb, type Db } from "../storage/db";
import { x3Keys } from "../storage/schema";
import { audit } from "../users";

// Access Platform machine keys (docs/contracts/access-platform-v1.md §2). A key is 32 random bytes, shown once when created; only its SHA-256 is
// stored (a slow hash like bcrypt adds nothing for a random 256-bit secret). Created and revoked with `bun run access:key`.

export const X3_SCOPES = ["cabins:read", "credentials:write", "credentials:read", "credentials:reveal", "events:read"] as const;
export type X3Scope = (typeof X3_SCOPES)[number];

const CLIENT = /^[a-z][a-z0-9-]{1,31}$/;
const MAX_ACTIVE = 2; // rotation: the new key works before the old one is revoked

const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");

export type KeyResult = { ok: true; id: number; key: string } | { ok: false; reason: string };

// ponytail: the two-active-keys check is not atomic; fine for a CLI run by one super-admin.
export async function createKey(input: { client: string; scopes: string[] }, actor: string, db?: Db): Promise<KeyResult> {
  const d = db ?? (await getDb());
  if (!CLIENT.test(input.client)) return { ok: false, reason: "Client name: 2–32 lower-case letters, digits or hyphens, e.g. au" };
  const scopes = [...new Set(input.scopes)];
  if (scopes.length === 0) return { ok: false, reason: "At least one scope" };
  const unknown = scopes.find((s) => !(X3_SCOPES as readonly string[]).includes(s));
  if (unknown) return { ok: false, reason: `Unknown scope: ${unknown}` };
  const [{ n }] = await d.select({ n: count() }).from(x3Keys).where(and(eq(x3Keys.client, input.client), isNull(x3Keys.revokedAt)));
  if (n >= MAX_ACTIVE) return { ok: false, reason: `${input.client} already has ${MAX_ACTIVE} active keys; revoke one first` };

  const key = `x3_${randomBytes(32).toString("base64url")}`;
  const [row] = await d.insert(x3Keys).values({ client: input.client, keyHash: hashOf(key), scopes, createdBy: actor }).returning({ id: x3Keys.id });
  await audit(actor, "x3.key_create", input.client, `key #${row.id}: ${scopes.join(" ")}`, d);
  return { ok: true, id: row.id, key };
}

export async function revokeKey(id: number, actor: string, db?: Db): Promise<{ ok: true } | { ok: false; reason: string }> {
  const d = db ?? (await getDb());
  const [row] = await d
    .update(x3Keys)
    .set({ revokedAt: new Date(), revokedBy: actor })
    .where(and(eq(x3Keys.id, id), isNull(x3Keys.revokedAt)))
    .returning({ client: x3Keys.client });
  if (!row) return { ok: false, reason: "No such active key" };
  await audit(actor, "x3.key_revoke", row.client, `key #${id}`, d);
  return { ok: true };
}

export async function listKeys(db?: Db) {
  return (db ?? (await getDb()))
    .select({ id: x3Keys.id, client: x3Keys.client, scopes: x3Keys.scopes, createdAt: x3Keys.createdAt, createdBy: x3Keys.createdBy, revokedAt: x3Keys.revokedAt })
    .from(x3Keys)
    .orderBy(asc(x3Keys.id));
}

/** The active key behind an `Authorization: Bearer …` header, or undefined. */
export async function authenticate(db: Db, authorization: string | null): Promise<{ keyId: number; client: string; scopes: string[] } | undefined> {
  const key = authorization?.match(/^Bearer (x3_[A-Za-z0-9_-]{43})$/)?.[1];
  if (!key) return undefined;
  const [row] = await db
    .select({ keyId: x3Keys.id, client: x3Keys.client, scopes: x3Keys.scopes })
    .from(x3Keys)
    .where(and(eq(x3Keys.keyHash, hashOf(key)), isNull(x3Keys.revokedAt)));
  return row;
}
