# Access Platform — AI context

> **Words:** the glossary (`../bobobox-pms-architecture/knowledge/00-source-of-truth/ubiquitous-language.md`) fixes the project's words; `tests/language/` guards them.
>
> **Two audiences (L7):** the staff console (these dashboard pages) is *engineer copy*: it may say igloohome, Bridge, algoPIN or webhook. The contract and the machine API (`/api/access/v1`) are *neutral*: no vendor words (guard rule `vendor-words-in-neutral-layers`). Audit actions are `<noun>.<what happened, past tense>` and are listed in `src/server/audit-actions.ts`; contract event types are listed in contract §5.2 and checked against the code by `tests/unit/audit-actions.test.ts`.

> **Purpose of this file:** persistent context for AI agents and engineers working on the Access Platform. It is a living document: read "Keeping This Document Updated" (§17) before you change the code, and update this file in the same change.
>
> **Sources:** written from the code (paths below) and cross-checked with `docs/architecture/*`, `docs/plans/*` and `docs/research/igloohome/*`. Where the two disagree, the code is described and the gap is listed in §15.
>
> **Evidence labels** (used across the project): **DOC** = igloohome documentation says so; **API** = confirmed by a real API response; **HW** = confirmed on the physical device; **UNVERIFIED / HYP** = not confirmed. Experiment records live in [`docs/research/igloohome/experiments/`](research/igloohome/experiments/).
>
> Last full review: 2026-09-28.

---

## 1. What this system is

**Access Platform is a device-management service and showcase for the igloohome smart-lock ecosystem.** It lists and monitors igloohome devices (locks, keypads, bedlock switches, Bridges), groups them into Bobobox **cabins**, runs Bridge jobs (health checks, PIN writes and deletes, emergency lock/unlock), issues **algoPINs**, keeps every PIN it creates in an **encrypted vault**, and shows what the igloohome API really does (developer mode, experiments, evidence badges).

- **Owner and context:** Bobobox (internal). It runs on a lab setup with real hardware: a Bridge, a door lock (IGB4), a bedlock switch (SW1X) with its keypad (EK2X), and a second test room (Bridge + DBX2 lock).
- **Goal stated by the user:** show everything the igloohome API can do, safely.
- **Relationship to Bobobox PMS** (a separate app, repo `../bobobox-pms-architecture`, read-only from here): The Access Platform is the lock system the PMS calls ("LOCK PLATFORM" in the PRD's context map, formerly called "X3 Lock Platform"; renamed 2026-10-01), upstream of the Access context, with an anti-corruption layer. See [`docs/architecture/system-context.md`](architecture/system-context.md).
- **Out of scope:** reservations, stays and guests. Those belong to Bobobox PMS. Do not add stay or reservation logic here.

## 2. Architecture at a glance

```mermaid
flowchart LR
  subgraph Browser
    UI[Dashboard pages<br/>React 19 client components]
  end
  subgraph Next["The Access Platform (Next.js 16, Node runtime, 127.0.0.1)"]
    Proxy[proxy.ts<br/>session gate]
    Pages[Server components<br/>src/app/(dashboard)]
    Actions[Server actions<br/>*/actions.ts]
    UC[Use cases<br/>src/server/application]
    Client[igloohome client<br/>src/server/igloohome]
    Store[Storage<br/>Drizzle + postgres.js]
    WH[/api/webhooks/igloohome/]
  end
  PG[(Postgres 17<br/>Docker/Colima)]
  IGAPI[igloohome REST API<br/>api.igloodeveloper.co/igloohome]
  IGAUTH[igloohome OAuth<br/>auth.igloohome.co]
  Bridge[igloohome Bridge] --- Devices[Locks · keypad · switch]

  UI --> Proxy --> Pages & Actions
  Pages --> UC
  Actions --> UC
  UC --> Client --> IGAPI
  Client --> IGAUTH
  UC --> Store --> PG
  IGAPI -. job via cloud .-> Bridge
  IGAPI -. webhooks .-> WH --> Store
```

- **One Next.js app** (App Router). Rendering and mutations happen on the server: pages are server components, and changes go through **server actions**. The browser never calls igloohome directly.
- **The layers, and the rule for each:**
  - `src/app/**` holds routes, pages and actions. Actions **re-check the session and role**, and rebuild their inputs from primitives.
  - `src/server/application/**` holds the use cases (guards, flows).
  - `src/server/igloohome/**` is the only code that talks to igloohome.
  - `src/server/storage/**` holds the schema and data access.
  - `src/lib/**` holds pure rules shared with client components.
- **Runs locally:** `next dev -H 127.0.0.1`, plus `bun run worker` (the Access Platform worker, a separate process; it writes real PINs when `IGLOOHOME_ENABLE_PIN_JOBS=true`, and issues real algoPINs as the offline fallback when `IGLOOHOME_ENABLE_ALGOPIN=true`, so it runs only on purpose). Only the webhook path is exposed to the internet, through a Cloudflare tunnel (per the comment in `src/app/api/webhooks/igloohome/route.ts`).
- **Stack:** Next.js 16.3.6, React 19, TypeScript, **Bun** (install, scripts, tests; Next itself runs on Node), Auth.js v5 beta.32, Drizzle ORM 0.45.3 + postgres.js, PGlite in tests, zod 4, Tailwind 4, shadcn/radix, motion, lucide.

## 3. Module map (where things live)

| Area | Path | Notes |
|---|---|---|
| Routes and pages | [`src/app/(dashboard)/`](../src/app/(dashboard)) | `page.tsx` Overview · `devices/` (+ `manage/`) · `activity/` · `access/` · `jobs/` (+ `[id]`) · `developer/` · `people/` |
| Auth pages | [`src/app/login/`](../src/app/login), [`src/app/account/password/`](../src/app/account/password) | Forced password change for temporary passwords |
| HTTP routes | [`src/app/api/`](../src/app/api) | `auth/[...nextauth]`, `activity` (feed polling), `webhooks/igloohome` (public), `access/v1/**` (machine API for Bobobox PMS, Bearer key) |
| Access Platform (machine API) | [`src/server/access-platform/`](../src/server/access-platform) | Bobobox PMS's API ([contract](contracts/access-platform-v1.md), [plan](plans/access-platform-implementation-plan.md)): `keys.ts` machine keys, `http.ts` the shared route frame (key, scope, `X-Actor`, `X-Request-Id`, error envelope), `cabins.ts` `GET /cabins`, `credentials.ts` `PUT`/`GET /credentials/{id}` (intent only) and `GET …/secret` (audited reveal after install), `journal.ts` the event journal and `GET /events`, `worker.ts` `runAccessTick` (end `at_end` revokes; settle the lock's answers: a write installs, a delete removes or leads to the rewrite of a window change; send each access point's `next_action` as job 4 or 5, revoke first, one open job per Bridge, as `machineCaller`), `lifecycle.ts` (`credential.revoked` / `credential.window_changed` once every access point is there), `reader.ts` (`credential.used`, `cabin.connectivity_changed`), `harness.ts` (the contract harness: the real routes + worker, a scripted lock, `/__harness/*` controls; never imported by the app; `http.ts` `setAccessDb` points the routes at its test database), `offline.ts` (the offline PIN: an hourly algoPIN when the cabin is offline 30 min before the stay, whole hours inward; the next part before the current one ends; `credential.failed OFFLINE_WINDOW_TOO_SHORT`) |
| Auth | [`src/auth.ts`](../src/auth.ts), [`src/proxy.ts`](../src/proxy.ts), [`src/server/auth-policy.ts`](../src/server/auth-policy.ts), [`src/server/users.ts`](../src/server/users.ts) | Credentials (database users + `.env` break-glass) and optional Google |
| Startup checks | [`src/instrumentation.ts`](../src/instrumentation.ts) | Fails fast on bad config, runs migrations, bootstraps the first super-admin, imports the legacy env allowlist |
| Config | [`src/server/config.ts`](../src/server/config.ts), [`.env.example`](../.env.example), [`docs/architecture/environment-configuration.md`](architecture/environment-configuration.md) | Every flag and secret |
| igloohome client | [`src/server/igloohome/client.ts`](../src/server/igloohome/client.ts) | The only place that builds igloohome URLs; one method per job family |
| Operation catalog | [`src/server/igloohome/catalog.ts`](../src/server/igloohome/catalog.ts) | Every operation: path, scope, risk (R0–R3), evidence, docs link, errors |
| Tokens | [`src/server/igloohome/token.ts`](../src/server/igloohome/token.ts) | Client-credentials token, in memory; `allScopes` mode only for the scope sync |
| Mapping / schemas / codes | [`mapping.ts`](../src/server/igloohome/mapping.ts), [`schemas.ts`](../src/server/igloohome/schemas.ts), [`src/lib/codes.ts`](../src/lib/codes.ts), [`src/lib/code-meanings.ts`](../src/lib/code-meanings.ts) | Vendor JSON → `DeviceSnapshot`; log/job code dictionaries |
| Redaction / webhooks | [`redaction.ts`](../src/server/igloohome/redaction.ts), [`webhooks.ts`](../src/server/igloohome/webhooks.ts), [`src/server/webhook-intake.ts`](../src/server/webhook-intake.ts) | Masks IDs and secrets; PIN → HMAC fingerprint; signature check |
| Use cases | [`src/server/application/`](../src/server/application) | See §6 |
| Guards (pure) | [`safety.ts`](../src/server/application/safety.ts) | `checkHealthCheck` (all Bridge jobs) and `checkAlgoPinIssue` |
| Proven device/job table | [`src/lib/device-support.ts`](../src/lib/device-support.ts) | What SW1X and EK2X really do per job (HW) |
| Scopes (pure) | [`src/lib/scopes.ts`](../src/lib/scopes.ts) | Scope catalog, `effectiveScopes`, `tokenScopes`, `scopeDenial` |
| Storage | [`src/server/storage/schema.ts`](../src/server/storage/schema.ts), [`db.ts`](../src/server/storage/db.ts), [`db/migrations/`](../db/migrations) | Drizzle schema; migrations run at startup |
| PIN crypto | [`src/server/crypto/pin-cipher.ts`](../src/server/crypto/pin-cipher.ts) | AES-256-GCM, device ID as additional data |
| UI components | [`src/components/`](../src/components) | Key ones: `room-topology`, `cabin-list`, `device-registry-console`, `algopin-form`, `pin-job-form`, `pin-vault-list`, `device-picker`, `emergency-lock`, `job-monitor`, `try-it-console`, `people-console`, `live-refresh` |
| Scripts | [`scripts/`](../scripts) | `db-migrate`, `db-import-sqlite` (one-time), `events`, `experiment` (read-only phase-A), `hash-password`, `access-key` (`bun run access:key create|list|revoke`: Access Platform machine keys, shown once), `access-worker` (`bun run worker`: one `runAccessTick` per second), `access-harness` (`bun run access:harness`: the contract harness on :3300, test database only) |
| Tests | [`tests/`](../tests) | `bun test`; unit tests on PGlite (`tests/helpers/db.ts`); contract tests against documented and captured examples; never calls igloohome |

## 4. Domain concepts

| Concept | Meaning | Where |
|---|---|---|
| **Device kinds** | `lock`, `keypad`, `bridge`, `switch`, `fob`, `unknown`, derived from the device-ID prefix and API type. Full IDs look like `IGB4…`; the UI shows a **display ID** `IGB4••••••d0` | `mapping.ts`, `redaction.ts` |
| **Bridge** | Wi-Fi hub. Every remote job (1/2/4/5/9/10/15) goes igloohome cloud → Bridge → device over Bluetooth. Links are reported **on the Bridge and keypad records, not on locks** (API) | `health-check.ts` `loadTargets` |
| **Switch SW1X + keypad EK2X** | **The keypad holds and checks PINs; the switch is the motor.** A PIN typed on the keypad → keypad log 19/20 → switch log 11 (open) → switch log 48 (auto-relock, 4–6 s). The switch cannot hold PINs; the keypad cannot move anything (HW, EXP-20260928-01) | `src/lib/device-support.ts` |
| **Cabin** | A Bobobox **cabin** (`kind cabin | room`), optionally linked to an igloohome property and time zone. An **Access Platform cabin** also has `ref`, the `cabinCode` agreed with Bobobox PMS (e.g. `SYD01-C07`), and must have its own time zone | `cabins` table, `device-registry.ts` |
| **Device registry** | Devices the Access Platform manages, placed in a cabin with a role (door_lock, keypad, switch, bridge; the bed is the keypad plus the switch) and `enabled | disabled`. **Enabled managed devices are the allowlist** every guard reads. Adding a Bridge can bring its linked devices along | `managed_devices`, `device-registry.ts` |
| **Job** | A Bridge job row (`provider_jobs`), written *before* the POST (so a crash shows "unknown", never nothing). States: `requested → queued → completed | expired | rejected | unknown`. **Settled from the job-complete webhook on read** (`settle()`), otherwise from polling `GET /jobs/{id}` | `health-check.ts` |
| **algoPIN** | A PIN computed by igloohome, checked offline by the device (no Bridge). Types: one-time, hourly, daily, permanent. Start is hour-aligned. Hourly/daily/permanent must be **typed once within 24 h** or they stop working. **Deterministic:** same device + type + start hour + variance → same PIN; **a deleted algoPIN stays refused** by the device even if re-issued (HW, K8) | `src/lib/algopin-rules.ts`, `access-codes.ts` |
| **Custom PIN** | A PIN written to the device by Bridge job 4 and deleted by job 5. One-time (`1`, used up by its first entry), duration (`4`), permanent (`2`). igloohome reserves a PIN value per device until it is deleted: a duplicate gets **406** (API) | `src/lib/pin-job-rules.ts`, `pin-jobs.ts` |
| **PIN fingerprint** | HMAC of a PIN (key derived from `AUTH_SECRET`). Webhook bodies store fingerprints, never PINs; used to match logs to codes | `webhooks.ts` |
| **PIN vault** | Every PIN the Access Platform creates, **encrypted**. Super-admins reveal (audited) and revoke (job 5, audited, step-up) | `pins`, `pin-vault.ts` |
| **Roles** | `viewer < operator < super_admin` (`atLeast`). "Operator (admin)" label; the admin/operator naming waits for Bobobox PMS DDD | `domain/models.ts` |
| **Scopes / ceiling** | igloohome OAuth scopes. The **ceiling** is what igloohome grants our client (synced; 20 scopes, E21). Super-admins have the whole ceiling; others have the 4 read scopes plus what a super-admin assigns | `scopes.ts`, `src/lib/scopes.ts` |
| **Experiment** | A supported job type on a device kind the docs do not list for it (switch, keypad). Super-admin only, needs `IGLOOHOME_ENABLE_EXPERIMENTS=true` plus step-up. Once proven, a combination moves to the device-support table and becomes a regular feature. Combinations proven **not** to work are left out of the pickers (`provenUnsupported`): the switch in Custom/Delete PIN, the keypad in the Emergency panel. They can only be re-tested from Developer → Try it | `safety.ts`, `device-support.ts` |
| **Step-up** | A reason (10–200 characters) plus the person's **own password** again, for risky actions. A wrong password is audited; 5 wrong ones in 15 min block step-up for that person (in-memory limiter) | `step-up.ts` |
| **Evidence** | DOC / API / HW / UNVERIFIED badges in the UI (`EvidenceBadge`) and in the catalog | `components/visuals.tsx` |

## 5. Main flows

### 5.1 Sign-in and session
1. `/login` → Credentials provider `"password"`. First `users` (bcrypt, timing-safe dummy hash), then the **break-glass** `.env` account (`AUTH_FALLBACK_*`, always `super_admin`). Optional Google (`@bobobox.com`, allowlist).
2. Login is rate-limited in memory: 5 failures per 15 min per client+username. Sign-ins are audited.
3. JWT session (8 h). The account is **re-read at most every 60 s**: disabled users are signed out; role changes apply.
4. A **temporary password** (new or reset account) sets `mustChangePassword`. `proxy.ts` (`authorized` in `src/auth.ts`) redirects **every request**, including action POSTs, to `/account/password` until it is changed.

### 5.2 Viewing devices (built for many devices)
- `getTopology(watch)` (`dashboard.ts`) builds the site from:
  - the device and property lists (**cached 60 s** in-process);
  - the registry, Bridge status (the newest of: type 10 connection event, type 5 lock-log upload = online, a job refused with 406 = offline; `src/lib/bridge-status.ts`), and the last-known state (`device_state`).
- **No per-device igloohome call** happens in an ordinary render.
- `/devices` shows **compact cabin rows** with URL filters and paging. **Watching** up to `ACCESS_PLATFORM_MONITOR_MAX` (default 3) cabins loads live detail (`GET /devices/{id}`, reused 30 s unless the device sent an event) and the full topology panel.
- Live updates: `LiveRefresh` polls `/api/activity?after=` every 4 s (database only). It re-renders at once for watched devices; other events refresh at most every 30 s.
- Lock state on Devices (`getTopology`): for locks and switches, the newest report from the device itself wins, from a lock log that locks or unlocks (type 5, `LOCK_STATE_OF_LOG`) or a status check's `lockOpen` (type 3), over the last 7 days (`latestLockEvidence`, `storage/events.ts`). igloohome's `lockStatus` is the fallback, because it lags (the switch's auto-relock never reached it). The detail says which report set it.
- Custom PIN form: start and end have a minute field (job 4 takes minutes; algoPINs stay whole hours).
- Access page: PIN actions call `revalidatePath("/access")`. The PIN vault tab stays mounted while hidden, so its 4 s status poll keeps running; when nothing waits for the lock any more it calls `router.refresh()`, which re-enables devices in the other tabs. The vault also has a Refresh button.
- `/activity` filters by Bridge (`?bridge=`), then by a device seen through it (`?device=`), then by event group. `/people` account activity filters by person (actor or target), type and date; `/access` Issued list by text, device, status and created date; PIN pickers are searchable and show what a keypad opens (`opensOf`).

### 5.3 Bridge job (health check, PIN job, lock/unlock, pull logs)
```
action (role check) → use case → checkHealthCheck (pure guard) → [step-up if needed]
  → insert provider_jobs (requested) → igloohome POST with the caller's token → queued / rejected / unknown
  → webhook type 3 (job complete) or GET /jobs polling → settled on read → UI shows result
```
- **Guard order in `checkHealthCheck`:**
  1. role (lock commands and job 15: super-admin);
  2. the flag for the job family;
  3. scope (caller's, explained vs the ceiling);
  4. device kind, from the **proven table** (`device-support.ts`) or the experiment rule;
  5. a Bridge link exists;
  6. device and Bridge are managed and enabled;
  7. **one job in flight per device** (with `retryAt`);
  8. igloohome's 429 `Retry-After`;
  9. Bridge diagnostics: 1 per Bridge per 5 min (counts job-10 on the same Bridge).
- **Emergency unlock:** at most 3 per device per 10 min (`unlockLimit`).
- Job POSTs are **never retried**. No HTTP status (a timeout) means `unknown`, shown as such. **A 200 means "sent", not "done"**: with a Bridge dropping, a job can be accepted and never run (EXP-20260927-02 F5).
- Entry points:
  - `jobs/actions.ts` (health checks, `remoteLockAction`);
  - `access/actions.ts` (custom PIN, delete, vault revoke);
  - `developer/actions.ts` (Try it; super-admins: job types 1, 2, 5, 9, 10, 15).

### 5.4 algoPIN
`access/actions.ts createAlgoPinAction` → `issueAlgoPin`:
1. `checkAlgoPinIssue` (role, flag, managed, capable, scope);
2. `checkAlgoPin` rules (window, variance, 24 h activation);
3. insert `algopin_requests` → `POST /devices/{id}/algopin/{type}` with the caller's token → store fingerprint and **vault entry**;
4. warn if the returned PIN was deleted from this device before.

The PIN is shown once to the creator. Status comes from logs: first use (log 19–26), deletes (job 5 on the same device, after issue), the activation window.

### 5.5 Emergency lock/unlock (R3, physical)
- Devices → watch the cabin → device → Emergency panel. Needs `IGLOOHOME_ENABLE_REMOTE_LOCK=true`, super-admin, and step-up.
- The call uses a token with **only** the lock or unlock scope plus `get-job-status`. `lockTime` is never sent.
- The Overview shows a collapsible list of the last 24 h of emergency actions for everyone. "Lock again" shows until a later lock, a "locked" report, or a lock-type log (e.g. auto-relock 48).

### 5.6 Registry and scopes admin (super-admin)
- **Devices → Manage:**
  - cabins; add a device, or **add a Bridge with its linked devices** (preview, single transaction);
  - move, role, disable, remove;
  - Reveal ID (audited). A second Bridge in a cabin is allowed, with a warning.
- **People:**
  - accounts (temporary password shown once; the last active super-admin cannot be removed; nobody changes their own role or status);
  - per-user scopes;
  - **Sync scopes**: one token without `scope`, used only for `server-health`, then dropped.

## 6. Use-case modules (`src/server/application`)

| Module | Responsibility |
|---|---|
| `dashboard.ts` | igloohome clients per scope set (`igloohomeAs`, `tokenScopes`), 60 s list caches, `getTopology`, `liveDetails` (30 s + event invalidation, writes `device_state`), connection, activity feed, developer call log, `readCeilingFromIgloohome` |
| `health-check.ts` | Targets (device → Bridge), `recentJobs`, `settle`, `startHealthCheck` (9/10/Bridge diagnostics/15), `getJob`, `listJobs`, `refreshJob` (polling), `experimentFindings` |
| `safety.ts` | Pure guards (§5.3), `JOB_TYPE_FOR`, `JOB_SCOPE`, `CONFIRM_KINDS` |
| `pin-jobs.ts` | Custom PIN (job 4) and delete (job 5): targets, guard, step-up for experiments, vault write and revoke-link. `submitPinJob` is the shared core (row before POST, one POST, `queued` / `rejected` / `unknown`), used by the staff forms and the Access Platform worker |
| `scopes.ts` | Per-user scopes (`callerOf`) and the Access Platform worker's `machineCaller`: operator role, only the create/delete-PIN, job-status and hourly-algoPIN scopes the ceiling grants, no experiments |
| `access-codes.ts` | algoPIN targets and issue, status derivation (`statusOf`, `firstUse`, `deletesOf`), notes |
| `pin-vault.ts` | `storePin`, `markRevoking`, `revealPin`, `pinForRevoke`, `listVault` (status and notes). `revokeState` decides a revoke from the lock's result (webhook, else the polled job status) and the job window: 0 or 3 = revoked; a refusal, another result, or the window ending with no 0/3 (e.g. result 2 "busy") = **revoke failed**, which shows the Revoke button again; `revokeBlocked` is the action's guard; `markRevoking` links a new delete to rows whose last revoke failed |
| `remote-lock.ts` | Emergency lock/unlock options and run, unlock rate limit, 24 h notices |
| `device-registry.ts` | Cabins, managed devices, Bridge bundle (`bundleOf`, `adoptBundle`), one-time env import, backfill |
| `scopes.ts` | Ceiling (sync or env), assigned scopes, `callerOf` (role + scopes + ceiling + experiments, once per request) |
| `step-up.ts` | `checkConfirmation`, `confirmPassword` |
| `try-it.ts` | R0 (read-only) Try-it operations: schemas and fields |

## 7. igloohome integration

- **Endpoints used** (source of truth: `catalog.ts`; details in [`docs/research/igloohome/02-endpoint-inventory.md`](research/igloohome/02-endpoint-inventory.md) and [`src/server/igloohome/CONTRACT.md`](../src/server/igloohome/CONTRACT.md)):

| Operation | Method and path | Risk | Evidence |
|---|---|---|---|
| serverHealth | `GET /server-health` | R0 | API |
| listProperties / getProperty / listPropertyDevices | `GET /properties…` | R0 | API |
| listDevices / getDevice / listPinCapableDevices | `GET /devices…`, `/devices/support-pins` | R0 | API |
| listActivity | `GET /devices/{id}/activity` | R0 | **403 for our account (U18)** |
| createProxiedJob (9, 10, 15) | `POST /devices/{id}/jobs/bridges/{bridgeId}` | R1/R2 | API + HW |
| createPinJob (4, 5) | same path | R2 | API + HW |
| createLockJob (1, 2) | same path | R3 | API + HW |
| createBridgeDiagnosticsJob | `POST /devices/{bridgeId}/jobs` `{jobType:10}` (max 1 per 5 min) | R1 | API |
| createAlgoPin | `POST /devices/{id}/algopin/{type}` | R2 | API + HW |
| getJob | `GET /jobs/{jobId}` | R0 | API |

- **Base URL** `https://api.igloodeveloper.co/igloohome`; **token** `POST https://auth.igloohome.co/oauth2/token` (client credentials, `expires_in` 86400). Docs links use `docs.igloohome.co` (the sitemap host `docs.igloodeveloper.co` does not resolve).
- **Job types:** only 1, 2, 4, 5, 9, 10 and 15 are ever sent, each through its own client method. The documented "Not supported" types (3, 14, 16, 18, 19, 24, 29) have no code path.
- **Important quirks (all evidenced):**
  - Polled `GET /jobs` `jobStatus` = **state** (1 pending, 0 completed); webhook `jobStatus` = **result** (0 success) (D23).
  - `doorOpen` is a number: 0 = door closed (sensor magnets together), 1 = open or no sensor (HW, 2026-09-29). The job page shows it as Door open / closed.
  - Job-complete webhooks arrive 4–38 s after the POST.
  - Remote actions are logged by the device as **Bluetooth** actions (11 / 37), followed by a clock sync (13).
  - A Bridge reconnect re-delivers logs with new event IDs (the feed de-duplicates by content).
  - One job-10 limit counts both Bridge diagnostics and lock-status on the same Bridge (429 `Retry-After`).
- **Scopes:** 18 documented plus `store-device-activity` and `edit-pin-bridge-proxied-job` granted (E21). An omitted `scope` grants all, so the app refuses empty scope lists except in the sync mode.

## 8. Webhook flow

```
igloohome → POST /api/webhooks/igloohome (public, not behind login)
  → size ≤ 256 KB → signature check (header x-igloocompany-sha256; host from X-Forwarded-Host or Host)
  → if IGLOOHOME_WEBHOOK_REQUIRE_VALID_SIGNATURE=true and not valid → 401
  → parse; envelope (event id/type/date, product, Bridge)
  → sanitize: PINs → HMAC fingerprints, secrets redacted
  → INSERT webhook_events (dedupe by event id or sha256 of the body; duplicates → 200 duplicate:true)
  → 200 (storage failure → 500 so a retrying sender can retry)
```
- **Store first, process later:** nothing is processed at intake. Readers use the stored events for the activity feed, Bridge online status (types 10 and 5, plus 406 refusals), job results (type 3) and PIN first-use (type 5). The Access Platform worker is one more reader (`src/server/access-platform/reader.ts`): it reads `webhook_events` in id order from its cursor (2 s behind, so a row still committing is not skipped) and turns type-5 PIN entries into `credential.used`, and changes of an Access Platform cabin's Bridge state into `cabin.connectivity_changed`. An "offline" is held for 60 s (`OFFLINE_HOLD_MS`) and dropped if the Bridge is back first, so a blip is not reported (bench B1: a 1.7 s blip); the worker's offline handling (the offline PIN, `LOCK_UNREACHABLE`) reads the reported state, so it waits too. `GET /cabins` shows the newest signal at once.
- **Verification today:** no public key has been received from igloohome, so events are stored as `no_key` and shown as UNVERIFIED. Strict mode stays off until one real event verifies `valid` (dropping real events would lose activity logs for good).

## 9. Persistence (Postgres, Drizzle)

Schema: [`src/server/storage/schema.ts`](../src/server/storage/schema.ts). Migrations: `db/migrations/0000`–`0012` (`bun run db:generate` writes new ones; they run at startup, and a running `next dev` also applies a new one as soon as it hot-reloads the changed schema). Tests use PGlite with the same migrations. Database setup: [`db/README.md`](../db/README.md) (role `access_platform`, not a superuser).

| Table | Holds | Notes |
|---|---|---|
| `webhook_events` | Every webhook, sanitized (`body` jsonb), verification result | Unique `dedupe_key` |
| `api_calls` | Request inspector: every igloohome call, excerpts redacted and IDs masked | Keeps the latest 2,000 rows |
| `provider_jobs` | Every Bridge job: kind, type, device, Bridge, state, polls, errors, `pin_fingerprint`, `experimental` | Written before the POST |
| `algopin_requests` | Issued algoPINs (fingerprint only) | Status derived |
| `pins` | **Vault:** AES-256-GCM ciphertext (`v1.<iv>.<tag>.<ct>`, device ID as AAD), key version, fingerprint, links to code or jobs | Key `ACCESS_PLATFORM_PIN_KEY` |
| `users` | Accounts (bcrypt), role, status, `must_change_password` | Case-insensitive unique username and email |
| `audit_events` | Who did what: sign-in, users, scopes, registry, PIN reveal/revoke, emergency actions, experiments, ID reveals | Display IDs only, never PINs |
| `cabins` | Cabins | Unique name (case-insensitive); unique `ref` (Access Platform cabin name, upper-case), and a `ref` needs a `time_zone` (check constraint) |
| `managed_devices` | The registry / allowlist | Full device IDs |
| `access_keys` | Access Platform machine keys: client, SHA-256 of the key, scopes, revoked | At most 2 active per client (rotation); the key itself is never stored |
| `access_credentials` | Access Platform credentials: PMS's UUID, cabin (`cabin_id`), holder, label, window, request hash, revoke fields, `window_change_open` (a `window_changed` event still owed) | One not-revoked credential per cabin per window (checked under a per-cabin advisory lock) |
| `access_points` | One row per credential and lock (`door` = door lock, `bed` = keypad): device, method, `pin_id` → vault, status, `next_action` (`create` = job 4, `delete` = job 5, null = waiting for the lock or done), effective window, the window the last write job carried (`job_from/until`), `first_used_at` / `last_used_at` (credential.used), attempts, `failures` (counted, 6 = give up), `confirming` (an unknown outcome being checked), `next_try_at`, last job | `next_action` + `next_try_at` are the worker's queue (no separate task table) |
| `access_cursors` | The Access Platform worker's read positions (`webhooks` = last `webhook_events` id read) | Moved in the same transaction as the events it produced |
| `access_cabin_links` | The link state last reported to the PMS per Access Platform cabin (state, since, neutral signal) | `cabin.connectivity_changed` only on a change; an offline only after 60 s |
| `access_events` | The Access Platform journal read by the PMS (`GET /events`): seq, `evt_` id, type, credential, cabin, data | **Append-only** (trigger refuses UPDATE, DELETE, TRUNCATE); writers take one advisory lock so `seq` follows commit order; never a PIN |
| `device_state` | Last-known battery, lock state, last sync per device | Written by live detail |
| `scope_syncs` | Ceiling history (latest wins) | |
| `user_scopes` | Assigned scopes per user | Read scopes implicit |

**What is never stored:** plain PINs outside the vault ciphertext, tokens, client secrets. **Full device IDs** exist only in the database; screens, audit rows, logs, docs and API-call excerpts use display IDs.

## 10. Authentication and authorization

| Layer | Rule |
|---|---|
| Proxy (`src/proxy.ts` → `authorized`) | Every route except `api/auth`, `api/webhooks`, `api/access`, `login` and static files needs a session; a temporary password redirects everything to `/account/password` |
| Server actions | Each re-checks the session and role itself (`atLeast`, `requireRole`, local `superAdmin()` helpers) and rebuilds its input |
| Roles | Viewer: reads. Operator: health checks, PIN jobs and algoPINs **if their scopes allow**. Super-admin: everything, including registry, people, scopes, vault reveal/revoke, emergency lock/unlock, experiments, Reveal ID, job 15 |
| Scopes | Checked before every igloohome operation; the call uses a token with exactly the caller's usable scopes (`tokenScopes`: no scope without an Access Platform feature; physical scopes only in the emergency token) |
| Step-up | Reason and own password for emergency lock/unlock, job 15, experiments and vault revoke |
| Access Platform machine API (`/api/access/v1`) | No staff session: each route calls `accessHandle` (`src/server/access-platform/http.ts`), which needs `Authorization: Bearer <key>` with the route's scope (`cabins:read`, `credentials:write`, `credentials:read`, `credentials:reveal`, `events:read`). 401 `UNAUTHENTICATED`, 403 `SCOPE_MISSING`; the actor is `client:<name>` or `client:<name>/<X-Actor>`; responses are `no-store`; an unexpected error is a 503 that never echoes the cause |
| Pages | Super-admin pages (`/people`, `/devices/manage`) return not-found for others |

## 11. Configuration and flags (summary)

Full list: [`docs/architecture/environment-configuration.md`](architecture/environment-configuration.md).

- **Secrets:** `AUTH_SECRET`, igloohome client ID/secret, `DATABASE_URL`, `ACCESS_PLATFORM_PIN_KEY`, Postgres passwords, `AUTH_FALLBACK_PASSWORD_HASH_B64`.
- **Risk flags (default off):** `IGLOOHOME_ENABLE_BRIDGE_JOBS` (9/10/15, Bridge diagnostics), `IGLOOHOME_ENABLE_PIN_JOBS` (4/5), `IGLOOHOME_ENABLE_ALGOPIN`, `IGLOOHOME_ENABLE_REMOTE_LOCK` (1/2), `IGLOOHOME_ENABLE_EXPERIMENTS`. The lab install keeps remote lock and experiments on as a showcase (user decision).
- **Startup refuses to run** if:
  - scopes are empty;
  - the auth config is invalid;
  - strict webhook mode is on without a key;
  - `ACCESS_PLATFORM_MONITOR_MAX` is out of range;
  - PIN creation is on without `ACCESS_PLATFORM_PIN_KEY`;
  - or the database is unreachable.
- **Deprecated:** `IGLOOHOME_ALLOWED_DEVICE_IDS` (imported once into the registry) and `AUTH_FALLBACK_ROLE` (ignored). Both warn at startup.

## 12. Key technical decisions

| Decision | Why | Source |
|---|---|---|
| A separate worker process (`bun run worker`) for the Access Platform lock work; Next.js only answers requests | Next.js cannot run loops; the same pattern as Bobobox PMS (plan decision X2) | `scripts/access-worker.ts`, `src/server/access-platform/worker.ts` |
| Server actions + server components for staff; one versioned machine API, `/api/access/v1`, for Bobobox PMS only | Staff guards stay on the server; Access Platform is the first outside client (plan decision X7) | `src/app`, `src/server/access-platform` |
| Catalog-only igloohome client, one method per job family | No free-form proxy that could send any job type | `client.ts`, integration-architecture §4.2 |
| Postgres + Drizzle, PGlite for tests | Shared server with Bobobox PMS (separate databases); typed queries | plan F1/F1b |
| Registry = allowlist | Devices must be deliberately managed before any job | plan F7 |
| No per-device calls on render; watch up to 3 | igloohome rate limits at scale (1,389 detail calls/day with 6 devices before F7b) | plan F7b |
| Per-user tokens with the user's scopes | igloohome enforces what the Access Platform allows (two layers) | plan F3 |
| Encrypted vault, reveal on demand | Super-admins must see and revoke every PIN; audited | plan F4 |
| Settle jobs from webhooks on read; intake only stores | Found in E22: jobs stuck "queued"; intake must never fail a delivery | EXP-20260927-02 |
| Proven device/job table instead of the docs' "locks only" | The docs do not cover SW1X/EK2X; hardware tests do | EXP-20260928-01 |
| Warn rather than block on topology (several Bridges per cabin) | Bobobox may put several Bridges in a cabin later | user, F7b |
| Staff tools are emergency overrides: Delete PIN (operator, the PIN and the typed device name), vault revoke (step-up), registry move/disable (super-admin), emergency lock/unlock (super-admin, reason, password, F4b) do **not** check whether a PMS credential lives on that lock or PIN | They exist for when the normal path fails (guest locked out, lost phone, a lock to retire). Each is gated by role, a confirm and the audit; the credential lifecycle and the PMS are not told. A code review flags this as a bypass: it is on purpose | user, 2026-10-02 |

## 13. Business rules and invariants (do not break)

1. A job POST is never repeated blindly. A job row is written before the POST. A new attempt is a **new job row**, made only once the previous job is known not to have run (refused, e.g. 406 Bridge offline; or a result such as 2 "busy"). An unknown outcome (no answer by the end of the job window) is **checked** by sending the same action once more, which is safe because a lock can't hold a value twice (9) or delete one twice (3); nothing else is done with that access point until the check answers (plan decision X1, Access Platform worker step 9).
2. Job types 1/2 only through `createLockJob`, 4/5 only through `createPinJob`, 9/10/15 only through `createProxiedJob`. Unsupported types are never sent.
3. Every Bridge job passes `checkHealthCheck`; every algoPIN passes `checkAlgoPinIssue` plus `checkAlgoPin`. The server decides; the UI only displays the decision.
4. Only enabled managed devices (and their managed Bridge) can receive jobs.
5. One job in flight per device; **at most 2 job starts per Bridge in any rolling minute** (igloohome support: "the bridge currently handles 2 jobs per minute", DOC; refused jobs don't count); the Bridge-diagnostics 5-minute rule; honour 429 `Retry-After`; 3 unlocks per device per 10 min.
6. Lock/unlock, job 15, experiments and vault revoke require step-up.
7. Tokens: never without explicit scopes (except the one-off sync); never a scope without an Access Platform feature; physical scopes only in the emergency token.
8. Browser views carry **display IDs only**. Full IDs are revealed on request to super-admins only (audited).
9. PINs: vault ciphertext only; fingerprints elsewhere; never in logs, audit rows, API-call excerpts or webhook bodies.
10. A delete or first use counts for a PIN only **on the same device and after it was issued** (PIN values repeat: deterministic algoPINs, reused custom PINs).
11. One active super-admin must always remain; nobody changes their own role or status.
12. Webhook intake stores and never processes. Readers interpret.
13. Access Platform (`/api/access/v1`): every Access Platform event is written to `access_events` in the same transaction as its change and never changed. A cabin has at most one not-revoked credential per window. An Access Platform credential's PIN is in the vault (one row per device, same value) **before** any job; a vault failure fails the request. The Access Platform name of a cabin with a live credential can't change.

## 14. Current status (2026-09-28)

- **Done:**
  - Slice 1 (connect, discover, health checks) and M5 (algoPIN, custom PIN jobs).
  - Foundation plan F0–F7b and F6 review: Postgres/Drizzle, accounts and roles, registry, scale, scopes, vault, emergency lock/unlock.
  - G1 experiment mode, with the switch/keypad results turned into regular features.
  - The access UX (device picker, vault filters, compact Issued list).
- **Tests:** 167 passing (`bun run check`), build passing.
- **Progress logs:**
  - [`docs/plans/iot-pms-platform-foundation-plan.md`](plans/iot-pms-platform-foundation-plan.md) (most recent);
  - [`docs/plans/igloohome-implementation-plan.md`](plans/igloohome-implementation-plan.md) §21 (slice 1 / M5);
  - `docs/plans/slice-2-guest-stay-access-plan.md` is **superseded**: stays belong to Bobobox PMS.
  - [`docs/contracts/access-platform-v1.md`](contracts/access-platform-v1.md): the **agreed PMS ↔ Access Platform contract** (2026-09-30), implemented by [`docs/plans/access-platform-implementation-plan.md`](plans/access-platform-implementation-plan.md). It covers the calls, events feed, errors and machine sign-in, in vendor-neutral terms.
  - [`docs/plans/bobobox-au-access-platform-draft.md`](plans/bobobox-au-access-platform-draft.md): the reasoning behind the Access Platform as the PMS's lock system (one Bridge per cabin); its §7–§8 decisions were built by the implementation plan. `docs/research/igloohome/13-make-beds24-integration.md` is a reference note on an integration Access Platform does **not** use.

## 15. Known limitations, gaps and open items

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
| Docs drift | `CLAUDE.md` is the research-phase brief (it says not to build the dashboard before review). The dashboard now exists; this file describes the current system |

## 16. Guidance for AI agents

- **Before code:** read `AGENTS.md` (this Next.js version has breaking changes; check `node_modules/next/dist/docs/`), `CLAUDE.md` (safety and evidence rules) and this file.
- **Run:** `docker compose up -d db` (Colima), then `bun run dev`. Check with `bun run check` (typecheck, lint, tests) and `bun run build`. Schema change: edit `schema.ts` → `bun run db:generate` → review the SQL.
- **Hardware safety:**
  - never run mutating jobs on devices you were not told to use;
  - the user runs hardware experiments themselves (bench devices: Doorlock, switch, keypad, `bridge`; **not** `bridge-lab`/`darderdoor`);
  - confirm the target before any mutating operation;
  - lock/unlock is physical.
- **Secrets and IDs:**
  - never print or commit `.env`;
  - never write full device IDs, PINs or tokens into docs, logs, tests or audit rows;
  - use display IDs.
- **Evidence:** never present an undocumented behavior as fact. Label it, and record experiments in `docs/research/igloohome/experiments/EXP-YYYYMMDD-NN-*.md`.
- **Adding an igloohome operation:**
  1. catalog entry (risk, scope, evidence, docs link);
  2. a dedicated client method with a runtime job-type check;
  3. a use case that passes `checkHealthCheck` (or a new pure guard with tests);
  4. a scope in `src/lib/scopes.ts` with `usedFor`;
  5. tests;
  6. update §7 and §13 here.
- **Adding a device capability:** once proven, add it to `src/lib/device-support.ts` with the EXP reference; do not loosen the guard elsewhere. A combination proven not to work there is hidden from the pickers automatically (`provenUnsupported`) and still refused by the guard.
- **Adding a table:** schema + migration + §9 here; keep IDs and PINs rules.
- **UI:** built for many devices (compact, filters, paging); server decides allowed/refused and gives a reason for every refusal (shown on hover); step-up for risky actions.
- **Tests:** unit tests in `tests/unit/*.test.ts` (bun:test, PGlite via `openTestDb()`); contract tests against `tests/fixtures/igloohome/`; pure rules get their own tests.

## 17. Keeping This Document Updated

Update this file **in the same change** when any of these change:

| Change | Update |
|---|---|
| New or changed route, page or server action | §3, §5, §10 |
| New igloohome operation, job type, scope or client method | §7, §13, `catalog.ts` evidence |
| New table, column or migration | §9 |
| New flag or secret | §11 (+ `environment-configuration.md`, `.env.example`) |
| New guard, rule or rate limit | §5.3, §13 |
| New experiment result (DOC → API/HW) | §4/§7 facts, `device-support.ts`, §15 |
| Something done or dropped from §15 | §14, §15 |
| Architecture decision | §12 |

**Checklist:**
1. Re-read the section you touched against the code.
2. Keep the evidence labels.
3. Update the "Last full review" date at the top when you re-check the whole file.
4. Record the change in the plan progress log (`docs/plans/`).

## Cabins come from Bobobox PMS (catalog plan step 6, 2026-10-01)
- `PUT /api/access/v1/cabins/{cabinCode}` (scope `cabins:write`, contract §4.1a) → `syncCabin` in `device-registry.ts`. It is the only way a cabin comes to exist.
  - One cabin per code, named "name · code". The new columns are `cabins.site_name` and `cabins.active` (migration `0014`).
  - An inactive cabin is hidden from `GET /cabins` and gets no new credentials.
- Staff can no longer create, rename or delete cabins: the cabin actions are gone, and the Devices → Manage "Cabins" panel is read-only and grouped by site. Device pickers offer only synced cabins that are on.
- `bun run dev:reset cabins --yes` (`reset.ts`) is the cabin reset; `bun run dev:reset help` lists every development reset (cabins, db, the whole volume).
  - It clears the cabins and every Access Platform record.
  - It keeps the devices (unassigned), the keys, and the job and webhook history.
  - Event numbers carry on, so PMS's feed position stays valid.
- `createCabin` / `updateCabin` / `deleteCabin` remain only for tests.

## Review fixes (2026-10-02, PMS `docs/plans/review-fix-plan.md` R4)

- An off-sale cabin gets no new credential (`404 CABIN_NOT_FOUND`, contract §4.1a); a repeated identical `PUT /credentials/{id}` is answered (200) before the window check, so a late repeat is not refused (§1.2).
- Window changes and revokes are audited with the X-Actor (`credential.window_change_requested`, `credential.revoke_requested`).
- A refused offline PIN is asked again after a backoff (30 s, 60 s … 5 min, `backoffMs` now in `lifecycle.ts`), counted from `algopin_requests`; the offline install only takes an access point that did not change meanwhile (a revoke in flight wins).
- `GET /cabins` carries `connectivity.signal` (§6).
- Staff and machine lookups by display ID go through `byDisplayId`: two devices sharing a display ID are refused (`AMBIGUOUS_DISPLAY_ID`), never the first one picked.
- Database errors are logged by name only (they quote the row, device ID included).
