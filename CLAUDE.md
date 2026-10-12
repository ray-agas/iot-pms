# Access Platform

Puts PINs on locks (igloohome locks, keypads, bed switches, Bridges) and reports door use. It owns the locks, the PINs
on them and the Bridges. Bobobox PMS reaches it only through the contract `docs/contracts/access-platform-v1.md` (a
versioned API and an event feed). Next.js 16 web app and staff console + a Bun worker, Postgres via Drizzle.

Next.js 16 rules for coding agents (read before writing Next.js code): @AGENTS.md

## Read first
- **Decisions, invariants (with their tests), open gaps, recipes:** [docs/ai-context.md](docs/ai-context.md).
- **How it works today**, generated from the code: the Bobobox wiki (link in the workspace `CLAUDE.md`; facts in `../bobobox-wiki/facts.json`). The narrative overview, which can lag: [docs/architecture/overview.md](docs/architecture/overview.md).
- **The contract** with Bobobox PMS: [docs/contracts/access-platform-v1.md](docs/contracts/access-platform-v1.md); **words:** the glossary.
- **igloohome research and hardware experiments** (method, evidence, safety): [docs/research/README.md](docs/research/README.md) and `docs/research/igloohome/`.
- **Plans and progress:** [docs/plans/](docs/plans/).

## Commands
- `bun install` · `bun run check` (typecheck + Prettier check + lint + unused code with knip + tests) · `bun run dev` (http://localhost:3000) · `bun run worker`
- `bun run access:key` (a machine key for the PMS) · `bun run access:harness` (the real API for the PMS's contract suite) · `bun run db:studio` (Drizzle Studio on this database, port 4984; local database only: it shows full device IDs and encrypted PINs, and has no guard like `dev:reset`) · `bun run dev:reset help`

## Rules
- **Hardware safety:** never run a mutating job on a device you were not told to use; the user runs hardware experiments; confirm the target before any mutating operation; lock/unlock is physical. Bench devices: Doorlock, switch, keypad, `bridge` (not `bridge-lab`/`darderdoor`).
- **Vendor words** (igloohome, Bridge job, algoPIN, webhook) stay in the igloohome adapter and the staff console (engineer copy), never in the contract or `/api/access/v1`. A new mutating igloohome scope or job type needs an approved plan first; each job family has its own client method.
- **Screens and logs show display IDs**; full device IDs only on request to super-admins (audited). PINs live only in the encrypted vault.
- **Layer rules fail the build** (`tests/architecture/boundaries.test.ts`): the domain imports nothing; pages and components never touch the database or the vendor's client (the webhook intake route only stores); the contract layer and the scripts never use the staff pages' views (`application/dashboard.ts`). Shared use cases live in `src/server/application/`.
- **Every contract event goes to `access_events`** in the same transaction as its change and is never changed.
- **Write the test first** (RED, then GREEN). `bun run check` must pass before a change is done.
- **Use the glossary's words** (`../bobobox-pms-architecture/knowledge/00-source-of-truth/ubiquitous-language.md`) in code, database, events, screens, emails and docs. A new domain word goes into the glossary, with its source, before it appears in code. `tests/language/` fails on a word the glossary replaced: fix the word (there is no baseline; a rare legitimate use is marked on its line with `language-allow(<rule>)`).
- **Never commit or print** secrets, tokens, `.env` values, full device IDs or guest PINs.
- **Label evidence:** DOC (documentation), API (a real response), HW (a hardware test), INF (inference). Never present a guess as a fact. Explain every code (FR-xxx, C1, X6…) the first time it appears.
- **No new architecture pattern** (a broker, CQRS, microservices, another service) without an explicit request and a recorded reason.
- **Commits:** `type(scope): what — why` (feat, fix, refactor, test, docs, chore); the wiki's changelog is built from them. Commit only when asked; never push unless asked. Change only this repo unless asked.

## Design rules
- **YAGNI decides whether to build.** No abstraction (an interface, a factory, a config option, a layer, a package) without a second user of it or an outside system that needs it. Write the plain version first; extract when the second case is real, and record why in `docs/ai-context.md`.
- **SOLID shapes what is built.**
  - **Single responsibility:** one reason to change per function and module. A route or page reads the request and calls one use case in `src/server/application/`.
  - **Open/closed:** add a new case by adding code (a new consumer, job, event, stage), not by editing every caller.
  - **Liskov:** a fake or an adapter behaves like the real thing, and the contract tests prove it. The fake igloohome used in tests is held to the recorded evidence (DOC, API, HW).
  - **Interface segregation:** a module shows a small `index.ts`; a caller imports only what it uses.
  - **Dependency inversion:** the domain imports nothing; use cases reach igloohome and the database through the adapter and storage layers, and vendor words stay in the igloohome adapter.
- **Formatting is Prettier's** (`bun run format`; `bun run check` runs `prettier --check`). Never format by hand or argue about style. A formatting-only commit goes into `.git-blame-ignore-revs`. Prettier moves a trailing comment when it wraps a line: keep `language-allow(...)` and `@ts-expect-error` on the line they cover and run `bun run check`.

## Done means
1. `bun run check` passes.
2. `docs/ai-context.md` is updated in the same commit if a decision, an invariant or an open gap changed.
3. In `../bobobox-wiki`: `bun run refresh` (the workspace `CLAUDE.md` says what to do when it is stale).
