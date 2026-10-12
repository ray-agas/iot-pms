import "server-only";

import { randomUUID } from "node:crypto";

import { getDb, type Db } from "../storage/db";
import { authenticate, type AccessScope } from "./keys";

// The shared frame of every /api/access/v1 route (docs/contracts/access-platform-v1.md §2, §7.1): the key and scope check, X-Actor,
// X-Request-Id, the error envelope and no caching. Route files only say which scope they need and what they answer.

export interface AccessContext {
  db: Db;
  client: string;
  actor: string; // client:<name>, or client:<name>/<X-Actor> (FR-1402: every PIN action records its actor)
  requestId: string;
  request: Request;
  now: Date;
}
export interface AccessReply {
  status: number;
  body: unknown;
}

const SAFE = /^[\w.:@-]{1,100}$/;

let harnessDb: Db | undefined;
/** The contract harness only (src/server/access-platform/harness.ts, scripts/access-harness.ts): the routes use its test database. */
export function setAccessDb(db: Db | undefined) {
  harnessDb = db;
}

export const accessError = (status: number, code: string, message: string, retryable = false): AccessReply => ({
  status,
  body: { error: { code, message, retryable } },
});

export async function accessHandle(
  request: Request,
  scope: AccessScope,
  fn: (ctx: AccessContext) => Promise<AccessReply>,
  deps: { db?: Db; now?: Date } = {},
): Promise<Response> {
  const sent = request.headers.get("x-request-id");
  const requestId = sent && SAFE.test(sent) ? sent : randomUUID();
  let reply: AccessReply;
  try {
    reply = await answer(
      request,
      scope,
      fn,
      requestId,
      deps.db ?? harnessDb ?? (await getDb()),
      deps.now ?? new Date(),
    );
  } catch (error) {
    // Never echo the cause: it can hold hosts, SQL or vendor details.
    console.error(`[access] ${requestId} failed:`, (error as Error)?.name ?? "error");
    reply = accessError(503, "UNAVAILABLE", "Access Platform cannot accept work right now", true);
  }
  const body = isError(reply.body) ? { error: { ...reply.body.error, requestId } } : reply.body;
  return Response.json(body, {
    status: reply.status,
    headers: { "x-request-id": requestId, "cache-control": "no-store" },
  });
}

async function answer(
  request: Request,
  scope: AccessScope,
  fn: (ctx: AccessContext) => Promise<AccessReply>,
  requestId: string,
  db: Db,
  now: Date,
): Promise<AccessReply> {
  const key = await authenticate(db, request.headers.get("authorization"));
  if (!key) return accessError(401, "UNAUTHENTICATED", "Missing, wrong or revoked key");
  if (!key.scopes.includes(scope)) return accessError(403, "SCOPE_MISSING", `This key lacks ${scope}`);
  const xActor = request.headers.get("x-actor");
  if (xActor !== null && !SAFE.test(xActor))
    return accessError(400, "VALIDATION", "X-Actor: 1–100 letters, digits or . : @ _ -");
  const actor = xActor ? `client:${key.client}/${xActor}` : `client:${key.client}`;
  return fn({ db, client: key.client, actor, requestId, request, now });
}

/** The JSON body, or undefined when it is missing or not JSON (the caller answers 400 VALIDATION). */
export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

const isError = (body: unknown): body is { error: Record<string, unknown> } =>
  typeof body === "object" && body !== null && "error" in body;
