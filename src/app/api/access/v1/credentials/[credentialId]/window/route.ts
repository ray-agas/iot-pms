import { changeWindow } from "@/server/x3/credentials";
import { readJson, x3Handle } from "@/server/x3/http";

// Access Platform v1 §4.5: change the window (extend). Body: { "validUntil": "…" }.
export async function PUT(request: Request, ctx: RouteContext<"/api/access/v1/credentials/[credentialId]/window">) {
  const { credentialId } = await ctx.params;
  return x3Handle(request, "credentials:write", async ({ db, actor, now }) => changeWindow(db, { id: credentialId, body: await readJson(request), actor }, { now }));
}
