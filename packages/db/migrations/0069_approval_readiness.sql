ALTER TABLE "reels" ADD COLUMN "render_inputs_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "reels" ADD COLUMN "render_started_revision" integer;--> statement-breakpoint
ALTER TABLE "reels" ADD COLUMN "rendered_revision" integer;--> statement-breakpoint
-- Existing reels predate revision tracking. Treat every chain already started (including one mid-render or
-- awaiting a retry at deploy) and every finished render as current, so nothing waiting for approval is
-- stranded. Any edit made from now on bumps the revision and invalidates them.
UPDATE "reels" SET "render_started_revision" = 0;--> statement-breakpoint
UPDATE "reels" SET "rendered_revision" = 0 WHERE "render_url" IS NOT NULL;
