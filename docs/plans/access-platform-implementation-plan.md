# Access Platform v1 implementation plan (the Access Platform, then called iot-pms, as Bobobox AU's lock platform)

> **Status:** APPROVED 2026-09-30 (X1–X7 as recommended). In progress; see §10.
> **Implements:** [`docs/contracts/access-platform-v1.md`](../contracts/access-platform-v1.md) (the AU ↔ iot-pms contract, agreed 2026-09-30).
> **Builds on:** [`docs/ai-context.md`](../ai-context.md) (the current system), [`bobobox-au-access-platform-draft.md`](bobobox-au-access-platform-draft.md) §3–§8 (constraints, bench results, D1–D5), and the experiment records EXP-20260926-04, EXP-20260928-01, EXP-20260929-01.
> **AU side:** already built and tested against a fake Access Platform (`../bobobox-pms`, then called `bobobox-au`, steps 0–8). This plan makes the real one.
> **Evidence labels:** DOC · API · HW · INF (see ai-context).

## 0. Words and codes

| Term | Meaning |
|---|---|
| **Access Platform** | AU's name for the lock platform; this plan makes iot-pms that platform |
| **AU** | Bobobox Australia's app, the only Access Platform client in v1 |
| **Credential** | One stay's PIN, on one or more access points of one cabin (contract §0) |
| **Access point** | `door` (the door lock) or `bed` (the bed keypad, which opens the bedlock switch; HW, EXP-20260928-01) |
| **Journal** | An append-only event table; AU reads it through `GET /events` |
| **Job 4 / job 5** | igloohome Bridge jobs: create custom PIN / delete PIN |
| **algoPIN** | A vendor-computed PIN, checked offline by the lock; the contract's "offline PIN" (§4.9) |
| **Rule N** | The business rules in ai-context §13 |

## 1. What exists and what is missing

| Contract needs | iot-pms today | Gap |
|---|---|---|
| Machine sign-in (§2) | Staff sessions only; `proxy.ts` sends every other route to login | Client keys, scopes, a proxy exclusion for `/api/access`, Bearer checks in route handlers |
| `cabinRef` (§0) | `spaces` has only a serial id and a free-text name | A stable, unique `spaces.ref` |
| Access points | Roles `door_lock`, `keypad`, `switch`, `bed_lock`; `opensOf` is derived live | Rule: `door` = the space's `door_lock`; `bed` = the space's `keypad` that opens a switch |
| Credentials + states (§4.8) | `pins` vault (ciphertext per device, status derived), `provider_jobs` | Credential and access-point tables with their own states |
| Issue, bed, window, revoke (§4.3–4.6) | `send()` in `pin-jobs.ts` does jobs 4/5, but it needs a staff `Caller`, a redacted ref, live topology and one-shot POSTs | A machine entry point keyed by full device id, and a queue |
| "Keeps retrying", offline fallback, `at_end` (§4.3, §4.6, §4.9) | **No background worker at all**; jobs settle only when a browser looks (`refreshJob`) | `bun run worker`: a per-Bridge queue, settling, retries, timers |
| Events feed (§5) | Webhooks are stored and never processed (rule 12); no journal | A journal table, a worker step that reads new webhooks, `GET /events` |
| `credential.used` (§5.2) | `firstUse` matches lock logs by fingerprint, per device (rule 10) | Reuse it per access point |
| Connectivity (§6) | `latestBridgeStatus` / `newestBridgeSignals` (webhook types 10 and 5, 406 offline) | Turn changes into `cabin.connectivity_changed` |
| Offline PIN (§4.9) | `issueAlgoPin` (needs a `Caller`), hour rules in `algopin-rules.ts` | A machine entry point + inward whole-hour rounding (no helper exists yet) |

## 2. Decisions for approval

| # | Decision | Recommendation | Why |
|---|---|---|---|
| X1 | **Rule 1** ("no job POST is ever retried") vs the contract's "keeps retrying" | Reword rule 1 to **"a POST is never repeated blindly."** A new attempt is a **new job row**, made only after the previous job is known to have failed or not run (offline 406, busy, or expired and confirmed absent). An unknown outcome is checked first, never guessed. | Keeps the reason for rule 1 (no double PINs, no hidden retries) and still lets Access Platform keep its promise |
| X2 | Where background work runs | **`bun run worker`**, a separate process from the same code (draft §7). Next.js serves requests only; `instrumentation.ts` stays startup-only. | Next can't run loops; this is the same pattern as AU |
| Access Platform | The bed access point | **`bed` = the space's `keypad` whose `opensOf` includes a `switch`.** PINs go to the keypad (HW). A space without one has no `bed` (→ `ACCESS_POINT_MISSING`). | Matches how the bench cabin is wired |
| X4 | Client keys, first version | **A CLI** (`bun run access:client create --name au --scopes …`) that prints the key once; only its hash is stored. A super-admin page comes later. | Smallest safe start; nothing on screen to leak |
| X5 | Queue grain | **One job in flight per Bridge** (= per cabin, draft §3a), and **at most 2 job starts per Bridge in any rolling minute** (added 2026-09-30, user). Urgent work (revoke now, window change) goes before routine installs. | Simpler than per-device, and within the Bridge's reported 2 jobs/min (DOC, unverified) |
| X6 | Which cabins a key sees | **v1: every space that has a `ref`** (AU is the only client). Per-client scoping comes with a second client. | YAGNI |
| X7 | ai-context §12 says "no public API" | **Amend:** one versioned machine API under `/api/access/v1`; the staff dashboard stays on server actions | Access Platform is the first outside client |

## 3. Data (new tables; the next migration after 0005)

- **`spaces.ref`**: text, unique, nullable (only Access Platform cabins carry one), e.g. `SYD01-C07`. Set on Devices → Manage (a new, audited update-space action). A space with a `ref` **must** have `spaces.time_zone`: Access Platform windows use the cabin's zone, not the property's Asia/Jakarta fallback.
- **`access_clients`**: id, name, key hash (two active keys for rotation), scopes, status, created/revoked by and at.
- **`access_credentials`**: `id` (AU's credentialId, the primary key, so every call is idempotent on it), `space_id`, `holder_ref`, `label`, `valid_from`, `valid_until`, `revoke_reason`, `revoke_when` (`now`/`at_end`), `request_hash` (a repeat vs a conflict, §4.3), `client_id`, timestamps. Status is derived from its access points (§4.8).
- **`access_points`**: `credential_id`, `access_point` (`door`/`bed`), `device_id` (full), `method` (`standard`/`offline`), `pin_id` → `pins` (the vault keeps the ciphertext, bound to that device; rule 9), `status` (§4.8), `effective_from/until`, `attempts`, `last_job_id` → `provider_jobs`, `next_try_at`.
- **`access_tasks`**: the queue. `access_point_id`, `action` (`install` / `delete` / `reinstall` for a window change), `priority`, `not_before`, `state`, `job_id`. One row per wanted lock change; the worker turns it into jobs.
- **`access_events`**: the journal. `seq` (identity), `id` (`evt_…`), `type`, `credential_id`, `cabin_ref`, `data` (jsonb, **never a PIN value**), `occurred_at`. A trigger refuses UPDATE/DELETE. Writers take `pg_advisory_xact_lock` so `seq` is in commit order (the technique AU's journal uses, proven there on real Postgres).
- **`access_cursor`**: the worker's read position in `webhook_events`.

## 4. API (`src/app/api/access/v1/**`, route handlers)

- **Auth.** `proxy.ts` excludes `api/access` (as it does `api/webhooks`). Each handler calls one `accessAuth(request, scope)`:
  - Bearer key → hash lookup → scope check → actor `client:<name>` + `X-Actor`;
  - `401 UNAUTHENTICATED`, `403 SCOPE_MISSING`;
  - `X-Request-Id` echoed;
  - a per-key rate limit (`429 RATE_LIMITED`, in memory, like the other per-process state in ai-context §15).
- **Routes, in the contract's order:**
  - `GET /cabins`, `GET /cabins/{ref}` (§4.1–4.2; connectivity from `newestBridgeSignals`);
  - `PUT /credentials/{id}` (§4.3), `PUT …/access-points/{ap}` (§4.4), `PUT …/window` (§4.5), `POST …/revoke` (§4.6);
  - `GET …/secret` (§4.7: a vault reveal, audited `access.reveal` with the actor, `no-store`, 409 before install, 410 after revoke);
  - `GET /credentials/{id}` (§4.8), `GET /events?after=&limit=` (§5.1).
- **Handlers only validate and write intent** (credential, access points, tasks and events) in one transaction, then answer `202`. They never call igloohome; that is the worker's job.
- **Validation** (contract §3): whole minutes; a past start → the current minute; a window of at least 5 minutes; one non-revoked credential per cabin per overlapping window (`409 CABIN_HAS_ACTIVE_CREDENTIAL`); a disabled cabin → `422 CABIN_DISABLED`.
- **PIN value (D5, iot-pms generates PINs):** `crypto.randomInt`, 6 digits. Easy PINs are refused (the `checkCustomPin` warnings become refusals). The value must not be live on any device of the cabin (vault fingerprints), so adding the bed later cannot collide (§4.3).

## 5. The worker (`bun run worker`, `src/worker/`)

Each tick (about 1 s):

1. **Settle.** Every open Access Platform job gets its result from a type-3 webhook or from `GET /jobs` (`refreshJob`).
   - `0` → the access point is `installed` (or deleted).
   - `3` on a delete → counts as deleted (EXP-20260926-04).
   - `9` (duplicate) → a new value and a new task; allowed only before install (the value isn't final yet, §4.7).
   - `12` (storage full) → `failed LOCK_STORAGE_FULL`.
   - Expired with no result → **check before any retry** (X1).
2. **Pick and send.** Per Bridge, when nothing is in flight: take the highest-priority due task → pass `checkHealthCheck` with a **machine Caller** (operator role, only the PIN and job-status scopes, the synced ceiling, no experiments) → write the job row before the POST (rule 1) → POST.
   - A 406 offline → the Bridge is marked offline (the existing signal), `next_try_at` backs off, and the task stays.
   - Refactor: the core of `pin-jobs.ts send()` becomes `submitPinJob({ deviceId, bridgeId, jobType, jobData, actor, caller })`, keyed by the full device id. The staff UI keeps calling it through `send()`. This also removes one of the three copies of the `provider_jobs` lifecycle.
3. **Offline fallback (§4.9).** A door install still not done 30 min before `valid_from` (or already inside the window) with the cabin offline → the core of `issueAlgoPin` (hourly type, window rounded **inward** to whole hours; a new helper with its own tests) → `method: offline`, and the vault stores the value.
   - A window with no whole hour inside → `failed OFFLINE_WINDOW_TOO_SHORT`.
   - One access point never has both methods.
4. **Window change (§4.5).**
   - A standard PIN = delete + create **the same value** on each access point (HW, EXP-20260929-01: about 12–15 s gap).
   - An offline PIN = a new algoPIN from the old end → `credential.value_changed`.
5. **Revoke.**
   - `now` → job 5 per access point.
   - `at_end` → no job. When `valid_until` passes, emit `credential.revoked how:end_enforced_by_lock` (HW: the lock refuses after the end, even offline).
   - A `now` within 1 minute of the end is treated as `at_end`.
6. **Read new webhooks.** Rule 12 still holds: intake only stores. The worker reads from `access_cursor`:
   - **type 5**: a lock log whose fingerprint matches an access point's PIN on the same device, after issue (rule 10) → `credential.used` (per access point, `verified` = the stored signature result);
   - **types 10/5 and 406 refusals**: a change in `newestBridgeSignals` for a cabin → `cabin.connectivity_changed`.
7. **Journal.** Every state change above appends its event in the same transaction (the contract's §5.2 types).

Retries stop after a bounded number, with backoff (30 s … 5 min). Then `credential.failed` with the contract's reason (`LOCK_UNREACHABLE`, `UNCONFIRMED`, `PROVIDER_ERROR`) and an audit row for staff. Access Platform never touches lock/unlock (rules 2 and 6 unchanged).

## 6. Build steps (each test-first, `bun run check` green, ai-context updated in the same change)

| # | Step | Proof |
|---|---|---|
| 1 | `spaces.ref` + a required time zone for the Access Platform cabins; the update-space action; a Manage UI field | Unit + PGlite tests |
| 2 | `access_clients` + CLI + `accessAuth` + the proxy exclusion + `GET /cabins` | Route tests: 401/403/scopes; the key is never stored in plain text; cabins match the registry |
| 3 | Credentials, access points, tasks, journal + `PUT /credentials`, `GET` status, `GET /events` (no worker yet) | The contract's §4.3/§4.8/§5 examples as tests: idempotency, conflict, overlap refusal, feed order, and a real-Postgres "no gap" test as in AU |
| 4 | The `submitPinJob` refactor (staff UI unchanged) + the machine Caller | Existing tests stay green; new guard tests with the machine caller |
| 5 | Worker: settle + pick/send + install → `credential.installed`; the secret endpoint | Tests with the existing igloohome fixtures + a scripted fake client (**no real calls in tests**, as today) |
| 6 | Bed, window change, revoke now/at_end | Tests per contract §4.4–4.6; one job in flight per Bridge holds |
| 7 | Webhook reader → `credential.used`, `cabin.connectivity_changed` | Tests from the captured webhook fixtures (types 3, 5, 10) |
| 8 | Offline PIN fallback + `value_changed` + inward rounding | Unit tests on the rounding; a scripted "Bridge offline" run |
| 9 | Retry/backoff/`failed` reasons; check-before-retry (X1) | Tests for busy, offline 406, expired without a result, storage full |
| 10 | **Cross-repo contract test:** AU's `tests/contract/access-client.test.ts` run against a local iot-pms whose igloohome side is faked | Same suite, real Access Platform |
| 11 | **Bench run (the user runs every lock action, §7)**, then AU's showcase end to end on Cabin-01 | An experiment record `EXP-2026MMDD-NN-access-v1.md` |

## 7. Bench plan (hardware; the user runs it, per CLAUDE.md)

Target: **Cabin-01 only** (its door lock, the bed keypad + switch, its Bridge). No other devices. For each step: confirm the target, write the expected result first, then record the evidence.

| # | Action (through AU's showcase, or `curl` to `/api/access/v1`) | Expected |
|---|---|---|
| B1 | Issue for a 10-minute window starting in 3 min | Installed in seconds; the PIN is refused before the start and opens from the start (HW, bench test 1) |
| B2 | Add the bed | The keypad opens the switch with the **same** value (HW, user test 2026-09-30) |
| B3 | Extend by 5 min | Delete + create per access point; measure the gap (expected about 12–15 s) |
| B4 | Revoke `now` mid-window | Door and bed refuse within seconds |
| B5 | `at_end` | Refused after the end, even with the Bridge unplugged |
| B6 | Unplug the Bridge, then issue | Retries, then the offline PIN (whole hours) 30 min before the start; it opens without the Bridge |
| B7 | Unplug, then replug the Bridge | `cabin.connectivity_changed` offline → online; note the detection delay (contract §6) |
| B8 | Type the PIN at the door | `credential.used` with `firstUse: true`; measure the delay |

## 8. Risks and open items

| Item | Handling |
|---|---|
| Webhook signatures are still unverified (ai-context §15) | `credential.used.verified = false` until the key arrives; strict mode stays off |
| The Bridge's "2 jobs per minute" (DOC, unverified) | One job per Bridge in the queue; measured in B3 (4 jobs with the bed) |
| Per-process state (caches, rate limit, tokens) | One worker process in v1; a second needs shared state (§15) |
| The igloohome trial ends 2026-10-17 | The user extends it if needed (2026-09-30) |
| A 406 "value already taken" maps to the generic `not_acceptable` | Add a specific mapping in step 5 |
| `storePin` swallows insert errors | For Access Platform an insert failure must fail the task (the §4.7 promise); fix in step 5 |

## 9. Docs to update with the code

`docs/ai-context.md`:
- §3 (new routes, the worker);
- §5 (Access Platform flows);
- §9 (new tables);
- §10 (machine auth);
- §11 (a flag `IOT_PMS_ENABLE_ACCESS_PLATFORM`, off by default);
- §12 (X2, X7);
- §13 (rule 1 as reworded in X1, plus the new Access Platform rules);
- §15.

Also this plan's progress log, and "Order" item (3) in the Access Platform draft §7.

## 10. Progress log

### Step 1: `spaces.ref` (done 2026-09-30)
- **What:** `spaces.ref` (unique, stored upper-case, 2–40 of `A–Z 0–9 -`), a check constraint `ref IS NULL OR time_zone IS NOT NULL`, migration `0006_access_cabin_ref`. `updateSpace(id, { ref, timeZone })` in `device-registry.ts` (audited `space.update`, only changed fields). `updateSpaceAction` (super-admin). An **Access Platform** button on each row of Devices → Manage → Cabins & rooms edits the Access Platform name and time zone.
- **RED:** `bun test tests/unit/device-registry.test.ts` → `Export named 'updateSpace' not found` (commit `5163b0f`).
- **GREEN:** the same file, 9 pass; `bun run check`: typecheck + lint clean, 176 pass (174 before + 2).

| # | Guarantee | Test |
|---|---|---|
| 1 | An Access Platform name without the cabin's own time zone is refused (the property's zone is not enough) | `device-registry.test.ts`: "Access Platform cabin name (ref)…" |
| 2 | Names are trimmed and upper-cased; a bad format is refused | same |
| 3 | One Access Platform name per cabin; a name is reusable once cleared | same |
| 4 | Clearing the time zone of an Access Platform cabin, or an unknown zone, is refused | same |
| 5 | Every change is audited with only what changed | same |
| 6 | The database refuses a `ref` without a time zone even if the app is bypassed | "the database also refuses…" |

- **Browser check (2026-09-30, local dev on :3000, signed in as the super-admin, on Cabin-Testing only; Cabin-01 untouched):**
  - Save `syd01-c99` → banner "Cabin-Testing is Access Platform cabin SYD01-C99", the row shows `Access Platform SYD01-C99`, audit `space.update · Access Platform name SYD01-C99`.
  - Empty time zone → "An Access Platform cabin needs its own time zone"; `Asia/Jakart` → "Unknown time zone".
  - Cabin-01 taking `SYD01-C99` → `Access Platform name "SYD01-C99" is already used`; `SYD 01` → the format message.
  - Cleared again → "Cabin-Testing is no longer an Access Platform cabin", audit `Access Platform name removed`. Refused saves write no audit row.
  - In Postgres: migration 0006 applied, both constraints present, both refs null again; a direct `UPDATE` setting a ref with no zone was refused by `spaces_ref_needs_time_zone`.
  - Found and fixed: the upper-case style also shouted the hint text; now `placeholder:normal-case`.
- **For step 3:** once credentials exist, changing or clearing the `ref` of a cabin with a live credential must be refused, or AU loses track of that cabin.

### Step 2: machine keys, the route frame, `GET /cabins` (done 2026-09-30)
- **What:**
  - Table `access_keys` (migration `0007_access_keys`): one row per key, only its SHA-256, at most 2 active per client.
  - `src/server/access-platform/keys.ts` (`createKey`, `revokeKey`, `listKeys`, `authenticate`) and the CLI `bun run access:key create|list|revoke`, audited `access.key_create` / `access.key_revoke`.
  - `src/server/access-platform/http.ts` `accessHandle`: key + scope, `X-Actor` → `client:<name>/<actor>`, `X-Request-Id` echoed or made, the §7.1 error envelope, `no-store`, a 503 `UNAVAILABLE` that never echoes the cause.
  - `src/server/access-platform/cabins.ts` + routes `GET /api/access/v1/cabins` and `/cabins/{cabinRef}` (any case; 404 `CABIN_NOT_FOUND`). `door` = an enabled door lock; `bed` = an enabled keypad plus an enabled switch; connectivity = the newest signal of the cabin's Bridges (`latestBridgeStatus`, now exported with a `db` parameter), `unknown` with `since: null` when there is none.
  - `proxy.ts` lets `api/access` through; staff pages still need a login.
- **RED:** `bun test tests/unit/access-api.test.ts` → `Cannot find module '@/server/access-platform/cabins'` (commit `29d8f45`).
- **GREEN:** the same file, 11 pass; `bun run check`: typecheck + lint clean, 187 pass (176 + 11).

| # | Guarantee | Test |
|---|---|---|
| 1 | A key is `access_` + 43 characters, shown once, stored only as a hash; a changed, missing or non-Bearer key signs nothing in | `access-api.test.ts` "a key is shown once…" |
| 2 | Unknown scopes, no scopes and bad client names are refused; a third active key is refused; a revoked key stops working | "scopes and client names…" |
| 3 | Creating and revoking are audited, without the key | "creating and revoking…" |
| 4 | 401 `UNAUTHENTICATED` / 403 `SCOPE_MISSING` in the contract envelope with the request id | "missing or wrong keys…" |
| 5 | The handler gets the client and `client:au/<X-Actor>`; responses carry `x-request-id` and `no-store` | "a good request…" |
| 6 | An unexpected error is a retryable 503 without the cause | "an unexpected failure…" |
| 7 | Only cabins with an Access Platform name are listed, with door/bed from enabled registry roles | "lists Access Platform cabins only…", "disabled devices…" |
| 8 | Connectivity follows the newest Bridge signal; none = `unknown` | "connectivity is the newest…" |
| 9 | Lookup by name in any case; unknown = null (404 in the route) | "one cabin by its Access Platform name…" |
| 10 | No device ID ever appears in the answer | "the answer never carries device IDs" |

- **Live check (2026-09-30, local dev on :3000, the real local database):**
  - Two temporary keys made with `bun run access:key` (`verify-tmp`, one with `cabins:read`, one with only `events:read`). The key values stayed in a shell variable and were never printed.
  - Cabin-Testing got the temporary Access Platform name `VERIFY-CT`.
  - No key → 401 with the sent `x-request-id: verify-1` echoed; a wrong key → 401; the `events:read` key → 403 `SCOPE_MISSING`.
  - `GET /cabins` → 200, `cache-control: no-store`, `[{"cabinRef":"VERIFY-CT","timeZone":"Asia/Jakarta","accessPoints":["door"],"connectivity":{"state":"online","since":"2026-09-29T08:18:14.861Z"}}]`: Cabin-Testing has a door lock and a Bridge but no keypad or switch, and its Bridge last uploaded lock logs on 2026-09-29.
  - `GET /cabins/verify-ct` → 200; `/cabins/NOPE-01` → 404 `CABIN_NOT_FOUND`; `/devices` without a session → 307 to `/login`.
  - Cleanup: the Access Platform name removed, both keys revoked (a revoked key → 401). `access_keys` keeps the two revoked rows as history.
- **Left out on purpose:**
  - The per-key rate limit (`429 RATE_LIMITED`): AU is the only client, on the same machine. Add it with a second client or if AU ever floods the API.
  - The HTTPS-only rule (§2): it belongs to the deployment (the tunnel), not the app, while everything runs on localhost.

### Step 3: credentials, the journal, `PUT`/`GET /credentials/{id}`, `GET /events` (done 2026-09-30)
- **What:**
  - Tables `access_credentials`, `access_points`, `access_events` (migration `0008_access_credentials`, with a hand-added trigger that makes `access_events` append-only).
  - `src/server/access-platform/credentials.ts`:
    - `issueCredential` checks the body, the window (§3), the cabin and its access points.
    - Under a per-cabin advisory lock it refuses an overlap, picks the PIN (6 random digits, not easy, not held by any device of the cabin), then writes the credential, one vault row per device (same value) and one access point per lock, all `pending`.
    - A repeat is 200; another body with the same id is 409.
    - `getCredential` returns the §4.8 view.
  - `src/server/access-platform/journal.ts`: `appendAccessEvents` (advisory lock so `seq` = commit order) and `readAccessFeed`.
  - Routes `PUT`/`GET /api/access/v1/credentials/{id}` and `GET /api/access/v1/events`.
  - Shared pieces: `isEasyPin` (`lib/pin-job-rules.ts`), and `vaultRow` / `vaultFingerprint` (`pin-vault.ts`, now also used by `storePin`).
  - `updateSpace` refuses to change the Access Platform name of a cabin with a live credential (the item noted in step 1).
- **Changed from the plan:**
  - **No `access_tasks` table.** An access point's status (`pending`, `updating`, `revoking`) plus `next_try_at` already says what the worker must do, so a task row would only repeat it. Urgent work first = order by status.
  - **The storePin fix (§8)** is done here, not in step 5: Access Platform writes its vault rows itself inside the request's transaction, so a failure fails the request. The staff `storePin` keeps its "never undo a PIN igloohome accepted" behaviour.
- **RED:** `bun test tests/unit/access-credentials.test.ts tests/concurrency` → `Cannot find module '@/server/access-platform/credentials'` / `'@/server/access-platform/journal'` (commit `ce79a26`).
- **GREEN:** the same files: 13 pass; the concurrency test skipped at first (below), then 1 pass once `iot_pms_test` existed. `bun run check`: typecheck + lint clean, 200 pass, 1 skip (201 pass with `TEST_DATABASE_URL` set).

| # | Guarantee | Test |
|---|---|---|
| 1 | A valid issue is 202 `pending` on the door; the PIN is 6 digits, not easy, only in the vault (not in the answer) | `access-credentials.test.ts` "accepted as pending…" |
| 2 | The same request again (same instant, another offset) is 200 and writes nothing; another body with the same id is 409 `CREDENTIAL_CONFLICT` | "the same request again…" |
| 3 | An overlapping window on the same cabin is 409 `CABIN_HAS_ACTIVE_CREDENTIAL`; back-to-back and another cabin are accepted | "one credential per cabin…" |
| 4 | Seconds, end ≤ start, < 5 min from the effective start (a past start = the current minute), or an ended window are 422 `WINDOW_INVALID` | "window rules…" |
| 5 | Malformed ids, bodies, labels, times without an offset and access points are 400; an unknown cabin 404; a missing bed 422 | "malformed requests…" |
| 6 | Door and bed at once carry the same value, one vault row per device | "door and bed at once…" |
| 7 | A value held by a device of the cabin, or an easy value, is never chosen | "a value already held…" |
| 8 | Without the vault key nothing is written (503, retryable) | "without the vault key…" |
| 9 | A cabin with a live credential keeps its Access Platform name; its time zone can still change | "a cabin with a live credential…" |
| 10 | Status read 200; unknown or non-UUID id 404 | "reads the current state…" |
| 11 | The feed is ordered by seq, pages with `after`/`limit`, gives `next`, unique `evt_` ids; bad `after`/`limit` 400 | "ordered by seq…", "after and limit…" |
| 12 | `access_events` refuses UPDATE, DELETE and TRUNCATE | "the journal is append-only" |
| 13 | A reader never sees a later event while an earlier one is uncommitted | `tests/concurrency/access-journal-order.test.ts` on real Postgres (`iot_pms_test`, created by the user 2026-09-30; `TEST_DATABASE_URL` in `.env`): **1 pass**. Mutation check: with the advisory lock removed from `appendAccessEvents` it **fails** (the reader sees `t.second` alone); restored, it passes again |

- **Live check (2026-09-30, local dev on :3000, the real local database; no igloohome call is made in this step):**
  - A temporary key #3 (`verify-tmp`, never printed); Cabin-Testing got the temporary Access Platform name `VERIFY-CT` (Asia/Jakarta).
  - `PUT` → 202 `pending` on the door; repeat → 200; another label → 409 `CREDENTIAL_CONFLICT`; another id in the same window → 409 `CABIN_HAS_ACTIVE_CREDENTIAL`; broken JSON → 400; door + bed → 422 `ACCESS_POINT_MISSING` (Cabin-Testing has no keypad).
  - `GET` status → 200, the same view; an unknown id → 404; `GET /events?after=0` → `{"events":[],"next":0}` (issuing writes no event; the first one is `credential.installed`, step 5); `limit=0` → 400.
  - Renaming the cabin while the credential was live → refused.
  - Cleanup: deleted exactly the rows the check made (1 access point, 1 vault row, 1 credential), cleared the Access Platform name, revoked key #3. Left afterwards: 0 Access Platform credentials, access points and events.

### Step 4: `submitPinJob` and the machine caller (done 2026-09-30)
- **What:**
  - `pin-jobs.ts`: the insert → POST → update core of `send()` is now `submitPinJob({ kind, deviceId, decision, jobData, actor, api, db, now, onRow })`, keyed by the full device ID. The caller has already passed `checkHealthCheck` and chosen the token.
  - `send()` (the staff forms) calls it and keeps the rest: the targets, the guard, step-up for experiments (its audit line runs in `onRow`, between the insert and the POST as before), and the vault write or revoke link after an accepted job.
  - `scopes.ts`: `machineCaller(db)` returns operator role, only `MACHINE_SCOPES` (create PIN, delete PIN, job status) that the ceiling grants, and `experiments: false`.
  - ai-context rule 1 is reworded as decision X1 approved.
- **RED:** `bun test tests/unit/pin-submit.test.ts` → `Export named 'submitPinJob' not found` (commit `f003fd4`).
- **GREEN:** the same file, 5 pass; `bun run check`: typecheck + lint clean, 206 pass (201 + 5), including every earlier test of the staff pipeline.

| # | Guarantee | Test |
|---|---|---|
| 1 | The machine caller is an operator with only the PIN-job and job-status scopes the ceiling grants, and never experiments | `pin-submit.test.ts` "operator, only…" |
| 2 | With it, the guard allows PIN jobs on a lock and a keypad, and refuses the switch (its PINs live on the keypad), unlock and job 15 (super-admin only), and a scope the ceiling lacks | "the guard lets it write PINs…" |
| 3 | The job row exists (`requested`) before the POST; an accepted job becomes `queued` with igloohome's job id; only the fingerprint is stored | "the job row exists before the POST…" |
| 4 | A refusal (406 Bridge offline) is `rejected` with the code and status, and returned to the caller | "a refusal is recorded…" |
| 5 | No answer at all is `unknown`, not `rejected` | "no answer at all…" |

- **Not run on hardware:** the staff PIN forms send real jobs to real locks, so they are not clicked in this step. The refactor keeps their inputs, guard, audit order and results, and the typecheck covers every call site.

### Step 5: the worker's install path and the secret (done 2026-09-30)
- **What:**
  - `src/server/access-platform/worker.ts` `runAccessTick({ db, now, enabled, api })`:
    - **Settle:** a pending access point whose job the lock confirmed (type-3 webhook, `jobStatus` 0) becomes `installed` with its enforced window, the job `completed`, the vault row linked (`pins.create_job_id`, so the staff vault shows it active), and `credential.installed` in the journal, all in one transaction. It is not filtered on the job's state, because the staff pages may already have settled the same job.
    - **Send:** due pending access points (never sent, or refused and past `next_try_at`), oldest first, at most one open job per Bridge (staff jobs included).
      - Each goes through `checkHealthCheck` as `machineCaller`. The door is sent as a lock and the bed as a keypad; the Bridge comes from the registry.
      - `submitPinJob` sends job 4 (duration) with the vault PIN, the label as access name, and the window in the cabin's time zone. A start already past becomes the current minute.
      - A refusal waits 30 s, 60 s … 5 min, then goes again as a **new** job. No answer at all is never re-sent (decision X1; the check comes in step 9).
  - `revealCredential` + `GET /api/access/v1/credentials/{id}/secret` (scope `credentials:reveal`): 404 unknown, 410 revoked, 409 `NOT_INSTALLED` (retryable) until an access point is installed; otherwise one value per installed access point. Audited `access.reveal` with the actor, never the value.
  - `scripts/access-worker.ts` = `bun run worker`: one tick per second, logs only counts and error names, stops cleanly on Ctrl-C.
- **RED:** `bun test tests/unit/access-worker.test.ts` → `Cannot find module '@/server/access-platform/worker'` (commit `136858a`).
- **GREEN:** the same file, 9 pass; `bun run check`: typecheck + lint clean, 215 pass (206 + 9).
- **Found while testing:** Sydney moves to daylight time on 4 October 2026. AU's `validUntil` `2026-10-04T11:15:00+10:00` goes to the lock as `2026-10-04T12:15:00+11:00`, the same instant in the lock's local time. The test first expected `+10:00`; the code was right. A window that crosses the change is worth one bench check (B1 on a Sydney-time cabin).

| # | Guarantee | Test |
|---|---|---|
| 1 | A pending door becomes one job 4 (duration) on the door lock through its Bridge: vault PIN, label, window in the cabin's time zone, actor `access:worker`; nothing more while it is in flight | `access-worker.test.ts` "a pending door becomes…" |
| 2 | A start already past is sent as the current minute | "a start already past…" |
| 3 | One open job per Bridge: the bed waits for the door, and gets the same value | "one job per Bridge…" |
| 4 | PIN jobs off, or no igloohome client: nothing is sent and nothing changes | "with PIN jobs off…" |
| 5 | Result 0 → `installed` with the enforced window, `credential.installed` once, job `completed`, vault linked | "result 0 installs…" |
| 6 | A 406 refusal waits 30 s, then goes again as a new job; the refused row stays `rejected` | "a refusal (406…)…" |
| 7 | No answer at all is never sent again | "no answer at all…" |
| 8 | The secret is 409 until installed, then the value per installed access point; audited with the actor, never the value | "409 until installed…" |
| 9 | The secret for an unknown credential is 404, for a revoked one 410 | "unknown is 404…" |

- **Live check (2026-09-30, the user's running dev server, real local database; the worker was not run, so no job was sent):** temporary keys #4 (`credentials:write,credentials:reveal`) and #5 (`credentials:read`), never printed; Cabin-Testing named `VERIFY-CT` for the check.
  - Secret before install → 409 `NOT_INSTALLED`, `retryable: true`, `cache-control: no-store`.
  - Key #5 → 403 `SCOPE_MISSING`; unknown id → 404.
  - `provider_jobs` rows by `access:worker`: 0.
  - Cleanup: the 3 rows the check made deleted, name cleared, both keys revoked.
- **Not run yet, on purpose:** `bun run worker` against the real database. With `IGLOOHOME_ENABLE_PIN_JOBS=true` it would write real PINs. That run belongs to steps 10–11, with the bench cabin confirmed first (CLAUDE.md §6).

### Step 6: bed, window change, revoke (done 2026-09-30)
- **What:**
  - **The queue is `next_action`** on each access point (migration `0009`): `create` = job 4, `delete` = job 5, null = a job is waiting for the lock's answer, or nothing is left to do. The worker sends every access point with a next action, revoke first, then window changes, then new PINs; one open job per Bridge as before.
  - **Settle:**
    - a write (result 0) installs;
    - a delete (result 0, or 3 = not on the lock) either finishes a revoke or asks for the rewrite of a window change.
  - **`addAccessPoint`** (`PUT …/access-points/{ap}`): the bed gets a vault row on the keypad with the **door's value**, pending with `create`. It is sent after the door, from now (or the stay's start, if later) to the credential's end. Adding one that is already there is 200.
  - **`changeWindow`** (`PUT …/window`):
    - checks the new end (§3 rules, no overlap with another stay in the cabin, under the cabin lock);
    - installed access points become `updating` with `delete`: the worker then deletes and writes the same value again, starting from the current minute;
    - a PIN not sent yet just goes with the new end;
    - a write already in flight with the old end is rewritten once the lock answers, using the window the job carried (`job_from` / `job_until`, migration `0010`);
    - `credential.window_changed` follows once every access point holds the new end (`window_change_open`).
  - **`revokeCredential`** (`POST …/revoke`):
    - `now`: an access point whose next action is `create` (never on the lock) or `failed` is revoked at once, and its vault row released; one on the lock gets `delete`; one with a job in flight is deleted after the lock answers. Once all are revoked: `credential.revoked { reason, how: "removed" }` and the vault rows are released.
    - `at_end`: nothing is sent. At the end the worker marks the access points and the credential revoked, with `how: "end_enforced_by_lock"`. The vault keeps the value held, because the lock still stores the expired PIN.
    - `now` within a minute of the end counts as `at_end`; `now` after `at_end` upgrades it.
    - A revoke-now in progress closes the credential to more changes (409).
  - `lifecycle.ts`: `finishRevokeIfDone`, `windowChangedIfDone`. Routes for §4.4, §4.5 and §4.6.
- **RED:** `bun test tests/unit/access-changes.test.ts` → `Export named 'addAccessPoint' not found` (commit `80a4090`).
- **GREEN:** the same file, 10 pass; `bun run check`: typecheck + lint clean, 225 pass (215 + 10). Step 5's worker tests still pass on the new queue.
- **Mistakes found and fixed on the way:**
  - My first code kept the end a write job carried in memory; it would be lost on a worker restart, so it moved to the database (`job_from` / `job_until`, migration `0010`).
  - Three test expectations of mine were wrong, not the code: a stay starting at 15:00 is sent from 15:00, not from the current minute; a test stay ended before it began; and a second `openTestDb` in the same test wipes the first (one in-process database).
- **Migrations on the real database:** the user's running `next dev` applied `0009` and `0010` as soon as the schema changed (hot reload reopens the database, which migrates). Both only add columns; there were no Access Platform rows. Noted in ai-context §9.

| # | Guarantee | Test |
|---|---|---|
| 1 | The bed gets the door's value, from now or the stay's start until the credential's end, sent after the door; then `credential.installed` for the bed | `access-changes.test.ts` "the bed gets the door's value…" |
| 2 | Adding it again or the door is 200; no bed 422; another name 400; unknown 404; revoked 409 | "again is a no-op…" |
| 3 | An extend deletes then writes the same value with the new end; `window_changed` once; nothing more afterwards | "an installed PIN is deleted…" |
| 4 | A PIN not sent yet goes with the new end | "a door never sent yet…" |
| 5 | A write in flight with the old end is rewritten after the lock answers | "a change while the first write…" |
| 6 | Same end 200; seconds, past, bad or overlapping ends refused; revoked 409; unknown 404 | "the same end is a no-op…" |
| 7 | Revoke now deletes on every lock that holds it (result 3 counts), then `credential.revoked (removed)`; the vault is released; the secret is 410; the cabin is free again | "now: every lock…" |
| 8 | Revoke now on a PIN never sent: revoked at once, nothing sent | "now on a PIN never sent…" |
| 9 | At end: nothing sent; at the end `end_enforced_by_lock`; the value stays held | "at_end: nothing is sent…" |
| 10 | Now after at_end upgrades it; now within a minute of the end is at_end; bad bodies 400; unknown 404 | "now after at_end upgrades it…" |

- **Live check (2026-09-30, the user's running dev server, real database; the worker was not run):** a temporary key #6; Cabin-Testing named `VERIFY-CT`.
  - Bed → 422 `ACCESS_POINT_MISSING` (Cabin-Testing has no keypad); door again → 200.
  - Extend → 202 with the new end, still `pending` (never sent, so no rewrite); an end with seconds → 422.
  - Revoke with a bad reason → 400; `at_end` → 202 with `revokeAt` = the end; unknown → 404.
  - Checked paths that write no event, because the journal can't be cleaned: events written 0, worker jobs 0.
  - Cleanup: the 3 rows deleted, name cleared, key revoked.

### Fix before step 7: a vault revoke the lock refused stayed "revoking" forever (done 2026-09-30)
- **Found by the user:** job 191 (a staff vault revoke: delete PIN on the Cabin-01 door lock, vault row 32, an hourly algoPIN).
  - igloohome's job status said result **2** ("another operation is in progress on the device"); the job expired after 2 minutes; no webhook came (API).
  - The vault still showed "Revoking…" and the Revoke button was gone. Nothing was deleted: the algoPIN kept working until its end (15:00 WIB that day; the user let it expire).
  - It was not the Bridge's 2-jobs-per-minute limit: the Bridge's previous job was 5 minutes earlier. What kept the lock busy is unknown (INF).
- **Causes and fixes:**
  1. `listVault` read only the job-complete webhook. It now uses `revokeState`: the webhook's result, else the polled job status. A refusal, another final result, or the job window ending without 0 or 3 is "revoke failed", with the reason: "the lock was busy, nothing was deleted" for result 2, "never confirmed, the PIN may still be on the lock" for no answer.
  2. The Revoke button was hidden whenever a revoke job existed; it now also shows for "revoke failed".
  3. `revokePinAction` refused any row with a revoke job; it now uses `revokeBlocked` (only a waiting or confirmed revoke blocks).
  4. `markRevoking` linked only rows with no revoke job; it now also links rows whose last revoke failed. A confirmed delete stays linked.
- **RED:** `bun test tests/unit/vault-revoke.test.ts` → `Export named 'revokeBlocked' not found` (commit `6cd0e0e`). **GREEN:** 6 pass; `bun run check` 231 pass, typecheck + lint clean.
- **Checked on the real data (the user's dev server, super-admin):** vault row 32 now reads "Revoke failed — The lock was busy (another operation in progress, result 2), so nothing was deleted. Revoke again.", with the Revoke button back. It was not clicked.
- **For Access Platform:** the same "did the job run?" question for the worker is plan step 9. `revokeState` is the rule it will reuse for deletes.

### Fix before step 7: at most 2 job starts per Bridge per minute (done 2026-09-30)
- **Asked by the user:** igloohome's support pages say the Bridge "currently handles 2 jobs per minute" (DOC, Make section; the API reference has no such limit and no 429 was ever seen, research 13 §3a). An extend with the bed is 4 jobs, and one-job-in-flight alone could start them within about 40 s.
- **What:** `checkHealthCheck` (the shared guard) refuses a third job start on the same Bridge within any rolling 60 s, with `retryAt` = when the older of the last two is a minute old. It counts every sender: the Access Platform worker, staff PIN forms, health checks. Refused jobs never ran, so they don't count. The worker waits until `retryAt` (`next_try_at`); staff buttons re-enable by themselves as for the other guard waits.
- **Effect on an extend with the bed:** the worker's order keeps each lock's delete and rewrite together:
  - minute 1: door delete, door write (the door's gap stays one job, about 12–15 s, HW);
  - minute 2: bed delete, bed write.

  About 1–1.5 minutes in all. Bench B3 measures whether the Bridge needs it.
- **RED:** `bun test tests/unit/safety.test.ts tests/unit/access-changes.test.ts` → the Bridge's third job started at 120 s instead of 160 s (commit `092cc66`).
- **GREEN:** `bun run check` 234 pass, typecheck + lint clean. Two step 6 timelines were updated to the new pacing: a third job in a minute now waits, which is the rule working. The staff Access page still renders on the user's dev server.

### Step 7: the webhook reader (done 2026-09-30)
- **What (`src/server/access-platform/reader.ts`, one more step of each worker tick):**
  - `readWebhooks`: reads `webhook_events` in id order from the `webhooks` cursor (`access_cursors`, migration `0011`), 200 at a time, and only rows received at least 2 s ago, so an insert still committing under a lower id is not skipped. The events it writes and the new cursor commit together, so each webhook is read exactly once. Intake still only stores (rule 12).
  - **`credential.used`:** a type-5 log entry that is a successful PIN entry (types 19–26, the same set as the staff `firstUse`, now exported as `PIN_SUCCESS`), whose fingerprint is an Access Platform access point's PIN on **the same lock**, and that is not older than the credential (60 s clock slack; rule 10). The data is `{ accessPoint, usedAt (the lock's entry time), firstUse, verified }`:
    - `firstUse` is true only on that access point's first reported use (`first_used_at`);
    - an entry at or before `last_used_at` is not reported again;
    - `verified` is the webhook's signature result (false until igloohome gives us the key, contract §8).

    The credential status now shows `lastUsedAt`.
  - **`checkConnectivity` / `cabin.connectivity_changed`:** each Access Platform cabin's newest Bridge signal (the same rule as `GET /cabins`, now also returning which signal) is compared with the last state reported (`access_cabin_links`). An event only on a change, with `{ state, since, signal }` in neutral words: `link_report` (the vendor's connection event), `lock_activity` (a lock-log upload), `command_refused` (a job refused as offline). On first sight only `offline` is reported; a start-up `online` or `unknown` is not news.
- **RED:** `bun test tests/unit/access-reader.test.ts` → the 4 tests that expect events got none (commit `5636d42`). The "doesn't count" test passed before any code existed, so it was mutation-checked afterwards: without the successful-entry filter it fails, and without the "not older than the credential" filter it fails.
- **GREEN:** the same file, 5 pass; `bun run check`: typecheck + lint clean, 239 pass. The user's dev server applied `0011` on reload (12 of 12).

| # | Guarantee | Test |
|---|---|---|
| 1 | A successful entry with the PIN on the same lock → `credential.used` once, `firstUse` only the first time; `verified` from the webhook; `lastUsedAt` in the status | `access-reader.test.ts` "a successful entry…" |
| 2 | Refused entries, other PINs, the PIN on a lock that doesn't hold it for this credential, and entries older than the credential are not reported | "refusals, other PINs…" (mutation-checked) |
| 3 | A keypad entry is a use of the bed | "the bed…" |
| 4 | A change of the Bridge's newest signal is reported with the neutral signal; no change, no event; an unknown first sight is silent | "changes of the Bridge's newest signal…" |
| 5 | An Access Platform cabin first seen offline is reported; a cabin without an Access Platform name never is | "an Access Platform cabin seen offline…" |

- **Checked against the real data (the user's database, inside one transaction that was rolled back, so nothing stayed):** with Cabin-01 named `VERIFY-C1` inside the transaction, the reader worked through all 649 stored webhooks in 4 batches without an error: 0 `credential.used` (no Access Platform credentials exist), 0 connectivity events (Cabin-01's Bridge is online and a first-sight online is silent). After the rollback: 0 events, no cursor, Cabin-01 has no Access Platform name.
- **For the bench:** B7 (unplug/replug the Bridge) and B8 (type the PIN at the door) now have their events; the delays are measured there.

### Step 8: the offline PIN (done 2026-09-30)
- **8a, the fallback (`src/server/access-platform/offline.ts`, a worker step before sending):**
  - **When:** an access point with nothing in flight (`pending`, next action `create`, method `standard`), in a cabin whose last reported link state is `offline` (`access_cabin_links`, refreshed the same tick), from 30 minutes before `validFrom`.
  - **What:** an hourly algoPIN.
    - It starts at the stay's start, or at the current hour if the stay already began (an hourly algoPIN may start up to 1 h ago).
    - It is rounded **inward** to whole local hours (`inwardHours` in `lib/algopin-rules.ts`: start up, end down, half-hour zones use their own hours), at most 672 h.
    - The staff form's `checkAlgoPin` builds the request.
    - It is guarded by `checkAlgoPinIssue` as the machine caller, which now also has `algopin-hourly`, and needs `IGLOOHOME_ENABLE_ALGOPIN`.
  - **Result:** the access point becomes `installed` with `method: offline` and the effective window, and `credential.installed` goes to the journal. The algoPIN gets its own vault row and an `access_codes` row, so the staff Access page shows it with its 24 h activation rule. The standard value, which never reached the lock, is released.
  - **Never both methods:** a write in flight, or an unknown outcome, blocks the fallback.
  - **A dead algoPIN:** if the returned PIN was deleted from that lock before (`deletedBeforeOf`, now with a `db` parameter), the next variance is taken (1–3; K8). If all three are dead, `credential.failed PROVIDER_ERROR`.
  - **No whole hour in the window:** the standard PIN is retried until the window begins, then `credential.failed OFFLINE_WINDOW_TOO_SHORT` (§7.2).
  - **The bed of an offline door** gets its own offline PIN too, even if the cabin is back online: an algoPIN can't be written as a 6-digit custom PIN.
- **8b, the next part:**
  - An offline access point whose coverage ends before the credential's last whole hour (an extend, or a stay over 672 h) gets a new algoPIN that starts where the current one ends. It is issued 30 minutes before that: the current one keeps working until its own end, and one issued more than 256 h ahead could never be deleted (DOC). `credential.value_changed` goes to the journal, then `credential.window_changed` once every access point reaches the new end's hour (`windowChangedIfDone` now compares an offline PIN with the end's whole hour).
  - An extend no longer deletes an offline PIN.
  - Moving an offline PIN's end earlier than it already covers is refused (422 `WINDOW_INVALID`).
  - Revoke now needs no new code: the existing delete (job 5) carries the algoPIN value and waits for the Bridge like any delete.
- **RED:**
  - 8a: `bun test tests/unit/access-offline.test.ts` → `Export named 'inwardHours' not found` (commit `a6b044d`).
  - 8b: 3 fail (commit `80748fe`); the revoke test passed at once, which is the proof that the existing path works.
- **GREEN:** 8a commit `8e48a0b` (248 pass); 8b: 13 pass in the file, `bun run check` 252 pass, typecheck + lint clean.

| # | Guarantee | Test |
|---|---|---|
| 1 | Inward whole hours (contract example 15:20–11:40 → 16:00–11:00); a half-hour zone's own hours; no whole hour = null; 672 h cap | `access-offline.test.ts` "inwardHours" (3 tests) |
| 2 | Offline at T-30 (not at T-31): an hourly algoPIN, `installed` with `method: offline` and the rounded window; the secret gives it; the standard value released; an `access_codes` row; never both methods, never twice | "offline at T-30…" |
| 3 | Not while online; not while a standard write is in flight | "not while the cabin is online…" |
| 4 | No whole hour: pending until the window begins, then `credential.failed OFFLINE_WINDOW_TOO_SHORT` | "no whole hour…" |
| 5 | A dead algoPIN (deleted from that lock before) → the next variance | "an algoPIN once deleted…" |
| 6 | The bed of an offline door: its own offline PIN from the current hour, even online again | "the bed of an offline door…" |
| 7 | algoPINs switched off: nothing issued, the standard PIN keeps being tried | "with algoPINs switched off…" |
| 8 | Extend: the new part from the old end, 30 min before it; `value_changed` then `window_changed`; the secret gives the new value | "an extend: the current PIN keeps working…" |
| 9 | An offline PIN's end can't move earlier (422) | "an offline PIN's end can't be moved earlier…" |
| 10 | Over 672 h: parts, each 30 min before the previous ends; no `window_changed` | "a stay longer than 672 hours…" |
| 11 | Revoke now deletes the algoPIN with job 5 once the Bridge is back | "revoke now deletes the offline PIN…" |

- **Not run live, on purpose:** the fallback asks igloohome for a real algoPIN for a real lock. That is bench B6 (unplug the Bridge, then issue), run by the user.
- **Known limits (INF, for the bench and AU):**
  - An algoPIN valid for more than 24 h must be typed within 24 h of its start (DOC); each new part has the same rule.
  - The secret gives the newest part only; AU's email should say from when it works.
  - A revoke-now in the 30 minutes before a switch deletes the new part only; the old one still ends by itself.

### Step 9: answers, checks, retries and giving up (done 2026-09-30)
- **What (`worker.ts`, migration `0012`: `failures`, `confirming` on `access_points`):**
  - **Every answer has an outcome** (`outcomeOf`). A webhook result is final; a result the staff pages polled (`raw_job_status`) is final once the job window is over.
    - write 0, delete 0 or 3 → done;
    - 2 ("busy") or another result → it did not run: again as a new job after 30 s, 60 s … (counted);
    - 12 → `credential.failed LOCK_STORAGE_FULL`;
    - 9 on a first write → the value is someone else's on that lock: a new value (`newValue`; siblings not sent yet take it too);
    - 9 on a checking re-send → it was ours: installed.
  - **An unknown outcome** (no result by the end of the job window, or no answer to the POST at all) is **checked**: the same action is sent once more, at once, with `confirming` set. A write answers 9 if the value is already there; a delete answers 3 if the PIN is already gone. This replaces step 5's "never re-sent" (that test now checks the job window only). While `confirming`, the offline fallback does not touch that access point.
  - **Giving up:** 6 counted failures → `credential.failed` (`UNCONFIRMED` if the lock never answered, else `PROVIDER_ERROR`), with an audit row `access.failed` for staff (`failAccessPoint` in `lifecycle.ts`, also used by the offline fallback). "Bridge offline" refusals are not counted.
  - **`sweepStuck`:**
    - still not on the lock when the stay starts, with the cabin offline and no offline PIN → `LOCK_UNREACHABLE`;
    - a window change not done when the old end passes, offline → `LOCK_UNREACHABLE`;
    - a revoke not done by the credential's end → revoked `end_enforced_by_lock`. A revoke never "fails"; it keeps trying at most every 5 minutes until then.
- **RED:** `bun test tests/unit/access-retries.test.ts` → 10 fail (commit `da7a466`).
- **GREEN:** the same file, 10 pass; `bun run check` 262 pass, typecheck + lint clean. The user's dev server applied `0012` on reload.
- **Found on the way:** step 8's test "not while a standard write is in flight" failed with the first version. Once the job window passed, the unknown write became a checking re-send, and the offline fallback then issued an algoPIN beside a PIN that may be on the lock. The fix is the `confirming` guard in `offline.ts`; that test now guards it.

| # | Guarantee | Test |
|---|---|---|
| 1 | No answer within the job window: nothing more; after it, the same write once more; 9 = installed, one `credential.installed` | `access-retries.test.ts` "no answer within the job window…" |
| 2 | No answer to the POST at all: the same, after the job window | "no answer to the POST at all…" |
| 3 | A job polled as busy and expired (job 191's shape) did not run: again after 30 s | "a job the staff pages already polled…" |
| 4 | 2 (busy): again as a new job after 30 s; the first job `completed` | "2 (busy)…" |
| 5 | 12: `LOCK_STORAGE_FULL`, an `access.failed` audit row, nothing more sent | "12 (storage full)…" |
| 6 | 9 on a first write: a new value, the old vault row released | "9 on a first write…" |
| 7 | Refused (not offline) 6 times → `PROVIDER_ERROR` | "refused again and again…" |
| 8 | Never an answer, even to the checks → `UNCONFIRMED` after 6 | "never an answer…" |
| 9 | Offline refusals don't count; still not on the lock at the stay's start (algoPINs off) → `LOCK_UNREACHABLE` | "offline refusals don't count…" |
| 10 | A revoke that can't reach the lock never fails: at the end, `end_enforced_by_lock` | "a revoke that can't reach the lock…" |
| 11 | No offline PIN while an unknown write is being checked | `access-offline.test.ts` "not while … a standard write is in flight" |

- **Not run live:** the worker still has not run against the real database; that is the bench (steps 10–11).

### Step 10, part A: the contract harness (done 2026-09-30)
- **Why a harness:** Bobobox AU's contract suite (`bobobox-au/tests/contract/access-client.test.ts`) drives its fake Access Platform through 12 fake-only controls (install, pinOf, endPassed, emit, windowOf, requests, forceNext …), so it can't simply point at iot-pms. The Access Platform routes never call igloohome (only the worker does), and the worker already takes its igloohome client and clock as inputs. Running iot-pms against a fake igloohome over HTTP is blocked anyway: its config requires `https` igloohome URLs.
- **What:**
  - `src/server/access-platform/harness.ts` `createHarness({ openDb })`: serves the **real route files** (`src/app/api/access/v1/**`), logs each request's method, path and `X-Actor`, and runs the **real worker** with a clock it moves and a scripted igloohome (jobs taken; algoPINs deterministic).
  - The controls under `/__harness/`:
    - `reset` (a fresh database, the seeded cabins, a new client key);
    - `install` (tick, the lock answers 0 by webhook type 3, tick);
    - `endPassed`, `emitUse` (a type-5 lock log, then the reader), `pinOf`, `windowOf`, `tick`, `lastRequest`.
  - `http.ts` `setAccessDb`: the one change to production code; the routes use the harness's database.
  - `scripts/access-harness.ts` = `bun run access:harness`:
    - accepts only a database named `*_test` (`ACCESS_HARNESS_DATABASE_URL`, else `TEST_DATABASE_URL`), and wipes and migrates it on each reset;
    - sets `DATABASE_URL` to it too, and a random PIN key;
    - never builds an igloohome client.
- **RED:** `bun test tests/unit/access-harness.test.ts` → `Cannot find module '@/server/access-platform/harness'` (commit `e3a1bcf`).
- **GREEN:** 6 pass; `bun run check` 268 pass, typecheck + lint clean (one lint error fixed on the way: `useAccessDb` looked like a React hook to the linter; renamed `setAccessDb`).
- **Run for real:**
  - With `ACCESS_HARNESS_DATABASE_URL` naming the real `iot_pms` database, it refused: "runs only on a database whose name ends in _test".
  - On `iot_pms_test` (port 3300): reset → a 46-character key; `PUT /credentials` → 202; `/__harness/install` → `installed`; `GET /credentials/{id}` → `installed`; the feed held `credential.installed`; `lastRequest` logged the calls.
- **Part B next:** AU's contract suite runs against the fake (default) or this harness (`ACCESS_CONTRACT_URL`), with relative dates. Agreed by the user 2026-09-30 (C1–C3):
  - the fake follows the real behaviour for `changeWindow` (`pending` for a PIN not sent yet; `window_changed` only once every lock holds the new end) and for revoke `at_end` (status unchanged, `revokeAt` set);
  - AU's missing `credential.value_changed` handling goes to AU's backlog before bench B6.

### Step 10, part B: AU's contract suite against the real Access Platform (done 2026-09-30)
- **bobobox-au** (commits `0617f63` RED, `3188432` GREEN; changed with the user's OK): `tests/contract/access-targets.ts` runs the same contract scenarios against AU's fake (default) or this harness (`ACCESS_CONTRACT_URL=http://127.0.0.1:3300/api/access/v1`), with relative dates. The fake now follows the real Access Platform on window change (C1) and revoke `at_end` (C2).
- **Result against the real Access Platform** (`bun run access:harness` on `iot_pms_test`): **10 pass, 1 skip** (the forced-error test is fake-only); against the fake, 11 pass. The real Access Platform passed every scenario before the fake was changed: the only differences were the fake's.
- **Still open, AU side (C3):** handle `credential.value_changed` (offline PIN next part) before bench B6.
- **Next:** step 11, the bench run on Cabin-01 (§7), run by the user: the worker against the real database and real locks.


### Step 11: the bench run on Cabin-01 (paused 2026-09-30)
- Record: [`EXP-20260930-01`](../research/igloohome/experiments/EXP-20260930-01-access-platform-bench.md).
- **Done:** B1, B2, B3, B8 as expected with the user at the locks (API + HW). B4 and B5 as expected through the API only (the lock's own job results; nobody at the locks to type or to unplug the Bridge).
- **Measured:** the extend gap on the door about 11 s; the 2-per-minute guard spaced the bed's jobs 60.6 s after the door's; lock-log uses reach `credential.used` about 8–50 s after the entry.
- All bench credentials are revoked; the worker is stopped.

### Backlog (2026-09-30)
1. **Bench B7** (Bridge offline → online, the detection delays): needs someone to unplug and replug the Bridge.
2. **Bench B6** (the offline algoPIN from the whole hour, used with the Bridge unplugged): needs the Bridge unplugged, from about hh:25–hh:30, in its own session.
3. ~~**Hold short Bridge blips**~~ done 2026-10-01, below.
4. ~~**Bobobox AU: handle `credential.value_changed`**~~ done 2026-10-01 (AU `first-slice-plan.md`); `credential.value_changed` now carries the new value's `effectiveFrom`/`effectiveUntil` (contract §5, `offline.ts`).
5. **The AU end-to-end showcase on the real Access Platform.**

### Backlog 3: hold short Bridge blips (done 2026-10-01)
- **Why:** in bench B1 a 1.7 s Bridge blip went out as `cabin.connectivity_changed` offline → online; AU would send an ops alert for it.
- **What:** `reader.ts` `checkConnectivity` reports an offline only once it is 60 s old (`OFFLINE_HOLD_MS`, from the signal's time) and never if the link is back first; `since` stays the first sight. Online is reported at once. The worker's offline handling reads `access_cabin_links`, so the offline PIN and `LOCK_UNREACHABLE` also wait the minute (a blip no longer starts an algoPIN). `GET /cabins` is unchanged (the newest signal at once). Contract §6 says so.
- **RED:** `bun test tests/unit/access-reader.test.ts` → the two new tests fail (the blip and the 59 s offline were reported); the two existing tests were moved to tick 60 s after the offline.
- **GREEN:** 7 pass; `bun run check` 270 pass, typecheck + lint clean.
- **Still open:** B7 on hardware measures the real delays with the hold.
