// The Access Platform worker (docs/plans/access-platform-implementation-plan.md §5): `bun run worker`, a separate process next to Next.js.
// It sends real PIN jobs to real locks when IGLOOHOME_ENABLE_PIN_JOBS=true and an Access Platform credential is pending, so run it
// only on purpose, with the bench cabin confirmed (CLAUDE.md §6). Ctrl-C stops it after the current tick.
import { igloohomeAs } from "@/server/application/igloohome-session";
import { machineCaller } from "@/server/application/scopes";
import { getAppEnvironment, getIgloohomeConfig } from "@/server/config";
import { getDb } from "@/server/storage/db";
import { runAccessTick } from "@/server/access-platform/worker";

const TICK_MS = 1_000;
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => (stopping = true));

getAppEnvironment(); // refuse to start without ACCESS_PLATFORM_ENV, like the web app
const db = await getDb();
const enabled = Boolean(getIgloohomeConfig()?.enablePinJobs);
console.info(
  `[access-worker] started; PIN jobs ${enabled ? "ON: pending Access Platform credentials will be written to their locks" : "off (IGLOOHOME_ENABLE_PIN_JOBS is not true)"}`,
);

while (!stopping) {
  try {
    const caller = await machineCaller(db);
    const result = await runAccessTick({
      db,
      now: new Date(),
      enabled,
      algoPin: Boolean(getIgloohomeConfig()?.enableAlgoPin),
      api: igloohomeAs(caller.scopes),
    });
    if (Object.values(result).some(Boolean))
      console.info(
        `[access-worker] ${Object.entries(result)
          .map(([k, n]) => `${k} ${n}`)
          .join(", ")}`,
      );
  } catch (error) {
    console.error("[access-worker] tick failed:", (error as Error)?.name ?? "error"); // never the message: it may quote vendor text
  }
  await Bun.sleep(TICK_MS);
}
console.info("[access-worker] stopped");
process.exit(0);
