import { NextResponse, type NextRequest } from "next/server";

import { sessionFrom } from "@/auth";
import { gate } from "@/server/staff-auth";

// Next.js 16 `proxy` (formerly middleware; Node runtime, so it reads the session row). Signed-out users go to /login;
// a temporary password blocks everything except changing it, including direct server-action POSTs (F6 review).
// Server actions and route handlers still check the role themselves (atLeast on auth()): this is only the first gate.
export async function proxy(request: NextRequest) {
  const session = await sessionFrom(request.headers);
  const to = gate(session?.user ?? null, request.nextUrl.pathname);
  return to === "allow" ? NextResponse.next() : NextResponse.redirect(new URL(to, request.url));
}

export const config = {
  // api/webhooks is public on purpose (igloohome posts events there); it has its own signature check.
  // api/access is the machine API for Bobobox PMS: every route checks its Bearer key and scope (src/server/access-platform/http.ts).
  matcher: ["/((?!api/auth|api/webhooks|api/access|login|_next/static|_next/image|favicon.ico).*)"],
};
