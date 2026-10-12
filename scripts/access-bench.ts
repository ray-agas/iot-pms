// Access Platform bench driver (plan step 11, docs/research/igloohome/experiments/EXP-20260930-01-access-platform-bench.md). Run by the user
// or by Claude with the user watching the locks. It only writes Access Platform intent to the database; `bun run worker` does the
// lock work. It never prints a PIN: reveal it in the Access Platform → Access → PIN vault.
//   bun run access:bench issue <start in min> <minutes> [bed]   e.g. issue 3 10
//   bun run access:bench bed <credentialId>
//   bun run access:bench extend <credentialId> <extra minutes>
//   bun run access:bench revoke <credentialId> now|at_end
//   bun run access:bench status <credentialId>
//   bun run access:bench jobs [minutes back]            the worker's jobs, newest first
import { randomUUID } from "node:crypto";

import { desc, eq, gte } from "drizzle-orm";

import { getDb } from "@/server/storage/db";
import { providerJobs, webhookEvents, accessEvents } from "@/server/storage/schema";
import { redactDeviceId } from "@/server/igloohome/redaction";
import {
  addAccessPoint,
  changeWindow,
  getCredential,
  issueCredential,
  revokeCredential,
} from "@/server/access-platform/credentials";
import { eventOf } from "@/server/igloohome/webhooks";

const CABIN = "NAG01-C01"; // the bench cabin, in Nagambie (the showcase site; the user, 2026-10-08)
const ACTOR = `bench:${process.env.USER ?? "user"}`;
const [command, a, b, c] = process.argv.slice(2);
const db = await getDb();
const now = () => new Date();
const minute = (fromNowMin: number) => new Date(Math.ceil((Date.now() + fromNowMin * 60_000) / 60_000) * 60_000);
const local = (iso: string | Date) =>
  new Date(iso).toLocaleString("en-AU", { timeZone: "Australia/Melbourne", hour12: false }) + " Nagambie";
const show = (label: string, reply: { status: number; body: unknown }) =>
  console.log(`${label}: HTTP ${reply.status}\n${JSON.stringify(reply.body, null, 1)}`);

if (command === "issue" && a && b) {
  const id = randomUUID();
  const validFrom = minute(Number(a));
  const validUntil = new Date(validFrom.getTime() + Number(b) * 60_000);
  const body = {
    cabinCode: CABIN,
    holderRef: "bench",
    label: `BENCH-${id.slice(0, 4)}`,
    validFrom: validFrom.toISOString(),
    validUntil: validUntil.toISOString(),
    accessPoints: c === "bed" ? ["door", "bed"] : ["door"],
  };
  show(
    `issue ${id} (${local(validFrom)} → ${local(validUntil)})`,
    await issueCredential(db, { id, body, actor: ACTOR, client: "bench" }, { now: now() }),
  );
} else if (command === "bed" && a) {
  show("add bed", await addAccessPoint(db, { id: a, accessPoint: "bed", actor: ACTOR }, { now: now() }));
} else if (command === "extend" && a && b) {
  const current = (await getCredential(db, a)).body as { validUntil?: string };
  if (!current.validUntil) throw new Error("No such credential");
  const validUntil = new Date(Date.parse(current.validUntil) + Number(b) * 60_000).toISOString();
  show(
    `extend to ${local(validUntil)}`,
    await changeWindow(db, { id: a, body: { validUntil }, actor: ACTOR }, { now: now() }),
  );
} else if (command === "revoke" && a && (b === "now" || b === "at_end")) {
  show(
    `revoke ${b}`,
    await revokeCredential(db, { id: a, body: { reason: "other", when: b }, actor: ACTOR }, { now: now() }),
  );
} else if (command === "status" && a) {
  show("status", await getCredential(db, a));
  const events = await db.select().from(accessEvents).where(eq(accessEvents.credentialId, a)).orderBy(accessEvents.seq);
  for (const e of events) console.log(`  #${e.seq} ${e.occurredAt.toISOString()} ${e.type} ${JSON.stringify(e.data)}`);
} else if (command === "jobs") {
  const since = new Date(Date.now() - Number(a ?? 60) * 60_000);
  const jobs = await db
    .select()
    .from(providerJobs)
    .where(gte(providerJobs.createdAt, since))
    .orderBy(desc(providerJobs.id));
  for (const j of jobs.filter((x) => x.actor === "access:worker")) {
    const hook = j.providerJobId
      ? (await db.select().from(webhookEvents).where(eq(webhookEvents.eventType, 3))).find(
          (w) => eventOf(w.body)?.data?.jobId === j.providerJobId,
        )
      : undefined;
    const result = hook
      ? `result ${eventOf(hook.body)?.data?.jobStatus} at ${hook.receivedAt.toISOString()}`
      : "no result yet";
    console.log(
      `#${j.id} ${j.createdAt.toISOString()} ${j.kind} ${redactDeviceId(j.deviceId)} ${j.state} ${j.errorCode ?? ""} ${result}`,
    );
  }
} else {
  console.error(
    "Usage: bun run access:bench issue <start in min> <minutes> [bed] | bed <id> | extend <id> <min> | revoke <id> now|at_end | status <id> | jobs [min]",
  );
  process.exitCode = 1;
}
process.exit();
