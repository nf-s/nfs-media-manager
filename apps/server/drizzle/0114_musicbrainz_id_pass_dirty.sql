CREATE TABLE "musicbrainz_id_pass_dirty" (
	"key" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"id" text NOT NULL
);
--> statement-breakpoint
-- The triggers lock existing tables: fail rather than queue behind a long
-- write while blocking the writes behind this migration.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Each write that adds an album, track or artist, or gives one an identifier
-- the ID pass reads (library.ts), appends a mark per distinct item (`album`,
-- `track` or `artist`, and the item's ID); the five-minute maintenance run
-- looks the marked items up (musicbrainz-id-pass/pending.ts). Over-marking is
-- safe: the pass writes nothing for an item whose IDs it already holds.
-- Deletes, TRUNCATE and the sources listed in docs/musicbrainz-id-pass.md mark
-- nothing; the next bulk pass covers them.
--
-- Inserts (and deletes from `track`) are statement-level triggers that read
-- the transition table. PostgreSQL does not allow transition tables on a
-- trigger with a column list, so updates are row-level triggers on the
-- columns read, with a WHEN condition that is checked without calling the
-- function: an update that changes no identifier costs nothing.
--
-- Each table's rule reads the rows of the write as `n` (and the old row of an
-- update as `o`) and returns (kind, id). The pass's own writes, a reference
-- row carrying its marker or a native Spotify column holding a value such a
-- row holds, mark nothing. Every statement runs through EXECUTE so it is
-- planned for the rows of this write, with JIT off.
CREATE FUNCTION mark_musicbrainz_id_pass_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET jit = off
AS $$
DECLARE
  n constant text := CASE WHEN TG_LEVEL = 'ROW' THEN '(SELECT ($1).*)'
    WHEN TG_OP = 'DELETE' THEN 'old_rows' ELSE 'new_rows' END;
  o constant text := '(SELECT ($2).*)';
  marker constant text := 'musicBrainzLocal';
  -- Albums whose track list holds the track `c.media_item_id`.
  albums_of_track constant text := $r$SELECT 'album', t.album_media_item_id FROM c
    JOIN {s}.track t ON t.track_media_item_id = c.media_item_id$r$;
  marks text;
BEGIN
  marks := CASE TG_TABLE_NAME
    WHEN 'album' THEN CASE TG_OP
      WHEN 'INSERT' THEN format($r$SELECT 'album', n.media_item_id FROM %s n$r$, n)
      -- A Spotify album address arrived, other than the one the pass filled.
      ELSE format($r$SELECT 'album', n.media_item_id FROM %s n
        WHERE NOT EXISTS (SELECT FROM {s}.provider_reference r
          WHERE r.media_item_id = n.media_item_id AND r.provider = 'spotify'
            AND r.reference_type = 'album' AND r.metadata ? %L
            AND 'https://open.spotify.com/album/' || r.external_id = n.spotify_url)$r$, n, marker)
      END
    WHEN 'library_track' THEN CASE TG_OP
      WHEN 'INSERT' THEN format($r$SELECT 'track', n.media_item_id FROM %s n$r$, n)
      -- An ISRC, or a Spotify track ID other than the one the pass filled:
      -- the track and the albums listing it, whose edition step reads both.
      ELSE format($r$SELECT * FROM (WITH c AS MATERIALIZED (
          SELECT n.media_item_id FROM %s n CROSS JOIN %s o
          WHERE (n.isrc IS NOT NULL AND n.isrc IS DISTINCT FROM o.isrc)
            OR (n.spotify_track_id IS NOT NULL AND n.spotify_track_id IS DISTINCT FROM o.spotify_track_id
              AND NOT EXISTS (SELECT FROM {s}.provider_reference r
                WHERE r.media_item_id = n.media_item_id AND r.provider = 'spotify'
                  AND r.reference_type = 'track' AND r.metadata ? %L
                  AND r.external_id = n.spotify_track_id)))
        SELECT 'track', c.media_item_id FROM c UNION ALL %s) marks$r$, n, o, marker, albums_of_track)
      END
    -- The album's track count and its tracks' identifiers.
    WHEN 'track' THEN CASE TG_OP
      WHEN 'UPDATE' THEN format($r$SELECT 'album', n.album_media_item_id FROM %s n
        UNION ALL SELECT 'album', o.album_media_item_id FROM %s o$r$, n, o)
      ELSE format($r$SELECT 'album', n.album_media_item_id FROM %s n$r$, n)
      END
    -- An album's or track's reference, except the pass's own; an ISRC also
    -- marks the albums listing the track.
    WHEN 'provider_reference' THEN format($r$SELECT * FROM (WITH c AS MATERIALIZED (
        SELECT n.media_item_id, n.reference_type FROM %s n
        WHERE NOT coalesce(n.metadata ? %L, false))
      SELECT m.media_type::text, m.id FROM c JOIN {s}.media_item m ON m.id = c.media_item_id
        WHERE m.media_type::text IN ('album', 'track')
      UNION ALL %s WHERE c.reference_type = 'isrc') marks$r$, n, marker, albums_of_track)
    WHEN 'provider_reference_override' THEN format($r$SELECT m.media_type::text, m.id FROM %s n
      JOIN {s}.media_item m ON m.id = n.media_item_id
      WHERE m.media_type::text IN ('album', 'track')$r$, n)
    -- A merged artist's identities count for the artist it was merged into.
    WHEN 'artist' THEN format($r$SELECT 'artist', coalesce(n.merged_into_id, n.id) FROM %s n$r$, n)
    -- A current profile whose external ID is new.
    WHEN 'artist_provider_current_state' THEN format($r$SELECT 'artist', coalesce(a.merged_into_id, a.id)
      FROM %s n JOIN {s}.artist a ON a.id = n.artist_id
      JOIN {s}.artist_provider_snapshot sn ON sn.id = n.latest_snapshot_id
      %s
      WHERE sn.normalized_data->>'externalId' IS NOT NULL
        AND sn.normalized_data->>'externalId' IS DISTINCT FROM %s$r$, n,
      CASE TG_OP WHEN 'UPDATE' THEN format(
        'CROSS JOIN %s o LEFT JOIN {s}.artist_provider_snapshot so ON so.id = o.latest_snapshot_id', o) ELSE '' END,
      CASE TG_OP WHEN 'UPDATE' THEN $r$so.normalized_data->>'externalId'$r$ ELSE 'NULL' END)
    -- An automatic or manual Core match: its identities, read for artists and
    -- as a recording MBID source for tracks.
    WHEN 'musicbrainz_core_match' THEN format($r$SELECT * FROM (WITH c AS MATERIALIZED (
        SELECT n.artist_id, n.media_item_id FROM %s n WHERE n.status IN ('automatic', 'manual'))
      SELECT 'artist', c.artist_id FROM c
      UNION ALL SELECT 'track', m.id FROM c JOIN {s}.media_item m ON m.id = c.media_item_id
        WHERE m.media_type::text = 'track') marks$r$, n)
  END;
  IF marks IS NULL THEN
    RAISE EXCEPTION 'Unexpected MusicBrainz ID pass trigger on %', TG_TABLE_NAME;
  END IF;
  marks := replace(format('INSERT INTO {s}.musicbrainz_id_pass_dirty (kind, id)
    SELECT DISTINCT kind, id FROM (%s) marks(kind, id) WHERE id IS NOT NULL', marks),
    '{s}.', quote_ident(TG_TABLE_SCHEMA) || '.');
  IF TG_LEVEL = 'ROW' THEN
    EXECUTE marks USING NEW, OLD;
  ELSE
    EXECUTE marks;
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION mark_musicbrainz_id_pass_dirty() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_album_insert AFTER INSERT ON album
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_album_update AFTER UPDATE OF spotify_url ON album FOR EACH ROW
  WHEN (NEW.spotify_url IS NOT NULL AND NEW.spotify_url IS DISTINCT FROM OLD.spotify_url)
  EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_library_track_insert AFTER INSERT ON library_track
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_library_track_update AFTER UPDATE OF spotify_track_id, isrc ON library_track FOR EACH ROW
  WHEN ((NEW.spotify_track_id IS NOT NULL AND NEW.spotify_track_id IS DISTINCT FROM OLD.spotify_track_id)
    OR (NEW.isrc IS NOT NULL AND NEW.isrc IS DISTINCT FROM OLD.isrc))
  EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_track_insert AFTER INSERT ON track
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_track_delete AFTER DELETE ON track
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_track_update AFTER UPDATE OF album_media_item_id, track_media_item_id ON track FOR EACH ROW
  WHEN (NEW.album_media_item_id IS DISTINCT FROM OLD.album_media_item_id
    OR NEW.track_media_item_id IS DISTINCT FROM OLD.track_media_item_id)
  EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_provider_reference_insert AFTER INSERT ON provider_reference
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
-- A changed ID, or a change to what makes a reference count (`accepted` and
-- the Sonovault rule in library.ts).
CREATE TRIGGER musicbrainz_id_pass_mark_provider_reference_update
  AFTER UPDATE OF media_item_id, provider, reference_type, external_id, metadata ON provider_reference FOR EACH ROW
  WHEN ((NEW.media_item_id, NEW.provider, NEW.reference_type, NEW.external_id)
      IS DISTINCT FROM (OLD.media_item_id, OLD.provider, OLD.reference_type, OLD.external_id)
    OR jsonb_build_array(NEW.metadata->'verified', NEW.metadata->'rejected', NEW.metadata->'superseded', NEW.metadata->'matchedEdition')
      IS DISTINCT FROM jsonb_build_array(OLD.metadata->'verified', OLD.metadata->'rejected', OLD.metadata->'superseded', OLD.metadata->'matchedEdition'))
  EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_provider_reference_override_insert AFTER INSERT ON provider_reference_override
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_provider_reference_override_update
  AFTER UPDATE OF media_item_id, provider, reference_type, external_id ON provider_reference_override FOR EACH ROW
  WHEN ((NEW.media_item_id, NEW.provider, NEW.reference_type, NEW.external_id)
    IS DISTINCT FROM (OLD.media_item_id, OLD.provider, OLD.reference_type, OLD.external_id))
  EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_artist_insert AFTER INSERT ON artist
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_artist_update
  AFTER UPDATE OF catalog_provider, catalog_external_id, merged_into_id ON artist FOR EACH ROW
  WHEN ((NEW.catalog_provider, NEW.catalog_external_id, NEW.merged_into_id)
    IS DISTINCT FROM (OLD.catalog_provider, OLD.catalog_external_id, OLD.merged_into_id))
  EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_artist_provider_current_state_insert AFTER INSERT ON artist_provider_current_state
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_artist_provider_current_state_update
  AFTER UPDATE OF latest_snapshot_id ON artist_provider_current_state FOR EACH ROW
  WHEN (NEW.latest_snapshot_id IS DISTINCT FROM OLD.latest_snapshot_id)
  EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_musicbrainz_core_match_insert AFTER INSERT ON musicbrainz_core_match
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
CREATE TRIGGER musicbrainz_id_pass_mark_musicbrainz_core_match_update
  AFTER UPDATE OF status, evidence, artist_id, media_item_id ON musicbrainz_core_match FOR EACH ROW
  WHEN (NEW.status IN ('automatic', 'manual')
    AND (OLD.status, OLD.evidence->'identities', OLD.artist_id, OLD.media_item_id)
      IS DISTINCT FROM (NEW.status, NEW.evidence->'identities', NEW.artist_id, NEW.media_item_id))
  EXECUTE FUNCTION mark_musicbrainz_id_pass_dirty();--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    -- The triggers of writers running as the runtime append marks; the
    -- maintenance run and its jobs read and delete them.
    GRANT SELECT, INSERT, DELETE ON musicbrainz_id_pass_dirty TO media_runtime;
    GRANT USAGE ON SEQUENCE musicbrainz_id_pass_dirty_key_seq TO media_runtime;
  END IF;
END;
$$;
