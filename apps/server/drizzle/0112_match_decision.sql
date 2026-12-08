CREATE TABLE "match_decision" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"subject_identity" jsonb NOT NULL,
	"provider" text NOT NULL,
	"step" text NOT NULL,
	"action" text NOT NULL,
	"chosen_reference_type" text,
	"chosen_external_id" text,
	"chosen_identity" jsonb,
	"origin" text NOT NULL,
	"job_id" text,
	"job_item_id" text,
	"classification" text,
	"reason_code" text,
	"candidates" jsonb,
	"details" jsonb,
	"note" text,
	"decided_by_user_id" text,
	"decided_at" timestamp DEFAULT now() NOT NULL,
	"superseded_by_id" text
);
--> statement-breakpoint
ALTER TABLE "match_decision" ADD CONSTRAINT "match_decision_decided_by_user_id_user_id_fk" FOREIGN KEY ("decided_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_decision" ADD CONSTRAINT "match_decision_superseded_by_id_match_decision_id_fk" FOREIGN KEY ("superseded_by_id") REFERENCES "public"."match_decision"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "match_decision_decided_idx" ON "match_decision" USING btree ("decided_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "match_decision_subject_idx" ON "match_decision" USING btree ("subject_kind","subject_id","decided_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "match_decision_provider_step_idx" ON "match_decision" USING btree ("provider","step","decided_at" DESC NULLS LAST);--> statement-breakpoint
-- One decision per identifier override saved before decisions were recorded.
-- Whether it was chosen from a list or typed was not stored, so the action
-- 'enter-identifier' with origin 'unrecorded' covers both; typed identifiers
-- saved later have origin 'identifier'. The identity is the library's at the
-- time of this migration.
INSERT INTO "match_decision" (
	"id", "subject_kind", "subject_id", "subject_identity", "provider", "step",
	"action", "chosen_reference_type", "chosen_external_id", "origin", "details",
	"note", "decided_by_user_id", "decided_at", "superseded_by_id"
)
SELECT
	'mdo_' || md5(o."id"),
	m."media_type"::text,
	o."media_item_id",
	jsonb_build_object(
		'title', nullif(left(btrim(m."title"), 1000), ''),
		'credits', coalesce((
			SELECT jsonb_agg(c."name" ORDER BY c."billing_order", c."name")
			FROM (
				SELECT left(btrim(coalesce(mc."credited_as", a."name")), 500) AS "name", mc."billing_order"
				FROM "media_credit" mc
				JOIN "artist" a ON a."id" = mc."artist_id"
				WHERE mc."media_item_id" = m."id"
					AND mc."role" = CASE WHEN m."media_type" = 'film' THEN 'director' ELSE 'artist' END
					AND btrim(coalesce(mc."credited_as", a."name")) <> ''
				ORDER BY mc."billing_order", a."name"
				LIMIT 50
			) c
		), '[]'::jsonb),
		'year', extract(year FROM m."release_date")::int
	),
	o."provider",
	m."media_type"::text || '-lookup',
	'enter-identifier',
	left(o."reference_type", 100),
	left(o."external_id", 2048),
	'unrecorded',
	jsonb_build_object('overrideId', o."id"),
	nullif(left(btrim(o."note"), 4000), ''),
	o."created_by_user_id",
	o."created_at",
	lead('mdo_' || md5(o."id")) OVER (
		PARTITION BY o."media_item_id", o."provider"
		ORDER BY o."created_at", o."id"
	)
FROM "provider_reference_override" o
JOIN "media_item" m ON m."id" = o."media_item_id";
--> statement-breakpoint
-- One decision per album match rejection saved before decisions were recorded.
INSERT INTO "match_decision" (
	"id", "subject_kind", "subject_id", "subject_identity", "provider", "step",
	"action", "chosen_reference_type", "chosen_external_id", "origin", "details",
	"note", "decided_by_user_id", "decided_at"
)
SELECT
	'mdr_' || md5(o."id"),
	m."media_type"::text,
	o."media_item_id",
	jsonb_build_object(
		'title', nullif(left(btrim(m."title"), 1000), ''),
		'credits', coalesce((
			SELECT jsonb_agg(c."name" ORDER BY c."billing_order", c."name")
			FROM (
				SELECT left(btrim(coalesce(mc."credited_as", a."name")), 500) AS "name", mc."billing_order"
				FROM "media_credit" mc
				JOIN "artist" a ON a."id" = mc."artist_id"
				WHERE mc."media_item_id" = m."id"
					AND mc."role" = CASE WHEN m."media_type" = 'film' THEN 'director' ELSE 'artist' END
					AND btrim(coalesce(mc."credited_as", a."name")) <> ''
				ORDER BY mc."billing_order", a."name"
				LIMIT 50
			) c
		), '[]'::jsonb),
		'year', extract(year FROM m."release_date")::int
	),
	coalesce(nullif(btrim(o."value"->>'provider'), ''), 'unknown'),
	'album-lookup',
	'reject-match',
	nullif(left(btrim(o."value"->>'referenceType'), 100), ''),
	nullif(left(btrim(o."value"->>'identifier'), 2048), ''),
	'unrecorded',
	jsonb_strip_nulls(jsonb_build_object(
		'mediaOverrideId', o."id",
		'sourceProvider', o."value"->>'sourceProvider',
		'snapshotId', o."value"->>'snapshotId'
	)),
	nullif(left(btrim(o."note"), 4000), ''),
	o."created_by_user_id",
	o."created_at"
FROM "media_override" o
JOIN "media_item" m ON m."id" = o."media_item_id"
WHERE o."field" = 'albumMatchRejection';
