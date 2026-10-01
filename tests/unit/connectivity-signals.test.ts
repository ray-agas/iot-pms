import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { CONNECTIVITY_SIGNALS } from "@/server/access-platform/cabins";

// L7: the `signal` values stored for a cabin's link state and sent in `cabin.connectivity_changed` are defined in the
// contract (§6). The code and the contract must name the same set.
describe("cabin connectivity signals (contract §6)", () => {
  test("the contract lists exactly the values the code can write", () => {
    const contract = readFileSync("docs/contracts/access-platform-v1.md", "utf8");
    const section = contract.slice(contract.indexOf("## 6. Cabin connectivity"), contract.indexOf("## 7. Errors"));
    const documented = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]!).sort();
    expect(documented).toEqual([...Object.values(CONNECTIVITY_SIGNALS)].sort());
  });

  test("a value is neutral: no vendor word", () => {
    for (const value of Object.values(CONNECTIVITY_SIGNALS)) expect(value).not.toMatch(/igloohome|algo|bridge/i);
  });
});
