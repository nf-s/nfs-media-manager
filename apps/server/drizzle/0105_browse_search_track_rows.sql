-- Stored Browse search rows for library tracks. The triggers of 0103 now also
-- mark library tracks on every write their search rows read: the track's own
-- row and library track, its credits and their artists' names and profile
-- tags, its track tags, the tags of the album it links, the albums listing
-- it, its playlists and their sources, and its Last.fm sources. Two tables
-- gain triggers (track_tag, lastfm_track_source) and two compare more columns
-- (playlist, library_track), so theirs are replaced. Albums are marked
-- exactly as before. The migration marks every library track, so a search
-- derives them live until the render stores their rows. TRUNCATE has no
-- trigger, and a writer at REPEATABLE READ or SERIALIZABLE can mark too
-- little (see below); the daily sweep corrects both.
--
-- Creating or replacing a trigger takes SHARE ROW EXCLUSIVE on its table
-- until the migration commits: reads go on, writes wait. Fail rather than
-- queue behind a long write while blocking the writes behind this migration.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Each statement on a table that an album's or a track's search rows read
-- appends one mark per distinct library album or track whose rows it may
-- change: an item in the library, or one that was before the write, so
-- leaving the library, a type change and a delete are marked for the render
-- to remove its rows. Films and items outside the library are never marked,
-- so catalogue imports of unowned albums append nothing. Over-marking is
-- safe: a marked item is derived live and the render writes only rows that
-- differ. The sweep corrects anything missed, including TRUNCATE, which has no
-- trigger.
--
-- Arguments, as for mark_resource_search_dirty() (0086_resource_search.sql):
-- the key columns that pair the old and new rows of an update, and the
-- columns read. Each rule of a table is a pair: when the row differs (in `o`
-- and `n`, the old and new rows as jsonb; an inserted or deleted row always
-- does), and the media item IDs it marks, read from `c`, the old and new
-- versions of the differing rows as `c.r`. Marks of every table but
-- media_item are kept only for albums and tracks now in the library, and
-- albums alone for provider_reference, which no track field reads. An update
-- that changes no compared value, and an upsert that inserts nothing, mark
-- nothing. Every statement runs through EXECUTE so it is planned for the rows
-- of this write, with JIT off.
--
-- Rows deleted by a cascade fire their table's triggers when the deleting
-- statement ends, after every cascade: a rule must not need a row a cascade
-- of the same statement removes.
--
-- Each trigger reads other tables in its own snapshot, without the
-- uncommitted writes of concurrent transactions. Where two tables' rules each
-- reach items through the other's rows (a track's album link and its playlist
-- entries, an album's title, tags or library membership and the tracks
-- linking or listing it, a playlist's source and its entries, a tag and its
-- track tags, a snapshot's tags and the current profile), at least one side
-- marks its items without reading the other, so concurrent writes to both
-- leave a mark.
--
-- That mark must not be rendered before both writes commit. A trigger with
-- rows takes a shared transaction lock on the writes key
-- (hashtextextended(<schema> || ':browse_search_writes', 0)) before reading
-- anything, and the render takes it exclusively in each batch, waiting
-- briefly and skipping the batch when the wait ends. So a batch runs only
-- when every transaction whose trigger has run has committed or rolled back.
-- A trigger that runs while a batch waits or renders waits for it, then
-- reads in a new snapshot (at READ COMMITTED) that includes everything the
-- batch read. Writers hold the key together. A trigger at REPEATABLE READ or SERIALIZABLE reads in its
-- transaction's snapshot, which can predate a batch: the sweep corrects that.
CREATE OR REPLACE FUNCTION mark_browse_search_dirty() RETURNS trigger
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
  -- Only rows inserted or deleted, or whose key changed.
  appears_or_disappears constant text := 'false';
  -- The items credited as artist to the artists whose current profile carries
  -- one of the raw tag keys selected by %s: the albums and tracks whose artist
  -- tag labels (artistTagLabels, music-tags.ts) read the keys' canonical
  -- tags. The keys are made distinct first: the index search repeats for every
  -- duplicate.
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
  -- The item in column %L of `c.r`, whose playlist names and sources read
  -- its own entries, and the albums whose playlist names (albumPlaylistRows,
  -- browse-expressions.ts) list the playlists holding it: the album of the
  -- library track it is, and the albums whose track lists hold it.
  member_albums constant text := $r$SELECT c.r->>%1$L FROM c
    UNION ALL SELECT lt.album_media_item_id FROM c JOIN {s}.library_track lt ON lt.media_item_id = c.r->>%1$L
    UNION ALL SELECT t.album_media_item_id FROM c JOIN {s}.track t ON t.track_media_item_id = c.r->>%1$L$r$;
  -- The albums among the media items of `c.r`, each once.
  changed_albums constant text := $r$(SELECT DISTINCT c.r->>'id' AS id FROM c WHERE c.r->>'media_type' = 'album') a$r$;
BEGIN
  -- A statement that wrote no rows marks nothing and takes no lock. The lock
  -- is its own statement, so the statements after it read a snapshot taken
  -- once it is held.
  IF TG_OP = 'DELETE' THEN
    PERFORM 1 FROM old_rows LIMIT 1;
  ELSE
    PERFORM 1 FROM new_rows LIMIT 1;
  END IF;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(TG_TABLE_SCHEMA || ':browse_search_writes', 0));

  rules := CASE TG_TABLE_NAME
    WHEN 'media_item' THEN ARRAY[
      -- The item itself. An album's search reads every key under
      -- metadata.browse and the retained Core series credits; a track's reads
      -- whether metadata holds spotifyTrackSearch. Other metadata, such as
      -- scraped payloads, does not mark. Archived items are searched too.
      $r$o->'title' IS DISTINCT FROM n->'title' OR o->'source_label' IS DISTINCT FROM n->'source_label'
        OR o->'media_type' IS DISTINCT FROM n->'media_type' OR o->'in_library' IS DISTINCT FROM n->'in_library'
        OR (n->>'media_type' = 'album' AND (o->'metadata'->'browse' IS DISTINCT FROM n->'metadata'->'browse'
          OR o->'metadata'->'plugin.musicbrainz-core.seriesCredits'
            IS DISTINCT FROM n->'metadata'->'plugin.musicbrainz-core.seriesCredits'))
        OR (n->>'media_type' = 'track' AND coalesce(o->'metadata' ? 'spotifyTrackSearch', false)
          IS DISTINCT FROM coalesce(n->'metadata' ? 'spotifyTrackSearch', false))$r$,
      $r$SELECT c.r->>'id' FROM c WHERE c.r->>'media_type' IN ('album', 'track') AND c.r->>'in_library' = 'true'$r$,
      -- A library track whose album name is not its own shows the title of
      -- the album it links. A concurrent link or name change marks the track.
      $r$o->'title' IS DISTINCT FROM n->'title'$r$,
      $r$SELECT lt.media_item_id FROM $r$ || changed_albums || $r$
        JOIN {s}.library_track lt ON lt.album_media_item_id = a.id AND lt.album_name IS NULL
        JOIN {s}.media_item mi ON mi.id = lt.media_item_id AND mi.in_library AND mi.media_type::text = 'track'$r$,
      -- A track listed by an album in the library has the album source
      -- (belongsToLibraryAlbum, track-values.ts). A concurrent listing marks
      -- the track.
      $r$o->'in_library' IS DISTINCT FROM n->'in_library'$r$,
      $r$SELECT t.track_media_item_id FROM $r$ || changed_albums || $r$
        JOIN {s}.track t ON t.album_media_item_id = a.id
        JOIN {s}.media_item mi ON mi.id = t.track_media_item_id AND mi.in_library AND mi.media_type::text = 'track'$r$]
    -- Linked artist names, and for albums the billing orders that decide
    -- which retained Core series credits are unlinked.
    WHEN 'media_credit' THEN ARRAY[
      appears_or_disappears, $r$SELECT c.r->>'media_item_id' FROM c WHERE c.r->>'role' = 'artist'$r$,
      $r$o->'billing_order' IS DISTINCT FROM n->'billing_order'$r$,
      $r$SELECT mi.id FROM c JOIN {s}.media_item mi ON mi.id = c.r->>'media_item_id' AND mi.media_type = 'album'
        WHERE c.r->>'role' = 'artist'$r$]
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
    -- Album tags name the tag, on albums and on the library tracks linking
    -- them; track tags in Browse name it on their tracks. An artist label
    -- shows the canonical tag of its normalized key (canonicalTagRows,
    -- music-tags.ts): the keys a tag is canonical for are its own name, the
    -- names of the album tags aliased to it and the names of its identities.
    -- A concurrent link or track tag marks the track.
    WHEN 'tag' THEN ARRAY[
      every_column, $r$SELECT * FROM (WITH t AS MATERIALIZED (
            SELECT DISTINCT c.r->>'id' AS id FROM c WHERE c.r->>'media_type' = 'album'),
          albums AS MATERIALIZED (
            SELECT mit.media_item_id FROM t JOIN {s}.media_item_tag mit ON mit.tag_id = t.id)
        SELECT albums.media_item_id FROM albums
        UNION ALL SELECT lt.media_item_id FROM albums JOIN {s}.library_track lt ON lt.album_media_item_id = albums.media_item_id
        UNION ALL SELECT tt.media_item_id FROM t JOIN {s}.track_tag tt ON tt.tag_id = t.id AND tt.in_browse) tagged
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
    -- The album, and the library tracks linking it, which list its tags.
    WHEN 'media_item_tag' THEN ARRAY[
      every_column, $r$SELECT c.r->>'media_item_id' FROM c
        UNION ALL SELECT lt.media_item_id FROM (SELECT DISTINCT c.r->>'media_item_id' AS id FROM c) a
          JOIN {s}.library_track lt ON lt.album_media_item_id = a.id$r$]
    -- A track tag in Browse names its tag on the track. The tag's media type
    -- and visibility are not read, so a concurrent tag change leaves a mark.
    WHEN 'track_tag' THEN ARRAY[
      every_column, $r$SELECT c.r->>'media_item_id' FROM c WHERE c.r->>'in_browse' = 'true'$r$]
    -- Collections list their albums; playlists also list their tracks and
    -- reach the albums of their tracks. A playlist's source reaches its
    -- tracks' sources only. A concurrent entry marks its track.
    WHEN 'playlist' THEN ARRAY[
      $r$o->'name' IS DISTINCT FROM n->'name' OR o->'kind' IS DISTINCT FROM n->'kind'$r$,
      $r$SELECT * FROM (WITH members AS MATERIALIZED (
          SELECT pi.media_item_id, p.reaches_tracks FROM (
            SELECT c.r->>'id' AS id, bool_or(c.r->>'kind' = 'playlist') AS reaches_tracks FROM c GROUP BY 1) p
          JOIN {s}.playlist_item pi ON pi.playlist_id = p.id)
        SELECT media_item_id FROM members
        UNION ALL SELECT lt.album_media_item_id FROM members
          JOIN {s}.library_track lt ON lt.media_item_id = members.media_item_id WHERE members.reaches_tracks
        UNION ALL SELECT t.album_media_item_id FROM members
          JOIN {s}.track t ON t.track_media_item_id = members.media_item_id WHERE members.reaches_tracks) playlist_members$r$,
      $r$o->'source' IS DISTINCT FROM n->'source'$r$,
      $r$SELECT mi.id FROM (SELECT DISTINCT c.r->>'id' AS id FROM c) p
        JOIN {s}.playlist_item pi ON pi.playlist_id = p.id
        JOIN {s}.media_item mi ON mi.id = pi.media_item_id AND mi.media_type::text = 'track'$r$]
    -- The playlist may be gone by the time a cascade fires this trigger, so
    -- a collection's tracks mark their albums too.
    WHEN 'playlist_item' THEN ARRAY[every_column, format(member_albums, 'media_item_id')]
    -- A track's album link and an album's track list reach the playlists
    -- holding the track. They mark the album whether or not the track is in a
    -- playlist: a concurrent transaction adding it to one finds the album
    -- through the link or list it can see, and its entries can be gone by the
    -- time a cascade fires this trigger. The track itself reads its album
    -- name, link, Spotify ID and listings, and marks itself on any of them.
    WHEN 'library_track' THEN ARRAY[
      $r$o->'album_media_item_id' IS DISTINCT FROM n->'album_media_item_id'$r$,
      $r$SELECT c.r->>'album_media_item_id' FROM c$r$,
      every_column, $r$SELECT c.r->>'media_item_id' FROM c$r$]
    WHEN 'track' THEN ARRAY[
      every_column, $r$SELECT c.r->>'album_media_item_id' FROM c
        UNION ALL SELECT c.r->>'track_media_item_id' FROM c$r$]
    -- Any source row gives the track the Last.fm source. Other rows of the
    -- track are not read, so a concurrent change to them leaves a mark.
    WHEN 'lastfm_track_source' THEN ARRAY[
      every_column, $r$SELECT c.r->>'track_media_item_id' FROM c$r$]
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
      ELSE format('SELECT mi.id FROM (SELECT DISTINCT id FROM marks) m
        JOIN {s}.media_item mi ON mi.id = m.id AND mi.in_library AND mi.media_type::text IN (%s)',
        CASE WHEN TG_TABLE_NAME = 'provider_reference' THEN $l$'album'$l$ ELSE $l$'album', 'track'$l$ END)
    END), '{s}.', quote_ident(TG_TABLE_SCHEMA) || '.');
  RETURN NULL;
END;
$$;--> statement-breakpoint
DO $$
DECLARE
  source record;
  operation text;
  trigger_name text;
BEGIN
  -- Compared columns: those an album's or a track's search rows read. The
  -- other tables keep the triggers of 0103.
  FOR source IN
    SELECT * FROM (VALUES
      ('playlist', 'id', 'id,name,kind,source'),
      ('library_track', 'media_item_id', 'media_item_id,album_media_item_id,album_name,spotify_track_id'),
      ('track_tag', 'media_item_id,tag_id', 'media_item_id,tag_id,in_browse'),
      ('lastfm_track_source', 'username,artist_key,track_key', 'username,artist_key,track_key,track_media_item_id')
    ) AS sources(table_name, key_columns, compared_columns)
  LOOP
    FOREACH operation IN ARRAY ARRAY['insert', 'update', 'delete'] LOOP
      -- Replaced in place: dropping a trigger would lock its table against
      -- reads until the migration commits.
      trigger_name := 'browse_search_mark_' || source.table_name || '_' || operation;
      EXECUTE format(
        'CREATE OR REPLACE TRIGGER %I AFTER %s ON %I REFERENCING %s
         FOR EACH STATEMENT EXECUTE FUNCTION mark_browse_search_dirty(%L, %L)',
        trigger_name, upper(operation), source.table_name, CASE operation
          WHEN 'insert' THEN 'NEW TABLE AS new_rows'
          WHEN 'delete' THEN 'OLD TABLE AS old_rows'
          ELSE 'OLD TABLE AS old_rows NEW TABLE AS new_rows'
        END, source.key_columns, source.compared_columns);
    END LOOP;
  END LOOP;
END;
$$;--> statement-breakpoint
-- Every library track is marked, so until the backfill renders them, searches
-- derive their rows live. Writes to the tables whose triggers were replaced
-- wait for this migration. A track that joins the library after this
-- statement reads and before the migration commits fires the function of
-- 0103, which marks no tracks, and stays unmarked until the backfill. Media
-- types are compared as text here and in the function: a new database runs
-- every migration in one transaction, and an enum value added in it cannot be
-- compared with until it commits.
INSERT INTO "browse_search_dirty" ("media_item_id")
SELECT "id" FROM "media_item" WHERE "media_type"::text = 'track' AND "in_library";
