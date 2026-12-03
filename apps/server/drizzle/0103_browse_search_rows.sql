-- Stored Browse search rows for library albums: the derived values
-- (browse_search_value), the items whose values may be out of date
-- (browse_search_dirty), the sweep's cursor (browse_search_state) and the
-- triggers that mark library albums on every write their values read. The
-- migration marks every library album, so a search derives them live until
-- the render stores their rows. TRUNCATE has no trigger; the sweep corrects
-- it. Marks are kept only for albums in the library as each trigger sees it,
-- so a write concurrent with an uncommitted change of the same album's library
-- membership can go unmarked; the daily sweep corrects that too. pg_trgm comes
-- from 0028.
CREATE TABLE "browse_search_dirty" (
	"key" bigserial PRIMARY KEY NOT NULL,
	"media_item_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "browse_search_state" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"sweep_after" text,
	"swept_at" timestamp with time zone,
	CONSTRAINT "browse_search_state_singleton" CHECK ("browse_search_state"."id")
);
--> statement-breakpoint
CREATE TABLE "browse_search_value" (
	"media_item_id" text NOT NULL,
	"media_type" text NOT NULL,
	"field" text NOT NULL,
	"value" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "browse_search_dirty_media_item_idx" ON "browse_search_dirty" USING btree ("media_item_id");--> statement-breakpoint
CREATE INDEX "browse_search_value_media_item_idx" ON "browse_search_value" USING btree ("media_item_id");--> statement-breakpoint
CREATE INDEX "browse_search_value_album_value_idx" ON "browse_search_value" USING gin ("value" gin_trgm_ops) WHERE "browse_search_value"."media_type" = 'album';--> statement-breakpoint
CREATE INDEX "browse_search_value_track_value_idx" ON "browse_search_value" USING gin ("value" gin_trgm_ops) WHERE "browse_search_value"."media_type" = 'track';--> statement-breakpoint
-- The sweep starts from the first item.
INSERT INTO "browse_search_state" ("id") VALUES (true);--> statement-breakpoint
-- The triggers lock existing tables: fail rather than queue behind a long
-- write while blocking the writes behind this migration.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Each statement on a table that an album's search rows read appends one mark
-- per distinct library album whose rows it may change: an album in the
-- library, or one that was before the write, so leaving the library, a type
-- change and a delete are marked for the render to remove its rows. Tracks,
-- films and albums outside the library are never marked, so catalogue imports
-- of unowned albums append nothing. Over-marking is safe: a marked album is
-- derived live and the render writes only rows that differ. The sweep
-- corrects anything missed, including TRUNCATE, which has no trigger.
--
-- Arguments, as for mark_resource_search_dirty() (0086_resource_search.sql):
-- the key columns that pair the old and new rows of an update, and the
-- columns read. Each rule of a table is a pair: when the row differs (in `o`
-- and `n`, the old and new rows as jsonb; an inserted or deleted row always
-- does), and the media item IDs it marks, read from `c`, the old and new
-- versions of the differing rows as `c.r`. Marks of every table but
-- media_item are kept only for albums now in the library. An update that
-- changes no compared value, and an upsert that inserts nothing, mark
-- nothing. Every statement runs through EXECUTE so it is planned for the rows
-- of this write, with JIT off.
--
-- Rows deleted by a cascade fire their table's triggers when the deleting
-- statement ends, after every cascade: a rule must not need a row a cascade
-- of the same statement removes.
--
-- Each trigger reads other tables in its own snapshot, without the
-- uncommitted writes of concurrent transactions. Where two tables' rules each
-- reach albums through the other's rows (a track's album link and its
-- playlist entries, a snapshot's tags and the current profile), at least one
-- side marks its albums without reading the other, so concurrent writes to
-- both leave a mark.
CREATE FUNCTION mark_browse_search_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET jit = off
AS $$
DECLARE
  key_list text;
  first_key text := (string_to_array(TG_ARGV[0], ','))[1];
  old_row text;
  new_row text;
  pairs text;
  rules text[];
  marks text := '';
  every_column constant text := 'o IS DISTINCT FROM n';
  -- The items credited as artist to the artists whose current profile carries
  -- one of the raw tag keys selected by %s: the albums whose artist tag labels
  -- (artistTagLabels, music-tags.ts) read the keys' canonical tags. The keys
  -- are made distinct first: the index search repeats for every duplicate.
  artist_tag_items constant text := $r$SELECT mc.media_item_id FROM {s}.media_credit mc
    WHERE mc.role = 'artist' AND mc.artist_id IN (
      SELECT st.artist_id FROM {s}.artist_provider_current_state st
      JOIN {s}.artist_provider_snapshot sn ON sn.id = st.latest_snapshot_id
      WHERE {s}.artist_profile_tag_keys(sn.normalized_data->'tags')
        && ARRAY(SELECT DISTINCT tag_key FROM (%s) tag_keys(tag_key)))$r$;
  -- The items credited as artist to the artists in column %L of `c.r`. An
  -- update's old and new rows name an artist twice: each is read once.
  credited_items constant text := $r$SELECT mc.media_item_id FROM (SELECT DISTINCT c.r->>%L AS artist_id FROM c) a
    JOIN {s}.media_credit mc ON mc.artist_id = a.artist_id AND mc.role = 'artist'$r$;
  -- The albums whose playlist names (albumPlaylistRows, browse-expressions.ts)
  -- list the playlists holding the item in column %L of `c.r`: the item, the
  -- album of the library track it is, and the albums whose track lists hold it.
  member_albums constant text := $r$SELECT c.r->>%1$L FROM c
    UNION ALL SELECT lt.album_media_item_id FROM c JOIN {s}.library_track lt ON lt.media_item_id = c.r->>%1$L
    UNION ALL SELECT t.album_media_item_id FROM c JOIN {s}.track t ON t.track_media_item_id = c.r->>%1$L$r$;
BEGIN
  rules := CASE TG_TABLE_NAME
    WHEN 'media_item' THEN ARRAY[
      -- Search reads every key under metadata.browse and the retained Core
      -- series credits; other metadata, such as scraped payloads, does not
      -- mark. Archived albums are searched too.
      $r$o->'title' IS DISTINCT FROM n->'title' OR o->'source_label' IS DISTINCT FROM n->'source_label'
        OR o->'media_type' IS DISTINCT FROM n->'media_type' OR o->'in_library' IS DISTINCT FROM n->'in_library'
        OR o->'metadata'->'browse' IS DISTINCT FROM n->'metadata'->'browse'
        OR o->'metadata'->'plugin.musicbrainz-core.seriesCredits'
          IS DISTINCT FROM n->'metadata'->'plugin.musicbrainz-core.seriesCredits'$r$,
      $r$SELECT c.r->>'id' FROM c WHERE c.r->>'media_type' = 'album' AND c.r->>'in_library' = 'true'$r$]
    -- Linked artist names, and the billing orders that decide which retained
    -- Core series credits are unlinked.
    WHEN 'media_credit' THEN ARRAY[
      every_column, $r$SELECT c.r->>'media_item_id' FROM c WHERE c.r->>'role' = 'artist'$r$]
    WHEN 'artist' THEN ARRAY[every_column, format(credited_items, 'id')]
    -- A profile replaced by one with the same tags changes no label.
    WHEN 'artist_provider_current_state' THEN ARRAY[
      $r$(SELECT s.normalized_data->'tags' FROM {s}.artist_provider_snapshot s WHERE s.id = o->>'latest_snapshot_id')
        IS DISTINCT FROM (SELECT s.normalized_data->'tags' FROM {s}.artist_provider_snapshot s WHERE s.id = n->>'latest_snapshot_id')$r$,
      format(credited_items, 'artist_id')]
    -- Only a current profile is read. A new snapshot becomes current through
    -- artist_provider_current_state, whose rule compares the two, and a
    -- deleted current one deletes its current state. A concurrent transaction
    -- can make an edited snapshot current while comparing its old tags, so an
    -- edit marks the artist's items whether the snapshot is current or not.
    WHEN 'artist_provider_snapshot' THEN ARRAY[
      $r$o->'artist_id' IS DISTINCT FROM n->'artist_id'
        OR o->'normalized_data'->'tags' IS DISTINCT FROM n->'normalized_data'->'tags'$r$,
      CASE WHEN TG_OP = 'UPDATE' THEN format(credited_items, 'artist_id')
      ELSE $r$SELECT mc.media_item_id FROM (SELECT DISTINCT c.r->>'artist_id' AS artist_id, c.r->>'id' AS id FROM c) s
        JOIN {s}.artist_provider_current_state st ON st.artist_id = s.artist_id AND st.latest_snapshot_id = s.id
        JOIN {s}.media_credit mc ON mc.artist_id = st.artist_id AND mc.role = 'artist'$r$ END]
    -- Album tags name the tag. An artist label shows the canonical tag of its
    -- normalized key (canonicalTagRows, music-tags.ts): the keys a tag is
    -- canonical for are its own name, the names of the album tags aliased to
    -- it and the names of its identities.
    WHEN 'tag' THEN ARRAY[
      every_column, $r$SELECT mit.media_item_id FROM (SELECT DISTINCT c.r->>'id' AS id FROM c WHERE c.r->>'media_type' = 'album') t
          JOIN {s}.media_item_tag mit ON mit.tag_id = t.id
        UNION ALL $r$ || format(artist_tag_items, $r$
          SELECT unnest({s}.artist_profile_tag_keys(jsonb_agg(k.name))) FROM (
            SELECT c.r->>'name' AS name FROM c WHERE c.r->>'media_type' = 'album'
            UNION ALL SELECT t.name FROM c JOIN {s}.tag_alias a ON a.target_tag_id = c.r->>'id'
              JOIN {s}.tag t ON t.id = a.source_tag_id AND t.media_type = 'album') k
          UNION SELECT ti.normalized_name FROM c
            JOIN {s}.tag_identity ti ON ti.tag_id = c.r->>'id' AND ti.media_type = 'album'$r$)]
    -- An alias decides the canonical tag of its source's key only.
    WHEN 'tag_alias' THEN ARRAY[
      every_column, format(artist_tag_items, $r$
        SELECT unnest({s}.artist_profile_tag_keys(jsonb_agg(t.name))) FROM c
          JOIN {s}.tag t ON t.id = c.r->>'source_tag_id' AND t.media_type = 'album'$r$)]
    WHEN 'tag_identity' THEN ARRAY[
      every_column, format(artist_tag_items, $r$
        SELECT c.r->>'normalized_name' FROM c WHERE c.r->>'media_type' = 'album'$r$)]
    WHEN 'media_item_tag' THEN ARRAY[every_column, $r$SELECT c.r->>'media_item_id' FROM c$r$]
    -- Collections list their albums; playlists also reach the albums of
    -- their tracks.
    WHEN 'playlist' THEN ARRAY[
      every_column, $r$SELECT * FROM (WITH members AS MATERIALIZED (
          SELECT pi.media_item_id, p.reaches_tracks FROM (
            SELECT c.r->>'id' AS id, bool_or(c.r->>'kind' = 'playlist') AS reaches_tracks FROM c GROUP BY 1) p
          JOIN {s}.playlist_item pi ON pi.playlist_id = p.id)
        SELECT media_item_id FROM members
        UNION ALL SELECT lt.album_media_item_id FROM members
          JOIN {s}.library_track lt ON lt.media_item_id = members.media_item_id WHERE members.reaches_tracks
        UNION ALL SELECT t.album_media_item_id FROM members
          JOIN {s}.track t ON t.track_media_item_id = members.media_item_id WHERE members.reaches_tracks) playlist_members$r$]
    -- The playlist may be gone by the time a cascade fires this trigger, so
    -- a collection's tracks mark their albums too.
    WHEN 'playlist_item' THEN ARRAY[every_column, format(member_albums, 'media_item_id')]
    -- A track's album link and an album's track list reach the playlists
    -- holding the track. They mark the album whether or not the track is in a
    -- playlist: a concurrent transaction adding it to one finds the album
    -- through the link or list it can see, and its entries can be gone by the
    -- time a cascade fires this trigger.
    WHEN 'library_track' THEN ARRAY[every_column, $r$SELECT c.r->>'album_media_item_id' FROM c$r$]
    WHEN 'track' THEN ARRAY[every_column, $r$SELECT c.r->>'album_media_item_id' FROM c$r$]
    WHEN 'provider_reference' THEN ARRAY[every_column, $r$SELECT c.r->>'media_item_id' FROM c$r$]
  END;
  IF rules IS NULL OR TG_NARGS <> 2 THEN
    RAISE EXCEPTION 'Unexpected Browse search trigger on %', TG_TABLE_NAME;
  END IF;

  SELECT string_agg(format('%I', field), ', ') INTO key_list
    FROM unnest(string_to_array(TG_ARGV[0], ',')) AS field;
  SELECT 'jsonb_build_object(' || string_agg(format('%L, o.%I', field, field), ', ') || ')',
      'jsonb_build_object(' || string_agg(format('%L, n.%I', field, field), ', ') || ')'
    INTO old_row, new_row FROM unnest(string_to_array(TG_ARGV[1], ',')) AS field;
  pairs := CASE TG_OP
    WHEN 'INSERT' THEN format('SELECT NULL::jsonb AS o, %s AS n FROM new_rows n', new_row)
    WHEN 'DELETE' THEN format('SELECT %s AS o, NULL::jsonb AS n FROM old_rows o', old_row)
    ELSE format('SELECT CASE WHEN o.%2$I IS NULL THEN NULL ELSE %3$s END AS o,
        CASE WHEN n.%2$I IS NULL THEN NULL ELSE %4$s END AS n
      FROM old_rows o FULL JOIN new_rows n USING (%1$s)', key_list, first_key, old_row, new_row)
  END;

  FOR rule IN 1 .. array_length(rules, 1) / 2 LOOP
    marks := marks || CASE WHEN rule > 1 THEN ' UNION ALL ' ELSE '' END || format(
      'SELECT * FROM (WITH c AS MATERIALIZED (
          SELECT o AS r FROM pairs WHERE o IS NOT NULL AND (n IS NULL OR %1$s)
          UNION ALL SELECT n FROM pairs WHERE n IS NOT NULL AND (o IS NULL OR %1$s))
        %2$s) rule_%3$s', rules[2 * rule - 1], rules[2 * rule], rule);
  END LOOP;

  EXECUTE replace(format('WITH pairs AS MATERIALIZED (%s), marks(id) AS (%s)
    INSERT INTO {s}.browse_search_dirty (media_item_id) %s',
    pairs, marks, CASE WHEN TG_TABLE_NAME = 'media_item'
      THEN 'SELECT DISTINCT id FROM marks WHERE id IS NOT NULL'
      ELSE 'SELECT mi.id FROM (SELECT DISTINCT id FROM marks) m
        JOIN {s}.media_item mi ON mi.id = m.id AND mi.media_type = ''album'' AND mi.in_library'
    END), '{s}.', quote_ident(TG_TABLE_SCHEMA) || '.');
  RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION mark_browse_search_dirty() FROM PUBLIC;--> statement-breakpoint
DO $$
DECLARE
  source record;
  operation text;
  transition text;
BEGIN
  -- Compared columns: those an album's search rows read.
  FOR source IN
    SELECT * FROM (VALUES
      ('media_item', 'id', 'id,media_type,title,in_library,source_label,metadata'),
      ('media_credit', 'media_item_id,artist_id,role', 'media_item_id,artist_id,role,billing_order'),
      ('artist', 'id', 'id,name'),
      ('artist_provider_current_state', 'artist_id,provider', 'artist_id,provider,latest_snapshot_id'),
      ('artist_provider_snapshot', 'id', 'id,artist_id,normalized_data'),
      ('tag', 'id', 'id,media_type,name,hidden'),
      ('tag_alias', 'source_tag_id', 'source_tag_id,target_tag_id'),
      ('tag_identity', 'media_type,normalized_name,kind', 'media_type,normalized_name,kind,tag_id'),
      ('media_item_tag', 'media_item_id,tag_id', 'media_item_id,tag_id'),
      ('playlist', 'id', 'id,name,kind'),
      ('playlist_item', 'playlist_id,media_item_id', 'playlist_id,media_item_id'),
      ('library_track', 'media_item_id', 'media_item_id,album_media_item_id'),
      ('track', 'id', 'id,album_media_item_id,track_media_item_id'),
      ('provider_reference', 'id', 'id,media_item_id,provider')
    ) AS sources(table_name, key_columns, compared_columns)
  LOOP
    FOREACH operation IN ARRAY ARRAY['insert', 'update', 'delete'] LOOP
      transition := CASE operation
        WHEN 'insert' THEN 'NEW TABLE AS new_rows'
        WHEN 'delete' THEN 'OLD TABLE AS old_rows'
        ELSE 'OLD TABLE AS old_rows NEW TABLE AS new_rows'
      END;
      EXECUTE format(
        'CREATE TRIGGER %I AFTER %s ON %I REFERENCING %s
         FOR EACH STATEMENT EXECUTE FUNCTION mark_browse_search_dirty(%L, %L)',
        'browse_search_mark_' || source.table_name || '_' || operation, upper(operation),
        source.table_name, transition, source.key_columns, source.compared_columns);
    END LOOP;
  END LOOP;
END;
$$;--> statement-breakpoint
-- Every library album is marked, so until the backfill renders them, searches
-- derive their rows live. The triggers exist and hold their tables' locks, so
-- an album that joins the library from here on marks itself.
INSERT INTO "browse_search_dirty" ("media_item_id")
SELECT "id" FROM "media_item" WHERE "media_type" = 'album' AND "in_library";--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    -- The triggers of writers running as the runtime append marks; the
    -- render reads and deletes them.
    GRANT SELECT, INSERT, DELETE ON browse_search_dirty TO media_runtime;
    GRANT USAGE ON SEQUENCE browse_search_dirty_key_seq TO media_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON browse_search_value TO media_runtime;
    -- The index service creates the state row again if it is missing.
    GRANT SELECT, INSERT, UPDATE ON browse_search_state TO media_runtime;
  END IF;
END;
$$;
