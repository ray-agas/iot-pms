import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { DeviceRole } from "../../lib/device-roles";

// Drizzle schema (plan F1b). Matches the database created by the pre-Drizzle migrations 0001/0002 exactly, including
// index and constraint names, so the baseline migration produces no drift. Change the schema here, then
// `bun run db:generate` writes the SQL migration into db/migrations.

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/** Webhook events received from igloohome, sanitized (PINs → fingerprints). Full device ids: the database is local. */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    receivedAt: ts("received_at").notNull(),
    dedupeKey: text("dedupe_key").notNull().unique("webhook_events_dedupe_key_key"), // event.id, or sha256 of the raw body
    eventId: text("event_id"),
    eventType: integer("event_type"), // 3 job complete, 5 activity log, 10 bridge connection
    eventDate: text("event_date"), // vendor timestamp, as sent
    productId: text("product_id"),
    productType: integer("product_type"),
    bridgeId: text("bridge_id"), // proxyId / accessoryId
    verification: text("verification").notNull(), // valid | invalid | no_key | no_signature | error
    body: jsonb("body").$type<Record<string, unknown>>().notNull(),
  },
  (t) => [index("webhook_events_product").on(t.productId, t.eventType, t.receivedAt)],
);

/** Request inspector + Try-it evidence. Excerpts are redacted and device IDs masked before insert. */
export const apiCalls = pgTable("api_calls", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  at: ts("at").notNull(),
  source: text("source").notNull(), // app | try-it
  operation: text("operation").notNull(), // catalog id
  method: text("method").notNull(),
  pathTemplate: text("path_template").notNull(),
  deviceRef: text("device_ref"), // redacted display id
  status: integer("status"),
  latencyMs: integer("latency_ms").notNull(),
  outcome: text("outcome").notNull(), // ok | ProviderError code
  requestExcerpt: text("request_excerpt"),
  responseExcerpt: text("response_excerpt"),
});

/** Bridge jobs. Written BEFORE the POST so a crash mid-request shows "unknown", never nothing. */
export const providerJobs = pgTable(
  "provider_jobs",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    createdAt: ts("created_at").notNull(),
    actor: text("actor").notNull(),
    kind: text("kind").notNull(), // lock_battery | lock_status | bridge_diagnostics | pin_create | pin_delete
    jobType: integer("job_type").notNull(), // 9 | 10 | 4 | 5
    deviceId: text("device_id").notNull(),
    bridgeId: text("bridge_id").notNull(),
    state: text("state").notNull(), // requested | queued | unknown | completed | expired | rejected
    providerJobId: text("provider_job_id"),
    httpStatus: integer("http_status"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    retryAfterS: integer("retry_after_s"),
    expiresAt: ts("expires_at"),
    completed: integer("completed"), // 0/1 from GET /jobs
    rawJobStatus: integer("raw_job_status"), // jobResponse.jobStatus (D23: job state)
    rawJob: text("raw_job"), // last GET /jobs body, redacted, device ids masked
    polledAt: ts("polled_at"),
    polls: integer("polls").notNull().default(0),
    pinFingerprint: text("pin_fingerprint"), // PIN jobs; the PIN itself is never stored here
    experimental: boolean("experimental").notNull().default(false), // G1: undocumented device/job combination
  },
  (t) => [index("provider_jobs_bridge").on(t.bridgeId, t.kind, t.createdAt)],
);

/** algoPINs issued by the Access Platform. Fingerprint only (the vault, plan F4, adds encrypted storage). */
export const algopinRequests = pgTable("algopin_requests", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  createdAt: ts("created_at").notNull(),
  actor: text("actor").notNull(),
  deviceId: text("device_id").notNull(),
  pinType: text("pin_type").notNull(), // onetime | hourly | daily | permanent
  accessName: text("access_name").notNull(),
  variance: integer("variance").notNull(),
  startAt: text("start_at").notNull(), // as sent: YYYY-MM-DDTHH:00:00+hh:mm
  endAt: text("end_at"),
  startMs: bigint("start_ms", { mode: "number" }).notNull(),
  endMs: bigint("end_ms", { mode: "number" }),
  activateByMs: bigint("activate_by_ms", { mode: "number" }), // 24 h activation rule, when it applies
  state: text("state").notNull(), // requested | issued | rejected | unknown
  pinId: text("pin_id"),
  pinFingerprint: text("pin_fingerprint"),
  httpStatus: integer("http_status"),
  errorCode: text("error_code"),
  errorMessage: text("error_message"),
});

/**
 * Accounts (plan F2): Better Auth's "user" model since consistency plan C5. The password is not here: it is a
 * `credential` row in `accounts`, so session data can never carry a hash. The .env fallback account is copied in as
 * the first super-admin.
 */
export const users = pgTable(
  "users",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    username: text("username").notNull(),
    displayName: text("display_name").notNull(),
    email: text("email").notNull(), // every account has one (C5); Google matches on it
    emailVerified: boolean("email_verified").notNull().default(false), // Better Auth's field: Google says so
    image: text("image"), // Better Auth's field (Google picture); not shown yet
    role: text("role").notNull().$type<"viewer" | "operator" | "super_admin">(),
    status: text("status").notNull().default("active").$type<"active" | "disabled">(),
    mustChangePassword: boolean("must_change_password").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    createdBy: text("created_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    lastLoginAt: ts("last_login_at"),
  },
  (t) => [
    uniqueIndex("users_username").on(sql`lower(${t.username})`),
    uniqueIndex("users_email").on(sql`lower(${t.email})`),
    check("users_role_check", sql`${t.role} IN ('viewer', 'operator', 'super_admin')`),
    check("users_status_check", sql`${t.status} IN ('active', 'disabled')`),
  ],
);

/** Better Auth sessions (C5): one row per signed-in browser, 8 hours; the cookie carries `token`. */
export const sessions = pgTable(
  "sessions",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    token: text("token").notNull(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("sessions_token").on(t.token), index("sessions_user").on(t.userId)],
);

/** Better Auth accounts (C5): one row per way of signing in. `credential` = our username + password (bcrypt); `google`. */
export const accounts = pgTable(
  "accounts",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    accountId: text("account_id").notNull(),
    password: text("password"),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: ts("access_token_expires_at"),
    refreshTokenExpiresAt: ts("refresh_token_expires_at"),
    scope: text("scope"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("accounts_provider_account").on(t.providerId, t.accountId), index("accounts_user").on(t.userId)],
);

/** Better Auth verifications (C5): short-lived values such as the Google sign-in state. */
export const verifications = pgTable("verifications", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: ts("expires_at").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Who did what. Never holds a PIN or a password; `detail` is short, redacted text. */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    at: ts("at").notNull().defaultNow(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    target: text("target"),
    detail: text("detail"),
  },
  (t) => [index("audit_events_at").on(t.at.desc().nullsFirst())], // = Postgres default for DESC, as in the live DB
);

/** Cabins (plan F7, Q10): the places devices are attached to; an igloohome property (vendor property) can be linked for reference. */
export const cabins = pgTable(
  "cabins",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    name: text("name").notNull(),
    vendorPropertyId: text("vendor_property_id"), // the igloohome property this cabin links to, optional
    timeZone: text("time_zone"), // IANA; falls back to the vendor property's
    cabinCode: text("cabin_code").unique("cabins_cabin_code_key"), // the cabin's name in both systems, agreed with Bobobox PMS (docs/contracts/access-platform-v1.md); null = not served to the PMS
    notes: text("notes"),
    siteName: text("site_name"), // the Bobobox PMS site this cabin belongs to (catalog plan step 6)
    onSale: boolean("on_sale").notNull().default(true), // false: the PMS took the cabin off sale; hidden from the PMS, no new PINs
    createdAt: ts("created_at").notNull().defaultNow(),
    createdBy: text("created_by").notNull(),
  },
  (t) => [
    uniqueIndex("cabins_name").on(sql`lower(${t.name})`),
    check("cabins_cabin_code_needs_time_zone", sql`${t.cabinCode} IS NULL OR ${t.timeZone} IS NOT NULL`), // Access Platform windows use the cabin's own zone
  ],
);

/** Devices the Access Platform manages (plan F7). Enabled rows ARE the allowlist the safety guards read (replaces IGLOOHOME_ALLOWED_DEVICE_IDS). */
export const managedDevices = pgTable(
  "managed_devices",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    deviceId: text("device_id").notNull().unique("managed_devices_device_id_key"), // full igloohome id: the database is local
    name: text("name"), // igloohome name when adopted
    kind: text("kind"), // DeviceKind when adopted; null for rows imported from the env list
    model: text("model"),
    cabinId: integer("cabin_id").references(() => cabins.id, { onDelete: "restrict" }),
    role: text("role").$type<DeviceRole>(),
    status: text("status").notNull().default("enabled").$type<"enabled" | "disabled">(),
    addedAt: ts("added_at").notNull().defaultNow(),
    addedBy: text("added_by").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("managed_devices_status_check", sql`${t.status} IN ('enabled', 'disabled')`),
    check("managed_devices_role_check", sql`${t.role} IN ('door_lock', 'keypad', 'switch', 'bridge')`),
    // One Bridge per cabin (user, 2026-10-13): a Bridge reaches one cabin. Bridges without a cabin: any number.
    uniqueIndex("managed_devices_one_bridge_per_cabin")
      .on(t.cabinId)
      .where(sql`${t.kind} = 'bridge' AND ${t.cabinId} IS NOT NULL`),
  ],
);

/**
 * Last-known device state from GET /devices/{id} (plan F7b). The compact views read this instead of calling
 * igloohome for every device; only watched cabins fetch live detail (which also refreshes this row).
 */
export const deviceState = pgTable("device_state", {
  deviceId: text("device_id").primaryKey(),
  battery: integer("battery"),
  lockState: text("lock_state"), // locked | unlocked | unknown
  lastSyncAt: text("last_sync_at"), // vendor lastSync, as sent
  fetchedAt: ts("fetched_at").notNull(),
});

/**
 * The scope ceiling (plan F3): what igloohome grants our client, read from server-health with a token requested
 * without `scope`. One row per sync; the latest wins. Before the first sync, IGLOOHOME_SCOPES stands in.
 */
export const scopeSyncs = pgTable("scope_syncs", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  syncedAt: ts("synced_at").notNull().defaultNow(),
  syncedBy: text("synced_by").notNull(),
  scopes: text("scopes").array().notNull(),
});

/** Scopes a super-admin gave to an operator or viewer (plan F3). Read scopes are implicit and never stored. */
export const userScopes = pgTable(
  "user_scopes",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    grantedBy: text("granted_by").notNull(),
    grantedAt: ts("granted_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.scope], name: "user_scopes_pkey" })],
);

/**
 * PIN vault (plan F4): every PIN the Access Platform creates, encrypted (src/server/crypto/pin-cipher.ts). Only a super-admin can
 * reveal one; reveals and revokes are audited. Status is derived from the linked access code or jobs.
 */
export const pins = pgTable(
  "pins",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    createdAt: ts("created_at").notNull().defaultNow(),
    createdBy: text("created_by").notNull(),
    deviceId: text("device_id").notNull(),
    kind: text("kind").notNull().$type<"algopin" | "custom">(),
    pinType: text("pin_type").notNull(), // algoPIN: onetime | hourly | daily | permanent; custom: 1 one-time | 2 permanent | 4 duration
    accessName: text("access_name"),
    startAt: text("start_at"), // as sent to igloohome
    endAt: text("end_at"),
    ciphertext: text("ciphertext").notNull(),
    keyVersion: integer("key_version").notNull(),
    fingerprint: text("fingerprint").notNull(), // same HMAC as webhook_events, links activity logs
    algopinRequestId: integer("algopin_request_id").references(() => algopinRequests.id),
    createJobId: integer("create_job_id").references(() => providerJobs.id),
    revokeJobId: integer("revoke_job_id").references(() => providerJobs.id),
    revokedBy: text("revoked_by"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    index("pins_device_fingerprint").on(t.deviceId, t.fingerprint),
    check("pins_kind_check", sql`${t.kind} IN ('algopin', 'custom')`),
  ],
);

/**
 * Access Platform machine keys (docs/contracts/access-platform-v1.md §2): how Bobobox PMS signs in to /api/access/v1. One row per key; a client may
 * have two active keys, so it can switch before the old one is revoked. Only the SHA-256 of the key is stored.
 */
export const accessKeys = pgTable(
  "access_keys",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    client: text("client").notNull(), // e.g. "pms"; the actor is recorded as client:<client>
    keyHash: text("key_hash").notNull().unique("access_keys_key_hash_key"),
    scopes: text("scopes").array().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    createdBy: text("created_by").notNull(),
    revokedAt: ts("revoked_at"),
    revokedBy: text("revoked_by"),
  },
  (t) => [index("access_keys_client").on(t.client)],
);

export type AccessPointName = "door" | "bed";
export type AccessStatus = "pending" | "installed" | "updating" | "revoking" | "revoked" | "failed" | "unknown";

/**
 * Access Platform credentials (docs/contracts/access-platform-v1.md §4.3, §4.8): one stay's PIN, in one window, on one cabin. The id is the UUID
 * Bobobox PMS chose, so every call is idempotent on it. `revoked_at` is set once the PIN opens nothing any more.
 */
export const accessCredentials = pgTable(
  "access_credentials",
  {
    id: uuid("id").primaryKey(),
    cabinId: integer("cabin_id")
      .notNull()
      .references(() => cabins.id, { onDelete: "restrict" }),
    client: text("client").notNull(),
    holderRef: text("holder_ref").notNull(), // PMS's reservation reference, opaque here
    label: text("label").notNull(), // written to the lock's access name: a booking code, never a guest name
    validFrom: ts("valid_from").notNull(),
    validUntil: ts("valid_until").notNull(),
    requestHash: text("request_hash").notNull(), // same id + same body = a repeat; another body = a conflict
    createdAt: ts("created_at").notNull(),
    createdBy: text("created_by").notNull(), // client:<name>[/<X-Actor>]
    revokeReason: text("revoke_reason"),
    revokeWhen: text("revoke_when"), // now | at_end
    revokedAt: ts("revoked_at"),
    windowChangeOpen: boolean("window_change_open").notNull().default(false), // credential.window_changed still owed
  },
  (t) => [index("access_credentials_cabin").on(t.cabinId, t.validFrom)],
);

/**
 * Where a credential lives: one row per access point (door = the cabin's door lock, bed = its keypad). The PIN is in the
 * vault (`pins`, encrypted and bound to this device). The row's status and next_try_at are also the worker's queue.
 */
export const accessPoints = pgTable(
  "access_points",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    credentialId: uuid("credential_id")
      .notNull()
      .references(() => accessCredentials.id, { onDelete: "restrict" }),
    accessPoint: text("access_point").notNull().$type<AccessPointName>(),
    deviceId: text("device_id").notNull(), // full igloohome id: the database is local
    method: text("method").notNull().default("standard").$type<"standard" | "offline">(),
    pinId: integer("pin_id")
      .notNull()
      .references(() => pins.id),
    status: text("status").notNull().$type<AccessStatus>(),
    // The worker's next lock job for this access point; null while a job waits for the lock's answer, or when done.
    nextAction: text("next_action").$type<"create" | "delete">(),
    since: ts("since").notNull(),
    effectiveFrom: ts("effective_from"), // the window the lock enforces, once installed
    effectiveUntil: ts("effective_until"),
    firstUsedAt: ts("first_used_at"), // credential.used: the first successful entry on this lock (firstUse)
    lastUsedAt: ts("last_used_at"), // the newest one reported; a log at or before it is not reported again
    jobFrom: ts("job_from"), // the window the last write job carried (the credential may change while it is in flight)
    jobUntil: ts("job_until"),
    attempts: integer("attempts").notNull().default(0),
    failures: integer("failures").notNull().default(0), // counted failures of the current action; 6 = give up (step 9)
    confirming: boolean("confirming").notNull().default(false), // the job in flight re-checks an unknown outcome: 9 / 3 = done
    // Step 11: the standard PIN gave up for this reason (a FailReason) and the access point is handed to the offline PIN, which fails it
    // with this reason only if it is impossible too. Null while the standard PIN is still tried.
    fallbackReason: text("fallback_reason"),
    nextTryAt: ts("next_try_at"),
    lastJobId: integer("last_job_id").references(() => providerJobs.id),
  },
  (t) => [
    uniqueIndex("access_points_credential").on(t.credentialId, t.accessPoint),
    index("access_points_due").on(t.status, t.nextTryAt),
    check("access_points_name_check", sql`${t.accessPoint} IN ('door', 'bed')`),
    check("access_points_method_check", sql`${t.method} IN ('standard', 'offline')`),
    check("access_points_next_action_check", sql`${t.nextAction} IN ('create', 'delete')`),
    check(
      "access_points_status_check",
      sql`${t.status} IN ('pending', 'installed', 'updating', 'revoking', 'revoked', 'failed', 'unknown')`,
    ),
  ],
);

/**
 * The Access Platform journal (docs/contracts/access-platform-v1.md §5): events for Bobobox PMS, written in the same transaction as the change
 * and never changed or deleted (a trigger refuses it). Never holds a PIN value. PMS reads it with GET /events?after=.
 */
export const accessEvents = pgTable(
  "access_events",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    id: text("id").notNull().unique("access_events_id_key"), // evt_<uuid>; PMS dedupes by it
    type: text("type").notNull(),
    credentialId: uuid("credential_id"),
    cabinCode: text("cabin_code"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    occurredAt: ts("occurred_at").notNull(),
  },
  // The journal only grows: the PINs page counts a credential's door uses by (credential_id, type).
  (t) => [index("access_events_credential_type_idx").on(t.credentialId, t.type)],
);

/** Read positions of the Access Platform worker, e.g. "webhooks" = the last webhook_events id it has read (plan step 7). */
export const accessCursors = pgTable("access_cursors", {
  name: text("name").primaryKey(),
  position: bigint("position", { mode: "number" }).notNull(),
});

/** The link state last reported to Bobobox PMS per Access Platform cabin (cabin.connectivity_changed, contract §6). */
export const accessCabinLinks = pgTable("access_cabin_links", {
  cabinId: integer("cabin_id")
    .primaryKey()
    .references(() => cabins.id, { onDelete: "cascade" }),
  state: text("state").notNull().$type<"online" | "offline" | "unknown">(),
  since: ts("since"),
  signal: text("signal"),
  updatedAt: ts("updated_at").notNull(),
});
