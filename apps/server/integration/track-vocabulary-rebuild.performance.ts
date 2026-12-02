import { trackSourceLabels } from '@repo/schemas/tracks'
import { sql } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { pool, database, logQuery, checkBudget } =
  createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

it('publishes Tracks suggestions from repeated recording evidence and retains a concurrent invalidation', async () => {
  const { listBrowseFacets, refreshTrackFacetVocabularyForMaintenance } =
    await import('@/services/browse')
  const { recordingMbidCandidates } =
    await import('@/services/effective-recording-mbid')
  const { redundantLastfmTrackIdsForMaintenance, trackProviderRows } =
    await import('@/services/track-values')

  await pool.query(`
    insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
    select 'fixture-listener', 'credit-' || (n % 970), 'name-' || n || '-' || alias, 'track-' || n
    from generate_series(1, 6000) n cross join generate_series(1, 2) alias;
    insert into lastfm_scrobble
      (id, username, listened_at, artist_name, track_name, artist_key, track_key, track_mbid, created_at)
    select concat('play-', n, '-', alias, '-', play), 'fixture-listener',
      timestamp '2024-01-01' + play * interval '1 minute', 'Fixture credit',
      'Fixture recording', 'credit-' || (n % 970), 'name-' || n || '-' || alias,
      case when n = 2 and alias = 2 then 'fedcba00-0000-4000-8000-000000000002'
           when n = 3 and play = 30 then 'invalid'
           else ' ABCDEF00-0000-4000-8000-' || lpad(n::text, 12, '0') || ' ' end,
      timestamp '2024-01-01' + play * interval '1 minute'
    from generate_series(1, 6000) n cross join generate_series(1, 2) alias
    cross join generate_series(1, 30) play;
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id, metadata)
    values
      ('rejected-recording', 'track-4', 'lastfm', 'recording-mbid',
       ' ABCDEF00-0000-4000-8000-000000000004 ', '{"rejected":true}'),
      ('unrelated-rejection', 'track-5', 'lastfm', 'recording-mbid',
       'abcdef00-0000-4000-8000-000000000004', '{"rejected":true}');
    insert into tag (id, media_type, name, kind)
    values ('fixture-vocabulary-tag', 'album', 'Fixture Style', 'genre');
    insert into track_tag (media_item_id, tag_id, sonovault, verified)
    values ('track-3', 'fixture-vocabulary-tag', true, true);
    insert into media_item (id, slug, media_type, title, source_label)
    select 'fixture-placeholder-' || n, 'fixture-placeholder-' || n, 'track',
      'Fixture placeholder ' || n, 'lastfm'
    from generate_series(1, 4) n;
    insert into library_track (media_item_id)
    select id from media_item where id like 'fixture-placeholder-%';
    update library_track set spotify_track_id = 'FIXTUREPLAYABLE'
    where media_item_id = 'track-7001';
    insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id, manually_matched)
    select 'fixture-listener', 'fixture-placeholder-credit', 'fixture-placeholder-' || n,
      'fixture-placeholder-' || n, n = 2
    from generate_series(1, 4) n;
    insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
    values ('fixture-listener', 'fixture-placeholder-credit', 'unmatched alias', 'fixture-placeholder-3');
    insert into lastfm_track_link (username, artist_key, track_key, track_media_item_id, strategy)
    select 'fixture-listener', 'fixture-placeholder-credit', 'fixture-placeholder-' || n,
      'track-7001', 'exact'
    from generate_series(1, 4) n;
    insert into track (id, album_media_item_id, track_media_item_id, title, position)
    values ('fixture-native-track', 'album-1', 'fixture-placeholder-4', 'Native fixture recording', 1);
    insert into track_facet_state (singleton, builder, ready, maintenance_only)
    values (true, current_user || ':obsolete-fixture', true, true)
    on conflict (singleton) do update set builder = excluded.builder, ready = true,
      maintenance_only = true, retry_after = clock_timestamp();
    delete from track_facet_dirty;
  `)
  await pool.query('vacuum analyze lastfm_scrobble')
  await pool.query('vacuum analyze lastfm_track_source')
  await pool.query('vacuum analyze provider_reference')

  const visibility = await checkBudget(
    'scheduled Track visibility',
    7000,
    1,
    () => database.execute(redundantLastfmTrackIdsForMaintenance()),
  )
  expect(visibility.rows).toEqual([{ id: 'fixture-placeholder-1' }])

  const evidence = await checkBudget(
    'batched Track recording evidence',
    80_000,
    1,
    () => database.execute(recordingMbidCandidates(undefined)),
  )
  expect(evidence.rows).toHaveLength(5998)
  const bulkTrack = evidence.rows.find((row) => row.media_item_id === 'track-3')
  expect(bulkTrack).toMatchObject({
    external_id: 'abcdef00-0000-4000-8000-000000000003',
  })
  expect(
    (await database.execute(recordingMbidCandidates(sql`'track-3'`))).rows,
  ).toEqual([bulkTrack])
  expect(
    (await database.execute(recordingMbidCandidates(sql`'track-4'`))).rows,
  ).toEqual([])
  const providers = await checkBudget(
    'dense Track provider membership',
    22_000,
    1,
    () =>
      database.execute(sql`select id from
      (${trackProviderRows(sql`media_item.media_type = 'track'`)}) provider
      where value = 'musicbrainz' order by id`),
  )
  expect(providers.rows).toHaveLength(5998)
  expect(providers.rows).not.toContainEqual({ id: 'track-4' })
  expect(providers.rows).toContainEqual({ id: 'track-5' })

  const expireLease = () =>
    pool.query(
      "update track_facet_state set retry_after = clock_timestamp() - interval '1 second'",
    )
  const sawBuild = () =>
    logQuery.mock.calls.some(([statement]) =>
      statement.includes('insert into track_facet_value'),
    )
  const guard = await pool.connect()
  try {
    await guard.query(
      "select pg_advisory_lock(hashtextextended(current_schema() || ':track_facet_vocabulary', 0))",
    )
    logQuery.mockClear()
    expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(false)
    expect(sawBuild()).toBe(false)
  } finally {
    await guard.query(
      "select pg_advisory_unlock(hashtextextended(current_schema() || ':track_facet_vocabulary', 0))",
    )
    guard.release()
  }

  // An unsuccessful claim remains reserved at the following scheduled tick.
  await pool.query(
    "update track_facet_state set retry_after = retry_after - interval '5 minutes'",
  )
  logQuery.mockClear()
  expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(false)
  expect(sawBuild()).toBe(false)

  // Cancel the provider statement after the tag statement. Nothing from an
  // incomplete rebuild should replace the previous vocabulary.
  await expireLease()
  await pool.query(`
    insert into track_facet_value (field, rank, value, count)
    values ('title', 1, 'Previous fixture', 1);
    create function fixture_cancel_provider_batch() returns trigger language plpgsql as $$
    begin
      raise query_canceled;
    end;
    $$;
    create trigger fixture_cancel_provider_batch before insert on track_facet_value
    for each row when (new.field = 'provider')
    execute function fixture_cancel_provider_batch();
  `)
  logQuery.mockClear()
  const buildStatements = () =>
    logQuery.mock.calls.filter(([statement]) =>
      statement.includes('insert into track_facet_value'),
    )
  expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(false)
  expect(buildStatements()).toHaveLength(2)
  expect(
    (await pool.query('select value from track_facet_value')).rows,
  ).toEqual([{ value: 'Previous fixture' }])
  await pool.query(
    'drop trigger fixture_cancel_provider_batch on track_facet_value',
  )

  await expireLease()
  logQuery.mockClear()
  expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(true)
  expect(buildStatements()).toHaveLength(3)
  expect(
    logQuery.mock.calls.filter(([statement]) =>
      statement.includes(
        'create temporary table pg_temp.track_facet_visibility',
      ),
    ),
  ).toHaveLength(1)
  expect(
    buildStatements().every(([statement]) =>
      statement.includes('select id from pg_temp.track_facet_visibility'),
    ),
  ).toBe(true)
  const read = async (published: boolean) => {
    logQuery.mockClear()
    const rows = await listBrowseFacets('track', { q: 'musicbrainz' })
    expect(
      logQuery.mock.calls.some(([statement]) =>
        statement.includes('browse_track_facet_counts'),
      ),
    ).toBe(!published)
    return rows.find(
      (row) => row.field === 'provider' && row.value === 'musicbrainz',
    )
  }
  expect(await read(true)).toMatchObject({ count: 5998 })
  await pool.query(`
    insert into media_item (id, slug, media_type, title, in_library)
    values ('fixture-unlinked-vocabulary', 'fixture-unlinked-vocabulary', 'album',
      'Fixture unlinked vocabulary album', false);
    insert into album (media_item_id) values ('fixture-unlinked-vocabulary');
  `)
  expect(await read(true)).toMatchObject({ count: 5998 })
  const albumTrackList = async () =>
    (await listBrowseFacets('track', { q: trackSourceLabels.album })).find(
      (row) => row.field === 'source' && row.value === trackSourceLabels.album,
    )
  expect(await albumTrackList()).toMatchObject({ count: 1 })
  await expireLease()
  logQuery.mockClear()
  expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(false)
  expect(sawBuild()).toBe(false)

  // Pause the publisher after its snapshot and marker delete. The bounded
  // test-only lock lets the writer commit before the published rows are built.
  await pool.query(`
    insert into track_facet_dirty (transaction_id) values (txid_current());
    create function fixture_pause_track_vocabulary() returns trigger language plpgsql
    set lock_timeout = '10s' as $$
    begin
      perform pg_advisory_xact_lock(891370);
      return null;
    end;
    $$;
    create trigger fixture_pause_track_vocabulary before insert on track_facet_value
    for each statement execute function fixture_pause_track_vocabulary();
  `)
  const writer = await pool.connect()
  await writer.query('select pg_advisory_lock(891370)')
  const publication = refreshTrackFacetVocabularyForMaintenance()
  try {
    await expect
      .poll(
        async () => {
          const { rows } = await writer.query(`
        select exists (select 1 from pg_stat_activity where datname = current_database()
          and query like 'insert into track_facet_value%'
          and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked
      `)
          return rows[0]?.blocked
        },
        { timeout: 5000 },
      )
      .toBe(true)
    await writer.query(`
      update lastfm_scrobble set track_mbid = 'fedcba00-0000-4000-8000-000000000001'
      where id = 'play-1-1-1';
      update library_track set album_media_item_id = 'fixture-unlinked-vocabulary', album_name = null
      where media_item_id = 'track-7';
      update track set album_media_item_id = 'fixture-unlinked-vocabulary'
      where id = 'fixture-native-track';
    `)
  } finally {
    await writer.query('select pg_advisory_unlock(891370)')
    writer.release()
    await publication
  }
  expect(await publication).toBe(true)
  expect(
    (await pool.query('select count(*)::int as markers from track_facet_dirty'))
      .rows,
  ).toEqual([{ markers: 1 }])
  expect(await read(false)).toMatchObject({ count: 5997 })
  const newAlbumSuggestion = async () =>
    (
      await listBrowseFacets('track', { q: 'fixture unlinked vocabulary' })
    ).find((row) => row.field === 'album')
  expect(await newAlbumSuggestion()).toMatchObject({ count: 1 })
  expect(await albumTrackList()).toBeUndefined()
  await expireLease()
  expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(true)
  expect(await read(true)).toMatchObject({ count: 5997 })
  expect(await newAlbumSuggestion()).toMatchObject({ count: 1 })
  expect(await albumTrackList()).toBeUndefined()
})
