CREATE TABLE "series_album_identity" (
	"mirror_commit" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"group_id" text,
	"native_album_id" text NOT NULL,
	"match_title" text,
	"match_artist" text,
	CONSTRAINT "series_album_identity_mirror_commit_entity_type_entity_id_pk" PRIMARY KEY("mirror_commit","entity_type","entity_id")
);
--> statement-breakpoint
CREATE TABLE "series_album_occurrence" (
	"series_id" text NOT NULL,
	"relation_id" integer NOT NULL,
	"ordinal" integer NOT NULL,
	"entity_id" text NOT NULL,
	CONSTRAINT "series_album_occurrence_series_id_relation_id_pk" PRIMARY KEY("series_id","relation_id")
);
--> statement-breakpoint
ALTER TABLE "series_collection_scope" ADD COLUMN "occurrence_revision" text;--> statement-breakpoint
ALTER TABLE "series_album_occurrence" ADD CONSTRAINT "series_album_occurrence_series_id_series_collection_scope_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."series_collection_scope"("series_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "series_album_identity_native_idx" ON "series_album_identity" USING btree ("native_album_id");--> statement-breakpoint
CREATE INDEX "series_album_identity_match_title_idx" ON "series_album_identity" USING btree (lower(trim(regexp_replace("match_title", '[[:space:]]+', ' ', 'g')))) WHERE "series_album_identity"."match_title" is not null;--> statement-breakpoint
CREATE INDEX "series_album_occurrence_entity_idx" ON "series_album_occurrence" USING btree ("entity_id","series_id");