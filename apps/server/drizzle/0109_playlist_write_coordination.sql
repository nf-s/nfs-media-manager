SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "library_write_revision" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
INSERT INTO library_write_revision (singleton) VALUES (true);
--> statement-breakpoint
ALTER TABLE "spotify_playlist_import_write" ADD COLUMN "detail_offset" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    GRANT SELECT, UPDATE (revision) ON library_write_revision TO media_runtime;
  END IF;
END $$;
