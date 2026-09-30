ALTER TABLE "x3_access_points" ADD COLUMN "next_action" text;--> statement-breakpoint
ALTER TABLE "x3_credentials" ADD COLUMN "window_change_open" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "x3_access_points" ADD CONSTRAINT "x3_access_points_next_action_check" CHECK ("x3_access_points"."next_action" IN ('create', 'delete'));--> statement-breakpoint
UPDATE "x3_access_points" SET "next_action" = 'create' WHERE "status" = 'pending' AND "last_job_id" IS NULL;
