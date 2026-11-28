-- An album upsert fires the INSERT statement trigger even when it inserts
-- nothing. Use the inserted rows so repeated playback keeps the vocabulary.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE OR REPLACE TRIGGER track_facet_album
AFTER UPDATE OF media_item_id OR TRUNCATE ON album
FOR EACH STATEMENT EXECUTE FUNCTION mark_browse_cache_dirty('track_facet_dirty');--> statement-breakpoint
CREATE TRIGGER track_facet_album_insert
AFTER INSERT ON album REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION mark_browse_cache_dirty('track_facet_dirty', 'media_item_id', 'media_item_id');
