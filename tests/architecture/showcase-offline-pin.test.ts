import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The showcase offline PIN (docs/plans/showcase-offline-pin.md; the user merged it into main, 2026-10-09) is meant to be removed
// cleanly once the algoPIN's future is decided. Every place it touches carries one marker, and this list is the removal list.
const MARKER = "SHOWCASE ONLY (offline PIN)";
const PLACES = [
  "src/app/api/access/v1/credentials/[credentialId]/showcase-offline-pins/route.ts",
  "src/lib/algopin-rules.ts",
  "src/server/access-platform/showcase-offline-pins.ts",
  "tests/unit/access-showcase-offline.test.ts",
];
const ROOT = join(import.meta.dir, "../..");
const SELF = "tests/architecture/showcase-offline-pin.test.ts";
const files = Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard"], { cwd: ROOT })
  .stdout.toString()
  .split("\n")
  .filter((f) => /^(src|scripts|tests)\/.*\.(ts|tsx)$/.test(f) && f !== SELF);
const text = (f: string) => readFileSync(join(ROOT, f), "utf8");

describe("the showcase offline PIN can be removed cleanly", () => {
  it("every place it touches carries the marker, and the list of places is complete", () => {
    expect(files.filter((f) => text(f).includes(MARKER)).sort()).toEqual([...PLACES].sort());
  });

  it("speaks of it in one way only: the marker, never a branch it no longer lives on", () => {
    const loose = files.filter((f) =>
      /showcase only(?! \(offline PIN\))|showcase\/offline-pin/i.test(text(f).replaceAll(MARKER, "")),
    );
    expect(loose).toEqual([]);
  });
});
