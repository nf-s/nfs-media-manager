SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "lastfm_sync_track" (
	"username" text NOT NULL,
	"artist_key" text NOT NULL,
	"track_key" text NOT NULL,
	CONSTRAINT "lastfm_sync_track_username_artist_key_track_key_pk" PRIMARY KEY("username","artist_key","track_key")
);
--> statement-breakpoint
ALTER TABLE "lastfm_sync" ADD COLUMN "link_batch_id" text;--> statement-breakpoint
ALTER TABLE "lastfm_sync_track" ADD CONSTRAINT "lastfm_sync_track_username_lastfm_sync_username_fk" FOREIGN KEY ("username") REFERENCES "public"."lastfm_sync"("username") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON lastfm_sync_track TO media_runtime;
  END IF;
END;
$$;
