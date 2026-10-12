import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { AUDIT_ACTIONS, REFUSED_AS } from "@/server/audit-actions";

// L7: one scheme for audit actions: <noun>.<what happened, past tense> (glossary §4). The list is also the type of
// audit()'s second argument, so a name outside it does not compile; this test keeps the list itself in shape.
describe("audit action names", () => {
  test("every action is <noun>.<past-tense words>, lower case with underscores", () => {
    for (const a of AUDIT_ACTIONS) {
      expect(a).toMatch(/^[a-z]+(_[a-z]+)*\.[a-z]+(_[a-z]+)*$/);
      expect(a.split(".")[1]!, a).toMatch(/(^|_)([a-z]+ed|reset)(_|$)/); // a past-tense word: created, signed_in, lock_refused, reset
    }
  });

  test("no name appears twice", () => {
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
  });

  test("a refused attempt is named by its own action, and every target is in the list", () => {
    for (const [asked, refused] of Object.entries(REFUSED_AS)) {
      expect(AUDIT_ACTIONS as readonly string[], asked).toContain(asked);
      expect(AUDIT_ACTIONS as readonly string[], refused).toContain(refused);
      expect(refused).toMatch(/_refused$/);
    }
  });

  test("the contract's event types (§5.2) are exactly the ones the code writes", () => {
    const contract = readFileSync("docs/contracts/access-platform-v1.md", "utf8");
    const documented = [...contract.matchAll(/^\| `((?:credential|cabin)\.[a-z_]+)` \|/gm)].map((m) => m[1]!).sort();
    const sources = ["journal", "worker", "lifecycle", "offline", "reader"]
      .map((f) => readFileSync(`src/server/access-platform/${f}.ts`, "utf8"))
      .join("\n");
    const written = [
      ...new Set([...sources.matchAll(/type: "((?:credential|cabin)\.[a-z_]+)"/g)].map((m) => m[1]!)),
    ].sort();
    expect(written).toEqual(documented);
  });
});
