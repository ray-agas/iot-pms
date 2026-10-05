import { expect, it } from "bun:test";
import { join } from "node:path";

// Each repo owns its database setup (Bobobox four-apps plan P6 step 1; user, 2026-10-05): this Postgres server is the
// Access Platform's alone. Bobobox PMS runs its own (bobobox-pms/docker-compose.yml), so a reset here never touches it.
const ROOT = join(import.meta.dir, "../..");

it("creates only the Access Platform's role and databases, with the password in DATABASE_URL (user, 2026-10-06: no copy)", async () => {
  const init = await Bun.file(join(ROOT, "db/init/10-access-platform.sh")).text();
  expect(init).toContain("CREATE ROLE access_platform LOGIN PASSWORD '${password}';"); // read from DATABASE_URL: no copy
  expect(init).toMatch(/password=.*DATABASE_URL/);
  expect(init).toContain("CREATE DATABASE access_platform_test OWNER access_platform;");
  expect(init).not.toMatch(/bobobox_pms|BOBOBOX_PMS/); // no PMS role, database or setting (a pointer to its own setup is fine)
  const compose = await Bun.file(join(ROOT, "docker-compose.yml")).text();
  expect(compose).not.toMatch(/BOBOBOX_PMS/);
  expect(compose).toMatch(/DATABASE_URL: \$\{DATABASE_URL:\?/);
  for (const file of ["docker-compose.yml", "db/init/10-access-platform.sh", ".env.example"]) {
    expect(await Bun.file(join(ROOT, file)).text()).not.toContain("ACCESS_PLATFORM_DB_PASSWORD");
  }
});
