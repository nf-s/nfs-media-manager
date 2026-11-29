CREATE TABLE "spotify_saved_album" (
	"user_id" text NOT NULL,
	"spotify_id" text NOT NULL,
	"media_item_id" text NOT NULL,
	"date_added" timestamp with time zone NOT NULL,
	"artists" text[] NOT NULL,
	"payload" jsonb NOT NULL,
	"auto_imported_saved_at" timestamp with time zone,
	CONSTRAINT "spotify_saved_album_user_id_spotify_id_pk" PRIMARY KEY("user_id","spotify_id")
);
--> statement-breakpoint
CREATE TABLE "spotify_saved_album_schedule" (
	"user_id" text PRIMARY KEY NOT NULL,
	"schedule" text NOT NULL,
	"enabled_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "spotify_saved_album" ADD CONSTRAINT "spotify_saved_album_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spotify_saved_album_schedule" ADD CONSTRAINT "spotify_saved_album_schedule_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scrape_job_saved_album_owner_idx" ON "scrape_job" USING btree ("requested_by_user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "scrape_job"."options"->>'task' = 'spotify-saved-album-scan';