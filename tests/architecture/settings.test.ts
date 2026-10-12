import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// .env.example is the one list of settings (cleanup, user 2026-10-06): every name in it is read somewhere, and every
// name the code reads is in it (an optional one as a commented `# NAME=` line), so neither side can drift.
const ROOT = join(import.meta.dir, "../..");

// Set by the platform, never by .env: each with its reason.
const NOT_SETTINGS: Record<string, string> = {
  NODE_ENV: "set by Next.js and Bun; ACCESS_PLATFORM_ENV says where this runs (C4)",
  NEXT_RUNTIME: "set by Next.js (nodejs or edge) for instrumentation.ts",
  USER: "the shell's login name, used only to label CLI actors",
};

const tracked = Bun.spawnSync(["git", "ls-files"], { cwd: ROOT }).stdout.toString().split("\n").filter(Boolean);
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

function namesRead(): Set<string> {
  const names = new Set<string>();
  const add = (text: string, pattern: RegExp) => {
    for (const m of text.matchAll(pattern)) names.add(m[1]);
  };
  for (const file of tracked) {
    if (file === "tests/architecture/settings.test.ts") continue;
    // process.env.X, and env.X where an env record is passed in (src/server/config.ts, dev-reset.ts)
    if (/\.(ts|tsx|mts|mjs|js)$/.test(file)) add(read(file), /(?<![\w.])(?:process\.)?env\.([A-Z][A-Z0-9_]*)/g);
    // ${X} in docker-compose.yml and the database init scripts
    if (file === "docker-compose.yml" || /^db\/init\/.*\.sh$/.test(file)) add(read(file), /\$\{([A-Z][A-Z0-9_]*)/g);
  }
  return names;
}

function namesInExample(): Set<string> {
  return new Set([...read(".env.example").matchAll(/^(?:# ?)?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
}

test("every setting in .env.example is read by something", () => {
  const used = namesRead();
  expect([...namesInExample()].filter((name) => !used.has(name))).toEqual([]);
});

test("every setting the code reads is in .env.example (optional ones as a commented `# NAME=` line)", () => {
  const listed = namesInExample();
  expect([...namesRead()].filter((name) => !listed.has(name) && !(name in NOT_SETTINGS)).sort()).toEqual([]);
});
