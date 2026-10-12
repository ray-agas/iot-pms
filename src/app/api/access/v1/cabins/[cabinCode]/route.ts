import { removeCabin, syncCabin } from "@/server/application/device-registry";
import { getAccessCabin } from "@/server/access-platform/cabins";
import { accessError, accessHandle, readJson } from "@/server/access-platform/http";

// Access Platform v1 §4.2 (docs/contracts/access-platform-v1.md).
export async function GET(request: Request, ctx: RouteContext<"/api/access/v1/cabins/[cabinCode]">) {
  const { cabinCode } = await ctx.params;
  return accessHandle(request, "cabins:read", async ({ db }) => {
    const cabin = await getAccessCabin(db, cabinCode);
    return cabin ? { status: 200, body: cabin } : accessError(404, "CABIN_NOT_FOUND", "No such cabin");
  });
}

// §4.1a: Bobobox PMS puts its cabins here, by their code; it is the only way a cabin comes to exist (catalog plan step 6).
export async function PUT(request: Request, ctx: RouteContext<"/api/access/v1/cabins/[cabinCode]">) {
  const { cabinCode } = await ctx.params;
  return accessHandle(request, "cabins:write", async ({ db, actor }) => {
    const b = (await readJson(request)) as Record<string, unknown> | undefined;
    if (
      !b ||
      typeof b.name !== "string" ||
      typeof b.siteName !== "string" ||
      typeof b.timeZone !== "string" ||
      typeof b.onSale !== "boolean"
    )
      return accessError(400, "VALIDATION", "Body: { name, siteName, timeZone, onSale }");
    const cabin = { cabinCode, name: b.name, siteName: b.siteName, timeZone: b.timeZone, onSale: b.onSale };
    const saved = await syncCabin(cabin, actor, db);
    if (!saved.ok) return accessError(400, "VALIDATION", saved.reason);
    return {
      status: 200,
      body: {
        cabinCode,
        name: cabin.name.trim(),
        siteName: cabin.siteName.trim(),
        timeZone: cabin.timeZone,
        onSale: cabin.onSale,
      },
    };
  });
}

// §4.1b: Bobobox PMS deletes a cabin it no longer has. Its devices are unattached, not deleted. Repeating is safe.
export async function DELETE(request: Request, ctx: RouteContext<"/api/access/v1/cabins/[cabinCode]">) {
  const { cabinCode } = await ctx.params;
  return accessHandle(request, "cabins:write", async ({ db, actor }) => {
    const r = await removeCabin(cabinCode, actor, db);
    if (r.ok) return { status: 200, body: { cabinCode, removed: r.removed, devicesUnattached: r.devicesUnattached } };
    if (r.reason === "invalid_code")
      return accessError(400, "VALIDATION", "Cabin code: 2–40 capital letters, digits or hyphens");
    return accessError(
      409,
      "CABIN_IN_USE",
      "A PIN on this cabin is still live: revoke it first (DELETE /credentials/{id})",
    );
  });
}
