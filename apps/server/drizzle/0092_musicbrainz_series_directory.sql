CREATE TABLE "musicbrainz_series" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"type_id" text NOT NULL,
	"entity_type" text NOT NULL,
	"ordering" text NOT NULL,
	"disambiguation" text NOT NULL,
	"aliases" text[] NOT NULL,
	"revision" text NOT NULL,
	"snapshot_date" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "musicbrainz_series_relationship" (
	"id" integer PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"target" text NOT NULL,
	"type" text NOT NULL,
	"type_id" text NOT NULL,
	"forward" text NOT NULL,
	"reverse" text NOT NULL,
	"ended" boolean NOT NULL,
	"link_order" integer NOT NULL,
	"number" text
);
--> statement-breakpoint
ALTER TABLE "musicbrainz_series_relationship" ADD CONSTRAINT "musicbrainz_series_relationship_source_musicbrainz_series_id_fk" FOREIGN KEY ("source") REFERENCES "public"."musicbrainz_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "musicbrainz_series_relationship" ADD CONSTRAINT "musicbrainz_series_relationship_target_musicbrainz_series_id_fk" FOREIGN KEY ("target") REFERENCES "public"."musicbrainz_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "musicbrainz_series_type_name_idx" ON "musicbrainz_series" USING btree ("type","name","id");--> statement-breakpoint
CREATE INDEX "musicbrainz_series_name_idx" ON "musicbrainz_series" USING btree ("name","id");--> statement-breakpoint
CREATE INDEX "musicbrainz_series_relationship_source_idx" ON "musicbrainz_series_relationship" USING btree ("source");--> statement-breakpoint
CREATE INDEX "musicbrainz_series_relationship_target_idx" ON "musicbrainz_series_relationship" USING btree ("target");