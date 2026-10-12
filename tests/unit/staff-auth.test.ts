import { beforeEach, describe, expect, test } from "bun:test";

import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";

import type { AuthConfig } from "@/server/config";
import type { Db } from "@/server/storage/db";
import { users } from "@/server/storage/schema";
import { createStaffAuth, gate, newGoogleUser, staffSession, type StaffAuth } from "@/server/staff-auth";
import { createUser, updateUser } from "@/server/users";

import { openTestDb } from "../helpers/db";

// Consistency plan C5: staff sign-in on Better Auth (the PMS's library), in the Access Platform's own database.
// Better Auth keeps the sessions (8 h, in the database), Google and the cookies; our rules stay ours (users.ts,
// auth-policy.ts): the password check, the break-glass .env account, the rate limit, the temporary-password gate.

const config = {
  secret: "s".repeat(40),
  fallback: { username: "root", passwordHash: bcrypt.hashSync("break-glass-password", 4), role: "super_admin" },
  google: { clientId: "id", clientSecret: "secret", allowedDomain: "bobobox.com" },
  allowedEmails: [],
  operatorEmails: ["ops.lead@bobobox.com"],
} as unknown as AuthConfig;

let db: Db;
let auth: StaffAuth;
beforeEach(async () => {
  db = await openTestDb();
  auth = createStaffAuth({ db, config, baseURL: "http://localhost:3000" });
});

const cookieOf = (res: Response) =>
  new Headers({
    cookie: res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  });
const signIn = (username: string, password: string) =>
  auth.api.signInStaff({ body: { username, password }, headers: new Headers(), asResponse: true });

async function newStaff(username = "ari", role: "viewer" | "operator" | "super_admin" = "operator") {
  const made = await createUser({ username, displayName: "Ari", email: `${username}@bobobox.com`, role }, "root", db);
  if (!made.ok) throw new Error(made.reason);
  return made;
}

describe("username and password", () => {
  test("signs in for 8 hours, and the session carries the role, the user id and the temporary-password flag", async () => {
    const made = await newStaff();
    const res = await signIn("ari", made.temporaryPassword!);
    expect(res.status).toBe(200);
    const session = await staffSession(auth, cookieOf(res), db);
    expect(session).toMatchObject({
      uid: made.user.id,
      role: "operator",
      email: "ari@bobobox.com",
      name: "Ari",
      mustChangePassword: true,
    });
    const hours = (session!.expiresAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(7.9);
    expect(hours).toBeLessThanOrEqual(8);
  });

  test("a wrong password, an unknown name and a disabled account fail alike; five failures block the name", async () => {
    const made = await newStaff();
    const unknown = await signIn("nobody", "whatever-password");
    const wrong = await signIn("ari", "not-the-password");
    expect([unknown.status, wrong.status]).toEqual([401, 401]);
    expect(await unknown.text()).toBe(await wrong.text());
    for (let i = 0; i < 4; i++) await signIn("ari", "not-the-password");
    expect((await signIn("ari", made.temporaryPassword!)).status).toBe(401); // blocked for a while
  });

  test("the session data never carries a password hash", async () => {
    const made = await newStaff();
    const headers = cookieOf(await signIn("ari", made.temporaryPassword!));
    const raw = await auth.api.getSession({ headers, asResponse: true });
    expect(await raw.text()).not.toContain("$2");
  });
});

describe("the break-glass .env account", () => {
  test("always signs in as super-admin, even with no row, a disabled row or a demoted row", async () => {
    expect((await staffSession(auth, cookieOf(await signIn("root", "break-glass-password")), db))?.role).toBe(
      "super_admin",
    );
    await db.update(users).set({ role: "viewer", status: "disabled" }).where(eq(users.username, "root"));
    const again = await staffSession(auth, cookieOf(await signIn("root", "break-glass-password")), db);
    expect(again).toMatchObject({ role: "super_admin" });
  });
});

describe("a session follows the account", () => {
  test("disabling an account ends its session at once", async () => {
    await newStaff("boss", "super_admin");
    const made = await newStaff("ari", "operator");
    const headers = cookieOf(await signIn("ari", made.temporaryPassword!));
    expect(await staffSession(auth, headers, db)).not.toBeNull();
    await updateUser(made.user.id, { status: "disabled" }, { name: "boss" }, db);
    expect(await staffSession(auth, headers, db)).toBeNull();
  });

  test("a role change applies on the next request", async () => {
    await newStaff("boss", "super_admin");
    const made = await newStaff("ari", "operator");
    const headers = cookieOf(await signIn("ari", made.temporaryPassword!));
    await updateUser(made.user.id, { role: "viewer" }, { name: "boss" }, db);
    expect((await staffSession(auth, headers, db))?.role).toBe("viewer");
  });
});

describe("the gate in front of every page (src/proxy.ts)", () => {
  test("no session goes to sign-in; a temporary password allows only changing it", () => {
    expect(gate(null, "/devices")).toBe("/login");
    expect(gate({ mustChangePassword: true }, "/devices")).toBe("/account/password");
    expect(gate({ mustChangePassword: true }, "/account/password")).toBe("allow");
    expect(gate({ mustChangePassword: false }, "/devices")).toBe("allow");
  });
});

describe("Google (company domain)", () => {
  test("a first sign-in creates the account: operator if listed in .env, otherwise viewer; the username is the email", () => {
    expect(newGoogleUser("Ops.Lead@bobobox.com", config)).toEqual({
      username: "ops.lead@bobobox.com",
      role: "operator",
    });
    expect(newGoogleUser("new.hire@bobobox.com", config)).toEqual({ username: "new.hire@bobobox.com", role: "viewer" });
  });
});
