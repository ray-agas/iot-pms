-- L7 of the language plan, the Access Platform's own words:
--  1. audit actions follow one scheme, <noun>.<what happened, past tense> (src/server/audit-actions.ts), and old rows are renamed;
--  2. the device role "bed_lock" was never used (the bed is the keypad + switch access point): it leaves the check;
--  3. access_codes (the staff algoPIN requests) becomes algopin_requests, so the access_ prefix means "the contract's tables".
UPDATE "audit_events" SET "action" = CASE "action"
  WHEN 'device.update' THEN 'device.updated'
  WHEN 'device.add' THEN 'device.added'
  WHEN 'device.remove' THEN 'device.removed'
  WHEN 'device.reveal_id' THEN 'device.id_revealed'
  WHEN 'device.experiment' THEN 'device.experiment_started'
  WHEN 'device.lock' THEN 'device.locked'
  WHEN 'device.remote_lock' THEN 'device.locked'
  WHEN 'device.unlock' THEN 'device.unlocked'
  WHEN 'device.remote_unlock' THEN 'device.unlocked'
  WHEN 'device.pull_logs' THEN 'device.logs_pulled'
  WHEN 'device.remote_lock_refused' THEN 'device.lock_refused'
  WHEN 'device.remote_unlock_refused' THEN 'device.unlock_refused'
  WHEN 'device.pull_logs_refused' THEN 'device.logs_pull_refused'
  WHEN 'cabin.create' THEN 'cabin.created'
  WHEN 'cabin.update' THEN 'cabin.updated'
  WHEN 'cabin.delete' THEN 'cabin.deleted'
  WHEN 'cabin.adopt_bridge' THEN 'cabin.bridge_adopted'
  WHEN 'access.cabin_put' THEN 'cabin.synced'
  WHEN 'access.cabin_reset' THEN 'cabin.reset'
  WHEN 'pin.reveal' THEN 'pin.revealed'
  WHEN 'pin.revoke' THEN 'pin.revoked'
  WHEN 'access.reveal' THEN 'credential.revealed'
  WHEN 'access.failed' THEN 'credential.failed'
  WHEN 'access.key_create' THEN 'api_key.created'
  WHEN 'access.key_revoke' THEN 'api_key.revoked'
  WHEN 'user.create' THEN 'user.created'
  WHEN 'user.update' THEN 'user.updated'
  WHEN 'user.scopes' THEN 'user.scopes_changed'
  WHEN 'user.reset_password' THEN 'user.password_reset'
  WHEN 'user.change_password' THEN 'user.password_changed'
  WHEN 'sign_in' THEN 'user.signed_in'
  WHEN 'sign_in.break_glass' THEN 'user.break_glass_signed_in'
  WHEN 'scopes.sync' THEN 'scopes.synced'
  WHEN 'registry.import' THEN 'registry.imported'
  ELSE "action" END
WHERE "action" IN ('device.update', 'device.add', 'device.remove', 'device.reveal_id', 'device.experiment', 'device.lock', 'device.remote_lock', 'device.unlock', 'device.remote_unlock', 'device.pull_logs', 'device.remote_lock_refused', 'device.remote_unlock_refused', 'device.pull_logs_refused', 'cabin.create', 'cabin.update', 'cabin.delete', 'cabin.adopt_bridge', 'access.cabin_put', 'access.cabin_reset', 'pin.reveal', 'pin.revoke', 'access.reveal', 'access.failed', 'access.key_create', 'access.key_revoke', 'user.create', 'user.update', 'user.scopes', 'user.reset_password', 'user.change_password', 'sign_in', 'sign_in.break_glass', 'scopes.sync', 'registry.import');--> statement-breakpoint
ALTER TABLE "managed_devices" DROP CONSTRAINT "managed_devices_role_check";--> statement-breakpoint
UPDATE "managed_devices" SET "role" = NULL WHERE "role" = 'bed_lock';--> statement-breakpoint
ALTER TABLE "managed_devices" ADD CONSTRAINT "managed_devices_role_check" CHECK ("managed_devices"."role" IN ('door_lock', 'keypad', 'switch', 'bridge'));--> statement-breakpoint
ALTER TABLE "access_codes" RENAME TO "algopin_requests";--> statement-breakpoint
ALTER SEQUENCE "access_codes_id_seq" RENAME TO "algopin_requests_id_seq";--> statement-breakpoint
ALTER TABLE "algopin_requests" RENAME CONSTRAINT "access_codes_pkey" TO "algopin_requests_pkey";--> statement-breakpoint
ALTER TABLE "pins" RENAME COLUMN "access_code_id" TO "algopin_request_id";--> statement-breakpoint
ALTER TABLE "pins" RENAME CONSTRAINT "pins_access_code_id_access_codes_id_fk" TO "pins_algopin_request_id_algopin_requests_id_fk";
