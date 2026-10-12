import { addAccessPoint } from "@/server/access-platform/credentials";
import { accessHandle } from "@/server/access-platform/http";

// Access Platform v1 §4.4: add the bed lock (extra bed). No body; the bed gets the door's value.
export async function PUT(
  request: Request,
  ctx: RouteContext<"/api/access/v1/credentials/[credentialId]/access-points/[accessPoint]">,
) {
  const { credentialId, accessPoint } = await ctx.params;
  return accessHandle(request, "credentials:write", async ({ db, actor, now }) =>
    addAccessPoint(db, { id: credentialId, accessPoint, actor }, { now }),
  );
}
