import { randomUUID } from "node:crypto";

import { expect } from "bun:test";
import { eq } from "drizzle-orm";

import { adoptDevice, createSpace, listSpaces, updateSpace } from "@/server/application/device-registry";
import { recordSync } from "@/server/application/scopes";
import { getPinKey } from "@/server/config";
import { decryptPin } from "@/server/crypto/pin-cipher";
import type { Db } from "@/server/storage/db";
import { pins, webhookEvents } from "@/server/storage/schema";
import { issueCredential } from "@/server/x3/credentials";
import { readX3Feed } from "@/server/x3/journal";
import { runX3Tick } from "@/server/x3/worker";

import { openTestDb } from "./db";

// Shared X3 test setup: one Sydney cabin with a door lock, a bed keypad + switch and a Bridge; a scripted igloohome.
// Needs AUTH_SECRET and IOT_PMS_PIN_KEY in process.env (set in the test's beforeAll).

export const DOOR = "IGB401door01";
export const KEYPAD = "EK2X01keypad";
export const BRIDGE = "EB1X01bridge";
export const NOW = new Date("2026-10-02T04:00:30Z"); // 14:00:30 in Sydney
export const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

export type Call = [string, string, { jobType: number; jobData: Record<string, unknown> }];
export type FakeApi = { createPinJob: (...args: never[]) => Promise<{ jobId: string }> };

/** Records every job igloohome is asked for; answers job-1, job-2 … unless `answer` says otherwise. */
export function fakeIgloohome(answer: (n: number) => Promise<{ jobId: string }> = async (n) => ({ jobId: `job-${n}` })) {
  const calls: Call[] = [];
  return { calls, api: { createPinJob: async (...args: unknown[]) => (calls.push(args as Call), answer(calls.length)) } };
}

const s = (name: string) => `igloohomeapi/${name}`;

export async function x3Cabin() {
  const db = await openTestDb();
  await recordSync([s("create-pin-bridge-proxied-job"), s("delete-pin-bridge-proxied-job"), s("get-job-status")], "root", db);
  await createSpace({ name: "Cabin-01", kind: "cabin" }, "root", db);
  await createSpace({ name: "Cabin-02", kind: "cabin" }, "root", db);
  const [c1, c2] = await listSpaces(db);
  await updateSpace(c1.id, { ref: "SYD01-C01", timeZone: "Australia/Sydney" }, "root", db);
  await updateSpace(c2.id, { ref: "SYD01-C02", timeZone: "Australia/Sydney" }, "root", db);
  await adoptDevice({ deviceId: DOOR, kind: "lock", spaceId: c1.id, role: "door_lock" }, "root", db);
  await adoptDevice({ deviceId: KEYPAD, kind: "keypad", spaceId: c1.id, role: "keypad" }, "root", db);
  await adoptDevice({ deviceId: "SW1X01switch", kind: "switch", spaceId: c1.id, role: "switch" }, "root", db);
  await adoptDevice({ deviceId: BRIDGE, kind: "bridge", spaceId: c1.id, role: "bridge" }, "root", db);
  await adoptDevice({ deviceId: "IGB401door02", kind: "lock", spaceId: c2.id, role: "door_lock" }, "root", db); // no bed, no Bridge
  return db;
}

export const stay = (over: Record<string, unknown> = {}) => ({
  cabinRef: "SYD01-C01",
  holderRef: "res_1",
  label: "K7M3PQ",
  validFrom: "2026-10-02T15:00:00+10:00",
  validUntil: "2026-10-04T11:15:00+10:00",
  accessPoints: ["door"],
  ...over,
});

export async function issue(db: Db, over: Record<string, unknown> = {}, now = NOW) {
  const id = randomUUID();
  const reply = await issueCredential(db, { id, body: stay(over), actor: "client:au/scheduler", client: "au" }, { now });
  expect(reply.status).toBe(202);
  return id;
}

export const tick = (db: Db, api: FakeApi | undefined, now = NOW, enabled = true) => runX3Tick({ db, now, enabled, api });

/** The lock's answer, as igloohome's job-complete webhook (type 3) stores it. */
export const lockAnswers = (db: Db, jobId: string, jobStatus: number, at = NOW) =>
  db.insert(webhookEvents).values({ receivedAt: at, dedupeKey: `wh-${jobId}`, eventType: 3, verification: "no_key", body: { event: { type: 3, data: { jobId, jobStatus } } } });

export async function vaultPin(db: Db, deviceId: string) {
  const [row] = await db.select().from(pins).where(eq(pins.deviceId, deviceId));
  return decryptPin(row.ciphertext, row.deviceId, getPinKey()!);
}

export async function events(db: Db) {
  return ((await readX3Feed(db, new URLSearchParams())).body as { events: { type: string; credentialId: string | null; data: Record<string, unknown> }[] }).events;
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
