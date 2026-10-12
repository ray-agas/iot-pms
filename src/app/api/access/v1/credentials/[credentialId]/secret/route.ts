import { revealCredential } from "@/server/access-platform/credentials";
import { accessHandle } from "@/server/access-platform/http";

// Access Platform v1 §4.7: the PIN value, after credential.installed. Audited with X-Actor; the response is never cached.
export async function GET(request: Request, ctx: RouteContext<"/api/access/v1/credentials/[credentialId]/secret">) {
  const { credentialId } = await ctx.params;
  return accessHandle(request, "credentials:reveal", async ({ db, actor }) =>
    revealCredential(db, credentialId, actor),
  );
}
