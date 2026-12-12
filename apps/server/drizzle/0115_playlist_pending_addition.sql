SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "playlist_pending_addition" (
	"id" text PRIMARY KEY NOT NULL,
	"playlist_id" text NOT NULL,
	"sequence" bigint GENERATED ALWAYS AS IDENTITY (sequence name "playlist_pending_addition_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"album_position" integer DEFAULT 0 NOT NULL,
	"track_selection" jsonb,
	"media_item_id" text,
	"spotify_track_id" text,
	"album_media_item_id" text,
	"spotify_album_id" text,
	"batch_id" text NOT NULL,
	"duplicates" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"membership_created" boolean DEFAULT false NOT NULL,
	"added_by_user_id" text,
	"added_at" timestamp DEFAULT now() NOT NULL,
	"attempt_job_id" text,
	"attempted_at" timestamp,
	"held_before" integer,
	"sent_job_id" text,
	"sent_at" timestamp,
	"error" text,
	CONSTRAINT "playlist_pending_addition_state_check" CHECK ("playlist_pending_addition"."state" in ('pending', 'sent', 'skipped', 'not-sent')),
	CONSTRAINT "playlist_pending_addition_duplicates_check" CHECK ("playlist_pending_addition"."duplicates" in ('skip', 'again')),
	CONSTRAINT "playlist_pending_addition_spotify_check" CHECK ("playlist_pending_addition"."spotify_track_id" is not null or "playlist_pending_addition"."spotify_album_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "playlist" ADD COLUMN "duplicate_policy" text DEFAULT 'skip' NOT NULL;--> statement-breakpoint
ALTER TABLE "playlist_pending_addition" ADD CONSTRAINT "playlist_pending_addition_playlist_id_playlist_id_fk" FOREIGN KEY ("playlist_id") REFERENCES "public"."playlist"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_pending_addition" ADD CONSTRAINT "playlist_pending_addition_media_item_id_media_item_id_fk" FOREIGN KEY ("media_item_id") REFERENCES "public"."media_item"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_pending_addition" ADD CONSTRAINT "playlist_pending_addition_album_media_item_id_media_item_id_fk" FOREIGN KEY ("album_media_item_id") REFERENCES "public"."media_item"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_pending_addition" ADD CONSTRAINT "playlist_pending_addition_added_by_user_id_user_id_fk" FOREIGN KEY ("added_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_pending_addition" ADD CONSTRAINT "playlist_pending_addition_attempt_job_id_scrape_job_id_fk" FOREIGN KEY ("attempt_job_id") REFERENCES "public"."scrape_job"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_pending_addition" ADD CONSTRAINT "playlist_pending_addition_sent_job_id_scrape_job_id_fk" FOREIGN KEY ("sent_job_id") REFERENCES "public"."scrape_job"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "playlist_pending_addition_playlist_state_idx" ON "playlist_pending_addition" USING btree ("playlist_id","state","sequence","album_position");--> statement-breakpoint
CREATE INDEX "playlist_pending_addition_batch_idx" ON "playlist_pending_addition" USING btree ("batch_id","playlist_id");--> statement-breakpoint
CREATE INDEX "playlist_pending_addition_media_item_idx" ON "playlist_pending_addition" USING btree ("media_item_id","playlist_id") WHERE "playlist_pending_addition"."media_item_id" is not null;--> statement-breakpoint
CREATE INDEX "playlist_pending_addition_album_idx" ON "playlist_pending_addition" USING btree ("album_media_item_id") WHERE "playlist_pending_addition"."album_media_item_id" is not null;--> statement-breakpoint
CREATE INDEX "playlist_pending_addition_spotify_track_idx" ON "playlist_pending_addition" USING btree ("playlist_id","spotify_track_id") WHERE "playlist_pending_addition"."spotify_track_id" is not null;--> statement-breakpoint
CREATE INDEX "playlist_pending_addition_attempt_job_idx" ON "playlist_pending_addition" USING btree ("attempt_job_id") WHERE "playlist_pending_addition"."attempt_job_id" is not null;--> statement-breakpoint
CREATE INDEX "playlist_pending_addition_sent_job_idx" ON "playlist_pending_addition" USING btree ("sent_job_id") WHERE "playlist_pending_addition"."sent_job_id" is not null;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON playlist_pending_addition TO media_runtime;
    GRANT USAGE ON SEQUENCE playlist_pending_addition_sequence_seq TO media_runtime;
  END IF;
END;
$$;
