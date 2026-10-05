import { expect, it } from "bun:test";
import { join } from "node:path";

// Each repo owns its database setup (Bobobox four-apps plan P6 step 1; user, 2026-10-05): this Postgres server is the
// Access Platform's alone. Bobobox PMS runs its own (bobobox-pms/docker-compose.yml), so a reset here never touches it.
const ROOT = join(import.meta.dir, "../..");

it("creates only the Access Platform's role and databases", async () => {
  const init = await Bun.file(join(ROOT, "db/init/10-access-platform.sh")).text();
  expect(init).toContain("CREATE ROLE access_platform LOGIN");
  expect(init).toContain("CREATE DATABASE access_platform_test OWNER access_platform;");
  expect(init).not.toMatch(/bobobox_pms|BOBOBOX_PMS/); // no PMS role, database or setting (a pointer to its own setup is fine)
  const compose = await Bun.file(join(ROOT, "docker-compose.yml")).text();
  expect(compose).not.toMatch(/BOBOBOX_PMS/);
});
