import { toNextJsHandler } from "better-auth/next-js";

import { staffAuth } from "@/auth";

export const { GET, POST } = toNextJsHandler(async (request) => (await staffAuth()).handler(request));
