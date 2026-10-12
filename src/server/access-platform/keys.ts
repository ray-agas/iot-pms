import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { and, asc, count, eq, isNull } from "drizzle-orm";

import { getDb, type Db } from "../storage/db";
import { accessKeys } from "../storage/schema";
import { audit } from "../users";

// Access Platform machine keys (docs/contracts/access-platform-v1.md §2). A key is 32 random bytes, shown once when created; only its SHA-256 is
// stored (a slow hash like bcrypt adds nothing for a random 256-bit secret). Created and revoked with `bun run access:key`.

export const ACCESS_SCOPES = [
  "cabins:read",
  "cabins:write",
  "credentials:write",
  "credentials:read",
  "credentials:reveal",
  "events:read",
] as const;
export type AccessScope = (typeof ACCESS_SCOPES)[number];

const CLIENT = /^[a-z][a-z0-9-]{1,31}$/;
const MAX_ACTIVE = 2; // rotation: the new key works before the old one is revoked

const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");

export type KeyResult = { ok: true; id: number; key: string } | { ok: false; reason: string };

// ponytail: the two-active-keys check is not atomic; fine for a CLI run by one super-admin.
export async function createKey(
  input: { client: string; scopes: string[] },
  actor: string,
  db?: Db,
): Promise<KeyResult> {
  const d = db ?? (await getDb());
  if (!CLIENT.test(input.client))
    return { ok: false, reason: "Client name: 2–32 lower-case letters, digits or hyphens, e.g. au" };
  const scopes = [...new Set(input.scopes)];
  if (scopes.length === 0) return { ok: false, reason: "At least one scope" };
  const unknown = scopes.find((s) => !(ACCESS_SCOPES as readonly string[]).includes(s));
  if (unknown) return { ok: false, reason: `Unknown scope: ${unknown}` };
  const [{ n }] = await d
    .select({ n: count() })
    .from(accessKeys)
    .where(and(eq(accessKeys.client, input.client), isNull(accessKeys.revokedAt)));
  if (n >= MAX_ACTIVE)
    return { ok: false, reason: `${input.client} already has ${MAX_ACTIVE} active keys; revoke one first` };

  const key = `access_${randomBytes(32).toString("base64url")}`;
  const [row] = await d
    .insert(accessKeys)
    .values({ client: input.client, keyHash: hashOf(key), scopes, createdBy: actor })
    .returning({ id: accessKeys.id });
  await audit(actor, "api_key.created", input.client, `key #${row.id}: ${scopes.join(" ")}`, d);
  return { ok: true, id: row.id, key };
}

export async function revokeKey(
  id: number,
  actor: string,
  db?: Db,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const d = db ?? (await getDb());
  const [row] = await d
    .update(accessKeys)
    .set({ revokedAt: new Date(), revokedBy: actor })
    .where(and(eq(accessKeys.id, id), isNull(accessKeys.revokedAt)))
    .returning({ client: accessKeys.client });
  if (!row) return { ok: false, reason: "No such active key" };
  await audit(actor, "api_key.revoked", row.client, `key #${id}`, d);
  return { ok: true };
}

export async function listKeys(db?: Db) {
  return (db ?? (await getDb()))
    .select({
      id: accessKeys.id,
      client: accessKeys.client,
      scopes: accessKeys.scopes,
      createdAt: accessKeys.createdAt,
      createdBy: accessKeys.createdBy,
      revokedAt: accessKeys.revokedAt,
    })
    .from(accessKeys)
    .orderBy(asc(accessKeys.id));
}

/** The active key behind an `Authorization: Bearer …` header, or undefined. */
export async function authenticate(
  db: Db,
  authorization: string | null,
): Promise<{ keyId: number; client: string; scopes: string[] } | undefined> {
  const key = authorization?.match(/^Bearer (access_[A-Za-z0-9_-]{43})$/)?.[1];
  if (!key) return undefined;
  const [row] = await db
    .select({ keyId: accessKeys.id, client: accessKeys.client, scopes: accessKeys.scopes })
    .from(accessKeys)
    .where(and(eq(accessKeys.keyHash, hashOf(key)), isNull(accessKeys.revokedAt)));
  return row;
}
