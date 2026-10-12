import { sql } from "drizzle-orm";

import type { Db } from "./storage/db";

// Development only: the stages `bun run dev:reset` can put back (scripts/dev-reset.ts). Nothing is released yet
// (the user, 2026-10-02); after release this becomes an operations runbook, not a script anyone can run.

const DELETING = new Set(["db", "cabins", "volume"]);

/** Why a reset must not run here, or undefined when it may: a local database, not production, and --yes to delete. */
export function checkReset(
  env: Record<string, string | undefined>,
  stage: string,
  flags: string[],
): string | undefined {
  if (env.ACCESS_PLATFORM_ENV === "production")
    return "refused: ACCESS_PLATFORM_ENV=production (dev:reset is for development only)";
  let host = "";
  try {
    host = new URL(env.DATABASE_URL ?? "").hostname;
  } catch {}
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) return "refused: DATABASE_URL is not on this machine";
  if (DELETING.has(stage) && !flags.includes("--yes"))
    return `refused: "${stage}" deletes data; run it again with --yes`;
  return undefined;
}

/**
 * Empties the Access Platform database: its tables live in public (with the journal's append-only function), the
 * migration record in drizzle. The database user owns both (it owns the database), so it can drop them.
 */
export async function wipeDatabase(db: Db): Promise<void> {
  for (const statement of [
    "DROP SCHEMA public CASCADE",
    "CREATE SCHEMA public",
    "DROP SCHEMA IF EXISTS drizzle CASCADE",
  ])
    await db.execute(sql.raw(statement));
}
