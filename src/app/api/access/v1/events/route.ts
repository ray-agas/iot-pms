import { accessHandle } from "@/server/access-platform/http";
import { readAccessFeed } from "@/server/access-platform/journal";

// Access Platform v1 §5.1: the journal feed, GET /events?after=<seq>&limit=<1–500>.
export async function GET(request: Request) {
  return accessHandle(request, "events:read", async ({ db }) => readAccessFeed(db, new URL(request.url).searchParams));
}
