ALTER TABLE "spaces" ADD COLUMN "ref" text;--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_ref_key" UNIQUE("ref");--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_ref_needs_time_zone" CHECK ("spaces"."ref" IS NULL OR "spaces"."time_zone" IS NOT NULL);