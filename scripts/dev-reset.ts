import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { cabinResetPlan, resetCabins } from "@/server/access-platform/reset";
import { checkReset, wipeDatabase } from "@/server/dev-reset";
import { openPostgres, type Db } from "@/server/storage/db";

// bun run dev:reset <stage> [--yes]: puts one development stage back. Development only (the user, 2026-10-02).
// The wiki shows `bun run dev:reset help`, so this text is the documentation: keep it true.
const HELP = `bun run dev:reset <stage> [--yes]        Access Platform, development only

Stages (all need --yes):
  cabins   Deletes every cabin and every credential record (access points, vault PINs, the event journal, link
           states). Keeps the devices (without a cabin), the igloohome account, job and webhook history, the machine
           keys; event numbers carry on, so the PMS's feed position stays valid. Then, in bobobox-pms:
           bun run dev:reset replay access.platform-cabins --yes (the PMS sends its cabins again), and attach the
           devices again on Devices → Manage.
  db       Deletes everything in the Access Platform database (DATABASE_URL) and applies the migrations: staff users,
           machine keys, devices, cabins, history. Then: sign in with the .env break-glass account, bun run access:key
           (put the key in the PMS's ACCESS_PLATFORM_KEY), adopt the devices again, and in bobobox-pms:
           bun run dev:reset replay access.platform-feed --yes   (event numbers restart at 1)
           bun run dev:reset replay access.platform-cabins --yes (its cabins come back)
  volume   Deletes the whole local Postgres volume (every database on it, the PMS's too) and starts an empty one.
           The init script creates access_platform and access_platform_test, and bobobox_pms and bobobox_pms_test
           when BOBOBOX_PMS_DB_PASSWORD is set in this .env. Stop both dev servers and both workers first. Then:
           bun run access:key here, and bun run seed in bobobox-pms (both apps migrate when they start).
  help     This text.

Elsewhere:
  Bobobox PMS   cd ../bobobox-pms && bun run dev:reset help   (its database, a consumer's replay, retries, the mail inbox)

Refused when ACCESS_PLATFORM_ENV=production or DATABASE_URL is not on this machine.`;

const [stage = "help", ...rest] = process.argv.slice(2);
if (stage === "help" || !["cabins", "db", "volume"].includes(stage)) {
  console.info(HELP);
  process.exit(stage === "help" ? 0 : 2);
}
const refused = checkReset(process.env, stage, rest);
if (refused) {
  console.error(refused);
  process.exit(1);
}
const url = process.env.DATABASE_URL!;

if (stage === "cabins") {
  const db = await openPostgres(url);
  console.info(`[dev:reset] cabins: ${JSON.stringify(await cabinResetPlan(db))}`);
  await resetCabins(db, `cli:${process.env.USER ?? "user"}`);
  console.info("[dev:reset] cabins: done; devices are kept, without a cabin");
} else if (stage === "db") {
  const raw = postgres(url, { max: 1, onnotice: () => {} });
  await wipeDatabase(drizzle(raw) as unknown as Db);
  await raw.end();
  await openPostgres(url); // applies the migrations
  console.info("[dev:reset] db: emptied and migrated; see `bun run dev:reset help` for what to do next");
} else {
  const run = (...cmd: string[]) => {
    const r = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" });
    if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed`);
  };
  run("docker", "compose", "down", "-v");
  run("docker", "compose", "up", "-d", "db");
  for (let i = 0; i < 60; i++) {
    const ps = Bun.spawnSync(["docker", "compose", "ps", "db", "--format", "{{.Health}}"]).stdout.toString().trim();
    if (ps === "healthy") break;
    await Bun.sleep(1000);
  }
  console.info("[dev:reset] volume: a new, empty Postgres is up; see `bun run dev:reset help` for what to do next");
}
process.exit(0);
