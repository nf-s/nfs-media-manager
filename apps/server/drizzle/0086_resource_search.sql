CREATE TABLE "resource_search" (
	"kind" text NOT NULL,
	"id" text NOT NULL,
	"grp" text NOT NULL,
	"source" text NOT NULL,
	"title" text NOT NULL,
	"title_key" text NOT NULL,
	"title_squash" text DEFAULT '' NOT NULL,
	"title_order" bigint DEFAULT 0 NOT NULL,
	"creator_key" text DEFAULT '' NOT NULL,
	"alt_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"alt_keys" text[] DEFAULT '{}'::text[] NOT NULL,
	"search_text" text NOT NULL,
	"in_library" boolean NOT NULL,
	"plays" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resource_search_kind_id_pk" PRIMARY KEY("kind","id")
);
--> statement-breakpoint
CREATE TABLE "resource_search_dirty" (
	"key" bigserial PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resource_search_state" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"built_at" timestamp with time zone,
	"sweep_source" text,
	"sweep_after" text,
	"swept_at" timestamp with time zone,
	CONSTRAINT "resource_search_state_singleton" CHECK ("resource_search_state"."id")
);
--> statement-breakpoint
CREATE INDEX "resource_search_text_idx" ON "resource_search" USING gin ("search_text" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "resource_search_library_text_idx" ON "resource_search" USING gin ("search_text" gin_trgm_ops) WHERE "resource_search"."in_library";--> statement-breakpoint
CREATE INDEX "resource_search_source_id_idx" ON "resource_search" USING btree ("source","id");--> statement-breakpoint
-- No row is built here: a null built_at makes the first maintenance runs
-- sweep every source until the index is complete. pg_trgm comes from 0028.
INSERT INTO "resource_search_state" ("id") VALUES (true);--> statement-breakpoint
-- The triggers lock existing tables: fail rather than queue behind a long
-- write while blocking the writes behind this migration.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Each statement on a table a search row reads appends one mark per distinct
-- source row (source, id) whose rows it may change; resource-search-index.ts
-- renders them. Over-marking is safe: a render writes only rows that differ.
-- The sweep corrects anything missed, including TRUNCATE, which has no
-- trigger.
--
-- Arguments, as for mark_device_dirty() (0080_device_feed.sql): the key
-- columns that pair the old and new rows of an update, and the columns read.
-- Each rule of a table is a pair: when the row differs (in `o` and `n`, the
-- old and new rows as jsonb; an inserted or deleted row always does), and the
-- marks it makes, read from `c`, the old and new versions of the differing
-- rows as `c.r`. An update that changes no compared value, and an upsert that
-- inserts nothing, mark nothing. Every statement runs through EXECUTE so it
-- is planned for the rows of this write, with JIT off.
CREATE FUNCTION mark_resource_search_dirty() RETURNS trigger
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
  archived_changed constant text := $r$(o->'metadata'->>'legacyHidden' IS NOT DISTINCT FROM 'true')
    IS DISTINCT FROM (n->'metadata'->>'legacyHidden' IS NOT DISTINCT FROM 'true')$r$;
  -- Placeholder tracks whose redundancy test (redundantLastfmTrackIds,
  -- track-values.ts) reads the track in column %L of `c.r` as a linked peer.
  linked_placeholders constant text := $r$SELECT 'media', s.track_media_item_id FROM c
    JOIN {s}.lastfm_track_link l ON l.track_media_item_id = c.r->>%1$L
    JOIN {s}.lastfm_track_source s
      ON (s.username, s.artist_key, s.track_key) = (l.username, l.artist_key, l.track_key)$r$;
  -- Playlists and collections holding the item in column %L of `c.r`.
  holding_playlists constant text := $r$SELECT 'playlist', pi.playlist_id FROM c
    JOIN {s}.playlist_item pi ON pi.media_item_id = c.r->>%1$L$r$;
  -- Artists and people credited on the item in column %L of `c.r`.
  credited_artists constant text := $r$SELECT 'artist', mc.artist_id FROM c
    JOIN {s}.media_credit mc ON mc.media_item_id = c.r->>%1$L$r$;
BEGIN
  rules := CASE TG_TABLE_NAME
    WHEN 'media_item' THEN ARRAY[
      $r$o->'title' IS DISTINCT FROM n->'title' OR o->'original_title' IS DISTINCT FROM n->'original_title'
        OR o->'media_type' IS DISTINCT FROM n->'media_type' OR o->'in_library' IS DISTINCT FROM n->'in_library'
        OR o->'source_label' IS DISTINCT FROM n->'source_label'
        OR o->'metadata'->'browse'->'scrobbles' IS DISTINCT FROM n->'metadata'->'browse'->'scrobbles'
        OR $r$ || archived_changed,
      $r$SELECT 'media', c.r->>'id' FROM c$r$,
      -- Membership and visibility: the artists and people credited on it,
      -- the playlists and collections holding it, the playlists holding an
      -- album's tracks (playlistAlbumMembers), the people a film observation
      -- names, and the placeholder tracks it is a linked peer of.
      $r$o->'in_library' IS DISTINCT FROM n->'in_library'
        OR o->'media_type' IS DISTINCT FROM n->'media_type' OR $r$ || archived_changed,
      format(credited_artists, 'id') || ' UNION ALL ' || format(holding_playlists, 'id') || $r$
        UNION ALL SELECT 'playlist', pi.playlist_id FROM c JOIN {s}.library_track lt ON lt.album_media_item_id = c.r->>'id'
          JOIN {s}.playlist_item pi ON pi.media_item_id = lt.media_item_id
        UNION ALL SELECT 'playlist', pi.playlist_id FROM c JOIN {s}.track t ON t.album_media_item_id = c.r->>'id'
          JOIN {s}.playlist_item pi ON pi.media_item_id = t.track_media_item_id
        UNION ALL SELECT 'artist', o.target_id FROM c JOIN {s}.catalog_observation o
          ON o.subject_kind = 'film' AND o.subject_id = c.r->>'id' AND o.target_kind = 'person'
        UNION ALL $r$ || format(linked_placeholders, 'id'),
      -- An edition's title is an alternate name of the album it is an edition of.
      $r$o->'title' IS DISTINCT FROM n->'title'$r$,
      $r$SELECT 'media', a.edition_of_id FROM c JOIN {s}.album a ON a.media_item_id = c.r->>'id'$r$]
    WHEN 'album' THEN ARRAY[
      every_column, $r$SELECT 'media', c.r->>'media_item_id' FROM c
        UNION ALL SELECT 'media', c.r->>'edition_of_id' FROM c$r$,
      -- An album row makes its credits music and its item an album member.
      appears_or_disappears,
      format(credited_artists, 'media_item_id') || ' UNION ALL ' || format(holding_playlists, 'media_item_id')]
    WHEN 'film' THEN ARRAY[
      every_column, $r$SELECT 'media', c.r->>'media_item_id' FROM c
        UNION ALL $r$ || format(holding_playlists, 'media_item_id')]
    WHEN 'library_track' THEN ARRAY[
      every_column, $r$SELECT 'media', c.r->>'media_item_id' FROM c$r$,
      -- A library track makes its credits music; its album makes it an
      -- album member of the playlists holding it.
      $r$o->'album_media_item_id' IS DISTINCT FROM n->'album_media_item_id'$r$,
      format(credited_artists, 'media_item_id') || ' UNION ALL ' || format(holding_playlists, 'media_item_id'),
      $r$o->'spotify_track_id' IS DISTINCT FROM n->'spotify_track_id'$r$,
      format(linked_placeholders, 'media_item_id')]
    WHEN 'track' THEN ARRAY[
      every_column, $r$SELECT 'media', c.r->>'track_media_item_id' FROM c
        UNION ALL $r$ || format(holding_playlists, 'track_media_item_id') || ' UNION ALL '
        || format(linked_placeholders, 'track_media_item_id')]
    WHEN 'media_credit' THEN ARRAY[
      every_column, $r$SELECT 'media', c.r->>'media_item_id' FROM c
        UNION ALL SELECT 'artist', c.r->>'artist_id' FROM c$r$]
    WHEN 'artist' THEN ARRAY[
      -- Its own rows and those of the artist it is (or was) merged into,
      -- which keeps its name and its addition.
      every_column, $r$SELECT 'artist', c.r->>'id' FROM c
        UNION ALL SELECT 'artist', c.r->>'merged_into_id' FROM c$r$,
      $r$o->'name' IS DISTINCT FROM n->'name'$r$,
      $r$SELECT 'media', mc.media_item_id FROM c JOIN {s}.media_credit mc ON mc.artist_id = c.r->>'id'$r$]
    WHEN 'catalog_observation' THEN ARRAY[
      every_column, $r$SELECT 'artist', observed.id FROM c
        CROSS JOIN LATERAL (SELECT c.r->>'target_id' AS id
          UNION ALL SELECT a.merged_into_id FROM {s}.artist a WHERE a.id = c.r->>'target_id') observed
        WHERE c.r->>'target_kind' IN ('artist', 'person')$r$]
    WHEN 'catalog_native_addition' THEN ARRAY[
      every_column, $r$SELECT 'artist', c.r->>'target_id' FROM c WHERE c.r->>'target_kind' = 'person'$r$]
    WHEN 'playlist' THEN ARRAY[
      every_column, $r$SELECT 'playlist', c.r->>'id' FROM c$r$]
    WHEN 'playlist_item' THEN ARRAY[
      -- A placeholder track in a playlist is not redundant.
      every_column, $r$SELECT 'playlist', c.r->>'playlist_id' FROM c
        UNION ALL SELECT 'media', c.r->>'media_item_id' FROM c$r$]
    WHEN 'library_playlist' THEN ARRAY[
      every_column, $r$SELECT 'library_playlist', c.r->>'id' FROM c$r$]
    WHEN 'subscription_source' THEN ARRAY[
      every_column, $r$SELECT 'subscription_source', c.r->>'id' FROM c$r$,
      -- Its items show its title and are in the library while it is subscribed.
      $r$o->'title' IS DISTINCT FROM n->'title' OR o->'subscribed' IS DISTINCT FROM n->'subscribed'$r$,
      $r$SELECT 'subscription_item', i.id FROM c JOIN {s}.subscription_item i ON i.source_id = c.r->>'id'$r$]
    WHEN 'subscription_item' THEN ARRAY[
      every_column, $r$SELECT 'subscription_item', c.r->>'id' FROM c$r$]
    WHEN 'lastfm_track_source' THEN ARRAY[
      every_column, $r$SELECT 'media', c.r->>'track_media_item_id' FROM c$r$]
    WHEN 'lastfm_track_link' THEN ARRAY[
      every_column, $r$SELECT 'media', s.track_media_item_id FROM c JOIN {s}.lastfm_track_source s
        ON (s.username, s.artist_key, s.track_key) = (c.r->>'username', c.r->>'artist_key', c.r->>'track_key')$r$]
  END;
  IF rules IS NULL OR TG_NARGS <> 2 THEN
    RAISE EXCEPTION 'Unexpected resource search trigger on %', TG_TABLE_NAME;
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

  EXECUTE replace(format('WITH pairs AS MATERIALIZED (%s), marks(source, id) AS (%s)
    INSERT INTO {s}.resource_search_dirty (source, id)
    SELECT DISTINCT source, id FROM marks WHERE source IS NOT NULL AND id IS NOT NULL AND id <> %L',
    pairs, marks, ''), '{s}.', quote_ident(TG_TABLE_SCHEMA) || '.');
  RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION mark_resource_search_dirty() FROM PUBLIC;--> statement-breakpoint
DO $$
DECLARE
  source record;
  operation text;
  transition text;
BEGIN
  -- Compared columns: those a search row reads.
  FOR source IN
    SELECT * FROM (VALUES
      ('media_item', 'id', 'id,media_type,title,original_title,in_library,source_label,metadata'),
      ('album', 'media_item_id', 'media_item_id,edition_of_id'),
      ('film', 'media_item_id', 'media_item_id'),
      ('library_track', 'media_item_id', 'media_item_id,scrobble_count,album_media_item_id,album_name,spotify_track_id'),
      ('track', 'id', 'id,album_media_item_id,track_media_item_id'),
      ('media_credit', 'media_item_id,artist_id,role', 'media_item_id,artist_id,role,billing_order'),
      ('artist', 'id', 'id,name,sort_name,merged_into_id,scrobble_count,added_to_library'),
      ('catalog_observation', 'id', 'id,target_kind,target_id,subject_kind,subject_id'),
      ('catalog_native_addition', 'target_kind,target_id', 'target_kind,target_id'),
      ('playlist', 'id', 'id,name,owner_name,kind,added_to_library,source,catalog_provider'),
      ('playlist_item', 'playlist_id,media_item_id', 'playlist_id,media_item_id'),
      ('library_playlist', 'id', 'id,name,type,deleted_at'),
      ('subscription_source', 'id', 'id,type,title,handle,subscribed,added_to_library'),
      ('subscription_item', 'id', 'id,source_id,type,title,artists,added_to_library'),
      ('lastfm_track_source', 'username,artist_key,track_key', 'username,artist_key,track_key,track_media_item_id,manually_matched'),
      ('lastfm_track_link', 'username,artist_key,track_key,track_media_item_id', 'username,artist_key,track_key,track_media_item_id,strategy')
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
         FOR EACH STATEMENT EXECUTE FUNCTION mark_resource_search_dirty(%L, %L)',
        'resource_search_mark_' || source.table_name || '_' || operation, upper(operation),
        source.table_name, transition, source.key_columns, source.compared_columns);
    END LOOP;
  END LOOP;
END;
$$;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    -- The triggers of writers running as the runtime append marks; the
    -- render reads and deletes them.
    GRANT SELECT, INSERT, DELETE ON resource_search_dirty TO media_runtime;
    GRANT USAGE ON SEQUENCE resource_search_dirty_key_seq TO media_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON resource_search TO media_runtime;
    -- The index service creates the state row again if it is missing.
    GRANT SELECT, INSERT, UPDATE ON resource_search_state TO media_runtime;
  END IF;
END;
$$;
