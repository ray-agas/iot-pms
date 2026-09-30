import { revokeCredential } from "@/server/x3/credentials";
import { readJson, x3Handle } from "@/server/x3/http";

// Access Platform v1 §4.6: revoke. Body: { "reason": "checkout" | "cancel" | "lost_pin" | "other", "when": "now" | "at_end" }.
export async function POST(request: Request, ctx: RouteContext<"/api/access/v1/credentials/[credentialId]/revoke">) {
  const { credentialId } = await ctx.params;
  return x3Handle(request, "credentials:write", async ({ db, actor, now }) => revokeCredential(db, { id: credentialId, body: await readJson(request), actor }, { now }));
}
