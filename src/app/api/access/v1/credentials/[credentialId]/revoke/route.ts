import { revokeCredential } from "@/server/access-platform/credentials";
import { readJson, accessHandle } from "@/server/access-platform/http";

// Access Platform v1 §4.6: revoke. Body: { "reason": "checkout" | "cancel" | "lost_pin" | "other", "when": "now" | "at_end" }.
export async function POST(request: Request, ctx: RouteContext<"/api/access/v1/credentials/[credentialId]/revoke">) {
  const { credentialId } = await ctx.params;
  return accessHandle(request, "credentials:write", async ({ db, actor, now }) =>
    revokeCredential(db, { id: credentialId, body: await readJson(request), actor }, { now }),
  );
}
