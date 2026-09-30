ALTER TABLE "x3_access_points" ADD COLUMN "failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "x3_access_points" ADD COLUMN "confirming" boolean DEFAULT false NOT NULL;