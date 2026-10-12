import { describe, expect, test } from "bun:test";

import { migrate } from "drizzle-orm/pglite/migrator";

import { MIGRATIONS_FOLDER } from "@/server/storage/db";
import { cabins } from "@/server/storage/schema";
import { checkReset, wipeDatabase } from "@/server/dev-reset";

import { openTestDb } from "../helpers/db";

// Development only (the user, 2026-10-02): `bun run dev:reset <stage>`; the wiki shows its --help.

describe("the guard", () => {
  const local = { DATABASE_URL: "postgres://access_platform:x@127.0.0.1:5432/access_platform" };
  test("refuses production, a database that is not on this machine, and a deleting stage without --yes", () => {
    expect(checkReset({ ...local, ACCESS_PLATFORM_ENV: "production" }, "db", ["--yes"])).toMatch(
      /ACCESS_PLATFORM_ENV=production/,
    );
    expect(checkReset({ ...local, NODE_ENV: "production" }, "db", ["--yes"])).toBeUndefined(); // Next sets NODE_ENV; it says nothing about where this runs
    expect(checkReset({ DATABASE_URL: "postgres://u:p@db.example.com:5432/x" }, "db", ["--yes"])).toMatch(
      /not on this machine/,
    );
    expect(checkReset(local, "db", [])).toMatch(/--yes/);
    expect(checkReset(local, "volume", [])).toMatch(/--yes/);
    expect(checkReset(local, "db", ["--yes"])).toBeUndefined();
  });
});

test("db: everything goes (tables, the journal's append-only function, the migration record); migrating again works", async () => {
  const db = await openTestDb();
  await db
    .insert(cabins)
    .values({ name: "Cabin 01 · SYD01-C01", cabinCode: "SYD01-C01", timeZone: "Australia/Sydney", createdBy: "root" });
  await wipeDatabase(db);
  expect(
    await db
      .select()
      .from(cabins)
      .catch(() => "no table"),
  ).toBe("no table");
  await migrate(db as never, { migrationsFolder: MIGRATIONS_FOLDER });
  expect(await db.select().from(cabins)).toEqual([]);
});
