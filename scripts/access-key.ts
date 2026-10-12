// Access Platform machine keys for Bobobox PMS (docs/contracts/access-platform-v1.md §2). Run by an Access Platform super-admin on the server:
//   bun run access:key create au cabins:read,credentials:write,credentials:read,credentials:reveal,events:read
//   bun run access:key list
//   bun run access:key revoke <id>
// A new key is printed once and never stored in plain text; put it in the PMS's .env and nowhere else.
import { ACCESS_SCOPES, createKey, listKeys, revokeKey } from "@/server/access-platform/keys";

const actor = `cli:${process.env.USER ?? "unknown"}`;
const [command, a, b] = process.argv.slice(2);

async function main() {
  if (command === "create" && a && b) {
    const result = await createKey({ client: a, scopes: b.split(",").map((s) => s.trim()) }, actor);
    if (!result.ok) return fail(result.reason);
    console.log(
      `Key #${result.id} for ${a}. Shown once; store it only in the client's secret config:\n\n${result.key}\n`,
    );
  } else if (command === "list") {
    for (const k of await listKeys())
      console.log(
        `#${k.id}  ${k.client}  ${k.revokedAt ? `revoked ${k.revokedAt.toISOString()}` : "active"}  ${k.scopes.join(" ")}  (by ${k.createdBy}, ${k.createdAt.toISOString()})`,
      );
  } else if (command === "revoke" && Number.isInteger(Number(a))) {
    const result = await revokeKey(Number(a), actor);
    if (!result.ok) return fail(result.reason);
    console.log(`Key #${a} revoked`);
  } else {
    return fail(
      `Usage: bun run access:key create <client> <scope,scope…> | list | revoke <id>\nScopes: ${ACCESS_SCOPES.join(", ")}`,
    );
  }
}

function fail(message: string) {
  console.error(message);
  process.exitCode = 1;
}

await main();
process.exit();
