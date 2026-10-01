-- L3 of the language plan: the cabin is a "cabin" (table cabins, not spaces), its name in both systems is the "cabin code",
-- and it is "on sale" or off sale. Rooms were never used: the kind column and its check go. Nothing else changes; rows keep
-- their values. Constraint, index and sequence names follow the new table and column names.
ALTER TABLE "spaces" RENAME TO "cabins";--> statement-breakpoint
ALTER SEQUENCE "spaces_id_seq" RENAME TO "cabins_id_seq";--> statement-breakpoint
ALTER TABLE "cabins" DROP CONSTRAINT "spaces_kind_check";--> statement-breakpoint
ALTER TABLE "cabins" DROP COLUMN "kind";--> statement-breakpoint
ALTER TABLE "cabins" RENAME COLUMN "ref" TO "cabin_code";--> statement-breakpoint
ALTER TABLE "cabins" RENAME COLUMN "active" TO "on_sale";--> statement-breakpoint
ALTER TABLE "cabins" RENAME CONSTRAINT "spaces_ref_key" TO "cabins_cabin_code_key";--> statement-breakpoint
ALTER TABLE "cabins" RENAME CONSTRAINT "spaces_ref_needs_time_zone" TO "cabins_cabin_code_needs_time_zone";--> statement-breakpoint
ALTER INDEX "spaces_name" RENAME TO "cabins_name";--> statement-breakpoint
ALTER TABLE "managed_devices" RENAME COLUMN "space_id" TO "cabin_id";--> statement-breakpoint
ALTER TABLE "managed_devices" RENAME CONSTRAINT "managed_devices_space_id_spaces_id_fk" TO "managed_devices_cabin_id_cabins_id_fk";--> statement-breakpoint
ALTER TABLE "access_credentials" RENAME COLUMN "space_id" TO "cabin_id";--> statement-breakpoint
ALTER TABLE "access_credentials" RENAME CONSTRAINT "access_credentials_space_id_spaces_id_fk" TO "access_credentials_cabin_id_cabins_id_fk";--> statement-breakpoint
ALTER INDEX "access_credentials_space" RENAME TO "access_credentials_cabin";--> statement-breakpoint
ALTER TABLE "access_cabin_links" RENAME COLUMN "space_id" TO "cabin_id";--> statement-breakpoint
ALTER TABLE "access_cabin_links" RENAME CONSTRAINT "access_cabin_links_space_id_spaces_id_fk" TO "access_cabin_links_cabin_id_cabins_id_fk";--> statement-breakpoint
ALTER TABLE "access_events" RENAME COLUMN "cabin_ref" TO "cabin_code";
