import { listX3Cabins } from "@/server/x3/cabins";
import { x3Handle } from "@/server/x3/http";

// Access Platform v1 §4.1 (docs/contracts/access-platform-v1.md). Machine sign-in with a Bearer key, not staff login: proxy.ts lets api/access through.
export async function GET(request: Request) {
  return x3Handle(request, "cabins:read", async ({ db }) => ({ status: 200, body: { cabins: await listX3Cabins(db) } }));
}
