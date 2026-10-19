import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import { algoPinTargets } from "@/server/application/access-codes";
import { healthCheckOptions } from "@/server/application/health-check";
import * as session from "@/server/application/igloohome-session";
import { pinJobTargets } from "@/server/application/pin-jobs";
import { remoteLockOptions } from "@/server/application/remote-lock";
import type { Caller } from "@/server/application/scopes";
import * as config from "@/server/config";
import { IgloohomeClient } from "@/server/igloohome/client";
import { TokenProvider } from "@/server/igloohome/token";
import * as storage from "@/server/storage/db";

import { tokenResponse } from "../fixtures/igloohome/doc-examples";
import { openTestDb } from "../helpers/db";

// An igloohome refusal (402: the trial ended, DOC docs/research/igloohome/03-auth-and-accounts.md §5) while a page
// renders must never crash the page: each use case the pages call resolves with the error and empty data.
// The real IgloohomeClient runs against a stubbed fetch; nothing reaches igloohome.

const TOKEN_URL = "https://auth.igloohome.co/oauth2/token";
const refusal = { error: "30 days igloohome API trial has ended" };

const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const isToken = request.url === TOKEN_URL;
  return new Response(JSON.stringify(isToken ? tokenResponse : refusal), {
    status: isToken ? 200 : 402,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const client = new IgloohomeClient({
  baseUrl: "https://api.igloodeveloper.co/igloohome",
  tokens: new TokenProvider(
    {
      tokenUrl: TOKEN_URL,
      clientId: "cid",
      clientSecret: "csecret",
      scopes: ["igloohomeapi/get-devices"],
      timeoutMs: 1000,
    },
    fetchImpl,
  ),
  timeoutMs: 1000,
  fetchImpl,
  sleep: async () => {},
});

const caller: Caller = {
  role: "super_admin",
  scopes: ["igloohomeapi/get-devices"],
  ceiling: ["igloohomeapi/get-devices"],
};

const spies: { mockRestore(): void }[] = [];

beforeAll(async () => {
  const db = await openTestDb();
  spies.push(
    spyOn(storage, "getDb").mockResolvedValue(db),
    spyOn(session, "igloohome").mockReturnValue(client),
    spyOn(session, "igloohomeAs").mockReturnValue(client),
    spyOn(config, "getIgloohomeConfig").mockReturnValue({
      apiBaseUrl: "https://api.igloodeveloper.co/igloohome",
      tokenUrl: TOKEN_URL,
      clientId: "cid",
      clientSecret: "csecret",
      scopes: ["igloohomeapi/get-devices"],
      timeoutMs: 1000,
      enableBridgeJobs: true,
      enableAlgoPin: true,
      enablePinJobs: true,
      enableRemoteLock: true,
      enableExperiments: false,
      allowedDeviceIds: [],
    }),
  );
});

afterAll(() => spies.forEach((spy) => spy.mockRestore()));

describe("igloohome refuses every call (402, trial ended)", () => {
  test("health-check options resolve with the error and no options", async () => {
    const result = await healthCheckOptions(caller);
    expect(result.error?.code).toBe("subscription");
    expect(result.data).toEqual({});
  });

  test("emergency lock options resolve with the error and no options", async () => {
    const result = await remoteLockOptions(caller);
    expect(result.error?.code).toBe("subscription");
    expect(result.data).toEqual({});
  });

  test("algoPIN targets resolve with the error and no targets", async () => {
    const result = await algoPinTargets(caller);
    expect(result.error?.code).toBe("subscription");
    expect(result.data).toEqual([]);
  });

  test("PIN job targets resolve with the error and no targets", async () => {
    const result = await pinJobTargets(caller);
    expect(result.error?.code).toBe("subscription");
    expect(result.data).toEqual([]);
  });
});
