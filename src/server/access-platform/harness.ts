import "server-only";

import { and, eq } from "drizzle-orm";

import * as cabinRoute from "@/app/api/access/v1/cabins/[cabinCode]/route";
import * as cabinsRoute from "@/app/api/access/v1/cabins/route";
import * as accessPointRoute from "@/app/api/access/v1/credentials/[credentialId]/access-points/[accessPoint]/route";
import * as revokeRoute from "@/app/api/access/v1/credentials/[credentialId]/revoke/route";
import * as credentialRoute from "@/app/api/access/v1/credentials/[credentialId]/route";
import * as secretRoute from "@/app/api/access/v1/credentials/[credentialId]/secret/route";
import * as windowRoute from "@/app/api/access/v1/credentials/[credentialId]/window/route";
import * as eventsRoute from "@/app/api/access/v1/events/route";

import { adoptDevice, listCabins, syncCabin } from "../application/device-registry";
import { MACHINE_SCOPES, recordSync } from "../application/scopes";
import { getPinKey } from "../config";
import { decryptPin } from "../crypto/pin-cipher";
import type { Db } from "../storage/db";
import { pins, providerJobs, webhookEvents, accessPoints, accessCredentials } from "../storage/schema";
import { setAccessDb } from "./http";
import { createKey, ACCESS_SCOPES } from "./keys";
import { runAccessTick } from "./worker";

// The Access Platform contract harness (plan step 10). The real /api/access/v1 route files, on a test database, with the real worker
// on a clock the harness moves and a scripted igloohome: Bobobox PMS's contract suite runs against the real Access Platform without
// touching a lock. Controls under /__harness/ stand in for the lock and time (the same ones PMS's fake Access Platform has).
// Never imported by the app. Started by scripts/access-harness.ts, which accepts only a database named *_test.

export function assertTestDatabase(url: string | undefined): void {
  let name = "";
  try {
    name = new URL(url ?? "").pathname.slice(1);
  } catch {
    // not a URL
  }
  if (!/^\w+_test$/.test(name))
    throw new Error("The Access Platform harness runs only on a database whose name ends in _test");
}

type Handler = (request: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const ROUTES: [string, RegExp, Handler, string[]][] = [
  ["GET", /^\/cabins$/, cabinsRoute.GET as Handler, []],
  ["GET", /^\/cabins\/([^/]+)$/, cabinRoute.GET as unknown as Handler, ["cabinCode"]],
  ["PUT", /^\/cabins\/([^/]+)$/, cabinRoute.PUT as unknown as Handler, ["cabinCode"]],
  ["DELETE", /^\/cabins\/([^/]+)$/, cabinRoute.DELETE as unknown as Handler, ["cabinCode"]],
  ["PUT", /^\/credentials\/([^/]+)$/, credentialRoute.PUT as unknown as Handler, ["credentialId"]],
  ["GET", /^\/credentials\/([^/]+)$/, credentialRoute.GET as unknown as Handler, ["credentialId"]],
  [
    "PUT",
    /^\/credentials\/([^/]+)\/access-points\/([^/]+)$/,
    accessPointRoute.PUT as unknown as Handler,
    ["credentialId", "accessPoint"],
  ],
  ["PUT", /^\/credentials\/([^/]+)\/window$/, windowRoute.PUT as unknown as Handler, ["credentialId"]],
  ["POST", /^\/credentials\/([^/]+)\/revoke$/, revokeRoute.POST as unknown as Handler, ["credentialId"]],
  ["GET", /^\/credentials\/([^/]+)\/secret$/, secretRoute.GET as unknown as Handler, ["credentialId"]],
  ["GET", /^\/events$/, eventsRoute.GET as Handler, []],
];

type CabinSeed = { cabinCode: string; timeZone: string; accessPoints: ("door" | "bed")[] };
const DEFAULT_CABINS: CabinSeed[] = [
  { cabinCode: "SYD01-C01", timeZone: "Australia/Sydney", accessPoints: ["door", "bed"] },
];
const STEP_MS = 61_000; // past the Bridge's 2 jobs a minute (safety.ts) between worker ticks

const reply = (body: unknown, status = 200) => Response.json(body, { status });

export function createHarness(options: { openDb: () => Promise<Db> }) {
  let db: Db | undefined;
  let clock = 0;
  let jobs = 0;
  let requests: { method: string; path: string; actor: string | null }[] = [];

  // The scripted igloohome: every job is taken; the lock answers only when a control says so.
  const api = {
    createPinJob: async () => ({ jobId: `harness-job-${++jobs}` }),
    createAlgoPin: async (deviceId: string, _type: string, body: { startDate: string; variance: number }) => ({
      pin: algoPin(`${deviceId}|${body.startDate}|${body.variance}`),
    }),
  };
  const tick = async (at = 0) => {
    clock = Math.max(clock + 1, at, Date.now());
    await runAccessTick({ db: db!, now: new Date(clock), enabled: true, algoPin: true, api });
  };
  const accessPoint = async (credentialId: string, name = "door") =>
    (
      await db!
        .select()
        .from(accessPoints)
        .where(and(eq(accessPoints.credentialId, credentialId), eq(accessPoints.accessPoint, name as "door" | "bed")))
    )[0];

  const controls: Record<
    string,
    (body: Record<string, string | undefined> & { cabins?: CabinSeed[] }) => Promise<Response>
  > = {
    async reset(body) {
      db = await options.openDb();
      setAccessDb(db);
      clock = Date.now();
      requests = [];
      await recordSync(MACHINE_SCOPES, "harness", db);
      for (const [i, seed] of (body.cabins ?? DEFAULT_CABINS).entries()) {
        // As Bobobox PMS puts its cabins (catalog plan step 6): the only way a cabin comes to exist.
        await syncCabin(
          { cabinCode: seed.cabinCode, name: "Harness", siteName: "Harness", timeZone: seed.timeZone, onSale: true },
          "harness",
          db,
        );
        const cabin = (await listCabins(db)).find((s) => s.cabinCode === seed.cabinCode)!;
        const add = (
          role: "door_lock" | "keypad" | "switch" | "bridge",
          kind: "lock" | "keypad" | "switch" | "bridge",
          id: string,
        ) =>
          adoptDevice(
            { deviceId: `${id}${String(i).padStart(2, "0")}harness`, kind, cabinId: cabin.id, role },
            "harness",
            db,
          );
        await add("door_lock", "lock", "IGB4");
        await add("bridge", "bridge", "EB1X");
        if (seed.accessPoints.includes("bed")) {
          await add("keypad", "keypad", "EK2X");
          await add("switch", "switch", "SW1X");
        }
      }
      const key = await createKey({ client: "pms", scopes: [...ACCESS_SCOPES] }, "harness", db);
      return reply({ clientKey: key.ok ? key.key : null });
    },
    /** The lock takes the PIN: the worker sends the job, the lock answers 0 (webhook type 3), the worker settles. */
    async install(body) {
      for (let i = 0; i < 6; i++) {
        await tick(clock + STEP_MS);
        const ap = await accessPoint(body.credentialId!, body.accessPoint);
        if (!ap || ap.status === "installed") return reply({ status: ap?.status ?? "missing" });
        const [job] = ap.lastJobId
          ? await db!.select().from(providerJobs).where(eq(providerJobs.id, ap.lastJobId))
          : [];
        if (job?.providerJobId && !ap.nextAction)
          await db!
            .insert(webhookEvents)
            .values({
              receivedAt: new Date(clock),
              dedupeKey: `harness-${job.providerJobId}`,
              eventType: 3,
              verification: "no_key",
              body: { event: { type: 3, data: { jobId: job.providerJobId, jobStatus: 0 } } },
            })
            .onConflictDoNothing();
      }
      return reply({ status: (await accessPoint(body.credentialId!, body.accessPoint))?.status ?? "missing" });
    },
    /** Time passes the credential's end. */
    async endPassed(body) {
      const [c] = await db!.select().from(accessCredentials).where(eq(accessCredentials.id, body.credentialId!));
      await tick(c.validUntil.getTime() + 1000);
      return reply({ ok: true });
    },
    /** A guest types the PIN on the lock: a lock-log upload (webhook type 5), then the worker reads it. */
    async emitUse(body) {
      const ap = await accessPoint(body.credentialId!, body.accessPoint);
      const [vault] = await db!.select().from(pins).where(eq(pins.id, ap.pinId));
      const at = new Date(clock);
      await db!.insert(webhookEvents).values({
        receivedAt: at,
        dedupeKey: `harness-use-${clock}`,
        eventType: 5,
        productId: ap.deviceId,
        productType: 1,
        bridgeId: "harness",
        verification: "no_key",
        body: {
          payload: {
            event: {
              type: 5,
              data: {
                activityLogs: [{ logType: 19, entryDate: Math.floor(clock / 1000), pinFingerprint: vault.fingerprint }],
              },
            },
            product: { id: ap.deviceId },
          },
        },
      });
      await tick(clock + 3000); // the reader stays 2 s behind (reader.ts)
      return reply({ ok: true });
    },
    async pinOf(body) {
      const ap = await accessPoint(body.credentialId!, body.accessPoint);
      if (!ap) return reply({ pin: null });
      const [vault] = await db!.select().from(pins).where(eq(pins.id, ap.pinId));
      return reply({ pin: decryptPin(vault.ciphertext, vault.deviceId, getPinKey()!) });
    },
    async windowOf(body) {
      const [c] = await db!.select().from(accessCredentials).where(eq(accessCredentials.id, body.credentialId!));
      return reply(c ? { validFrom: c.validFrom.toISOString(), validUntil: c.validUntil.toISOString() } : null);
    },
    async tick() {
      await tick(clock + STEP_MS);
      return reply({ now: new Date(clock).toISOString() });
    },
    async lastRequest() {
      return reply(requests.at(-1) ?? null);
    },
  };

  async function fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/__harness/")) {
      const control = controls[pathname.slice("/__harness/".length)];
      if (!control || request.method !== "POST") return reply({ error: "no such control" }, 404);
      if (!db && pathname !== "/__harness/reset") return reply({ error: "call /__harness/reset first" }, 409);
      return control(((await request.json().catch(() => ({}))) ?? {}) as Parameters<typeof control>[0]);
    }
    if (!pathname.startsWith("/api/access/v1/")) return reply({ error: "not found" }, 404);
    const path = pathname.slice("/api/access/v1".length);
    for (const [method, pattern, handler, names] of ROUTES) {
      const match = request.method === method && path.match(pattern);
      if (!match) continue;
      requests.push({ method, path, actor: request.headers.get("x-actor") });
      const params = Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(match[i + 1])]));
      return handler(request, { params: Promise.resolve(params) });
    }
    return reply({ error: { code: "NOT_FOUND", message: "No such Access Platform route", retryable: false } }, 404);
  }

  return { fetch };
}

/** A deterministic 9-digit stand-in for igloohome's algoPIN (the real ones are deterministic too, EXP-20260928-01 K8). */
function algoPin(seed: string): string {
  let h = 7;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) % 1_000_000_000;
  return String(100_000_000 + (h % 900_000_000));
}
