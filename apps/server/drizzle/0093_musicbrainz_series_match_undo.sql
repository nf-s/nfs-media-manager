CREATE TABLE "musicbrainz_series_match_veto" (
	"series_id" text NOT NULL,
	"relation_id" integer NOT NULL,
	"group_id" text NOT NULL,
	"album_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "musicbrainz_series_match_veto_series_id_relation_id_group_id_album_id_pk" PRIMARY KEY("series_id","relation_id","group_id","album_id")
);
--> statement-breakpoint
CREATE INDEX "musicbrainz_core_match_dismissed_evidence_idx" ON "musicbrainz_core_match" USING gin ("evidence" jsonb_path_ops) WHERE "musicbrainz_core_match"."status" = 'dismissed';--> statement-breakpoint
CREATE INDEX "provider_reference_override_musicbrainz_group_idx" ON "provider_reference_override" USING btree (lower(btrim("external_id"))) WHERE "provider_reference_override"."provider" = 'musicbrainz' and "provider_reference_override"."reference_type" = 'release-group';