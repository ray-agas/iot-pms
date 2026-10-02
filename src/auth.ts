import "server-only";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { getAuthConfig } from "@/server/config";
import { atLeast, type Role } from "@/server/domain/models";
import { createStaffAuth, staffSession, type StaffAuth, type StaffSession } from "@/server/staff-auth";
import { getDb } from "@/server/storage/db";

// Dashboard login (plan F2, on Better Auth since consistency plan C5: src/server/staff-auth.ts). Accounts live in
// Postgres; the super-admin creates them. The .env fallback account is the bootstrap super-admin and the break-glass
// login (Q7). Google (company domain) when configured. Config is read lazily so `next build` does not need secrets.

let instance: Promise<StaffAuth> | undefined;

export function staffAuth(): Promise<StaffAuth> {
  instance ??= getDb().then((db) => {
    const config = getAuthConfig();
    return createStaffAuth({ db, config, baseURL: config.url });
  });
  return instance;
}

/** The signed-in staff member for these request headers, or null. */
export async function sessionFrom(requestHeaders: Headers): Promise<{ user: StaffSession } | null> {
  const user = await staffSession(await staffAuth(), requestHeaders, await getDb());
  return user ? { user } : null;
}

/** The signed-in staff member for the current page, server action or route handler. */
export async function auth() {
  return sessionFrom(await headers());
}

/** Ends the session (its database row and the cookie), then redirects. */
export async function signOut({ redirectTo }: { redirectTo: string }): Promise<never> {
  await (await staffAuth()).api.signOut({ headers: await headers() });
  redirect(redirectTo);
}

/** Server-side guard for server actions / route handlers. Never rely on the proxy alone. */
export async function requireRole(required: Role) {
  const session = await auth();
  if (!session) throw new Error("Not signed in");
  if (!atLeast(session.user.role, required)) throw new Error(`${required === "super_admin" ? "Super-admin" : "Operator"} role required`);
  return session;
}

/** Name recorded in audit and job rows. */
export function actorOf(session: { user?: { name?: string | null; email?: string | null } } | null): string {
  return session?.user?.email ?? session?.user?.name ?? "unknown";
}
