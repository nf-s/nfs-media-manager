CREATE TABLE "similar_match_decision" (
	"source" text NOT NULL,
	"seed_track_id" text NOT NULL,
	"suggestion_key" text NOT NULL,
	"target_id" text NOT NULL,
	"track_ids" text[] NOT NULL,
	"basis" text NOT NULL,
	"value" text NOT NULL,
	"revision" text NOT NULL,
	"merge_change_id" text,
	CONSTRAINT "similar_match_decision_source_seed_track_id_suggestion_key_pk" PRIMARY KEY("source","seed_track_id","suggestion_key")
);
--> statement-breakpoint
ALTER TABLE "similar_match_decision" ADD CONSTRAINT "similar_match_decision_merge_change_id_library_change_id_fk" FOREIGN KEY ("merge_change_id") REFERENCES "public"."library_change"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "similar_match_decision_merge_uidx" ON "similar_match_decision" USING btree ("merge_change_id");