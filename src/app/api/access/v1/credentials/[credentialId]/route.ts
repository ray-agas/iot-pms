import { getCredential, issueCredential } from "@/server/x3/credentials";
import { readJson, x3Handle } from "@/server/x3/http";

type Ctx = RouteContext<"/api/access/v1/credentials/[credentialId]">;

// Access Platform v1 §4.3: issue a stay's PIN (accepted now, installed later by the worker; see the events).
export async function PUT(request: Request, ctx: Ctx) {
  const { credentialId } = await ctx.params;
  return x3Handle(request, "credentials:write", async ({ db, actor, client, now }) =>
    issueCredential(db, { id: credentialId, body: await readJson(request), actor, client }, { now }),
  );
}

// Access Platform v1 §4.8: status, never the PIN.
export async function GET(request: Request, ctx: Ctx) {
  const { credentialId } = await ctx.params;
  return x3Handle(request, "credentials:read", async ({ db }) => getCredential(db, credentialId));
}
