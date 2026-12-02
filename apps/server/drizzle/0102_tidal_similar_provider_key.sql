-- One stored Similar page per item and provider: the unique index 0101 built
-- becomes the primary key, so no second index is built. Apply after the code
-- that saves on the item and provider is live; code that saves on the item
-- alone fails once the old key is gone.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "tidal_similar" DROP CONSTRAINT "tidal_similar_pkey";--> statement-breakpoint
ALTER TABLE "tidal_similar" ADD CONSTRAINT "tidal_similar_media_item_id_provider_pk" PRIMARY KEY USING INDEX "tidal_similar_item_provider_uidx";
