import { changeWindow } from "@/server/access-platform/credentials";
import { readJson, accessHandle } from "@/server/access-platform/http";

// Access Platform v1 §4.5: change the window (extend). Body: { "validUntil": "…" }.
export async function PUT(request: Request, ctx: RouteContext<"/api/access/v1/credentials/[credentialId]/window">) {
  const { credentialId } = await ctx.params;
  return accessHandle(request, "credentials:write", async ({ db, actor, now }) =>
    changeWindow(db, { id: credentialId, body: await readJson(request), actor }, { now }),
  );
}
