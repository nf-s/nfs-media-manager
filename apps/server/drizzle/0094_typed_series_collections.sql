CREATE TABLE "series_collection_scope" (
	"series_id" text PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"eligible" boolean NOT NULL,
	"reason" text NOT NULL,
	"mirror_commit" text NOT NULL,
	"source_count" integer NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"imported_revision" text,
	"imported_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "typed_series_member" (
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
	"local_track_id" text,
	"local_artist_id" text,
	CONSTRAINT "typed_series_member_series_id_relation_id_pk" PRIMARY KEY("series_id","relation_id")
);
--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD CONSTRAINT "typed_series_member_series_id_series_collection_scope_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."series_collection_scope"("series_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD CONSTRAINT "typed_series_member_local_track_id_library_track_media_item_id_fk" FOREIGN KEY ("local_track_id") REFERENCES "public"."library_track"("media_item_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "typed_series_member" ADD CONSTRAINT "typed_series_member_local_artist_id_artist_id_fk" FOREIGN KEY ("local_artist_id") REFERENCES "public"."artist"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "typed_series_member_ordinal_idx" ON "typed_series_member" USING btree ("series_id","ordinal");