CREATE TABLE "spotify_playlist_capture" (
	"job_id" text PRIMARY KEY NOT NULL,
	"target" jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_offset" integer DEFAULT 0 NOT NULL,
	"total" integer,
	"pages_read" integer DEFAULT 0 NOT NULL,
	"complete" boolean DEFAULT false NOT NULL,
	"legacy_response_ids" text[]
);
--> statement-breakpoint
CREATE TABLE "spotify_playlist_capture_page" (
	"job_id" text NOT NULL,
	"page" integer NOT NULL,
	"data" jsonb NOT NULL,
	CONSTRAINT "spotify_playlist_capture_page_job_id_page_pk" PRIMARY KEY("job_id","page")
);
--> statement-breakpoint
CREATE TABLE "spotify_playlist_import_track" (
	"job_id" text NOT NULL,
	"spotify_id" text NOT NULL,
	"first_page" integer NOT NULL,
	"first_position" integer NOT NULL,
	"added_at" timestamp,
	"data" jsonb NOT NULL,
	"candidate_id" text,
	"match" text,
	"prior_track" jsonb,
	CONSTRAINT "spotify_playlist_import_track_job_id_spotify_id_pk" PRIMARY KEY("job_id","spotify_id")
);
--> statement-breakpoint
CREATE TABLE "spotify_playlist_import_write" (
	"job_id" text PRIMARY KEY NOT NULL,
	"playlist_id" text NOT NULL,
	"phase" text DEFAULT 'collect' NOT NULL,
	"cursor" integer DEFAULT 0 NOT NULL,
	"invalid" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"track_count" integer DEFAULT 0 NOT NULL,
	"removed" integer DEFAULT 0 NOT NULL,
	"prior_tracks" jsonb,
	"links" jsonb
);
--> statement-breakpoint
CREATE TABLE "spotify_playlist_link_page" (
	"capture_job_id" text NOT NULL,
	"page" integer NOT NULL,
	"names" jsonb NOT NULL,
	CONSTRAINT "spotify_playlist_link_page_capture_job_id_page_pk" PRIMARY KEY("capture_job_id","page")
);
--> statement-breakpoint
ALTER TABLE "spotify_playlist_capture" ADD CONSTRAINT "spotify_playlist_capture_job_id_scrape_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."scrape_job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spotify_playlist_capture_page" ADD CONSTRAINT "spotify_playlist_capture_page_job_id_spotify_playlist_capture_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."spotify_playlist_capture"("job_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spotify_playlist_import_track" ADD CONSTRAINT "spotify_playlist_import_track_job_id_spotify_playlist_import_write_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."spotify_playlist_import_write"("job_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spotify_playlist_import_write" ADD CONSTRAINT "spotify_playlist_import_write_job_id_spotify_playlist_capture_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."spotify_playlist_capture"("job_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spotify_playlist_link_page" ADD CONSTRAINT "spotify_playlist_link_page_capture_job_id_spotify_playlist_capture_job_id_fk" FOREIGN KEY ("capture_job_id") REFERENCES "public"."spotify_playlist_capture"("job_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "spotify_playlist_import_track_position_idx" ON "spotify_playlist_import_track" USING btree ("job_id","first_position");--> statement-breakpoint
CREATE INDEX "spotify_playlist_import_track_page_idx" ON "spotify_playlist_import_track" USING btree ("job_id","first_page");