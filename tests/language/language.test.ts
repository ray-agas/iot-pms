import { describe, expect, it } from "bun:test";

import { RULES } from "./rules";
import { compareToBaseline, countHits, scanRepo } from "./scan";

// The ubiquitous-language guard (glossary: bobobox-pms-architecture/knowledge/00-source-of-truth/ubiquitous-language.md).
// It fails the build when a word the glossary replaced appears anywhere in living text. The rename is finished (step L8),
// so there is no list of known leftovers: a line that must keep an old word says why on that line, with
// `language-allow(<rule id>): <reason>`. History (old migrations, dated plan logs, research notes) is not scanned.
const ROOT = `${import.meta.dir}/../..`;

describe("the ubiquitous language", () => {
  it("uses no word the glossary replaced", async () => {
    const hits = await scanRepo(ROOT, RULES);
    const { worse } = compareToBaseline(countHits(hits), {});
    const say = Object.fromEntries(RULES.map((r) => [r.id, r.prefer]));
    const explain = (entry: string) => {
      const [rule, file] = [entry.split(" ")[0]!, entry.split(" ")[1]!.replace(/:$/, "")];
      const lines = hits
        .filter((h) => h.rule === rule && h.file === file)
        .slice(0, 3)
        .map((h) => `      ${h.line}: ${h.text}`);
      return `${entry} — say: ${say[rule]}\n${lines.join("\n")}`;
    };
    expect(worse.map(explain)).toEqual([]);
  });
});
