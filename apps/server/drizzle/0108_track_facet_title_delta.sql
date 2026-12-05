SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "track_facet_title_delta" (
  "marker" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  "media_item_id" text NOT NULL,
  "value" text NOT NULL,
  "shift" smallint NOT NULL,
  CONSTRAINT "track_facet_title_delta_shift_check" CHECK ("shift" IN (-1, 1))
);
--> statement-breakpoint
CREATE TABLE "track_facet_blocking_dirty" (
  "transaction_id" bigint PRIMARY KEY NOT NULL
);
--> statement-breakpoint
-- Keep the old marker protocol so the current workers still see every write.
ALTER TABLE "track_facet_dirty" ADD COLUMN "title_only" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
INSERT INTO "track_facet_blocking_dirty" ("transaction_id")
SELECT "transaction_id" FROM "track_facet_dirty";
--> statement-breakpoint
-- A generic write still blocks the overlay when an earlier title-only write
-- in the same transaction has already inserted the legacy marker. BEFORE
-- INSERT runs even when that second marker hits ON CONFLICT DO NOTHING.
CREATE FUNCTION mark_track_facet_blocking_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  markers text := format('%I.track_facet_blocking_dirty', TG_TABLE_SCHEMA);
  writes integer;
BEGIN
  IF NEW.title_only THEN
    RETURN NEW;
  END IF;

  EXECUTE format('INSERT INTO %s (transaction_id) VALUES ($1) ON CONFLICT DO NOTHING', markers)
    USING NEW.transaction_id;
  GET DIAGNOSTICS writes = ROW_COUNT;
  IF writes > 0 THEN
    EXECUTE format('DELETE FROM %1$s WHERE transaction_id IN (
      SELECT transaction_id FROM %1$s WHERE transaction_id <> $1
      ORDER BY transaction_id LIMIT 8 FOR UPDATE SKIP LOCKED
    )', markers) USING NEW.transaction_id;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION mark_track_facet_blocking_dirty() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER track_facet_blocking_marker
BEFORE INSERT ON "track_facet_dirty" FOR EACH ROW
EXECUTE FUNCTION mark_track_facet_blocking_dirty();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mark_browse_cache_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  writes integer;
  writer bigint;
  markers text;
  from_rows text;
  key_columns text;
  media_id text;
  tag_id text;
  relevant text := 'true';
  differences text := 'true';
  changed boolean;
  title_only boolean := false;
BEGIN
  IF TG_ARGV[0] IS NULL OR TG_ARGV[0] NOT IN ('track_facet_dirty', 'album_facet_dirty', 'recording_browse_order_dirty', 'track_duplicate_dirty') THEN
    RAISE EXCEPTION 'Unexpected Browse cache marker table';
  END IF;
  markers := format('%I.%I', TG_TABLE_SCHEMA, TG_ARGV[0]);

  IF TG_TABLE_NAME = 'artist_provider_current_state' AND TG_OP <> 'TRUNCATE' THEN
    from_rows := CASE TG_OP
      WHEN 'INSERT' THEN 'SELECT NULL::text AS prior_id, latest_snapshot_id AS next_id FROM new_rows'
      WHEN 'DELETE' THEN 'SELECT latest_snapshot_id AS prior_id, NULL::text AS next_id FROM old_rows'
      ELSE 'SELECT old_rows.latest_snapshot_id AS prior_id, new_rows.latest_snapshot_id AS next_id
        FROM old_rows FULL JOIN new_rows USING (artist_id, provider)
        WHERE old_rows.latest_snapshot_id IS DISTINCT FROM new_rows.latest_snapshot_id'
    END;
    -- An edit of either referenced snapshot must serialize with this
    -- comparison. FOR KEY SHARE from the foreign key alone permits tag edits.
    -- A missing prior snapshot may signify an active snapshot deleted by FK.
    EXECUTE format('WITH changes AS MATERIALIZED (%2$s), locked_snapshots AS MATERIALIZED (
      SELECT s.id, %1$I.artist_profile_facet_tags(s.normalized_data->''tags'') AS tags
      FROM %1$I.artist_provider_snapshot s
      JOIN (SELECT prior_id AS id FROM changes UNION SELECT next_id FROM changes) wanted USING (id)
      ORDER BY s.id FOR SHARE OF s
    )
    SELECT EXISTS (
      SELECT 1 FROM changes
      LEFT JOIN locked_snapshots prior ON prior.id = changes.prior_id
      LEFT JOIN locked_snapshots next ON next.id = changes.next_id
      WHERE (changes.prior_id IS NOT NULL AND prior.id IS NULL)
        OR (changes.next_id IS NOT NULL AND next.id IS NULL)
        OR coalesce(prior.tags, ''[]''::jsonb) IS DISTINCT FROM coalesce(next.tags, ''[]''::jsonb)
    )', TG_TABLE_SCHEMA, from_rows) INTO changed;
    IF NOT changed THEN
      RETURN NULL;
    END IF;
  ELSIF TG_TABLE_NAME = 'artist_provider_snapshot' AND TG_OP = 'UPDATE' THEN
    -- Do not gate writes on mutable current state or credits. A concurrent
    -- write could publish this snapshot or attach its artist to a track.
    EXECUTE format('SELECT EXISTS (
      SELECT 1 FROM old_rows FULL JOIN new_rows USING (id)
      WHERE %1$I.artist_profile_facet_tags(old_rows.normalized_data->''tags'')
        IS DISTINCT FROM %1$I.artist_profile_facet_tags(new_rows.normalized_data->''tags'')
    )', TG_TABLE_SCHEMA) INTO changed;
    IF NOT changed THEN
      RETURN NULL;
    END IF;
  ELSIF TG_NARGS > 1 THEN
    IF TG_OP = 'UPDATE' THEN
      SELECT string_agg(format('%I', field), ', ')
        INTO key_columns FROM unnest(string_to_array(TG_ARGV[1], ',')) AS field;
      from_rows := format('old_rows FULL JOIN new_rows USING (%s)', key_columns);
      -- Track visibility reads legacyHidden. The vocabulary additionally
      -- counts the presence of spotifyTrackSearch as a source.
      SELECT string_agg(CASE WHEN TG_TABLE_NAME = 'media_item' AND field = 'metadata' THEN
        '(old_rows.metadata->>''legacyHidden'' IS NOT DISTINCT FROM ''true'')
          IS DISTINCT FROM (new_rows.metadata->>''legacyHidden'' IS NOT DISTINCT FROM ''true'')'
        || CASE WHEN TG_ARGV[0] = 'album_facet_dirty' THEN
          ' OR (old_rows.metadata->''browse'') IS DISTINCT FROM (new_rows.metadata->''browse'')'
          WHEN TG_ARGV[0] = 'track_facet_dirty' THEN
          ' OR coalesce(old_rows.metadata ? ''spotifyTrackSearch'', false)
            IS DISTINCT FROM coalesce(new_rows.metadata ? ''spotifyTrackSearch'', false)'
          ELSE '' END
        ELSE format('old_rows.%1$I IS DISTINCT FROM new_rows.%1$I', field) END, ' OR ')
        INTO differences FROM unnest(string_to_array(TG_ARGV[2], ',')) AS field;
    ELSIF TG_OP = 'INSERT' THEN
      from_rows := 'new_rows';
    ELSE
      from_rows := 'old_rows';
    END IF;

    IF TG_TABLE_NAME = 'media_item' AND TG_ARGV[0] = 'album_facet_dirty' THEN
      relevant := CASE TG_OP
        WHEN 'UPDATE' THEN '(old_rows.media_type = ''album'' OR new_rows.media_type = ''album'')'
        WHEN 'INSERT' THEN 'new_rows.media_type = ''album'''
        ELSE 'old_rows.media_type = ''album'''
      END;
    ELSIF TG_TABLE_NAME = 'media_item' THEN
      relevant := CASE TG_OP
        WHEN 'UPDATE' THEN '(old_rows.media_type = ''track'' OR new_rows.media_type = ''track'')'
        WHEN 'INSERT' THEN 'new_rows.media_type = ''track'''
        ELSE 'old_rows.media_type = ''track'''
      END;
      -- Release lookups and retained Last.fm peer matching follow extension
      -- rows by ID, even if an existing media item's type is inconsistent.
      media_id := CASE TG_OP
        WHEN 'UPDATE' THEN 'coalesce(old_rows.id, new_rows.id)'
        WHEN 'INSERT' THEN 'new_rows.id'
        ELSE 'old_rows.id'
      END;
      relevant := format('(%s OR EXISTS (SELECT 1 FROM %I.album WHERE media_item_id = %s)
        OR EXISTS (SELECT 1 FROM %I.library_track WHERE media_item_id = %s))',
        relevant, TG_TABLE_SCHEMA, media_id, TG_TABLE_SCHEMA, media_id);
    ELSIF TG_TABLE_NAME = 'media_credit' AND TG_ARGV[0] <> 'album_facet_dirty' THEN
      relevant := CASE TG_OP
        WHEN 'UPDATE' THEN 'coalesce(old_rows.role, new_rows.role) = ''artist'''
        WHEN 'INSERT' THEN 'new_rows.role = ''artist'''
        ELSE 'old_rows.role = ''artist'''
      END;
    ELSIF TG_TABLE_NAME = 'media_item_tag' THEN
      tag_id := CASE TG_OP
        WHEN 'UPDATE' THEN 'coalesce(old_rows.tag_id, new_rows.tag_id)'
        WHEN 'INSERT' THEN 'new_rows.tag_id'
        ELSE 'old_rows.tag_id'
      END;
      -- A cascading tag delete may have already removed the tag. Mark that
      -- case conservatively because the missing tag could have been an album tag.
      relevant := format('NOT EXISTS (SELECT 1 FROM %I.tag
        WHERE tag.id = %s AND tag.media_type = ''film'')', TG_TABLE_SCHEMA, tag_id);
    ELSIF TG_TABLE_NAME = 'provider_reference' AND TG_ARGV[0] = 'track_facet_dirty' THEN
      -- The vocabulary holds the providers of tracks only. A track removed
      -- with its references is marked by its own row.
      media_id := CASE TG_OP
        WHEN 'UPDATE' THEN '(old_rows.media_item_id, new_rows.media_item_id)'
        WHEN 'INSERT' THEN '(new_rows.media_item_id)'
        ELSE '(old_rows.media_item_id)'
      END;
      relevant := format('EXISTS (SELECT 1 FROM %I.library_track WHERE media_item_id IN %s)',
        TG_TABLE_SCHEMA, media_id);
    END IF;

    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE (%s) AND %s)',
      from_rows, differences, relevant) INTO changed;
    IF NOT changed THEN
      RETURN NULL;
    END IF;
  END IF;

  -- The default Tracks vocabulary reads each member's own title. An album
  -- title can also supply other tracks' Album value, so exclude both ways
  -- an edited row could be an album. Last.fm and mixed changes stay dirty.
  -- Compare the other columns together so newly added fields are conservative.
  IF TG_NAME = 'track_facet_media_item_update' AND TG_TABLE_NAME = 'media_item'
    AND TG_OP = 'UPDATE' AND TG_ARGV[0] = 'track_facet_dirty' THEN
    EXECUTE format($q$
      WITH edits AS MATERIALIZED (
        SELECT prior.id AS prior_id, next.id AS next_id,
          prior.title AS prior_title, next.title AS next_title,
          next.media_type, next.in_library, next.source_label,
          next.metadata->>'legacyHidden' AS hidden,
          to_jsonb(prior) - 'title' - 'updated_at' AS prior_values,
          to_jsonb(next) - 'title' - 'updated_at' AS next_values
        FROM old_rows prior FULL JOIN new_rows next USING (id)
        WHERE (to_jsonb(prior) - 'updated_at') IS DISTINCT FROM
          (to_jsonb(next) - 'updated_at')
        -- One extra row is enough to choose the ordinary invalidation path.
        LIMIT 65
      ), eligible AS MATERIALIZED (
        SELECT CASE WHEN (SELECT count(*) FROM edits) BETWEEN 1 AND 64
          THEN NOT EXISTS (
            SELECT 1 FROM edits
            WHERE prior_id IS NULL OR next_id IS NULL
              OR prior_values IS DISTINCT FROM next_values
              OR media_type IS DISTINCT FROM 'track' OR in_library IS NOT TRUE
              OR source_label IS NOT DISTINCT FROM 'lastfm'
              OR hidden IS NOT DISTINCT FROM 'true'
              OR NOT EXISTS (SELECT 1 FROM %1$I.library_track
                WHERE media_item_id = next_id OFFSET 0)
              OR EXISTS (SELECT 1 FROM %1$I.album
                WHERE media_item_id = next_id OFFSET 0)
              OR EXISTS (SELECT 1 FROM %1$I.library_track
                WHERE album_media_item_id = next_id OFFSET 0)
          )
          ELSE false END AS title_only
      ), deltas AS (
        INSERT INTO %1$I.track_facet_title_delta (media_item_id, value, shift)
        SELECT next_id, delta.value, delta.shift
        FROM edits CROSS JOIN eligible
        CROSS JOIN LATERAL (VALUES
          (prior_title, -1::smallint), (next_title, 1::smallint)
        ) AS delta(value, shift)
        WHERE eligible.title_only AND delta.value <> ''
      )
      SELECT title_only FROM eligible
    $q$, TG_TABLE_SCHEMA) INTO title_only;
  END IF;

  writer := txid_current();
  IF title_only THEN
    EXECUTE format('INSERT INTO %s (transaction_id, title_only) VALUES ($1, true)
      ON CONFLICT DO NOTHING', markers) USING writer;
  ELSE
    EXECUTE format('INSERT INTO %s (transaction_id) VALUES ($1) ON CONFLICT DO NOTHING', markers)
      USING writer;
  END IF;
  GET DIAGNOSTICS writes = ROW_COUNT;
  IF writes > 0 THEN
    EXECUTE format('DELETE FROM %1$s WHERE transaction_id IN (
      SELECT transaction_id FROM %1$s WHERE transaction_id <> $1
      ORDER BY transaction_id LIMIT 8 FOR UPDATE SKIP LOCKED
    )', markers) USING writer;
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
-- Hash indexes avoid a B-tree text key's length limit. Readers also compare
-- the exact title so that a hash collision cannot change the suggestions.
CREATE INDEX "track_facet_value_title_hash_idx" ON "track_facet_value" (md5("value"))
  WHERE "field" = 'title';
--> statement-breakpoint
CREATE INDEX "track_facet_value_lower_title_hash_idx" ON "track_facet_value" (md5(lower("value")))
  WHERE "field" = 'title';
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    GRANT SELECT, DELETE ON track_facet_title_delta, track_facet_blocking_dirty TO media_runtime;
    -- The publisher locks visible blockers before pruning them.
    GRANT UPDATE (transaction_id) ON track_facet_blocking_dirty TO media_runtime;
  END IF;
END;
$$;
