// One-time dev reset before cabins come from Bobobox PMS (catalog plan step 6): `bun run access:reset-cabins`.
// Without ACCESS_PLATFORM_ALLOW_CABIN_RESET=yes it only prints what it would delete. With it, it deletes every cabin and every
// Access Platform record, and keeps the devices (without a cabin), keys, and job and webhook history.
// Afterwards: save the cabins in Bobobox PMS (they arrive here), then attach the devices again on Devices → Manage.
import { getDb } from "@/server/storage/db";
import { cabinResetPlan, resetCabins } from "@/server/access-platform/reset";

const db = await getDb();
const database = new URL(process.env.DATABASE_URL!).pathname.slice(1);
const plan = await cabinResetPlan(db);
console.info(`[reset] database ${database}: ${JSON.stringify(plan)}`);
if (process.env.ACCESS_PLATFORM_ALLOW_CABIN_RESET !== "yes") {
  console.info("[reset] nothing deleted. Set ACCESS_PLATFORM_ALLOW_CABIN_RESET=yes to run it.");
  process.exit(0);
}
await resetCabins(db, `cli:${process.env.USER ?? "user"}`);
console.info("[reset] done. Devices are kept, without a cabin.");
process.exit(0);
