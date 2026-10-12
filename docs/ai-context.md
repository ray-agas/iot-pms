# Access Platform: AI context

What the code cannot tell you: the decisions and their reasons, the rules that must not break (each with the tests
that guard it), and the open gaps. **Facts** (tables, events, worker steps, settings, scripts, tests, known limits)
are generated from the code into the Bobobox wiki, so they are not repeated here. The narrative overview is in
[`architecture/overview.md`](architecture/overview.md); the PMS ↔ Access Platform contract is
[`contracts/access-platform-v1.md`](contracts/access-platform-v1.md).

> **Words:** the glossary (`../bobobox-pms-architecture/knowledge/00-source-of-truth/ubiquitous-language.md`); `tests/language/` guards them. The staff console is *engineer copy* (it may say igloohome, Bridge, algoPIN, webhook); the contract and `/api/access/v1` are *neutral*.
>
> **Evidence labels:** **DOC** = igloohome documentation says so; **API** = a real API response; **HW** = confirmed on the device; **UNVERIFIED / HYP** = not confirmed. Experiments: [`research/igloohome/experiments/`](research/igloohome/experiments/).
>
> **Keep it true:** change this file in the same commit when a decision, an invariant or a gap changes. The wiki checks that every test named under "Guarded by" still exists.

## Decisions

| Decision | Why | Source |
|---|---|---|
| The Devices page groups cabins under the Bobobox PMS site they belong to (the `siteName` the PMS sends with each cabin, contract §4.1a), with a Site filter; search finds a site by name. No site table here; a cabin without a site, and devices in no cabin, are under "No site" | The PMS owns sites; a site entity here would copy its catalog and could drift. Staff look for a place first, then its cabins | user, 2026-10-09 (R4); `groupBySite`, `sitesOf` |
| The PINs page (`/pins`) lists the PINs Bobobox PMS asked for: by cabin (site, then cabin code), then booking code (the credential's label), newest first; each with its access points, custom or offline, status, window in the cabin's time, attempts, failures, door uses (`credential.used` events) and removal. Search: a booking or cabin code. Read-only; no device IDs, PINs or `holder_ref` on it. With `PMS_ADMIN_URL` set, each booking links to `/sites/{site code}/reservations?q={booking code}` on the PMS admin website; the site code is the cabin code's start (glossary: SITE-C + number) | Staff look up a stay by the booking code the guest quotes; the booking code is the one key both systems show. The newest 200 only (ponytail, page later), and the page says so when there were more (`truncated`). The search is exact and case-insensitive, as typed: `%` and `_` are not wildcards and a trailing `\` is not an error. A cabin is one group by its id, so cabins without a code are not merged. `access_events` has an index on `(credential_id, type)` (migration 0020) for the door-use counts. The Devices list is put in site order before it is cut into pages (`inSiteOrder`), so a site's cabins are not scattered over them | user, 2026-10-09 (R5); code review R1–R7, 2026-10-12; `pinsByCabin`, `tests/unit/stay-pins.test.ts`, `tests/unit/access-events-index.test.ts`, `tests/unit/cabin-summary.test.ts` |
| `GET /events` carries an `epoch`: the id of the journal's first event, or null while it is empty (contract §5.1). The journal is never deleted from, so the epoch lasts as long as the journal; a reset starts a new one while the numbers restart from 1 | After a reset the PMS held position 10 of a journal whose numbers now ran 1–4, so it skipped new events with no error and a guest's PIN never arrived (the PMS's pre-pilot checklist: "a feed epoch"). Stateless: nothing new is stored here, so no migration | user, 2026-10-09; `readAccessFeed`, `tests/unit/access-feed-epoch.test.ts` |
| igloohome's synchronous 406 "PIN is already taken" (error code `pin_taken`) on a create gets the access point a new PIN at once (`newValue`) and the next job carries it; the old vault row is released. This only for a door still being set up whose siblings (the bed) are not sent yet (`mayTakeNewValue`): the custom PIN is the same value on door and bed at every moment, so a bed, or an installed PIN under a window change, keeps its value and takes the counted retry. Each new value is a counted try: the first two go at once, later ones wait 30 s, 60 s …, and after `MAX_FAILURES` the access point fails (`credential.failed`, reason PROVIDER_ERROR). A PIN that did land before the answer was lost ends with its window. The lock's own answer 9 ("already on the lock") on a first write follows the same rule: a new value only for a door that may take one; a bed, or a door whose bed went first, is tried again with the same value (counted, then credential.failed), never deleted first, because a delete would remove a value that is not ours and mark the pending access point removed. (The offline PIN is the exception to "same value": igloohome computes it per lock) | After a Bridge Wi-Fi drop the first job's answer never came, the check re-sent the same value and igloohome's cloud refused it every time, so the guest never had a PIN (showcase SGAH2H, 2026-10-09; EXP-20260929-01 had predicted it). No broker needed: the table-backed queue lost nothing, the retry decision was wrong | user, 2026-10-12; review 2 (H2, M1), 2026-10-12; `tests/unit/access-retries.test.ts` |
| `dev:reset cabins` keeps the event journal (`access_events`): the same events, numbers and epoch. It clears cabins, credentials, access points, vault PINs and link states only | The journal is never deleted (the user, 2026-10-12): the PMS holds a position in it, and emptying it made the epoch `null`, so the PMS would stop reading on the next poll. Only `dev:reset db` and `volume` start a new journal, and then the PMS's feed is started over (`replay access.platform-feed`) | user, 2026-10-12; `tests/unit/access-reset.test.ts` |
| **Showcase only (merged 2026-10-09):** `POST /api/access/v1/credentials/{id}/showcase-offline-pins` computes each installed access point's hourly algoPIN (hours rounded outward, variance 1) and keeps nothing but the `algopin_requests` audit row; development with `IGLOOHOME_ENABLE_ALGOPIN=true` only | The PMS showcase shows the offline PIN next to the custom PIN; algoPINs are deterministic, so nothing needs storing. Removal list: `tests/architecture/showcase-offline-pin.test.ts` | user, 2026-10-08; [plans/showcase-offline-pin.md](plans/showcase-offline-pin.md) |
| A separate worker process (`bun run worker`) for the Access Platform lock work; Next.js only answers requests | Next.js cannot run loops; the same pattern as Bobobox PMS (plan decision X2) | `scripts/access-worker.ts`, `src/server/access-platform/worker.ts` |
| Server actions + server components for staff; one versioned machine API, `/api/access/v1`, for Bobobox PMS only | Staff guards stay on the server; Access Platform is the first outside client (plan decision X7) | `src/app`, `src/server/access-platform` |
| Catalog-only igloohome client, one method per job family | No free-form proxy that could send any job type | `client.ts`; invariant 2 below (first designed in the superseded integration-architecture §4.2) |
| Postgres + Drizzle, PGlite for tests | Its own local Postgres server (Bobobox PMS runs its own since four-apps plan P6); typed queries | plan F1/F1b; user, 2026-10-05 |
| Registry = allowlist | Devices must be deliberately managed before any job | plan F7 |
| No per-device calls on render; watch up to 3 | igloohome rate limits at scale (1,389 detail calls/day with 6 devices before F7b) | plan F7b |
| Per-user tokens with the user's scopes | igloohome enforces what the Access Platform allows (two layers) | plan F3 |
| Encrypted vault, reveal on demand | Super-admins must see and revoke every PIN; audited | plan F4 |
| Settle jobs from webhooks on read; intake only stores | Found in E22: jobs stuck "queued"; intake must never fail a delivery | EXP-20260927-02 |
| Proven device/job table instead of the docs' "locks only" | The docs do not cover SW1X/EK2X; hardware tests do | EXP-20260928-01 |
| Warn rather than block on topology (several Bridges per cabin) | Bobobox may put several Bridges in a cabin later | user, F7b |
| Staff tools are emergency overrides: Delete PIN (operator, the PIN and the typed device name), vault revoke (step-up), registry move/disable (super-admin), emergency lock/unlock (super-admin, reason, password, F4b) do **not** check whether a PMS credential lives on that lock or PIN | They exist for when the normal path fails (guest locked out, lost phone, a lock to retire). Each is gated by role, a confirm and the audit; the credential lifecycle and the PMS are not told. A code review flags this as a bypass: it is on purpose | user, 2026-10-02 |
| Cabins come only from Bobobox PMS (`PUT /api/access/v1/cabins/{cabinCode}`); staff attach devices, they do not create cabins | The PMS owns sites and cabins; the Access Platform is the lock connector | PMS catalog plan step 6, user 2026-10-01 |
| The PMS deletes a cabin with `DELETE /api/access/v1/cabins/{cabinCode}` (contract §4.1b): its devices are unattached, not deleted; refused (`CABIN_IN_USE`) while a PIN on it is live; ended PINs go with it, the journal never changes; repeating is safe | A hard delete must not leave a lock managed for nobody or a guest holding a PIN that nothing tracks; the PMS retries, so a repeat must not fail | Bobobox admin sites and cabins plan step 4, user 2026-10-06 (`tests/unit/access-cabin-removal.test.ts`) |
| Staff sign-in on Better Auth (the PMS's library), in this database: sessions (8 h) are rows in `sessions`, the password is a `credential` row in `accounts` (bcrypt), Google is `accounts.provider_id = 'google'`. Our rules stay ours (`staff-auth.ts`): the username + password check, the break-glass `.env` account (always super-admin; its row is made active super-admin again), the rate limit, the temporary-password gate. Every account has an e-mail; a Google first sign-in on the company domain creates a viewer (operator if in `AUTH_OPERATOR_EMAILS`) | Same library and table shape as the PMS; a hash can never reach a session payload; a disable or a role change applies on the next request (the user row is read each time). Moved from Auth.js while no real accounts existed (consistency plan C5) | user, 2026-10-03 |
| Not a full domain model: use cases over Drizzle | The lock lifecycle is driven by the vendor's jobs and webhooks; a second vendor or a real aggregate need would change that | `architecture/system-context.md` |

## Invariants (do not break)

1. A job POST is never repeated blindly. A job row is written before the POST. A new attempt is a **new job row**, made only once the previous job is known not to have run (refused, e.g. 406 Bridge offline; or a result such as 2 "busy"). An unknown outcome (no answer by the end of the job window) is **checked** by sending the same action once more, which is safe because a lock can't hold a value twice (9) or delete one twice (3); nothing else is done with that access point until the check answers (plan decision X1, Access Platform worker step 9).
   - Guarded by: `tests/unit/access-retries.test.ts` › "no answer within the job window: nothing more is sent; after it, the same write once more; 9 = it was there"; `tests/unit/access-worker.test.ts` › "no answer at all is never sent again blindly (rule 1, decision X1): nothing while its job window is open"
2. Job types 1/2 only through `createLockJob`, 4/5 only through `createPinJob`, 9/10/15 only through `createProxiedJob`. Unsupported types are never sent.
   - Guarded by: `tests/unit/remote-lock.test.ts` › "job types 1/2 only through createLockJob; the health-check path still refuses them"
3. Every Bridge job passes `checkHealthCheck`; every algoPIN passes `checkAlgoPinIssue` plus `checkAlgoPin`. The server decides; the UI only displays the decision.
4. Only enabled managed devices (and their managed Bridge) can receive jobs.
5. One job in flight per device; **at most 2 job starts per Bridge in any rolling minute** (igloohome support: "the bridge currently handles 2 jobs per minute", DOC; refused jobs don't count); the Bridge-diagnostics 5-minute rule; honour 429 `Retry-After`; 3 unlocks per device per 10 min.
   - Guarded by: `tests/unit/access-worker.test.ts` › "one job per Bridge at a time: the bed waits for the door"; `tests/unit/remote-lock.test.ts` › "at most 3 unlocks per lock in 10 minutes; rejected and older ones do not count"
6. Lock/unlock, job 15, experiments and vault revoke require step-up.
   - Guarded by: `tests/unit/remote-lock.test.ts` › "only the signed-in person's current password passes"
7. Tokens: never without explicit scopes (except the one-off sync); never a scope without an Access Platform feature; physical scopes only in the emergency token.
8. Browser views carry **display IDs only**. Full IDs are revealed on request to super-admins only (audited).
   - Guarded by: `tests/unit/access-api.test.ts` › "the answer never carries device IDs"
9. PINs: vault ciphertext only; fingerprints elsewhere; never in logs, audit rows, API-call excerpts or webhook bodies.
   - Guarded by: `tests/unit/access-worker.test.ts` › "409 until installed, then the value per installed access point, audited with the actor and never logged"
10. A delete or first use counts for a PIN only **on the same device and after it was issued** (PIN values repeat: deterministic algoPINs, reused custom PINs).
11. One active super-admin must always remain; nobody changes their own role or status.
12. Webhook intake stores and never processes. Readers interpret.
13. Access Platform (`/api/access/v1`): every Access Platform event is written to `access_events` in the same transaction as its change and never changed. A cabin has at most one not-revoked credential per window. An Access Platform credential's PIN is in the vault (one row per device, same value) **before** any job; a vault failure fails the request. The Access Platform name of a cabin with a live credential can't change.
   - Guarded by: `tests/concurrency/access-journal-order.test.ts` › "a reader never sees a later event while an earlier one is uncommitted (no gaps)"; `tests/unit/access-credentials.test.ts` › "one credential per cabin per time: an overlap is refused, back-to-back and another cabin are fine"

14. The layers hold: the domain imports nothing; pages and components never touch the database or the vendor's client (the webhook intake route only stores); the contract layer and the scripts never use the staff pages' views.
   - Guarded by: `tests/architecture/boundaries.test.ts` › "the real src/ and scripts/ have no violations"

15. Staff sign-in: every failure looks the same (401, same body); 5 failures block a name for 15 min; the session never carries a password hash; the break-glass account always signs in as super-admin; disabling an account ends its session at once; a temporary password allows only changing it.
   - Guarded by: `tests/unit/staff-auth.test.ts` › "a wrong password, an unknown name and a disabled account fail alike; five failures block the name"; `tests/unit/staff-auth.test.ts` › "disabling an account ends its session at once"

16. Nothing is left over (cleanup, user 2026-10-06): `.env.example` lists exactly the settings the code reads (an optional one as a commented `# NAME=` line; `NODE_ENV`, `NEXT_RUNTIME` and `USER` come from the platform); every relative Markdown link leads to an existing file; and `bun run lint:unused` (knip, `knip.json`, part of `bun run check`) finds no unused file, export or dependency. Stock shadcn files in `src/components/ui/` may keep unused exports, not unused files; an export used only in its own file loses `export`.
   - Guarded by: `tests/architecture/settings.test.ts` › "every setting in .env.example is read by something"; `tests/architecture/settings.test.ts` › "every setting the code reads is in .env.example (optional ones as a commented `# NAME=` line)"; `tests/architecture/doc-links.test.ts` › "every relative Markdown link resolves to an existing file"

## Open gaps

| Item | Detail |
|---|---|
| Webhook signatures unverified | No public key from igloohome yet; strict mode off; events labelled UNVERIFIED. Readers (job settling, vault status) trust type-3 events whose provider job ID is unguessable |
| Activity endpoint | `GET /devices/{id}/activity` returns 403 for our account (U18); activity comes from webhooks only |
| Per-process state | List/detail caches, token cache and the login rate limiter live in memory; a second app instance needs a shared store |
| Emergency reasons are visible to everyone | By design, the Overview banner shows every emergency action and its free-text reason to all signed-in users, viewers included. Do not type guest names or other personal data in the reason |
| Delete PIN has no step-up | Job 5 from Access → Delete PIN needs the operator role, the PIN and the typed device name, but no password. Vault revoke always needs step-up. Intended; revisit if operators should need step-up too |
| Access page scale | The Issued list loads 100 codes and filters in the browser; per-code log lookups (`firstUse`, `deletesOf`) become heavy past a few hundred |
| Door sensor | Fitted 2026-09-29 (user, HW): `doorOpen` 0/1 confirmed; the lock re-locks about 30 s after an unlock with the door closed, and when the door closes (set in the igloohome app, delay down to 1 s; the bench lock uses 3 s). Whether 30 s is configurable: unknown |
| Not yet tried | Deleting an algoPIN from the keypad **before** first use; keypad PIN capacity; wrong-PIN lockout |
| Naming | "Operator (admin)" and the Access vocabulary wait for Bobobox PMS's DDD context map (Access Platform contract) |
| Trial | The igloohome trial ends **2026-10-17** |
| Before real guests | See `../bobobox-pms/docs/plans/pre-pilot-checklist.md` (webhook strict mode, HTTPS, per-client scoping, worker lease, …) |

## Recipes

- **Adding an igloohome operation:**
  1. catalog entry (risk, scope, evidence, docs link);
  2. a dedicated client method with a runtime job-type check;
  3. a use case that passes `checkHealthCheck` (or a new pure guard with tests);
  4. a scope in `src/lib/scopes.ts` with `usedFor`;
  5. tests;
  6. update the invariants below if a rule changes.
- **Adding a device capability:** once proven, add it to `src/lib/device-support.ts` with the EXP reference; do not loosen the guard elsewhere. A combination proven not to work there is hidden from the pickers automatically (`provenUnsupported`) and still refused by the guard.
- **Adding a table:** schema + migration (the wiki lists the tables); keep the IDs and PINs rules.
- **UI:** built for many devices (compact, filters, paging); server decides allowed/refused and gives a reason for every refusal (shown on hover); step-up for risky actions.
- **Tests:** unit tests in `tests/unit/*.test.ts` (bun:test, PGlite via `openTestDb()`); contract tests against `tests/fixtures/igloohome/`; pure rules get their own tests.
