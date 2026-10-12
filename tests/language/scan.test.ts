import { describe, expect, it } from "bun:test";

import { compareToBaseline, countHits, type Rule, scanText } from "./scan";

// The language guard's engine (bobobox-pms-architecture/knowledge/00-source-of-truth/ubiquitous-language.md). The guard
// itself is tests/language/language.test.ts; these tests hold the engine's own behaviour.
const ban: Rule = { id: "foo", prefer: "bar", pattern: /\bfoo\w*/, allowMatch: /^fooCode$/ };

describe("scanText", () => {
  it("flags a banned word once per line, with the line number", () => {
    expect(scanText("a.ts", "fine\nuse foo and foobar here\nfine", [ban])).toEqual([
      { rule: "foo", file: "a.ts", line: 2, text: "use foo and foobar here" },
    ]);
  });

  it("lets a defined term that merely contains the word through, unless the line has another banned use", () => {
    expect(scanText("a.ts", "fooCode", [ban])).toEqual([]);
    expect(scanText("a.ts", "fooCode and foo", [ban])).toHaveLength(1);
  });

  it("skips an exempt line, and a line that carries its own language-allow marker", () => {
    const exempt: Rule = { ...ban, exemptLine: /formerly/ };
    expect(scanText("a.ts", "foo (formerly bar)", [exempt])).toEqual([]);
    expect(scanText("a.ts", "foo // language-allow(foo): the vendor's own name", [ban])).toEqual([]);
    expect(scanText("a.ts", "foo // language-allow(other)", [ban])).toHaveLength(1);
  });

  it("skips comment lines when the rule is about shown text", () => {
    const shown: Rule = { ...ban, skipComments: true };
    expect(
      scanText("a.tsx", "// foo here\n * foo here\n/* foo */\n{/* foo */}\n<p>foo</p>", [shown]).map((h) => h.line),
    ).toEqual([5]);
  });

  it("applies a rule only to the paths it includes and not to those it excludes", () => {
    const scoped: Rule = { ...ban, include: /^src\//, exclude: /^src\/legacy\// };
    expect(scanText("docs/a.md", "foo", [scoped])).toEqual([]);
    expect(scanText("src/legacy/a.ts", "foo", [scoped])).toEqual([]);
    expect(scanText("src/a.ts", "foo", [scoped])).toHaveLength(1);
  });

  it("flags a file by its path alone, at line 0", () => {
    const byPath: Rule = { id: "file", prefer: "reservation.ts", pathPattern: /booking\.ts$/ };
    expect(scanText("src/booking.ts", "anything", [byPath])).toEqual([
      { rule: "file", file: "src/booking.ts", line: 0, text: "src/booking.ts" },
    ]);
    expect(scanText("src/reservation.ts", "anything", [byPath])).toEqual([]);
  });
});

describe("the ratchet", () => {
  const hits = (file: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ rule: "foo", file, line: i + 1, text: "foo" }));

  it("counts matching lines per rule and file", () => {
    expect(countHits([...hits("a.ts", 2), ...hits("b.ts", 1)])).toEqual({ foo: { "a.ts": 2, "b.ts": 1 } });
  });

  it("passes when nothing got worse and nothing got better", () => {
    expect(compareToBaseline({ foo: { "a.ts": 2 } }, { foo: { "a.ts": 2 } })).toEqual({ worse: [], stale: [] });
  });

  it("fails on more lines than the baseline allows, and on a file the baseline does not know", () => {
    const r = compareToBaseline({ foo: { "a.ts": 3, "new.ts": 1 } }, { foo: { "a.ts": 2 } });
    expect(r.worse).toEqual(["foo a.ts: 3 (baseline 2)", "foo new.ts: 1 (baseline 0)"]);
    expect(r.stale).toEqual([]);
  });

  it("fails when the baseline is out of date, so it can only go down and never goes stale", () => {
    const r = compareToBaseline({ foo: { "a.ts": 1 } }, { foo: { "a.ts": 2, "gone.ts": 4 } });
    expect(r.worse).toEqual([]);
    expect(r.stale).toEqual(["foo a.ts: 1 (baseline 2)", "foo gone.ts: 0 (baseline 4)"]);
  });
});
