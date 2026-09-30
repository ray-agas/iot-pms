import { getX3Cabin } from "@/server/x3/cabins";
import { x3Error, x3Handle } from "@/server/x3/http";

// Access Platform v1 §4.2 (docs/contracts/access-platform-v1.md).
export async function GET(request: Request, ctx: RouteContext<"/api/access/v1/cabins/[cabinRef]">) {
  const { cabinRef } = await ctx.params;
  return x3Handle(request, "cabins:read", async ({ db }) => {
    const cabin = await getX3Cabin(db, cabinRef);
    return cabin ? { status: 200, body: cabin } : x3Error(404, "CABIN_NOT_FOUND", "No such cabin");
  });
}
