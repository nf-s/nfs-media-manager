-- Track facets see albums through library_track and track. Their linkage
-- writes already mark the vocabulary when an album becomes relevant.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DROP TRIGGER track_facet_album_insert ON album;
--> statement-breakpoint
-- Track-list moves can change the Album track list source.
CREATE OR REPLACE TRIGGER track_facet_track_update
AFTER UPDATE ON track REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION mark_browse_cache_dirty(
  'track_facet_dirty', 'id', 'track_media_item_id,album_media_item_id'
);
