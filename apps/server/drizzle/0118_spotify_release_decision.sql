CREATE TABLE "spotify_release_decision" (
	"spotify_album_id" text PRIMARY KEY NOT NULL,
	"target_id" text NOT NULL,
	"other_ids" text[] NOT NULL,
	"change_id" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "spotify_release_decision" ADD CONSTRAINT "spotify_release_decision_target_id_album_media_item_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."album"("media_item_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spotify_release_decision" ADD CONSTRAINT "spotify_release_decision_change_id_library_change_id_fk" FOREIGN KEY ("change_id") REFERENCES "public"."library_change"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON spotify_release_decision TO media_runtime;
  END IF;
END;
$$;
