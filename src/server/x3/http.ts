import "server-only";

import { randomUUID } from "node:crypto";

import { getDb, type Db } from "../storage/db";
import { authenticate, type X3Scope } from "./keys";

// The shared frame of every /api/access/v1 route (docs/contracts/access-platform-v1.md §2, §7.1): the key and scope check, X-Actor,
// X-Request-Id, the error envelope and no caching. Route files only say which scope they need and what they answer.

export interface X3Context {
  db: Db;
  client: string;
  actor: string; // client:<name>, or client:<name>/<X-Actor> (FR-1402: every PIN action records its actor)
  requestId: string;
  request: Request;
  now: Date;
}
export interface X3Reply {
  status: number;
  body: unknown;
}

const SAFE = /^[\w.:@-]{1,100}$/;

let harnessDb: Db | undefined;
/** The contract harness only (src/server/x3/harness.ts, scripts/access-harness.ts): the routes use its test database. */
export function setX3Db(db: Db | undefined) {
  harnessDb = db;
}

export const x3Error = (status: number, code: string, message: string, retryable = false): X3Reply => ({ status, body: { error: { code, message, retryable } } });

export async function x3Handle(request: Request, scope: X3Scope, fn: (ctx: X3Context) => Promise<X3Reply>, deps: { db?: Db; now?: Date } = {}): Promise<Response> {
  const sent = request.headers.get("x-request-id");
  const requestId = sent && SAFE.test(sent) ? sent : randomUUID();
  let reply: X3Reply;
  try {
    reply = await answer(request, scope, fn, requestId, deps.db ?? harnessDb ?? (await getDb()), deps.now ?? new Date());
  } catch (error) {
    // Never echo the cause: it can hold hosts, SQL or vendor details.
    console.error(`[x3] ${requestId} failed:`, (error as Error)?.name ?? "error");
    reply = x3Error(503, "UNAVAILABLE", "Access Platform cannot accept work right now", true);
  }
  const body = isError(reply.body) ? { error: { ...reply.body.error, requestId } } : reply.body;
  return Response.json(body, { status: reply.status, headers: { "x-request-id": requestId, "cache-control": "no-store" } });
}

async function answer(request: Request, scope: X3Scope, fn: (ctx: X3Context) => Promise<X3Reply>, requestId: string, db: Db, now: Date): Promise<X3Reply> {
  const key = await authenticate(db, request.headers.get("authorization"));
  if (!key) return x3Error(401, "UNAUTHENTICATED", "Missing, wrong or revoked key");
  if (!key.scopes.includes(scope)) return x3Error(403, "SCOPE_MISSING", `This key lacks ${scope}`);
  const xActor = request.headers.get("x-actor");
  if (xActor !== null && !SAFE.test(xActor)) return x3Error(400, "VALIDATION", "X-Actor: 1–100 letters, digits or . : @ _ -");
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

const isError = (body: unknown): body is { error: Record<string, unknown> } => typeof body === "object" && body !== null && "error" in body;
