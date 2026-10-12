import { beforeAll, describe, expect, test } from "bun:test";

import { randomBytes, randomUUID } from "node:crypto";

import { asc, eq } from "drizzle-orm";

import { adoptDevice, createCabin, listCabins, updateCabin } from "@/server/application/device-registry";
import { recordSync } from "@/server/application/scopes";
import { getPinKey } from "@/server/config";
import { decryptPin } from "@/server/crypto/pin-cipher";
import { ProviderError } from "@/server/igloohome/errors";
import type { Db } from "@/server/storage/db";
import { pins, providerJobs, webhookEvents, accessPoints, accessCredentials } from "@/server/storage/schema";
import { listAudit } from "@/server/users";
import { getCredential, issueCredential, revealCredential } from "@/server/access-platform/credentials";
import { readAccessFeed } from "@/server/access-platform/journal";
import { runAccessTick } from "@/server/access-platform/worker";

import { openTestDb } from "../helpers/db";

// Plan step 5 (docs/plans/access-platform-implementation-plan.md §5): the worker sends pending access points to their lock, one
// job per Bridge at a time, and turns the lock's answer (type-3 webhook) into credential.installed. Then §4.7: the secret.
// igloohome is a scripted fake here; nothing is sent anywhere.

beforeAll(() => {
  process.env.AUTH_SECRET ??= "s".repeat(40);
  process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64");
});

const s = (name: string) => `igloohomeapi/${name}`;
const DOOR = "IGB401door01";
const KEYPAD = "EK2X01keypad";
const BRIDGE = "EB1X01bridge";
const NOW = new Date("2026-10-02T04:00:30Z"); // 14:00:30 in Sydney
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

type Call = [string, string, { jobType: number; jobData: Record<string, unknown> }];

function fakeIgloohome(answer: (n: number) => Promise<{ jobId: string }> = async (n) => ({ jobId: `job-${n}` })) {
  const calls: Call[] = [];
  return {
    calls,
    api: { createPinJob: async (...args: unknown[]) => (calls.push(args as Call), answer(calls.length)) },
  };
}

async function cabin() {
  const db = await openTestDb();
  await recordSync(
    [s("create-pin-bridge-proxied-job"), s("delete-pin-bridge-proxied-job"), s("get-job-status")],
    "root",
    db,
  );
  await createCabin({ name: "Cabin-01" }, "root", db);
  const [c1] = await listCabins(db);
  await updateCabin(c1.id, { cabinCode: "SYD01-C01", timeZone: "Australia/Sydney" }, "root", db);
  await adoptDevice({ deviceId: DOOR, kind: "lock", cabinId: c1.id, role: "door_lock" }, "root", db);
  await adoptDevice({ deviceId: KEYPAD, kind: "keypad", cabinId: c1.id, role: "keypad" }, "root", db);
  await adoptDevice({ deviceId: "SW1X01switch", kind: "switch", cabinId: c1.id, role: "switch" }, "root", db);
  await adoptDevice({ deviceId: BRIDGE, kind: "bridge", cabinId: c1.id, role: "bridge" }, "root", db);
  return db;
}

async function issue(db: Db, over: Record<string, unknown> = {}) {
  const id = randomUUID();
  const body = {
    cabinCode: "SYD01-C01",
    holderRef: "res_1",
    label: "K7M3PQ",
    validFrom: "2026-10-02T15:00:00+10:00",
    validUntil: "2026-10-04T11:15:00+10:00",
    accessPoints: ["door"],
    ...over,
  };
  const reply = await issueCredential(db, { id, body, actor: "client:pms/scheduler", client: "pms" }, { now: NOW });
  expect(reply.status).toBe(202);
  return id;
}

const tick = (
  db: Db,
  api: { createPinJob: (...args: never[]) => Promise<{ jobId: string }> } | undefined,
  now = NOW,
  enabled = true,
) => runAccessTick({ db, now, enabled, api });

/** The lock's answer, as igloohome's job-complete webhook (type 3) stores it. */
const lockAnswers = (db: Db, jobId: string, jobStatus: number, at = later(20)) =>
  db.insert(webhookEvents).values({
    receivedAt: at,
    dedupeKey: `wh-${jobId}`,
    eventType: 3,
    verification: "no_key",
    body: { event: { type: 3, data: { jobId, jobStatus } } },
  });

const vaultPin = async (db: Db, deviceId: string) => {
  const [row] = await db.select().from(pins).where(eq(pins.deviceId, deviceId));
  return decryptPin(row.ciphertext, row.deviceId, getPinKey()!);
};
const events = async (db: Db) =>
  (
    (await readAccessFeed(db, new URLSearchParams())).body as {
      events: { type: string; credentialId: string; cabinCode: string; data: unknown }[];
    }
  ).events;

describe("sending (plan §5.2)", () => {
  test("a pending door becomes one duration PIN job in the cabin's time, sent as the worker; nothing more while it is in flight", async () => {
    const db = await cabin();
    const id = await issue(db);
    const { calls, api } = fakeIgloohome();
    await tick(db, api);
    expect(calls).toEqual([
      [
        DOOR,
        BRIDGE,
        {
          jobType: 4,
          jobData: {
            accessName: "K7M3PQ",
            pin: await vaultPin(db, DOOR),
            pinType: 4,
            startDate: "2026-10-02T15:00:00+10:00",
            endDate: "2026-10-04T12:15:00+11:00",
          },
        },
      ],
    ]); // Sydney moves to daylight time on 4 October 2026: the same instant as PMS's 11:15+10:00, in the lock's local time
    const [job] = await db.select().from(providerJobs);
    expect(job).toMatchObject({ actor: "access:worker", kind: "pin_create", state: "queued", providerJobId: "job-1" });
    const [ap] = await db.select().from(accessPoints).where(eq(accessPoints.credentialId, id));
    expect(ap).toMatchObject({ status: "pending", lastJobId: job.id, attempts: 1, nextTryAt: null });

    await tick(db, api, later(5));
    expect(calls).toHaveLength(1);
  });

  test("a start already past is sent as the current minute (the lock takes it, HW EXP-20260929-01)", async () => {
    const db = await cabin();
    await issue(db, { validFrom: "2026-10-02T09:00:00+10:00", validUntil: "2026-10-02T18:00:00+10:00" });
    const { calls, api } = fakeIgloohome();
    await tick(db, api);
    expect(calls[0][2].jobData).toMatchObject({
      startDate: "2026-10-02T14:00:00+10:00",
      endDate: "2026-10-02T18:00:00+10:00",
    });
  });

  test("one job per Bridge at a time: the bed waits for the door", async () => {
    const db = await cabin();
    await issue(db, { accessPoints: ["door", "bed"] });
    const { calls, api } = fakeIgloohome();
    await tick(db, api);
    expect(calls.map((c) => c[0])).toEqual([DOOR]);
    await lockAnswers(db, "job-1", 0);
    await tick(db, api, later(30));
    expect(calls.map((c) => c[0])).toEqual([DOOR, KEYPAD]);
    expect(calls[1][2].jobData.pin).toBe(calls[0][2].jobData.pin); // the same value on both locks
  });

  test("with PIN jobs off, or without igloohome credentials, nothing is sent and nothing changes", async () => {
    const db = await cabin();
    await issue(db);
    const { calls, api } = fakeIgloohome();
    await tick(db, api, NOW, false);
    await tick(db, undefined);
    expect(calls).toEqual([]);
    expect(await db.select().from(providerJobs)).toEqual([]);
  });
});

describe("the lock's answer (plan §5.1)", () => {
  test("result 0 installs: credential.installed with the enforced window, the vault row linked, the job completed", async () => {
    const db = await cabin();
    const id = await issue(db);
    const { api } = fakeIgloohome();
    await tick(db, api);
    await lockAnswers(db, "job-1", 0);
    await tick(db, api, later(30));

    const view = (await getCredential(db, id)).body as { status: string; accessPoints: Record<string, unknown>[] };
    expect(view.status).toBe("installed");
    expect(view.accessPoints).toEqual([
      {
        accessPoint: "door",
        status: "installed",
        method: "standard",
        effectiveFrom: "2026-10-02T05:00:00.000Z",
        effectiveUntil: "2026-10-04T01:15:00.000Z",
        since: later(30).toISOString(),
      },
    ]);
    expect(await events(db)).toEqual([
      expect.objectContaining({
        type: "credential.installed",
        credentialId: id,
        cabinCode: "SYD01-C01",
        data: {
          accessPoint: "door",
          method: "standard",
          effectiveFrom: "2026-10-02T05:00:00.000Z",
          effectiveUntil: "2026-10-04T01:15:00.000Z",
        },
      }),
    ]);
    const [job] = await db.select().from(providerJobs);
    expect(job.state).toBe("completed");
    const [vault] = await db.select().from(pins).where(eq(pins.deviceId, DOOR));
    expect(vault.createJobId).toBe(job.id);

    await tick(db, api, later(60));
    expect(await events(db)).toHaveLength(1); // settled once
  });

  test("a refusal (406 Bridge offline) waits, then tries again as a new job; the refused job stays as it was", async () => {
    const db = await cabin();
    const id = await issue(db);
    let offline = true;
    const { calls, api } = fakeIgloohome(async (n) => {
      if (offline)
        throw new ProviderError("bridge_offline", "Unable to contact bridge as it appears to be offline", {
          status: 406,
        });
      return { jobId: `job-${n}` };
    });
    await tick(db, api);
    const [ap] = await db.select().from(accessPoints).where(eq(accessPoints.credentialId, id));
    expect(ap).toMatchObject({ status: "pending", attempts: 1, nextTryAt: later(30) });

    await tick(db, api, later(10));
    expect(calls).toHaveLength(1);
    offline = false;
    await tick(db, api, later(31));
    expect(calls).toHaveLength(2);
    expect((await db.select().from(providerJobs).orderBy(asc(providerJobs.id))).map((j) => j.state)).toEqual([
      "rejected",
      "queued",
    ]);
  });

  test("no answer at all is never sent again blindly (rule 1, decision X1): nothing while its job window is open", async () => {
    const db = await cabin();
    await issue(db);
    const { calls, api } = fakeIgloohome(async () => {
      throw new Error("socket hang up");
    });
    await tick(db, api);
    await tick(db, api, later(100));
    expect(calls).toHaveLength(1);
    expect((await db.select().from(providerJobs)).map((j) => j.state)).toEqual(["unknown"]);
    // After the window, one checking re-send follows (plan step 9, tests/unit/access-retries.test.ts).
  });
});

describe("GET /credentials/{id}/secret (§4.7)", () => {
  test("409 until installed, then the value per installed access point, audited with the actor and never logged", async () => {
    const db = await cabin();
    const id = await issue(db);
    const early = await revealCredential(db, id, "client:pms/scheduler");
    expect([early.status, (early.body as { error: { code: string } }).error.code]).toEqual([409, "NOT_INSTALLED"]);

    const { api } = fakeIgloohome();
    await tick(db, api);
    await lockAnswers(db, "job-1", 0);
    await tick(db, api, later(30));
    const pin = await vaultPin(db, DOOR);
    expect(await revealCredential(db, id, "client:pms/scheduler")).toEqual({
      status: 200,
      body: { credentialId: id, values: [{ accessPoint: "door", pin, method: "standard" }] },
    });

    const reveals = (await listAudit(10, db)).filter((e) => e.action === "credential.revealed");
    expect(reveals).toEqual([expect.objectContaining({ actor: "client:pms/scheduler", target: "SYD01-C01" })]);
    expect(JSON.stringify(await listAudit(50, db))).not.toContain(pin);
  });

  test("unknown is 404; revoked is 410", async () => {
    const db = await cabin();
    const id = await issue(db);
    expect((await revealCredential(db, randomUUID(), "client:pms")).status).toBe(404);
    await db
      .update(accessCredentials)
      .set({ revokedAt: later(1) })
      .where(eq(accessCredentials.id, id));
    const gone = await revealCredential(db, id, "client:pms");
    expect([gone.status, (gone.body as { error: { code: string } }).error.code]).toEqual([410, "CREDENTIAL_REVOKED"]);
  });
});
