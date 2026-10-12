import "server-only";

import { getIgloohomeConfig } from "../config";
import { IgloohomeClient, type ApiCallRecord } from "../igloohome/client";
import { ProviderError } from "../igloohome/errors";
import { TokenProvider } from "../igloohome/token";
import { recordApiCall, type CallSource } from "../storage/api-calls";
import { getDb } from "../storage/db";
import { READ_SCOPES, tokenScopes } from "@/lib/scopes";

// The igloohome client factory, shared by the staff pages, the use cases and the worker (moved out of dashboard.ts,
// consistency plan C3, so the worker and the contract layer do not depend on the staff pages' views).

// Plan F3: one token per scope set, each requested with exactly those scopes, so igloohome enforces what Access Platform
// allows. Tokens live in memory only (a day each); a handful of distinct sets in practice.
const tokenCache = new Map<string, TokenProvider>();
const clientCache = new Map<string, IgloohomeClient>();
const keyOf = (scopes: string[]) => [...new Set(scopes)].sort().join(" ");

function tokensFor(scopes: string[]): TokenProvider {
  const key = keyOf(scopes);
  let tokens = tokenCache.get(key);
  if (!tokens) {
    tokens = new TokenProvider({ ...getIgloohomeConfig()!, scopes: key.split(" ") });
    tokenCache.set(key, tokens);
  }
  return tokens;
}

export function newClient(
  source: CallSource,
  onRecord?: (record: ApiCallRecord) => void,
  tokens?: TokenProvider,
): IgloohomeClient | undefined {
  const config = getIgloohomeConfig();
  if (!config) return undefined;
  tokens ??= tokensFor(appScopes());
  return new IgloohomeClient({
    baseUrl: config.apiBaseUrl,
    tokens,
    timeoutMs: config.timeoutMs,
    onCall: (record) => {
      onRecord?.(record);
      // Inspector log is best effort: a failed insert must never fail the screen.
      void getDb()
        .then((db) => recordApiCall(db, record, source))
        .catch((error) => console.error("api_calls insert failed", (error as Error)?.name ?? "error")); // never the message: it quotes the row
    },
  });
}

/** Scopes of the shared app client: reads only (Q5). Falls back to IGLOOHOME_SCOPES if none of them is listed there. */
function appScopes(): string[] {
  const configured = getIgloohomeConfig()?.scopes ?? [];
  const reads = READ_SCOPES.filter((x) => configured.includes(x));
  return reads.length ? reads : configured;
}

/** Shared app client for reads (calls logged with source "app"). Jobs and credentials use `igloohomeAs`. */
export function igloohome(): IgloohomeClient | undefined {
  return igloohomeAs(appScopes());
}

/**
 * Client whose token carries the caller's scopes (plan F3), minus any scope no Access Platform feature uses (master PIN,
 * eKey…): a token never holds a permission Access Platform cannot exercise. Physical scopes (lock/unlock) are left out too,
 * unless `physical` is set: only the emergency flow (plan F4b) asks for them, in a token of their own.
 */
export function igloohomeAs(scopes: string[], { physical = false } = {}): IgloohomeClient | undefined {
  const usable = tokenScopes(scopes, physical);
  if (!getIgloohomeConfig() || usable.length === 0) return undefined;
  const key = keyOf(usable);
  let client = clientCache.get(key);
  if (!client) {
    client = newClient("app", undefined, tokensFor(usable));
    if (client) clientCache.set(key, client);
  }
  return client;
}

/**
 * E21 / scope sync (plan F3): requests ONE token without `scope` (documented: every permission our client has),
 * uses it only for server-health, and drops it. Nothing else ever runs on that token.
 */
export async function readCeilingFromIgloohome(): Promise<string[]> {
  const config = getIgloohomeConfig();
  if (!config) throw new ProviderError("unavailable", "igloohome credentials are not set");
  const tokens = new TokenProvider({ ...config, scopes: [] }, fetch, Date.now, true);
  const health = await newClient("app", undefined, tokens)!.serverHealth();
  return health.scopes ?? [];
}
