import { afterAll, beforeAll, expect, it } from "bun:test";

import postgres from "postgres";

import { openPostgres, type Db } from "@/server/storage/db";
import { appendAccessEvents, readAccessFeed } from "@/server/access-platform/journal";

// Access Platform feed guarantee (docs/contracts/access-platform-v1.md §5.1): "the feed never skips an event". Real Postgres only: PGlite has
// one connection and cannot interleave transactions. Runs when TEST_DATABASE_URL points at a database whose name ends
// in _test (its public and drizzle schemas are wiped first). Same technique and test as Bobobox PMS's journal.
const url = process.env.TEST_DATABASE_URL;
const enabled = Boolean(url && new URL(url).pathname.endsWith("_test"));
let db: Db;

beforeAll(async () => {
  if (!enabled) return;
  const wipe = postgres(url!, { max: 1, onnotice: () => {} }); // a plain connection: openPostgres migrates first
  await wipe.unsafe("DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await wipe.end();
  db = await openPostgres(url!);
});
afterAll(async () => {
  if (enabled) await (db as unknown as { $client: postgres.Sql }).$client.end();
});

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seqs = async () =>
  ((await readAccessFeed(db, new URLSearchParams())).body as { events: { seq: number; type: string }[] }).events.map(
    (e) => [e.seq, e.type],
  );

it.skipIf(!enabled)("a reader never sees a later event while an earlier one is uncommitted (no gaps)", async () => {
  const now = new Date();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));

  // T1 appends (takes seq 1) and stays open. T2 appends after it and commits as soon as it can.
  const t1 = db.transaction(async (tx) => {
    await appendAccessEvents(tx as unknown as Db, [{ type: "t.first", data: {} }], now);
    await held;
  });
  await tick(100);
  const t2 = db.transaction((tx) => appendAccessEvents(tx as unknown as Db, [{ type: "t.second", data: {} }], now));
  await tick(200);

  expect(await seqs()).toEqual([]); // without the lock, "t.second" (seq 2) would be visible alone
  release();
  await Promise.all([t1, t2]);
  expect(await seqs()).toEqual([
    [1, "t.first"],
    [2, "t.second"],
  ]);
});
