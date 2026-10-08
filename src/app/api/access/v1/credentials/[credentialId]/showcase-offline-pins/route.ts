import { showcaseOfflinePinsNow } from "@/server/access-platform/showcase-offline-pins";
import { accessHandle } from "@/server/access-platform/http";

// SHOWCASE ONLY (branch showcase/offline-pin, docs/plans/showcase-offline-pin.md): the offline PIN of every access point whose lock
// has the custom PIN, computed on each call and never kept. Development only; production answers 404 SHOWCASE_OFF.
export async function POST(request: Request, ctx: RouteContext<"/api/access/v1/credentials/[credentialId]/showcase-offline-pins">) {
  const { credentialId } = await ctx.params;
  return accessHandle(request, "credentials:reveal", async ({ db, actor, now }) => showcaseOfflinePinsNow(db, credentialId, actor, now));
}
