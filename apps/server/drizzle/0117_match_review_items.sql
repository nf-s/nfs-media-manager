SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "match_review_item" (
	"id" text PRIMARY KEY NOT NULL,
	"library" text NOT NULL,
	"provider" text NOT NULL,
	"step" text NOT NULL,
	"source_id" text NOT NULL,
	"source_key" text NOT NULL,
	"identity" jsonb NOT NULL,
	"reason" text NOT NULL,
	"candidates" jsonb NOT NULL,
	"job_id" text,
	"position" integer,
	"previous_id" text,
	"target_id" text,
	"revision" text NOT NULL,
	"observed_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lastfm_track_source" ADD COLUMN "candidate_ids" text[];--> statement-breakpoint
CREATE INDEX "match_review_item_pending_idx" ON "match_review_item" USING btree ("library","observed_at") WHERE "match_review_item"."target_id" is null;--> statement-breakpoint
CREATE INDEX "match_review_item_source_idx" ON "match_review_item" USING btree ("step","source_id");--> statement-breakpoint
CREATE INDEX "match_review_item_target_idx" ON "match_review_item" USING btree ("step","target_id");--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON match_review_item TO media_runtime;
  END IF;
END;
$$;
