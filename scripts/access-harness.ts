// The Access Platform contract harness (plan step 10): `bun run access:harness`, for Bobobox PMS's contract suite
// (`ACCESS_PLATFORM_CONTRACT_URL=http://127.0.0.1:3300/api/access/v1 bun test tests/contract` in bobobox-pms).
// The real /api/access/v1 routes and worker, a scripted lock, on the database in ACCESS_HARNESS_DATABASE_URL or TEST_DATABASE_URL,
// which must be named *_test: every /__harness/reset wipes it. It never builds an igloohome client, so no lock is touched.
import { randomBytes } from "node:crypto";

import postgres from "postgres";

const url = process.env.ACCESS_HARNESS_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const { assertTestDatabase, createHarness } = await import("@/server/access-platform/harness");
assertTestDatabase(url);
process.env.DATABASE_URL = url; // anything that still opens "the" database lands on the test one
process.env.ACCESS_PLATFORM_PIN_KEY = randomBytes(32).toString("base64"); // never the real vault key
process.env.AUTH_SECRET ||= randomBytes(32).toString("hex");
const { openPostgres } = await import("@/server/storage/db");

let client: postgres.Sql | undefined;
async function freshDatabase() {
  await client?.end();
  const wipe = postgres(url!, { max: 1, onnotice: () => {} }); // a plain connection: openPostgres migrates first
  await wipe.unsafe("DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await wipe.end();
  const db = await openPostgres(url!);
  client = (db as unknown as { $client: postgres.Sql }).$client;
  return db;
}

const port = Number(process.env.ACCESS_HARNESS_PORT ?? 3300);
const harness = createHarness({ openDb: freshDatabase });
Bun.serve({ port, hostname: "127.0.0.1", fetch: harness.fetch });
console.info(
  `[access-harness] http://127.0.0.1:${port}/api/access/v1 on ${new URL(url!).pathname.slice(1)}; POST /__harness/reset first`,
);
