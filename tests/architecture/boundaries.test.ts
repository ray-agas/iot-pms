import { describe, expect, test } from "bun:test";

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { violations } from "./boundaries";

const one = (file: string, spec: string) => violations({ [file]: `import { x } from "${spec}";` }).map((v) => v.rule);

describe("the domain", () => {
  test("imports nothing: no packages, no other layer", () => {
    expect(one("src/server/domain/models.ts", "drizzle-orm")).toEqual(["the domain imports nothing"]);
    expect(one("src/server/domain/models.ts", "../storage/db")).toEqual(["the domain imports nothing"]);
    expect(one("src/server/domain/models.ts", "./other")).toEqual([]);
  });
});

describe("pages and components", () => {
  test("never touch the database or the vendor's client; pure vendor helpers are fine (engineer copy)", () => {
    expect(one("src/app/(dashboard)/devices/page.tsx", "@/server/storage/db")).toEqual([
      "pages and components never touch the database",
    ]);
    expect(one("src/components/x.tsx", "@/server/igloohome/client")).toEqual([
      "pages and components never call the vendor directly",
    ]);
    expect(violations({ "src/components/x.tsx": 'import type { X } from "@/server/storage/schema";' }).length).toBe(1); // type imports count
    expect(one("src/components/x.tsx", "@/server/igloohome/redaction")).toEqual([]);
    expect(one("src/app/(dashboard)/devices/page.tsx", "@/server/application/dashboard")).toEqual([]);
  });

  test("the webhook intake route is the one page that stores (raw events, never processed)", () => {
    expect(one("src/app/api/webhooks/igloohome/route.ts", "@/server/storage/db")).toEqual([]);
  });
});

describe("the contract layer and the scripts", () => {
  test("never use the staff pages' views", () => {
    expect(one("src/server/access-platform/cabins.ts", "../application/dashboard")).toEqual([
      "the contract layer and the scripts never use the staff pages' views",
    ]);
    expect(one("scripts/access-worker.ts", "@/server/application/dashboard")).toEqual([
      "the contract layer and the scripts never use the staff pages' views",
    ]);
    expect(one("src/server/access-platform/worker.ts", "../application/pin-jobs")).toEqual([]); // shared use cases are fine
  });
});

test("the real src/ and scripts/ have no violations", () => {
  const root = join(import.meta.dir, "../..");
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name)) files[relative(root, p)] = readFileSync(p, "utf8");
    }
  };
  walk(join(root, "src"));
  walk(join(root, "scripts"));
  expect(violations(files)).toEqual([]);
});
