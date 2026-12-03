-- One membership table for every MusicBrainz series member type, linked to albums,
-- tracks, artists and member series; a parent view; and what the series pass needs to revert a run.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "musicbrainz_series_pass_change" (
	"run_id" text NOT NULL,
	"kind" text NOT NULL,
	"row_id" text NOT NULL,
	"change" text NOT NULL,
	"before" jsonb,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "musicbrainz_series_pass_change_run_id_kind_row_id_pk" PRIMARY KEY("run_id","kind","row_id"),
	CONSTRAINT "musicbrainz_series_pass_change_kind" CHECK ("musicbrainz_series_pass_change"."kind" in ('series', 'relationship', 'collection-item')),
	CONSTRAINT "musicbrainz_series_pass_change_change" CHECK ("musicbrainz_series_pass_change"."change" in ('inserted', 'updated', 'deleted'))
);
--> statement-breakpoint
CREATE TABLE "typed_series_member_history" (
	"changed_run_id" text NOT NULL,
	"change" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"series_id" text NOT NULL,
	"relation_id" integer NOT NULL,
	"ordinal" integer NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"title" text NOT NULL,
	"artist_credit" text,
	"number" text,
	"link_order" integer NOT NULL,
	"ended" boolean NOT NULL,
	"link_basis" text,
	"export_name" text,
	"run_id" text,
	"link_run_id" text,
	"local_track_id" text,
	"local_artist_id" text,
	"album_id" text,
	"member_series_id" text,
	CONSTRAINT "typed_series_member_history_changed_run_id_series_id_relation_id_pk" PRIMARY KEY("changed_run_id","series_id","relation_id"),
	CONSTRAINT "typed_series_member_history_change" CHECK ("typed_series_member_history"."change" in ('updated', 'deleted'))
);
--> statement-breakpoint
ALTER TABLE "typed_series_member" DROP CONSTRAINT "typed_series_member_series_id_series_collection_scope_series_id_fk";
--> statement-breakpoint
ALTER TABLE "musicbrainz_series" ADD COLUMN "export_name" text;--> statement-breakpoint
ALTER TABLE "playlist" ADD COLUMN "musicbrainz_series_run_id" text;--> statement-breakpoint
ALTER TABLE "playlist_item" ADD COLUMN "musicbrainz_series_run_id" text;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD COLUMN "link_basis" text;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD COLUMN "export_name" text;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD COLUMN "run_id" text;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD COLUMN "link_run_id" text;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD COLUMN "album_id" text;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD COLUMN "member_series_id" text;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD CONSTRAINT "typed_series_member_series_id_musicbrainz_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."musicbrainz_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD CONSTRAINT "typed_series_member_album_id_media_item_id_fk" FOREIGN KEY ("album_id") REFERENCES "public"."media_item"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD CONSTRAINT "typed_series_member_member_series_id_musicbrainz_series_id_fk" FOREIGN KEY ("member_series_id") REFERENCES "public"."musicbrainz_series"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "playlist_item_musicbrainz_series_run_idx" ON "playlist_item" USING btree ("musicbrainz_series_run_id") WHERE "playlist_item"."musicbrainz_series_run_id" is not null;--> statement-breakpoint
CREATE INDEX "typed_series_member_album_idx" ON "typed_series_member" USING btree ("album_id");--> statement-breakpoint
CREATE INDEX "typed_series_member_local_track_idx" ON "typed_series_member" USING btree ("local_track_id");--> statement-breakpoint
CREATE INDEX "typed_series_member_local_artist_idx" ON "typed_series_member" USING btree ("local_artist_id");--> statement-breakpoint
CREATE INDEX "typed_series_member_member_series_idx" ON "typed_series_member" USING btree ("member_series_id");--> statement-breakpoint
CREATE INDEX "typed_series_member_entity_idx" ON "typed_series_member" USING btree ("entity_type","entity_id");--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD CONSTRAINT "typed_series_member_link_basis" CHECK ("typed_series_member"."link_basis" in ('release', 'release-group', 'recording', 'artist', 'series'));--> statement-breakpoint
CREATE VIEW "public"."musicbrainz_series_parent" AS (select r.target as child_id, r.source as parent_id, r.id as relationship_id, r.link_order, r.number
    from musicbrainz_series_relationship r
    where r.type_id = 'a3af4c16-de83-4d63-b9b8-77e074c9babe'
    union all
    select r.source, r.target, r.id, r.link_order, r.number
    from musicbrainz_series_relationship r
    where r.type_id = '8fe04b66-fe39-40ce-a28f-76b816d3f55a');