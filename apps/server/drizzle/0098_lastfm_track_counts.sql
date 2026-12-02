-- Last.fm listeners and scrobbles of library tracks, in rows of provider 'lastfm'.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "track_fact" ADD COLUMN "listeners" bigint;--> statement-breakpoint
ALTER TABLE "track_fact" ADD COLUMN "playcount" bigint;--> statement-breakpoint
CREATE INDEX "track_fact_verified_listeners_idx" ON "track_fact" USING btree ("provider","listeners") WHERE "track_fact"."verified" and "track_fact"."listeners" is not null;--> statement-breakpoint
CREATE INDEX "track_fact_verified_playcount_idx" ON "track_fact" USING btree ("provider","playcount") WHERE "track_fact"."verified" and "track_fact"."playcount" is not null;--> statement-breakpoint
ALTER TABLE "track_fact" ADD CONSTRAINT "track_fact_counts" CHECK (("track_fact"."listeners" is null or "track_fact"."listeners" >= 0) and ("track_fact"."playcount" is null or "track_fact"."playcount" >= 0));