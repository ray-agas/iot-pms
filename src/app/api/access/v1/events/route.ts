import { x3Handle } from "@/server/x3/http";
import { readX3Feed } from "@/server/x3/journal";

// Access Platform v1 §5.1: the journal feed, GET /events?after=<seq>&limit=<1–500>.
export async function GET(request: Request) {
  return x3Handle(request, "events:read", async ({ db }) => readX3Feed(db, new URL(request.url).searchParams));
}
