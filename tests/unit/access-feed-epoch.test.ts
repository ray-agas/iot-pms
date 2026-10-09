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
  (await readAccessFeed(db, new URLSearchParams({ after }))).body as { events: { id: string }[]; next: number; epoch: string | null };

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

  test("another journal has another epoch", async () => {
    const a = await openTestDb();
    const b = await openTestDb();
    await add(a, "credential.installed");
    await add(b, "credential.installed");
    expect((await feed(a)).epoch).not.toBe((await feed(b)).epoch);
  });
});
