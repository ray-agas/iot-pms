import { syncCabin } from "@/server/application/device-registry";
import { getAccessCabin } from "@/server/access-platform/cabins";
import { accessError, accessHandle, readJson } from "@/server/access-platform/http";

// Access Platform v1 §4.2 (docs/contracts/access-platform-v1.md).
export async function GET(request: Request, ctx: RouteContext<"/api/access/v1/cabins/[cabinRef]">) {
  const { cabinRef } = await ctx.params;
  return accessHandle(request, "cabins:read", async ({ db }) => {
    const cabin = await getAccessCabin(db, cabinRef);
    return cabin ? { status: 200, body: cabin } : accessError(404, "CABIN_NOT_FOUND", "No such cabin");
  });
}

// §4.1a: Bobobox PMS puts its cabins here, by their code; it is the only way a cabin comes to exist (catalog plan step 6).
export async function PUT(request: Request, ctx: RouteContext<"/api/access/v1/cabins/[cabinRef]">) {
  const { cabinRef } = await ctx.params;
  return accessHandle(request, "cabins:write", async ({ db, actor }) => {
    const b = (await readJson(request)) as Record<string, unknown> | undefined;
    if (!b || typeof b.name !== "string" || typeof b.siteName !== "string" || typeof b.timeZone !== "string" || typeof b.active !== "boolean")
      return accessError(400, "VALIDATION", "Body: { name, siteName, timeZone, active }");
    const cabin = { cabinRef, name: b.name, siteName: b.siteName, timeZone: b.timeZone, active: b.active };
    const saved = await syncCabin(cabin, actor, db);
    if (!saved.ok) return accessError(400, "VALIDATION", saved.reason);
    return { status: 200, body: { cabinRef, name: cabin.name.trim(), siteName: cabin.siteName.trim(), timeZone: cabin.timeZone, active: cabin.active } };
  });
}
