// Every audit action the Access Platform writes (docs/ai-context.md, glossary §4): <noun>.<what happened, past tense>.
// This list is the type of audit()'s action argument, so a name outside it does not compile.
// Contract events (credential.installed…) are a different thing: the PMS reads them, see docs/contracts/access-platform-v1.md §5.

export const AUDIT_ACTIONS = [
  // people and sign-in
  "user.signed_in",
  "user.break_glass_signed_in",
  "user.created",
  "user.updated",
  "user.scopes_changed",
  "user.password_reset",
  "user.password_changed",
  "scopes.synced",
  // devices and cabins
  "registry.imported",
  "device.added",
  "device.updated",
  "device.removed",
  "device.id_revealed",
  "device.locked",
  "device.unlocked",
  "device.logs_pulled",
  "device.experiment_started",
  "device.lock_refused",
  "device.unlock_refused",
  "device.logs_pull_refused",
  "device.experiment_refused",
  "cabin.created",
  "cabin.updated",
  "cabin.deleted",
  "cabin.bridge_adopted",
  "cabin.synced",
  "cabin.removed",
  "cabin.reset",
  // PINs and the machine API
  "pin.revealed",
  "pin.revoked",
  "pin.revoke_refused",
  "credential.revealed",
  "credential.failed",
  "credential.window_change_requested", // FR-1402: who asked, through the contract's X-Actor
  "credential.revoke_requested",
  "api_key.created",
  "api_key.revoked",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** What is written when a confirmed action (reason + password) is refused. */
export const REFUSED_AS = {
  "device.locked": "device.lock_refused",
  "device.unlocked": "device.unlock_refused",
  "device.logs_pulled": "device.logs_pull_refused",
  "device.experiment_started": "device.experiment_refused",
  "pin.revoked": "pin.revoke_refused",
} as const satisfies Partial<Record<AuditAction, AuditAction>>;

/** The actions that need a reason and the person's password first. */
export type ConfirmedAction = keyof typeof REFUSED_AS;
