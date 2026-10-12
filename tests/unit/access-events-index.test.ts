import { describe, expect, test } from "bun:test";

import { sql } from "drizzle-orm";

import { accessCabin } from "../helpers/access-platform";

// Code review R1–R7 (2026-10-12): the PINs page counts each PIN's door uses by (credential_id, type) in the journal, which only grows.
describe("the event journal's indexes", () => {
  test("a credential's events of one type are found by an index", async () => {
    const db = await accessCabin();
    const result = (await db.execute(
      sql`select indexdef from pg_indexes where schemaname = 'public' and tablename = 'access_events'`,
    )) as unknown as { rows?: { indexdef: string }[] } | { indexdef: string }[];
    const defs = (Array.isArray(result) ? result : (result.rows ?? [])).map((r) => r.indexdef);
    expect(defs.some((d) => /\(credential_id, type\)/.test(d))).toBe(true);
  });
});
