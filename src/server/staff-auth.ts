import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { nextCookies } from "better-auth/next-js";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { LoginRateLimiter, isGoogleSignInAllowed, roleForGoogleEmail, verifyFallbackLogin } from "./auth-policy";
import type { AuthConfig } from "./config";
import type { Role } from "./domain/models";
import type { Db } from "./storage/db";
import { accounts, sessions, users, verifications } from "./storage/schema";
import { audit, ensureBreakGlassUser, recordLogin, verifyPassword } from "./users";

// Staff sign-in on Better Auth (consistency plan C5; the PMS uses the same library). Better Auth keeps the sessions
// (8 h, one row each in `sessions`), Google and the cookies. Our rules stay ours: the password check (users.ts), the
// break-glass .env account (Q7), the rate limit and the temporary-password gate.

const SESSION_SECONDS = 8 * 60 * 60;

export interface StaffAuthOptions {
  db: Db;
  config: AuthConfig;
  baseURL?: string; // unset: taken from each request
}

/** Username + password, then the .env break-glass account. Every failure answers the same 401. */
function staffSignIn(db: Db, config: AuthConfig) {
  const limiter = new LoginRateLimiter();
  const failed = () => new APIError("UNAUTHORIZED", { message: "Sign-in failed" });

  return {
    id: "staff-sign-in",
    endpoints: {
      signInStaff: createAuthEndpoint(
        "/sign-in/staff",
        { method: "POST", body: z.object({ username: z.string(), password: z.string() }) },
        async (ctx) => {
          const username = ctx.body.username.trim();
          const password = ctx.body.password;
          const client = ctx.headers?.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
          const key = `${client}|${username.toLowerCase()}`;
          if (!username || !password || limiter.isBlocked(key)) throw failed();

          let userId: number;
          const user = await verifyPassword(username, password, db);
          if (user) {
            limiter.reset(key);
            await recordLogin(user.id, db);
            await audit(user.username, "user.signed_in", user.username, undefined, db);
            userId = user.id;
          } else {
            const env = await verifyFallbackLogin(username, password, config, limiter, client);
            if (!env) {
              if (!config.fallback) limiter.recordFailure(key); // verifyFallbackLogin already counted it otherwise
              throw failed();
            }
            userId = (await ensureBreakGlassUser(env.username, db)).id;
            await audit(env.username, "user.break_glass_signed_in", env.username, ".env fallback account", db);
          }

          const session = await ctx.context.internalAdapter.createSession(String(userId));
          const row = await ctx.context.internalAdapter.findUserById(String(userId));
          if (!session || !row) throw failed();
          await setSessionCookie(ctx, { session, user: row });
          return ctx.json({ ok: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

export function createStaffAuth({ db, config, baseURL }: StaffAuthOptions) {
  return betterAuth({
    baseURL,
    secret: config.secret,
    database: drizzleAdapter(db, { provider: "pg", schema: { users, sessions, accounts, verifications } }),
    advanced: {
      database: { generateId: "serial" }, // our ids are numbers (audit rows, scopes, created_by)
      cookiePrefix: "access-platform", // the PMS runs Better Auth on the same localhost: separate cookies
    },
    emailAndPassword: { enabled: false }, // passwords go through staffSignIn: our rules, not Better Auth's
    user: {
      modelName: "users",
      fields: { name: "displayName" },
      additionalFields: {
        username: { type: "string", input: false },
        role: { type: "string", input: false },
        createdBy: { type: "string", input: false, required: false },
      },
      // Google: a verified address on the company domain (and on AUTH_ALLOWED_EMAILS when set), at every sign-in.
      validateUserInfo: ({ user, source }) => {
        if (source.method !== "oauth") return;
        if (!isGoogleSignInAllowed({ email: user.email, email_verified: user.emailVerified }, config))
          return { error: "not_allowed" };
      },
    },
    session: { modelName: "sessions", expiresIn: SESSION_SECONDS, updateAge: SESSION_SECONDS },
    account: { modelName: "accounts", accountLinking: { enabled: true, trustedProviders: ["google"] } },
    verification: { modelName: "verifications" },
    socialProviders: config.google
      ? { google: { clientId: config.google.clientId, clientSecret: config.google.clientSecret } }
      : {},
    databaseHooks: {
      user: {
        create: {
          // Only Google creates users here (staff accounts come from the People page): first sign-in makes the account.
          before: async (user) =>
            user.username
              ? undefined
              : { data: { ...user, ...newGoogleUser(user.email, config), createdBy: "google" } },
          after: async (user) => {
            if (user.createdBy === "google")
              await audit("google", "user.created", String(user.username), `role ${String(user.role)}`, db);
          },
        },
      },
      session: {
        create: {
          // A disabled account gets no new session (Google included); staffSession ends the existing ones.
          before: async (session) => {
            const [row] = await db
              .select({ status: users.status })
              .from(users)
              .where(eq(users.id, Number(session.userId)));
            return row?.status === "active";
          },
        },
      },
    },
    plugins: [staffSignIn(db, config), nextCookies()], // nextCookies lets server actions set the cookie; must stay last
  });
}

export type StaffAuth = ReturnType<typeof createStaffAuth>;

export interface StaffSession {
  uid: number;
  name: string;
  email: string;
  role: Role;
  mustChangePassword: boolean;
  expiresAt: Date;
}

/** The signed-in staff member, read fresh from `users` on every request: a disable or a role change applies at once. */
export async function staffSession(auth: StaffAuth, headers: Headers, db: Db): Promise<StaffSession | null> {
  const found = await auth.api.getSession({ headers });
  if (!found) return null;
  const [row] = await db
    .select()
    .from(users)
    .where(eq(users.id, Number(found.user.id)));
  if (!row || row.status !== "active") return null;
  return {
    uid: row.id,
    name: row.displayName,
    email: row.email,
    role: row.role,
    mustChangePassword: row.mustChangePassword,
    expiresAt: found.session.expiresAt,
  };
}

/** The page gate (src/proxy.ts): no session, sign in; a temporary password allows only changing it. */
export function gate(
  session: { mustChangePassword: boolean } | null,
  pathname: string,
): "/login" | "/account/password" | "allow" {
  if (!session) return "/login";
  if (session.mustChangePassword && !pathname.startsWith("/account/password")) return "/account/password";
  return "allow";
}

/** Google first sign-in: the username is the address; operator if listed in AUTH_OPERATOR_EMAILS, otherwise viewer. */
export function newGoogleUser(email: string, config: AuthConfig): { username: string; role: Role } {
  return { username: email.toLowerCase(), role: roleForGoogleEmail(email, config) };
}
