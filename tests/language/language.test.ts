import { describe, expect, it } from "bun:test";

import baseline from "./baseline.json";
import { RULES } from "./rules";
import { compareToBaseline, type Counts, countHits, scanRepo } from "./scan";

// The ubiquitous-language guard (glossary: bobobox-au-architecture/knowledge/00-source-of-truth/ubiquitous-language.md).
// It fails the build when a word the glossary replaced appears where it did not before. Known leftovers are recorded in
// baseline.json, which can only go down (`bun run language:baseline` lowers it after a rename). When it is empty, the
// rename is finished and the file is deleted.
const ROOT = `${import.meta.dir}/../..`;

describe("the ubiquitous language", () => {
  it("uses no word the glossary replaced where it was not used before; the baseline only goes down", async () => {
    const hits = await scanRepo(ROOT, RULES);
    const { worse, stale } = compareToBaseline(countHits(hits), baseline as Counts);
    const say = Object.fromEntries(RULES.map((r) => [r.id, r.prefer]));
    const explain = (entry: string) => {
      const [rule, file] = [entry.split(" ")[0]!, entry.split(" ")[1]!.replace(/:$/, "")];
      const lines = hits.filter((h) => h.rule === rule && h.file === file).slice(0, 3).map((h) => `      ${h.line}: ${h.text}`);
      return `${entry} — say: ${say[rule]}\n${lines.join("\n")}`;
    };
    expect(worse.map(explain)).toEqual([]);
    expect(stale.map((s) => `${s} — lower the baseline: bun run language:baseline`)).toEqual([]);
  });
});
