ALTER TABLE "spaces" ADD COLUMN "site_name" text;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "active" boolean DEFAULT true NOT NULL;