import { beforeAll, describe, expect, test } from "bun:test";

import { pinFingerprint } from "@/server/igloohome/webhooks";
import { getWebhookConfig } from "@/server/config";
import { ProviderError } from "@/server/igloohome/errors";
import { submitPinJob } from "@/server/application/pin-jobs";
import { checkHealthCheck } from "@/server/application/safety";
import { machineCaller, recordSync } from "@/server/application/scopes";
import type { Db } from "@/server/storage/db";
import { providerJobs } from "@/server/storage/schema";

import { openTestDb } from "../helpers/db";

// Plan step 4 (docs/plans/access-platform-implementation-plan.md): the Access Platform worker's machine caller, and submitPinJob, the core of
// the staff PIN-job pipeline keyed by full device ID. Rule 1 (reworded, decision X1): the job row is written before the
// POST, and the POST is never repeated here.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
});

const s = (name: string) => `igloohomeapi/${name}`;
const CEILING = [
  s("create-pin-bridge-proxied-job"),
  s("delete-pin-bridge-proxied-job"),
  s("get-job-status"),
  s("unlock-bridge-proxied-job"),
  s("get-activity-logs-bridge-proxied-job"),
  s("get-devices"),
];
const LOCK = "IGB401lock01";
const KEYPAD = "EK2X01keypad";
const SWITCH = "SW1X01switch";
const BRIDGE = "EB1X01bridge";
const NOW = new Date("2026-09-30T10:00:00Z");

async function machine(ceiling = CEILING) {
  const db = await openTestDb();
  await recordSync(ceiling, "root", db);
  return { db, caller: await machineCaller(db) };
}

const guard = (
  caller: Awaited<ReturnType<typeof machineCaller>>,
  kind: "pin_create" | "pin_delete" | "remote_unlock" | "pull_logs",
  device: { id: string; kind: "lock" | "keypad" | "switch" },
) =>
  checkHealthCheck({
    role: caller.role,
    enabled: true,
    allowlist: [LOCK, KEYPAD, SWITCH, BRIDGE],
    kind,
    device,
    bridgeId: BRIDGE,
    grantedScopes: caller.scopes,
    ceiling: caller.ceiling,
    experiments: caller.experiments,
    recentJobs: [],
    now: NOW,
  });

describe("the Access Platform machine caller", () => {
  test("operator, only the PIN job and job-status scopes the ceiling grants, never experiments", async () => {
    const { caller } = await machine();
    expect(caller).toEqual({
      role: "operator",
      scopes: [s("create-pin-bridge-proxied-job"), s("delete-pin-bridge-proxied-job"), s("get-job-status")],
      ceiling: [...CEILING].sort(),
      experiments: false,
    });
    const { caller: narrow } = await machine([s("delete-pin-bridge-proxied-job")]);
    expect(narrow.scopes).toEqual([s("delete-pin-bridge-proxied-job")]);
  });

  test("the guard lets it write PINs on a lock and a keypad, and nothing else", async () => {
    const { caller } = await machine();
    expect(guard(caller, "pin_create", { id: LOCK, kind: "lock" })).toEqual({
      allowed: true,
      jobType: 4,
      bridgeId: BRIDGE,
    });
    expect(guard(caller, "pin_delete", { id: KEYPAD, kind: "keypad" })).toEqual({
      allowed: true,
      jobType: 5,
      bridgeId: BRIDGE,
    });
    expect(guard(caller, "pin_create", { id: SWITCH, kind: "switch" })).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("keypad"),
    });
    expect(guard(caller, "remote_unlock", { id: LOCK, kind: "lock" })).toEqual({
      allowed: false,
      reason: "Super-admin role required",
    });
    expect(guard(caller, "pull_logs", { id: LOCK, kind: "lock" })).toEqual({
      allowed: false,
      reason: "Super-admin role required",
    });
    const { caller: noCreate } = await machine([s("delete-pin-bridge-proxied-job")]);
    expect(guard(noCreate, "pin_create", { id: LOCK, kind: "lock" })).toMatchObject({ allowed: false });
  });
});

describe("submitPinJob", () => {
  const JOB = {
    accessName: "K7M3PQ",
    pin: "482913",
    pinType: 4 as const,
    startDate: "2026-10-02T15:00:00+10:00",
    endDate: "2026-10-04T11:15:00+10:00",
  };
  const decision = { allowed: true as const, jobType: 4, bridgeId: BRIDGE };
  const submit = (db: Db, api: Parameters<typeof submitPinJob>[0]["api"]) =>
    submitPinJob({
      kind: "pin_create",
      deviceId: LOCK,
      decision,
      jobData: JOB,
      actor: "access:worker",
      api,
      db,
      now: NOW,
    });
  const rows = (db: Db) => db.select().from(providerJobs);

  test("the job row exists before the POST; an accepted job is queued with igloohome's job id", async () => {
    const db = await openTestDb();
    let seenBefore: string[] = [];
    const sent: unknown[] = [];
    const result = await submit(db, {
      createPinJob: async (...args: unknown[]) => {
        seenBefore = (await rows(db)).map((r) => r.state);
        sent.push(args);
        return { jobId: "job-1" };
      },
    });
    expect(seenBefore).toEqual(["requested"]);
    expect(sent).toEqual([[LOCK, BRIDGE, { jobType: 4, jobData: JOB }]]);
    const [row] = await rows(db);
    expect(result).toEqual({ ok: true, id: row.id });
    expect(row).toMatchObject({
      state: "queued",
      providerJobId: "job-1",
      httpStatus: 200,
      kind: "pin_create",
      jobType: 4,
      actor: "access:worker",
      deviceId: LOCK,
      bridgeId: BRIDGE,
      experimental: false,
    });
    expect(row.createdAt).toEqual(NOW);
    expect(row.pinFingerprint).toBe(pinFingerprint("482913", getWebhookConfig().fingerprintKey));
    expect(JSON.stringify(row)).not.toContain("482913");
  });

  test("a refusal is recorded as rejected with igloohome's code (406 Bridge offline), and returned", async () => {
    const db = await openTestDb();
    const result = await submit(db, {
      createPinJob: async () => {
        throw new ProviderError("bridge_offline", "Unable to contact bridge as it appears to be offline", {
          status: 406,
        });
      },
    });
    const [row] = await rows(db);
    expect(result).toEqual({
      ok: false,
      id: row.id,
      reason: "Unable to contact bridge as it appears to be offline",
      code: "bridge_offline",
      status: 406,
    });
    expect(row).toMatchObject({ state: "rejected", httpStatus: 406, errorCode: "bridge_offline" });
  });

  test("no answer at all leaves the outcome unknown, never 'failed' (it may have reached the Bridge)", async () => {
    const db = await openTestDb();
    const result = await submit(db, {
      createPinJob: async () => {
        throw new Error("socket hang up");
      },
    });
    const [row] = await rows(db);
    expect(result).toMatchObject({ ok: false, id: row.id, code: "unavailable" });
    expect(row).toMatchObject({ state: "unknown", httpStatus: null, errorCode: "unavailable" });
  });
});
