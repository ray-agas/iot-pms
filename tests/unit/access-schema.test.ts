import { describe, expect, test } from "bun:test";

import { sql } from "drizzle-orm";

import { openTestDb } from "../helpers/db";

// The Access Platform's tables, triggers and keys carry its name (renamed 2026-10-01, docs/plans/catalog-plan.md step 0b).
describe("the Access Platform schema", () => {
  test("its tables, its append-only trigger and its function have Access Platform names", async () => {
    const db = await openTestDb();
    const rows = async (q: ReturnType<typeof sql>) => {
      const r = (await db.execute(q)) as unknown as { rows?: Record<string, string>[] } | Record<string, string>[];
      return (Array.isArray(r) ? r : (r.rows ?? [])).map((x) => Object.values(x)[0]);
    };
    expect(
      await rows(
        sql`select table_name from information_schema.tables where table_schema = 'public' and table_name in ('access_keys', 'access_credentials', 'access_points', 'access_events', 'access_cursors', 'access_cabin_links') order by 1`,
      ),
    ).toEqual([
      "access_cabin_links",
      "access_credentials",
      "access_cursors",
      "access_events",
      "access_keys",
      "access_points",
    ]);
    expect(
      await rows(
        sql`select tgname from pg_trigger where tgrelid = 'access_events'::regclass and not tgisinternal order by 1`,
      ),
    ).toEqual(["access_events_no_change", "access_events_no_truncate"]);
    expect(await rows(sql`select proname from pg_proc where proname = 'access_events_append_only'`)).toEqual([
      "access_events_append_only",
    ]);
  });
});
