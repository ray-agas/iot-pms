# Access Platform contract v1: Bobobox AU ↔ iot-pms

> **Status:** v1 agreed with the user (2026-09-30), implemented in iot-pms (plan `docs/plans/access-platform-implementation-plan.md`). **Renamed 2026-10-01:** formerly "Access Platform" (`access-v1.md`, `/api/access/v1`); the API is now `/api/access/v1`.
> **Parties:** Bobobox AU (the client; its Access module, C1) and iot-pms (the provider, the "Access Platform").
> **Sources:** AU PRD v2; AU first-slice decisions of 2026-09-29; iot-pms `docs/ai-context.md`; `docs/plans/bobobox-au-access-platform-draft.md` §7–§8; experiments EXP-20260926-04, EXP-20260928-01, EXP-20260929-01; user bench tests of 2026-09-30.
> **Evidence labels:** DOC = igloohome documentation · API = a real API response · HW = hardware test · INF = inference, not yet tested.

## 0. Words used in this contract

| Word | Meaning |
|---|---|
| **Access Platform** | The lock platform AU calls for PINs (formerly "Access Platform", AU's code for its third outside system). iot-pms implements it. |
| **C1** | AU's Access module, the only AU code that calls the Access Platform. |
| **Cabin** | A Bobobox cabin. AU and iot-pms name it with the same `cabinRef` (for example `SYD01-C07`). |
| **Access point** | A lockable thing in a cabin that accepts a PIN: `door`, or `bed` (the extra-bed lock). AU never sees device IDs, models or Bridges. |
| **Credential** | One stay's access: normally **one PIN value**, valid in one time window, on one or more access points of one cabin. |
| **Standard PIN** | A 6-digit PIN that the Access Platform generates and writes to the lock through the cabin's link. The normal case. |
| **Offline PIN** | A backup PIN the vendor computes without reaching the lock, used only when the cabin is offline (§4.9). It is longer, works in whole hours only, and its value can't be chosen. |
| **Holder** | AU's reference for who the credential is for (a reservation ID). It is opaque to iot-pms. |
| **Journal** | iot-pms's append-only event table. AU reads it as a feed. |
| **FR-xxx** | A numbered requirement in the AU PRD. |
| **D1–D5** | The decisions in the Access Platform draft §7 (D1 door PIN type, D2 how the PIN reaches AU, D3 sign-in, D4 event delivery, D5 who generates the PIN). |

**Vendor neutrality.** Nothing in this contract names igloohome. There are no job types, Bridge IDs, algoPINs or vendor error codes, and AU never branches on vendor behaviour. "Offline PIN" and "cabin connectivity" (§6) are the neutral names for the algoPIN and "the Bridge is offline". Another lock vendor can be added behind the same contract; a vendor with no offline PIN simply never uses `method: offline`.

## 1. Principles

1. **AU owns stays; Access Platform owns locks.** Access Platform has no reservations, check-in logic or emails. AU asks for PINs on cabins, with windows.
2. **Every command is idempotent.** AU names each credential with its own ID. Repeating a request with the same body changes nothing, so AU's outbox worker can retry safely.
3. **Accepted is not done.** Mutations answer `202 Accepted`; the lock outcome arrives later as an event. The lock work runs through the cabin's Bridge in the background, and a Bridge answer means "sent", not "done" (API, EXP-20260927-02).
4. **AU decides the window; Access Platform adds nothing.** `validUntil` is the moment the PIN stops working.
   - AU adds a **check-out grace**: the PIN keeps working a little after check-out time. It is a per-property AU setting, **default 15 minutes** and configurable (user decision, 2026-09-30).
   - Example: check-out 11:00 → `validUntil` 11:15.
   - Access Platform has no grace of its own. The grace is not FR-605's 15-minute undo window for a guest who checks out early; that one is separate AU policy.
5. **PIN values never appear in events, logs or errors.** AU reads a PIN value only through the audited secret endpoint (§4.7).
6. **Same PIN on every access point** (AU decision, 2026-09-29): the bed lock gets the door's value when the extra bed is bought. The only exception is an offline PIN (§4.9).

## 2. Sign-in (machine to machine, D3)

- **Transport:** HTTPS only, except on `localhost` in development.
- **Header:** `Authorization: Bearer <client key>`. The key is issued by an iot-pms super-admin, shown once, and stored hashed by iot-pms (never in plain text).
- **Scopes** on each key:

| Scope | Allows |
|---|---|
| `cabins:read` | §4.1, §4.2 |
| `cabins:write` | §4.1a |
| `credentials:write` | §4.3–§4.6 |
| `credentials:read` | §4.8 |
| `credentials:reveal` | §4.7 (PIN value) |
| `events:read` | §5 |

- **Rotation:** a client can have two active keys, so AU can switch to a new key before the old one is revoked.
- **Attribution (FR-1402, "every PIN action records its actor"):** every mutation and every reveal may carry `X-Actor`. Examples: `scheduler`, `guest:<accountId>`, `cs:<agentId>`, `showcase`. iot-pms stores it in its audit trail next to the client name. Without it, the actor is recorded as `client:<name>`.
- **Tracing:** AU sends `X-Request-Id`, and iot-pms echoes it in the response and its logs.
- **What AU never gets:** igloohome credentials, iot-pms staff logins, or any iot-pms screen. Staff sign-in to the iot-pms dashboard (Auth.js) is unrelated to this key.

## 3. Common rules

- **Base path:** `/api/access/v1`. JSON bodies. Times in RFC 3339 with an offset (`2026-10-02T15:00:00+10:00`).
- **Windows are whole minutes.** A time with seconds is rejected (`WINDOW_INVALID`). A standard PIN takes minutes (API, HW); an offline PIN takes whole hours only (§4.9).
- **A start in the past** means "from now": the effective start becomes the current minute. Proven for the current minute (HW, E-X2b); a start 1 minute in the past is still open (E-X2b).
- **Minimum window: 5 minutes** from the effective start. This is enough for the showcase's short stays and leaves room for the Bridge work (about 6 s per step, results within 4–38 s; API).
- **IDs:** `credentialId` is a UUID generated by AU. `cabinRef` is agreed between AU and iot-pms operations.

## 4. Calls

### 4.1 `GET /cabins`
Lists the cabins this client may use.
```json
{ "cabins": [
  { "cabinRef": "SYD01-C07", "timeZone": "Australia/Sydney",
    "accessPoints": ["door", "bed"],
    "connectivity": { "state": "online", "since": "2026-09-30T08:12:00+10:00" } } ] }
```
`connectivity.state` is `online`, `offline` or `unknown` (§6).

### 4.1a `PUT /cabins/{cabinRef}`: AU's cabins (added 2026-10-01, catalog plan step 6)
Bobobox AU owns sites, room types and cabins. It puts each cabin here when it is saved, and this is the only way a cabin comes to exist in iot-pms. Staff there only attach the Bridge and the locks to it.
```json
{ "name": "Cabin 01", "siteName": "Bobobox Sydney", "timeZone": "Australia/Sydney", "active": true }
```
- `cabinRef`: 2–40 capital letters, digits or hyphens. It is the cabin's name in both systems and never changes.
- `200` returns the cabin as stored. Repeating the same body is safe. A changed name, site or time zone is updated in place.
- `active: false` keeps the cabin and its devices, but hides it from §4.1/§4.2. A new credential on it is `404 CABIN_NOT_FOUND`.
- `400 VALIDATION` for a bad code, an empty name or site, or an unknown time zone. Needs `cabins:write`.
- It appears in §4.1 at once; its `accessPoints` stay empty until staff attach a door lock (and keypad + switch for the bed).

### 4.2 `GET /cabins/{cabinRef}`
The same fields for one cabin. `404 CABIN_NOT_FOUND` if it doesn't exist.

### 4.3 `PUT /credentials/{credentialId}`: issue a stay's PIN
Used at online check-in (FR-302 step 3). Creates the credential on the door.
```json
{ "cabinRef": "SYD01-C07",
  "holderRef": "res_01J…",
  "label": "K7M3PQ",
  "validFrom": "2026-10-02T15:00:00+10:00",
  "validUntil": "2026-10-04T11:00:00+10:00",
  "accessPoints": ["door"] }
```
- **`label`** is written to the lock's access name. Use the booking code, **never a guest name** (it leaves our systems).
- **`202`** returns the credential (§4.8) with `status: "pending"`. `credential.installed` or `credential.failed` follows (§5).
- **Same ID, same body:** `200` with the current state; nothing is repeated.
- **Same ID, different body:** `409 CREDENTIAL_CONFLICT`.
- **iot-pms generates the value** (D5): 6 random digits, not easy to guess, and not already taken on any access point of that cabin. It checks the bed lock too, so adding the bed later can't collide.
- **Cabin offline:** Access Platform keeps retrying the standard PIN. If the cabin is still offline 30 minutes before `validFrom` (or already inside the window), it issues an offline PIN instead (§4.9).

### 4.4 `PUT /credentials/{credentialId}/access-points/{accessPoint}`: add the bed lock
Used when the extra bed is bought (FR-702). No body. The **same value** goes onto the `bed` access point, valid **from now until the credential's `validUntil`**.
- **Same value on two devices works:** the vendor checks duplicates per lock, and the door lock and the bed keypad are different devices (HW, user test 2026-09-30; API, EXP-20260926-04 R2).
- `202` → `credential.installed { accessPoint: "bed" }`.
- Repeating it is a no-op (`200`).
- **Exception:** if the door holds an offline PIN, or the cabin is offline at purchase, the bed gets its own value (§4.9). AU must read the bed's value with §4.7.
- `422 ACCESS_POINT_MISSING` if the cabin has no bed lock; `409 CREDENTIAL_REVOKED` if the credential is revoked.

### 4.5 `PUT /credentials/{credentialId}/window`: change the window (extend)
Used for extend stay (FR-604).
```json
{ "validUntil": "2026-10-05T11:00:00+10:00" }
```
- **Applies to every access point** the credential is on. For a standard PIN, the value does not change.
- `202` → `credential.window_changed` once every access point has the new window. Repeating the same window is a no-op.
- **Honest side effect:** on the current vendor, each access point loses its PIN for **about 12–15 s** while the change is applied (HW, EXP-20260929-01).
- **Offline PIN:** its window can't change. Access Platform issues a new offline PIN that starts when the old one ends, so the two never overlap. The **value changes**, and Access Platform emits `credential.value_changed` (§4.9).
- `409 CREDENTIAL_REVOKED`; `422 WINDOW_INVALID` if `validUntil` is in the past.

### 4.6 `POST /credentials/{credentialId}/revoke`: revoke
Removes the credential from every access point.
```json
{ "reason": "checkout", "when": "at_end" }
```
- **`reason`:** `checkout`, `cancel`, `lost_pin` or `other`.
- **`when: "now"`** stops the PIN as soon as possible. Used for early check-out, cancel and a lost PIN. Access Platform sends a lock command to each access point.
- **`when: "at_end"`** lets the PIN stop at its own `validUntil`, with no lock command. Used for the normal scheduled check-out (FR-801). The lock refuses the PIN after its end on its own, even with the Bridge offline (HW, E-X6), so no lock work is needed. It also keeps any grace AU added (principle 4). The credential moves to `revoked` when `validUntil` passes.
- **`202`** → `credential.revoked`. Revoking an already revoked credential is `200` (no-op). A `now` after an `at_end` upgrades it.
- **Guarantee:** after `credential.revoked`, the PIN opens nothing. The event's `how` says which way it went.

### 4.7 `GET /credentials/{credentialId}/secret`: read the PIN value
Requires `credentials:reveal`. Every call is audited with `X-Actor`.
```json
{ "credentialId": "…",
  "values": [ { "accessPoint": "door", "pin": "••••••", "method": "standard" },
              { "accessPoint": "bed",  "pin": "••••••", "method": "standard" } ] }
```
- Normally all access points carry the same `pin`.
- `409 NOT_INSTALLED` until `credential.installed` has happened for at least one access point. `410 CREDENTIAL_REVOKED` after revoke. Sent with `Cache-Control: no-store`.

**When AU reads it (change from D2).**
1. AU asks for the PIN; Access Platform answers "accepted" at once.
2. 5–40 s later the lock confirms, and Access Platform emits `credential.installed`.
3. **Only then** AU calls this endpoint once, stores the value encrypted, and emails it.

The value is **final** once it is on the lock. Before that, Access Platform may still change it: if the vendor says the value is already taken on that lock (API, 406), or if the cabin is offline and an offline PIN is used. If AU emailed the value from the first answer, the guest could get a PIN that never works.

AU reads it again only when Access Platform emits `credential.value_changed`, and for a lost email.

### 4.8 `GET /credentials/{credentialId}`: status (no PIN)
```json
{ "credentialId": "…", "cabinRef": "SYD01-C07", "holderRef": "res_01J…",
  "validFrom": "…", "validUntil": "…",
  "status": "installed",
  "accessPoints": [
    { "accessPoint": "door", "status": "installed", "method": "standard",
      "effectiveFrom": "…", "effectiveUntil": "…", "since": "…" },
    { "accessPoint": "bed",  "status": "pending", "method": "standard", "since": "…" } ],
  "revokeAt": null,
  "lastUsedAt": null }
```
- **`effectiveFrom` / `effectiveUntil`** is the window the lock actually enforces. It is the same as the requested window for a standard PIN, and whole hours for an offline PIN (§4.9).

**Status values** (per access point; the credential's status is the least advanced one):

| Status | Meaning |
|---|---|
| `pending` | Accepted; lock work queued or in progress |
| `installed` | Confirmed on the lock. It works once `effectiveFrom` has passed |
| `updating` | A window change is in progress (§4.5) |
| `revoking` | Revoke in progress |
| `revoked` | Removed, or its end is enforced by the lock (§4.6) |
| `failed` | Could not be installed; see the event's `reason` |
| `unknown` | The lock never confirmed the outcome; Access Platform is re-checking and has raised an alert internally |

**"Active" is not a status here.** Whether a PIN is live is AU's rule (FR-502: installed, and `effectiveFrom` passed). AU computes it and emits its own `PinActivated`.

### 4.9 Offline PIN (backup when the cabin is offline)
- **When:** Access Platform uses it only when a standard PIN can't reach the lock in time (§4.3), or when the bed is bought while the cabin is offline. Never in advance, and never alongside a standard PIN on the same access point, so FR-504's "one valid door PIN" still holds.
- **Limits AU and the guest will see** (DOC, HW; shown on purpose in the showcase):

| Limit | Effect |
|---|---|
| **Different value** | Computed by the vendor, longer than 6 digits. It can't be the door's value, so the door and bed values differ. |
| **Whole hours** | The start rounds **up** and the end rounds **down** to the hour, so the PIN is never valid outside the window AU asked for. Example: 15:20–11:40 becomes 16:00–11:00. A window that contains no whole hour fails with `OFFLINE_WINDOW_TOO_SHORT`. |
| **Must be used within 24 h** | If a PIN valid for more than 24 h is not typed within 24 h of its start, it stops working (DOC). |
| **Max 672 h (28 days)** | A longer stay is covered in parts (DOC). |
| **Window can't change** | Extend issues a new PIN starting at the old end (§4.5): new value, `credential.value_changed`. |
| **Early revoke needs the link** | `when: "now"` waits until the cabin is back online. The lock still enforces the end on its own. |

- **Reporting:** `credential.installed` carries `method: "offline"` and the effective window.

## 5. Events (journal feed, D4)

### 5.1 Reading
`GET /events?after=<seq>&limit=<1–500, default 100>` (scope `events:read`)
```json
{ "events": [
  { "seq": 1042, "id": "evt_01J…", "type": "credential.installed",
    "occurredAt": "…", "credentialId": "…", "cabinRef": "SYD01-C07",
    "data": { "accessPoint": "door", "method": "standard" } } ],
  "next": 1042 }
```
- **Polling:** AU polls every 2–5 s and stores `next` as its read position.
- **Ordered by `seq`.** The feed never skips an event. Access Platform only returns events whose transaction has committed and that no earlier-numbered transaction can still overtake.
- **Written in the same transaction as the change** (journal = outbox that is never deleted), and kept.
- **At-least-once:** AU dedupes by `id`, in the same transaction as its own change (AU Sprint 6).
- **Only this client's events:** Access Platform filters by the key's cabins.
- **Upgrade path:** a broker (for example NATS) can later carry the same event JSON. Only the delivery part changes; the shape and `id` stay.

### 5.2 Types (v1)

| Type | When | `data` |
|---|---|---|
| `credential.installed` | An access point confirmed the PIN | `accessPoint`, `method`: `standard` / `offline`, `effectiveFrom`, `effectiveUntil` |
| `credential.value_changed` | An access point now has a different PIN value (offline PIN, or an offline-PIN extend) | `accessPoint`, `method`, `effectiveFrom`, `effectiveUntil`: when the **new** value works; the old one keeps working until then (never the value) |
| `credential.failed` | An access point could not get the PIN, after Access Platform's own retries | `accessPoint`, `reason` (§7.2) |
| `credential.window_changed` | Every access point has the new window | `validFrom`, `validUntil` |
| `credential.revoked` | The PIN opens nothing any more | `reason`, `how`: `removed` / `end_enforced_by_lock` |
| `credential.used` | The PIN opened an access point | `accessPoint`, `usedAt`, `firstUse` (true on the first use on that access point), `verified` (§8) |
| `cabin.connectivity_changed` | Access Platform lost or regained its link to the cabin's locks | `state`: `online` / `offline` / `unknown`, `since`, `signal` (§6) |

- **Consumers:** AU uses `credential.used` with `firstUse` for "first entry" on My Bookings (the PRD's own use, FR-404, is out of the slice), and `cabin.connectivity_changed` for an ops alert. On `credential.value_changed`, AU reads §4.7 again and emails the new PIN.
- **Versioning:** new types and new `data` fields may be added; AU must ignore what it doesn't know. Removing or renaming anything needs `/v2`.

## 6. Cabin connectivity (the neutral name for "Bridge offline")

Access Platform believes a cabin is `offline` when its link to the cabin's locks is down. On the current vendor, it takes the newest of three signals: the vendor's connection event, lock-log uploads (possible only when online), and a lock command refused as "offline" (API).

**Limit:** the vendor does not always announce a drop (API, 2026-09-29). An offline cabin can therefore be noticed **late**, sometimes only when the next lock command fails. `since` is when Access Platform noticed, not the moment it happened.

**Short drops are not reported:** Access Platform sends `cabin.connectivity_changed` `offline` only once the cabin has been offline for 1 minute, and sends nothing if the link is back sooner (a 1.7 s drop was seen on the bench, EXP-20260930-01). `since` is still when the drop was first noticed. `online` is reported at once. `GET /cabins` shows the newest signal without waiting. A regular health probe is Access Platform's own design, not part of this contract.

## 7. Errors

### 7.1 Synchronous (HTTP)
```json
{ "error": { "code": "WINDOW_INVALID", "message": "validUntil must be after validFrom", "retryable": false, "requestId": "…" } }
```

| HTTP | `code` | Meaning | Retry |
|---|---|---|---|
| 400 | `VALIDATION` | The body or parameters are malformed | no |
| 401 | `UNAUTHENTICATED` | Missing, wrong or revoked key | no |
| 403 | `SCOPE_MISSING` | The key lacks the scope | no |
| 404 | `CABIN_NOT_FOUND`, `CREDENTIAL_NOT_FOUND` | Unknown ID | no |
| 409 | `CREDENTIAL_CONFLICT` | Same ID, different issue body | no |
| 409 | `CREDENTIAL_REVOKED` | Change asked on a revoked credential | no |
| 409 | `NOT_INSTALLED` | Secret asked before install | yes, after `credential.installed` |
| 409 | `CABIN_HAS_ACTIVE_CREDENTIAL` | This cabin already has a non-revoked credential overlapping the window (protects FR-504: one door PIN per stay) | no |
| 410 | `CREDENTIAL_REVOKED` | Secret asked after revoke | no |
| 422 | `WINDOW_INVALID` | Seconds, end ≤ start, shorter than 5 min, or end in the past | no |
| 422 | `ACCESS_POINT_MISSING` | The cabin has no such access point | no |
| 422 | `CABIN_DISABLED` | The cabin is taken out of service in the Access Platform | no |
| 429 | `RATE_LIMITED` | Too many requests; see `Retry-After` | yes |
| 503 | `UNAVAILABLE` | Access Platform cannot accept work right now | yes, with backoff |

### 7.2 Asynchronous (`credential.failed` `reason`)

| `reason` | Meaning | What the Access Platform already did |
|---|---|---|
| `LOCK_UNREACHABLE` | Offline, and no offline PIN was possible | Retried the standard PIN; tried an offline PIN |
| `OFFLINE_WINDOW_TOO_SHORT` | Offline, and the window holds no whole hour (§4.9) | Retried the standard PIN until the window began |
| `LOCK_STORAGE_FULL` | The lock has no room for another PIN | Nothing; needs a person |
| `UNCONFIRMED` | The lock never confirmed; the outcome is unknown | Re-checked, then gave up and raised an internal alert |
| `PROVIDER_ERROR` | Any other vendor failure | Retried a bounded number of times |

AU's reaction to `credential.failed` is the "PIN fails at the door" ladder (FR-505), which is out of the first slice. In the slice, AU sends an ops alert email.

## 8. Known limits and open items

| Item | Status |
|---|---|
| **Same value on the door lock and bed keypad** | Works (HW, user test 2026-09-30): the duplicate check is per device. |
| **`credential.used` delay** (keypad entry → event) | The bed keypad reports about as fast as the door lock (HW, user observation 2026-09-30). No figure measured yet. |
| **`verified` flag on `credential.used`** | `false` until iot-pms receives the vendor's webhook signing key (today: none). |
| **Offline PIN limits** | §4.9 (DOC, HW). |
| **Extend gap** | About 12–15 s per access point for a standard PIN (HW). |
| **Vendor trial** | Ends 2026-10-17. |
| **Reserved for later (FR-505)** | `POST /credentials/{id}/repush` (send the same value again) and `POST /credentials/{id}/reissue` (revoke + new value). Not in v1. |

## 9. Example: one stay (showcase or real)

1. **Check-in** → `PUT /credentials/c1` (door, window 15:00 → 11:15: check-out 11:00 + the 15-minute grace) → `202 pending` → event `credential.installed door standard` → `GET /credentials/c1/secret` → AU emails the PIN.
2. **15:00** → AU marks `PinActivated` itself. No call.
3. **The guest types the PIN** → event `credential.used door firstUse:true`.
4. **Extra bed** → `PUT /credentials/c1/access-points/bed` → event `credential.installed bed standard`. It is the same value, and AU's order email repeats it.
5. **Extend** → `PUT /credentials/c1/window` → event `credential.window_changed`.
6. **Scheduled check-out** → `POST /credentials/c1/revoke {checkout, at_end}` → at `validUntil`, event `credential.revoked how:end_enforced_by_lock`.
7. **Showcase, the offline case** → unplug the Bridge before check-in → event `cabin.connectivity_changed offline` → the issue ends with `credential.installed door offline` (whole-hour window, longer value) → AU emails that value.
