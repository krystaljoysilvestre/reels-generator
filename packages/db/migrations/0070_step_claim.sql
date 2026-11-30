ALTER TABLE "pipeline_steps" ADD COLUMN "heartbeat_at" timestamp;--> statement-breakpoint
ALTER TABLE "pipeline_steps" ADD COLUMN "abandoned_in_a_row" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pipeline_steps" ADD COLUMN "abandoned_runs" integer DEFAULT 0 NOT NULL;