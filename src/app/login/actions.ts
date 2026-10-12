"use server";

import { APIError } from "better-auth/api";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { staffAuth } from "@/auth";

export interface LoginState {
  error?: string;
}

export async function loginWithFallback(_previous: LoginState, formData: FormData): Promise<LoginState> {
  const field = (name: string) => {
    const value = formData.get(name);
    return typeof value === "string" ? value : "";
  };
  try {
    await (
      await staffAuth()
    ).api.signInStaff({ body: { username: field("username"), password: field("password") }, headers: await headers() });
  } catch (error) {
    // Same message for wrong username, wrong password and rate limit, so nothing is revealed.
    if (error instanceof APIError) return { error: "Sign-in failed. Check your details or try again later." };
    throw error;
  }
  redirect("/");
}

export async function loginWithGoogle() {
  const { url } = await (
    await staffAuth()
  ).api.signInSocial({
    body: { provider: "google", callbackURL: "/", errorCallbackURL: "/login?error=google" },
    headers: await headers(),
  });
  if (url) redirect(url);
}
