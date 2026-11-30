ALTER TABLE "playlist_item" ADD COLUMN "musicbrainz_core_snapshot_id" text;--> statement-breakpoint
ALTER TABLE "playlist_item" ADD CONSTRAINT "playlist_item_musicbrainz_core_snapshot_id_provider_snapshot_id_fk" FOREIGN KEY ("musicbrainz_core_snapshot_id") REFERENCES "public"."provider_snapshot"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "playlist_item_musicbrainz_core_snapshot_idx" ON "playlist_item" USING btree ("musicbrainz_core_snapshot_id") WHERE "playlist_item"."musicbrainz_core_snapshot_id" is not null;
