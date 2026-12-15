SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE INDEX "scrape_job_collection_activity_idx" ON "scrape_job" USING btree (("options"->>'collectionId'),"created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "scrape_job"."options"->>'collectionId' is not null;--> statement-breakpoint
CREATE INDEX "scrape_job_album_admission_idx" ON "scrape_job" USING btree (("options"->>'albumId'),"created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "scrape_job"."options"->>'task' = 'album-admission-metadata';
