# Access Platform

Device-management service and showcase for the igloohome smart-lock ecosystem (locks, keypads, bedlock switches, Bridges) at Bobobox: cabins, Bridge jobs, algoPINs, an encrypted PIN vault, emergency lock/unlock and a developer view of the API.

**Start here:** [CLAUDE.md](CLAUDE.md) (how to work here) and [docs/ai-context.md](docs/ai-context.md) (decisions, invariants, open gaps). How it works today is in the Bobobox wiki, generated from the code; the narrative overview is [docs/architecture/overview.md](docs/architecture/overview.md). Plans: [docs/plans/](docs/plans/) · Research method and experiments: [docs/research/README.md](docs/research/README.md)

Stack: Next.js 16 (App Router, TypeScript) · Better Auth · Postgres 17 + Drizzle ORM · Tailwind CSS 4 · zod · **Bun** (package manager, scripts, tests). Next.js itself runs on Node.js.

## Run locally

Start this one first; Bobobox PMS (`../bobobox-pms`) then connects to it. Run every command from this folder.

1. **Install and copy the settings:** `bun install`, then `cp .env.example .env` (never commit `.env`).
2. **Fill `.env`.** Passwords here use letters, digits and `- . _ ~` only (`openssl rand -hex 24` makes one):
   - `POSTGRES_SUPERUSER_PASSWORD`: the Postgres administrator's password (the app never uses it).
   - The same new password inside `DATABASE_URL` and `TEST_DATABASE_URL` (replace `<password>`).
   - `AUTH_SECRET` and `ACCESS_PLATFORM_PIN_KEY`: each from `openssl rand -base64 32`. Keep the PIN key: without it stored PINs cannot be read here.
   - `AUTH_FALLBACK_USERNAME`, and run `bun run hash-password` (password typed hidden, never stored) for `AUTH_FALLBACK_PASSWORD_HASH_B64`.
   - `IGLOOHOME_CLIENT_ID` and `IGLOOHOME_CLIENT_SECRET` (without them the dashboard starts and shows "credentials not set").
   - For real locks: `IGLOOHOME_ENABLE_BRIDGE_JOBS`, `IGLOOHOME_ENABLE_ALGOPIN` and `IGLOOHOME_ENABLE_PIN_JOBS` set to `true`, with the matching scopes in `IGLOOHOME_SCOPES` (see the comments in `.env.example`). `IGLOOHOME_ENABLE_REMOTE_LOCK` stays `false` unless you test emergency lock and unlock.
3. **Start Postgres:** `colima start && docker compose up -d db` (127.0.0.1:5432; `db/README.md`). The first start creates the `access_platform` role and its two databases.
4. **Start the web app:** `bun run dev`, then open **http://localhost:3000** (`localhost`, not `127.0.0.1`) and sign in with the fallback user. It binds to `127.0.0.1` only and applies the migrations at startup.
5. **Make a key for the PMS:** `bun run access:key create au cabins:read,cabins:write,credentials:write,credentials:read,credentials:reveal,events:read`. It prints the key once; put it in the PMS's `.env` as `ACCESS_PLATFORM_KEY`. Lost key: revoke it (`bun run access:key list`, `revoke <id>`) and make another.
6. **Start the worker** in a second terminal: `bun run worker`. It does the lock work (PINs on the locks, health checks) with igloohome.
7. **Attach the lock to the cabin**, after the PMS has put its cabin here (step 7 of the PMS's "Run locally"). Cabins come only from the PMS (contract §4.1a): in the dashboard, register the lock (and keypad, switch) in the device registry (Devices → Manage, super-admin), then attach them to the cabin (`NAG01-C01` and `NAG01-C02` in the PMS's dev data, Nagambie). Until a door lock is attached the cabin has no access points and a PIN request cannot be installed.

Reset everything here: `docker compose down -v`, then step 3 again (this deletes the data, including the device registry). Check it works: the dashboard shows the cabin and its devices, and `bun run access:key list` shows the key as active.

## Checks

```bash
bun run check    # next typegen + tsc, eslint, bun test
bun run build
```

## Running the tests

`bun test` reads `.env` by itself.

- `IGLOOHOME_SCOPES` is needed; the value in `.env.example` works.
- `AUTH_SECRET`: fill it as in "Run locally" step 2 (at least 32 characters). An empty value fails.
- `TEST_DATABASE_URL` is optional: without it, the journal-order test (`tests/concurrency/`) is skipped. Its database name must end in `_test`, otherwise the test is skipped. Postgres must be running ("Run locally" step 3). **That database is wiped at every run.**
- `.env.example` already fills in `TEST_DATABASE_URL`: replace `<password>`, or empty the value to skip the test.
- `db.$client` undefined means the journal-order test could not set up its database. Read the error above it (for example a refused connection or a wrong password).

Tests never call the igloohome API. They use PGlite and documented or captured examples (`tests/fixtures/igloohome/`); the journal-order test uses real Postgres.

## Safety

- Every Bridge job passes one server-side guard (role, feature flag, scope, device registry, device kind, one job at a time, rate limits). Risky actions (lock/unlock, pull logs, experiments, vault revoke) also need a reason and the person's password.
- Each job family has its own client method (1/2 lock/unlock, 4/5 PINs, 9/10/15 checks and logs); job types documented as "not supported" are never sent.
- Tokens, secrets and PINs are redacted from every log and call record; screens show masked device IDs. PINs are stored only encrypted (vault).
- Details: [the invariants in docs/ai-context.md](docs/ai-context.md#invariants-do-not-break).
