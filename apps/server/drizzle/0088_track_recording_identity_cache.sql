SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- Track facets and the device feed both read effective recording identities.
-- Supplement their existing triggers only for evidence changes they miss.
CREATE FUNCTION mark_track_recording_identity_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  before_rows text;
  after_rows text;
  row_values text;
  targets text;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'provider_reference' THEN
      row_values := $q$SELECT id, media_item_id, provider, reference_type, external_id,
        jsonb_build_array(metadata->'verified', metadata->>'rejected',
          metadata->>'superseded', metadata->>'inferredByCore', metadata->>'manualOverride')
        FROM %s WHERE (provider = 'musicbrainz' AND reference_type = 'recording')
          OR (provider = 'lastfm' AND reference_type = 'recording-mbid')
          OR reference_type = 'musicbrainz-recording'
          OR (provider = 'musicbrainz-core' AND reference_type = 'recording')$q$;
      targets := 'SELECT media_item_id AS id FROM changes';
    WHEN 'provider_reference_override' THEN
      row_values := $q$SELECT id, media_item_id, external_id, created_at, updated_at
        FROM %s WHERE provider = 'musicbrainz' AND reference_type = 'recording'$q$;
      targets := 'SELECT media_item_id AS id FROM changes';
    WHEN 'lastfm_scrobble' THEN
      row_values := $q$SELECT username, artist_key, track_key, track_mbid FROM %s
        WHERE track_mbid ~* '^[[:space:]]*[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}[[:space:]]*$'$q$;
      targets := format($q$SELECT s.track_media_item_id AS id FROM changes c
        JOIN %I.lastfm_track_source s
          USING (username, artist_key, track_key)$q$,
        TG_TABLE_SCHEMA);
    ELSE
      RAISE EXCEPTION 'Unexpected recording identity trigger on %', TG_TABLE_NAME;
  END CASE;

  IF TG_OP = 'INSERT' THEN
    after_rows := format(row_values, 'new_rows');
    before_rows := format('SELECT * FROM (%s) AS empty_rows WHERE false', after_rows);
  ELSIF TG_OP = 'DELETE' THEN
    before_rows := format(row_values, 'old_rows');
    after_rows := format('SELECT * FROM (%s) AS empty_rows WHERE false', before_rows);
  ELSE
    before_rows := format(row_values, 'old_rows');
    after_rows := format(row_values, 'new_rows');
  END IF;

  EXECUTE format($q$
    WITH before_rows AS (%1$s), after_rows AS (%2$s),
    changes AS (
      (SELECT * FROM before_rows EXCEPT SELECT * FROM after_rows)
      UNION ALL
      (SELECT * FROM after_rows EXCEPT SELECT * FROM before_rows)
    ), tracks AS MATERIALIZED (
      SELECT DISTINCT lt.media_item_id AS id FROM (%3$s) AS changed
        JOIN %4$I.library_track lt ON lt.media_item_id = changed.id
    ), device_marks AS (
      INSERT INTO %4$I.device_dirty (entity, id)
        SELECT 'track', id FROM tracks WHERE %5$L = 'lastfm_scrobble'
    ), facet_mark AS (
      INSERT INTO %4$I.track_facet_dirty (transaction_id)
        SELECT txid_current() WHERE EXISTS (SELECT 1 FROM tracks)
        ON CONFLICT DO NOTHING RETURNING transaction_id
    )
    DELETE FROM %4$I.track_facet_dirty WHERE transaction_id IN (
      SELECT transaction_id FROM %4$I.track_facet_dirty
      WHERE transaction_id <> txid_current() AND EXISTS (SELECT 1 FROM facet_mark)
      ORDER BY transaction_id LIMIT 8 FOR UPDATE SKIP LOCKED
    )$q$, before_rows, after_rows, targets, TG_TABLE_SCHEMA, TG_TABLE_NAME);
  RETURN NULL;
END;
$$;--> statement-breakpoint

REVOKE EXECUTE ON FUNCTION mark_track_recording_identity_dirty() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER track_recording_identity_reference_update
AFTER UPDATE ON provider_reference REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION mark_track_recording_identity_dirty();--> statement-breakpoint

DO $$
DECLARE
  source text;
  operation text;
  transition text;
BEGIN
  FOREACH source IN ARRAY ARRAY['provider_reference_override', 'lastfm_scrobble'] LOOP
    FOREACH operation IN ARRAY ARRAY['insert', 'update', 'delete'] LOOP
      transition := CASE operation
        WHEN 'insert' THEN 'NEW TABLE AS new_rows'
        WHEN 'delete' THEN 'OLD TABLE AS old_rows'
        ELSE 'OLD TABLE AS old_rows NEW TABLE AS new_rows'
      END;
      EXECUTE format('CREATE TRIGGER %I AFTER %s ON %I REFERENCING %s
        FOR EACH STATEMENT EXECUTE FUNCTION mark_track_recording_identity_dirty()',
        'track_recording_identity_' || operation, operation, source, transition);
    END LOOP;
  END LOOP;
END;
$$;--> statement-breakpoint

-- Re-render only existing device rows that could gain or lose the provider.
-- The Track facet builder detects its changed query and rebuilds separately.
INSERT INTO device_dirty (entity, id)
SELECT 'track', r.id FROM device_row r
WHERE r.entity = 'track' AND r.id IN (
  SELECT media_item_id FROM provider_reference
  WHERE provider = 'musicbrainz'
    OR (provider = 'musicbrainz-core' AND reference_type = 'recording')
    OR (provider = 'lastfm' AND reference_type = 'recording-mbid')
    OR reference_type = 'musicbrainz-recording'
  UNION
  SELECT media_item_id FROM provider_reference_override
    WHERE provider = 'musicbrainz' AND reference_type = 'recording'
  UNION
  SELECT media_item_id FROM musicbrainz_core_match
    WHERE media_item_id IS NOT NULL AND status IN ('automatic', 'manual')
  UNION
  SELECT l.track_media_item_id FROM lastfm_track_source l
    JOIN lastfm_scrobble s USING (username, artist_key, track_key)
    WHERE nullif(btrim(s.track_mbid), '') IS NOT NULL
);
