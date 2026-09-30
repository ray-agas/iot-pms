import { getAccessCabin } from "@/server/access-platform/cabins";
import { accessError, accessHandle } from "@/server/access-platform/http";

// Access Platform v1 §4.2 (docs/contracts/access-platform-v1.md).
export async function GET(request: Request, ctx: RouteContext<"/api/access/v1/cabins/[cabinRef]">) {
  const { cabinRef } = await ctx.params;
  return accessHandle(request, "cabins:read", async ({ db }) => {
    const cabin = await getAccessCabin(db, cabinRef);
    return cabin ? { status: 200, body: cabin } : accessError(404, "CABIN_NOT_FOUND", "No such cabin");
  });
}
