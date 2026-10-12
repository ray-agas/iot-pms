import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Every relative link in our Markdown leads somewhere (cleanup, user 2026-10-06): a moved or renamed file fails here
// instead of leaving dead links. Web links, mailto and same-page anchors are not checked; a #fragment is ignored.
const ROOT = join(import.meta.dir, "../..");

test("every relative Markdown link resolves to an existing file", () => {
  const files = Bun.spawnSync(["git", "ls-files", "*.md"], { cwd: ROOT }).stdout.toString().split("\n").filter(Boolean);
  const broken: string[] = [];
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), "utf8")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/`[^`\n]*`/g, ""); // code is not a link
    for (const [, raw] of text.matchAll(/\]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      if (/^([a-z][a-z0-9+.-]*:|#)/i.test(raw)) continue; // http(s), mailto, … and same-page anchors
      const target = decodeURIComponent(raw.split("#")[0]);
      if (!existsSync(join(ROOT, dirname(file), target))) broken.push(`${file} → ${raw}`);
    }
  }
  expect(broken).toEqual([]);
});
