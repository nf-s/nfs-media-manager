CREATE TABLE "musicbrainz_local_identity" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"job_id" text,
	"item_kind" text NOT NULL,
	"media_item_id" text,
	"artist_id" text,
	"export_name" text NOT NULL,
	"basis" text NOT NULL,
	"match_method" text NOT NULL,
	"match_input" jsonb,
	"entity_type" text NOT NULL,
	"entity_mbid" text NOT NULL,
	"service" text NOT NULL,
	"kind" text NOT NULL,
	"value" text NOT NULL,
	"source_type" text NOT NULL,
	"source_mbid" text NOT NULL,
	"link_type" text,
	"ended" boolean NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "musicbrainz_local_identity_one_item" CHECK (num_nonnulls("musicbrainz_local_identity"."media_item_id", "musicbrainz_local_identity"."artist_id") = 1),
	CONSTRAINT "musicbrainz_local_identity_item_kind" CHECK ("musicbrainz_local_identity"."item_kind" in ('album', 'artist', 'track'))
);
--> statement-breakpoint
ALTER TABLE "musicbrainz_local_identity" ADD CONSTRAINT "musicbrainz_local_identity_job_id_scrape_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."scrape_job"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "musicbrainz_local_identity" ADD CONSTRAINT "musicbrainz_local_identity_media_item_id_media_item_id_fk" FOREIGN KEY ("media_item_id") REFERENCES "public"."media_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "musicbrainz_local_identity" ADD CONSTRAINT "musicbrainz_local_identity_artist_id_artist_id_fk" FOREIGN KEY ("artist_id") REFERENCES "public"."artist"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "musicbrainz_local_identity_media_uidx" ON "musicbrainz_local_identity" USING btree ("media_item_id","service","kind","value","source_mbid") WHERE "musicbrainz_local_identity"."media_item_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "musicbrainz_local_identity_artist_uidx" ON "musicbrainz_local_identity" USING btree ("artist_id","service","kind","value","source_mbid") WHERE "musicbrainz_local_identity"."artist_id" is not null;--> statement-breakpoint
CREATE INDEX "musicbrainz_local_identity_run_idx" ON "musicbrainz_local_identity" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "musicbrainz_local_identity_value_idx" ON "musicbrainz_local_identity" USING btree ("service","kind","value");