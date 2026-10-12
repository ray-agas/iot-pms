import { defineConfig } from "drizzle-kit";

// Plan F1b. `bun run db:generate` turns schema changes into SQL in db/migrations; the app applies them at startup.
// `bun run db:studio` opens Drizzle Studio on DATABASE_URL, on port 4984 so it can run beside the PMS's (4983). Bun loads .env for scripts.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/server/storage/schema.ts",
  out: "./db/migrations",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
  strict: true,
  verbose: true,
});
