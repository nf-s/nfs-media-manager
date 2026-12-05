CREATE TABLE "film_facet_dirty" (
	"transaction_id" bigint PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "film_facet_state" (
	"singleton" boolean PRIMARY KEY NOT NULL,
	"builder" text NOT NULL,
	"ready" boolean DEFAULT false NOT NULL,
	"maintenance_only" boolean DEFAULT false NOT NULL,
	"retry_after" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "film_facet_value" (
	"field" text NOT NULL,
	"rank" bigint NOT NULL,
	"value" text NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "film_facet_value_field_rank_pk" PRIMARY KEY("field","rank")
);
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- The scheduler can build the first generation without blocking a request.
INSERT INTO film_facet_state (singleton, builder, maintenance_only)
VALUES (true, '', true);
--> statement-breakpoint
-- Observe only rows that can affect this library. The generic Tracks cache
-- marker and its title journal are independent.
CREATE FUNCTION mark_media_facet_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  library text := TG_ARGV[0];
  marker_table text;
  transition_rows text;
  entity_ids text;
  relevant text := 'true';
  differences text := 'true';
  affected boolean;
  writer bigint;
  writes integer;
BEGIN
  IF library IS NULL OR library NOT IN ('album', 'film') THEN
    RAISE EXCEPTION 'Unexpected media facet library';
  END IF;
  marker_table := format('%I.%I', TG_TABLE_SCHEMA, library || '_facet_dirty');

  IF TG_OP <> 'TRUNCATE' THEN
    IF TG_OP = 'UPDATE' THEN
      SELECT format('old_rows FULL JOIN new_rows USING (%s)', string_agg(format('%I', key), ', '))
        INTO transition_rows FROM unnest(string_to_array(TG_ARGV[1], ',')) AS key;
      SELECT string_agg(
        CASE WHEN field = 'metadata' THEN
          '(old_rows.metadata->>''legacyHidden'' IS NOT DISTINCT FROM ''true'')
            IS DISTINCT FROM (new_rows.metadata->>''legacyHidden'' IS NOT DISTINCT FROM ''true'')
            OR (old_rows.metadata->''browse'') IS DISTINCT FROM (new_rows.metadata->''browse'')'
          || CASE WHEN library = 'album' THEN
            ' OR (old_rows.metadata->''plugin.musicbrainz-core.seriesCredits''->''credits'')
              IS DISTINCT FROM (new_rows.metadata->''plugin.musicbrainz-core.seriesCredits''->''credits'')'
          ELSE '' END
        ELSE format('old_rows.%1$I IS DISTINCT FROM new_rows.%1$I', field)
        END, ' OR ')
        INTO differences FROM unnest(string_to_array(TG_ARGV[2], ',')) AS field;
    ELSE
      transition_rows := CASE WHEN TG_OP = 'INSERT' THEN 'new_rows' ELSE 'old_rows' END;
    END IF;

    IF TG_TABLE_NAME IN ('media_item', 'tag', 'tag_ancestor') THEN
      relevant := CASE TG_OP
        WHEN 'UPDATE' THEN format('%L IN (old_rows.media_type::text, new_rows.media_type::text)', library)
        WHEN 'INSERT' THEN format('new_rows.media_type::text = %L', library)
        ELSE format('old_rows.media_type::text = %L', library)
      END;
    ELSIF nullif(TG_ARGV[3], '') IS NOT NULL THEN
      entity_ids := CASE TG_OP
        WHEN 'UPDATE' THEN format('(old_rows.%1$I, new_rows.%1$I)', TG_ARGV[3])
        WHEN 'INSERT' THEN format('(new_rows.%I)', TG_ARGV[3])
        ELSE format('(old_rows.%I)', TG_ARGV[3])
      END;
      -- A cascading delete may no longer see its parent. Deleting the
      -- media_item itself also invalidates the previous library.
      relevant := format('EXISTS (SELECT 1 FROM %I.media_item m
        WHERE m.id IN %s AND m.media_type = %L)', TG_TABLE_SCHEMA, entity_ids, library);
    END IF;

    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE (%s) AND (%s))',
      transition_rows, differences, relevant) INTO affected;
    IF NOT affected THEN
      RETURN NULL;
    END IF;
  END IF;

  writer := txid_current();
  EXECUTE format('INSERT INTO %s (transaction_id) VALUES ($1) ON CONFLICT DO NOTHING', marker_table)
    USING writer;
  GET DIAGNOSTICS writes = ROW_COUNT;
  IF writes > 0 THEN
    -- A later marker invalidates any generation that could see an older one.
    EXECUTE format('DELETE FROM %1$s WHERE transaction_id IN (
      SELECT transaction_id FROM %1$s WHERE transaction_id <> $1
      ORDER BY transaction_id LIMIT 8 FOR UPDATE SKIP LOCKED)', marker_table) USING writer;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DO $$
DECLARE
  source record;
  prefix text;
  event text;
  transition_clause text;
BEGIN
  FOR source IN
    SELECT * FROM (VALUES
      ('film', 'media_item', 'id', 'id,media_type,in_library,title,summary,source_label,metadata', NULL),
      ('film', 'tag', 'id', 'id,media_type,name,hidden', NULL),
      ('film', 'tag_ancestor', 'media_type,descendant_key,ancestor_key', 'media_type,descendant_key,ancestor_key', NULL),
      ('film', 'artist', 'id', 'id,name', NULL),
      ('film', 'playlist', 'id', 'id,name,kind', NULL),
      ('film', 'film', 'media_item_id', 'media_item_id,source_kind,watched', 'media_item_id'),
      ('film', 'media_item_tag', 'media_item_id,tag_id', 'media_item_id,tag_id', 'media_item_id'),
      ('film', 'media_credit', 'media_item_id,artist_id,role', 'media_item_id,artist_id,role', 'media_item_id'),
      ('film', 'playlist_item', 'playlist_id,media_item_id', 'playlist_id,media_item_id', 'media_item_id'),
      ('film', 'provider_reference', 'id', 'id,media_item_id,provider,reference_type,external_id', 'media_item_id'),
      ('album', 'media_item', 'id', 'id,media_type,title,summary,source_label,metadata', NULL),
      ('album', 'film', 'media_item_id', 'media_item_id,source_kind,watched', 'media_item_id'),
      ('album', 'media_credit', 'media_item_id,artist_id,role', 'media_item_id,artist_id,role,billing_order', 'media_item_id'),
      ('album', 'provider_reference', 'id', 'id,media_item_id,provider,reference_type,external_id', 'media_item_id')
    ) AS sources(library, table_name, key_columns, compared_columns, parent_column)
  LOOP
    prefix := source.library || '_facet_' || source.table_name;
    FOREACH event IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
    LOOP
      transition_clause := CASE event
        WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows'
        WHEN 'UPDATE' THEN 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows'
        WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows'
        ELSE ''
      END;
      IF source.library = 'album' THEN
        EXECUTE format('DROP TRIGGER %I ON %I',
          CASE WHEN event = 'TRUNCATE' THEN prefix ELSE prefix || '_' || lower(event) END,
          source.table_name);
      END IF;
      EXECUTE format('CREATE TRIGGER %I AFTER %s ON %I %s FOR EACH STATEMENT
        EXECUTE FUNCTION mark_media_facet_dirty(%L, %L, %L, %L)',
        CASE WHEN event = 'TRUNCATE' THEN prefix ELSE prefix || '_' || lower(event) END,
        event, source.table_name, transition_clause,
        source.library, source.key_columns, source.compared_columns, coalesce(source.parent_column, ''));
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    GRANT SELECT, UPDATE, DELETE ON film_facet_dirty TO media_runtime;
    GRANT SELECT, INSERT, UPDATE ON film_facet_state TO media_runtime;
    GRANT SELECT, INSERT, DELETE ON film_facet_value TO media_runtime;
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION mark_media_facet_dirty() FROM PUBLIC;
--> statement-breakpoint
-- Billing position can affect whether a retained Album credit is displayed.
INSERT INTO album_facet_dirty (transaction_id) VALUES (txid_current())
ON CONFLICT DO NOTHING;
