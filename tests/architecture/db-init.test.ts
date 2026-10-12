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

it("reads the password from the whole DATABASE_URL, and finds none in a URL it cannot read whole", async () => {
  const script = await Bun.file(join(ROOT, "db/init/10-access-platform.sh")).text();
  const line = script.split("\n").find((l) => l.startsWith("password=$("))!;
  const passwordOf = (url: string) =>
    Bun.spawnSync(["sh", "-c", `${line}; printf '%s' "$password"`], { env: { DATABASE_URL: url } }).stdout.toString();
  expect(passwordOf("postgres://app_user:abc123XYZ@127.0.0.1:5433/app_db")).toBe("abc123XYZ");
  // the characters a URL never escapes (- . _ ~) are fine, and so are settings after a ?
  expect(passwordOf("postgres://app_user:a-b.c_d~9@127.0.0.1:5433/app_db?sslmode=disable")).toBe("a-b.c_d~9");
  for (const bad of [
    "postgres://app_user:p@ss/word@127.0.0.1:5433/app_db",
    "postgres://app_user:p%40ss@127.0.0.1:5433/app_db",
    "postgres://app_user@127.0.0.1:5433/app_db",
    "",
  ]) {
    expect(passwordOf(bad)).toBe("");
  }
});
