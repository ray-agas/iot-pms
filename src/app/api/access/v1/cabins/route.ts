import { listAccessCabins } from "@/server/access-platform/cabins";
import { accessHandle } from "@/server/access-platform/http";

// Access Platform v1 §4.1 (docs/contracts/access-platform-v1.md). Machine sign-in with a Bearer key, not staff login: proxy.ts lets api/access through.
export async function GET(request: Request) {
  return accessHandle(request, "cabins:read", async ({ db }) => ({
    status: 200,
    body: { cabins: await listAccessCabins(db) },
  }));
}
