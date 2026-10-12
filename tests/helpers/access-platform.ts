import { randomUUID } from "node:crypto";

import { expect } from "bun:test";
import { eq } from "drizzle-orm";

import { adoptDevice, createCabin, listCabins, updateCabin } from "@/server/application/device-registry";
import { recordSync } from "@/server/application/scopes";
import { getPinKey } from "@/server/config";
import { decryptPin } from "@/server/crypto/pin-cipher";
import type { Db } from "@/server/storage/db";
import { pins, webhookEvents } from "@/server/storage/schema";
import { issueCredential } from "@/server/access-platform/credentials";
import { readAccessFeed } from "@/server/access-platform/journal";
import { runAccessTick } from "@/server/access-platform/worker";

import { openTestDb } from "./db";

// Shared Access Platform test setup: one Sydney cabin with a door lock, a bed keypad + switch and a Bridge; a scripted igloohome.
// Needs AUTH_SECRET and ACCESS_PLATFORM_PIN_KEY in process.env (set in the test's beforeAll).

export const DOOR = "IGB401door01";
export const KEYPAD = "EK2X01keypad";
export const BRIDGE = "EB1X01bridge";
export const NOW = new Date("2026-10-02T04:00:30Z"); // 14:00:30 in Sydney
export const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

type Call = [string, string, { jobType: number; jobData: Record<string, unknown> }];
type AlgoCall = [string, string, { accessName: string; variance: number; startDate: string; endDate?: string }];
export type FakeApi = {
  createPinJob: (...args: never[]) => Promise<{ jobId: string }>;
  createAlgoPin?: (...args: never[]) => Promise<{ pin: string; pinId?: string }>;
};

/**
 * Records every job and algoPIN igloohome is asked for. Jobs answer job-1, job-2 … unless `answer` says otherwise.
 * algoPINs are deterministic like the real ones (EXP-20260928-01 K8): the same lock, start and variance, the same PIN.
 */
export function fakeIgloohome(
  answer: (n: number) => Promise<{ jobId: string }> = async (n) => ({ jobId: `job-${n}` }),
) {
  const calls: Call[] = [];
  const algoCalls: AlgoCall[] = [];
  return {
    calls,
    algoCalls,
    api: {
      createPinJob: async (...args: unknown[]) => (calls.push(args as Call), answer(calls.length)),
      createAlgoPin: async (...args: unknown[]) => {
        algoCalls.push(args as AlgoCall);
        const [deviceId, , body] = args as AlgoCall;
        return { pin: algoPinOf(deviceId, body.startDate, body.variance), pinId: `algo-${algoCalls.length}` };
      },
    },
  };
}

/** The fake's algoPIN for these parameters: 9 digits, like the real ones (7+). */
export function algoPinOf(deviceId: string, startDate: string, variance: number) {
  let h = 7;
  for (const ch of `${deviceId}|${startDate}|${variance}`) h = (h * 31 + ch.charCodeAt(0)) % 1_000_000_000;
  return String(100_000_000 + (h % 900_000_000));
}

const s = (name: string) => `igloohomeapi/${name}`;

export async function accessCabin() {
  const db = await openTestDb();
  await recordSync(
    [s("create-pin-bridge-proxied-job"), s("delete-pin-bridge-proxied-job"), s("get-job-status"), s("algopin-hourly")],
    "root",
    db,
  );
  await createCabin({ name: "Cabin-01" }, "root", db);
  await createCabin({ name: "Cabin-02" }, "root", db);
  const [c1, c2] = await listCabins(db);
  await updateCabin(c1.id, { cabinCode: "SYD01-C01", timeZone: "Australia/Sydney" }, "root", db);
  await updateCabin(c2.id, { cabinCode: "SYD01-C02", timeZone: "Australia/Sydney" }, "root", db);
  await adoptDevice({ deviceId: DOOR, kind: "lock", cabinId: c1.id, role: "door_lock" }, "root", db);
  await adoptDevice({ deviceId: KEYPAD, kind: "keypad", cabinId: c1.id, role: "keypad" }, "root", db);
  await adoptDevice({ deviceId: "SW1X01switch", kind: "switch", cabinId: c1.id, role: "switch" }, "root", db);
  await adoptDevice({ deviceId: BRIDGE, kind: "bridge", cabinId: c1.id, role: "bridge" }, "root", db);
  await adoptDevice({ deviceId: "IGB401door02", kind: "lock", cabinId: c2.id, role: "door_lock" }, "root", db); // no bed, no Bridge
  return db;
}

const stay = (over: Record<string, unknown> = {}) => ({
  cabinCode: "SYD01-C01",
  holderRef: "res_1",
  label: "K7M3PQ",
  validFrom: "2026-10-02T15:00:00+10:00",
  validUntil: "2026-10-04T11:15:00+10:00",
  accessPoints: ["door"],
  ...over,
});

export async function issue(db: Db, over: Record<string, unknown> = {}, now = NOW) {
  const id = randomUUID();
  const reply = await issueCredential(
    db,
    { id, body: stay(over), actor: "client:pms/scheduler", client: "pms" },
    { now },
  );
  expect(reply.status).toBe(202);
  return id;
}

export const tick = (db: Db, api: FakeApi | undefined, now = NOW, enabled = true, algoPin = true) =>
  runAccessTick({ db, now, enabled, algoPin, api });

/** The lock's answer, as igloohome's job-complete webhook (type 3) stores it. */
export const lockAnswers = (db: Db, jobId: string, jobStatus: number, at = NOW) =>
  db.insert(webhookEvents).values({
    receivedAt: at,
    dedupeKey: `wh-${jobId}`,
    eventType: 3,
    verification: "no_key",
    body: { event: { type: 3, data: { jobId, jobStatus } } },
  });

export async function vaultPin(db: Db, deviceId: string) {
  const [row] = await db.select().from(pins).where(eq(pins.deviceId, deviceId));
  return decryptPin(row.ciphertext, row.deviceId, getPinKey()!);
}

export async function events(db: Db) {
  return (
    (await readAccessFeed(db, new URLSearchParams())).body as {
      events: { type: string; credentialId: string | null; data: Record<string, unknown> }[];
    }
  ).events;
}

/** Issue on the door, send it, and let the lock confirm: an installed credential at `later(30)`. */
export async function installedDoor(db: Db, api: FakeApi, over: Record<string, unknown> = {}) {
  const id = await issue(db, over);
  await tick(db, api);
  await lockAnswers(db, "job-1", 0);
  await tick(db, api, later(30));
  return id;
}

export const errorCode = (reply: { body: unknown }) => (reply.body as { error?: { code: string } }).error?.code;
