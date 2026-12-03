-- Similar albums from shared lists (SIMILAR-11): the list pass's weights per
-- album collection, and one stored ranking per album. New tables only.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "collection_similar" (
	"media_item_id" text PRIMARY KEY NOT NULL,
	"items" jsonb NOT NULL,
	"list_run_at" timestamp,
	"scrape_job_id" text,
	"computed_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "collection_similarity_list" (
	"playlist_id" text PRIMARY KEY NOT NULL,
	"member_count" integer NOT NULL,
	"top_credit_share" double precision NOT NULL,
	"family_id" text NOT NULL,
	"weight" double precision NOT NULL,
	"excluded" text,
	"run_id" text NOT NULL,
	"run_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "collection_similar" ADD CONSTRAINT "collection_similar_media_item_id_media_item_id_fk" FOREIGN KEY ("media_item_id") REFERENCES "public"."media_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_similar" ADD CONSTRAINT "collection_similar_scrape_job_id_scrape_job_id_fk" FOREIGN KEY ("scrape_job_id") REFERENCES "public"."scrape_job"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_similarity_list" ADD CONSTRAINT "collection_similarity_list_playlist_id_playlist_id_fk" FOREIGN KEY ("playlist_id") REFERENCES "public"."playlist"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "collection_similarity_list_family_idx" ON "collection_similarity_list" USING btree ("family_id","playlist_id") WHERE "collection_similarity_list"."excluded" is null;--> statement-breakpoint
CREATE INDEX "collection_similarity_list_run_at_idx" ON "collection_similarity_list" USING btree ("run_at");