import { getCredential, issueCredential } from "@/server/access-platform/credentials";
import { readJson, accessHandle } from "@/server/access-platform/http";

type Ctx = RouteContext<"/api/access/v1/credentials/[credentialId]">;

// Access Platform v1 §4.3: issue a stay's PIN (accepted now, installed later by the worker; see the events).
export async function PUT(request: Request, ctx: Ctx) {
  const { credentialId } = await ctx.params;
  return accessHandle(request, "credentials:write", async ({ db, actor, client, now }) =>
    issueCredential(db, { id: credentialId, body: await readJson(request), actor, client }, { now }),
  );
}

// Access Platform v1 §4.8: status, never the PIN.
export async function GET(request: Request, ctx: Ctx) {
  const { credentialId } = await ctx.params;
  return accessHandle(request, "credentials:read", async ({ db }) => getCredential(db, credentialId));
}
