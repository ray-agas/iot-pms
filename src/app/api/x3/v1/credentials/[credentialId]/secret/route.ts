import { revealCredential } from "@/server/x3/credentials";
import { x3Handle } from "@/server/x3/http";

// X3 v1 §4.7: the PIN value, after credential.installed. Audited with X-Actor; the response is never cached.
export async function GET(request: Request, ctx: RouteContext<"/api/x3/v1/credentials/[credentialId]/secret">) {
  const { credentialId } = await ctx.params;
  return x3Handle(request, "credentials:reveal", async ({ db, actor }) => revealCredential(db, credentialId, actor));
}
