import { describe, expect, test } from "bun:test";

import { appendAccessEvents, readAccessFeed } from "@/server/access-platform/journal";
import type { Db } from "@/server/storage/db";

import { openTestDb } from "../helpers/db";

// The feed's epoch (contract §5.1; the PMS's pre-pilot checklist, "a feed epoch"): GET /events says which journal the
// numbers belong to, so a PMS holding position 10 of an older journal can tell the numbers started over after a reset.
// The journal is append-only, so its first event's id is the same for its whole life and differs in any new journal.

const NOW = new Date("2026-10-09T04:00:00Z");
const add = (db: Db, type: string) => appendAccessEvents(db, [{ type, data: {} }], NOW);
const feed = async (db: Db, after = "0") =>
  (await readAccessFeed(db, new URLSearchParams({ after }))).body as {
    events: { id: string }[];
    next: number;
    epoch: string | null;
  };

describe("GET /events epoch", () => {
  test("null while the journal is empty", async () => {
    const db = await openTestDb();
    expect((await feed(db)).epoch).toBeNull();
  });

  test("the first event's id, the same on every page and as the journal grows", async () => {
    const db = await openTestDb();
    await add(db, "credential.installed");
    const first = await feed(db);
    expect(first.epoch).toBe(first.events[0].id);
    await add(db, "credential.revoked");
    await add(db, "cabin.connectivity_changed");
    expect((await feed(db)).epoch).toBe(first.epoch);
    expect((await feed(db, "2")).epoch).toBe(first.epoch); // a page that does not hold the first event still names the journal
    expect((await feed(db, "9")).epoch).toBe(first.epoch); // so does one past the end
  });

  test("a journal that started over (a reset) has another epoch, though its numbers restart from 1", async () => {
    const before = await openTestDb();
    await add(before, "credential.installed");
    const old = await feed(before);
    const after = await openTestDb(); // the test engine is wiped and migrated again: a reset
    await add(after, "credential.installed");
    const again = await feed(after);
    expect(again.events).toHaveLength(1);
    expect(again.epoch).not.toBe(old.epoch);
  });
});
