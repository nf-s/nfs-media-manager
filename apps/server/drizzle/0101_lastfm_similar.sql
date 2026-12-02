-- The provider of each stored Similar page, so a track can later hold
-- Last.fm's similar tracks beside TIDAL's. Existing rows are TIDAL's. The
-- primary key stays on media_item_id, so code that upserts on it keeps
-- working; 0102 promotes the unique index to the primary key.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "tidal_similar" ADD COLUMN "provider" text DEFAULT 'tidal' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tidal_similar_item_provider_uidx" ON "tidal_similar" USING btree ("media_item_id","provider");
