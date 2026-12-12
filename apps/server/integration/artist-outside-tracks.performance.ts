import { beforeAll, expect, it, vi } from 'vitest'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { pool, database, checkBudget } = createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))

// On the 20,000-track library: one artist with 3,000 library tracks and
// 2,000 outside-library tracks, each listed by two of 40 public playlists,
// beside 20,000 outside-library tracks of the other artists and their
// playlist entries.
beforeAll(async () => {
  await pool.query(`
    insert into artist (id, name) values ('artist-populous', 'Populous artist');
    insert into playlist (id, name, kind, catalog_provider)
    select 'playlist-' || n, 'Public playlist ' || n, 'playlist', 'soundcharts'
    from generate_series(1, 40) n;
    insert into media_item (id, slug, media_type, title, in_library)
    select 'populous-library-' || n, 'populous-library-' || n, 'track',
      'Populous library ' || lpad(n::text, 5, '0'), true
    from generate_series(1, 3000) n;
    insert into media_item (id, slug, media_type, title, in_library)
    select 'populous-outside-' || n, 'populous-outside-' || n, 'track',
      'Populous outside ' || lpad(n::text, 5, '0'), false
    from generate_series(1, 2000) n;
    insert into media_item (id, slug, media_type, title, in_library)
    select 'outside-' || n, 'outside-' || n, 'track',
      'Outside track ' || lpad(n::text, 5, '0'), false
    from generate_series(1, 20000) n;
    insert into library_track (media_item_id, album_name)
    select id, 'Listed album' from media_item
    where id like 'populous-%' or id like 'outside-%';
    insert into media_credit (media_item_id, artist_id, role)
    select id, 'artist-populous', 'artist' from media_item where id like 'populous-%';
    insert into media_credit (media_item_id, artist_id, role)
    select 'outside-' || n, 'artist-' || ((n - 1) % 1000 + 1), 'artist'
    from generate_series(1, 20000) n;
    create temporary table public_entries as
    select track_id, playlist_id,
      row_number() over (partition by playlist_id order by track_id)::int as position
    from (
      select item.id as track_id,
        'playlist-' || (1 + (abs(hashtext(item.id)::bigint) + copy) % 40) as playlist_id
      from media_item item cross join generate_series(1, 2) copy
      where item.id like 'populous-outside-%' or item.id like 'outside-%'
    ) entries;

    insert into catalog_observation (id, target_kind, target_id, provider, operation,
      relationship_role, details)
    select 'snapshot-' || playlist_id, 'playlist', playlist_id, 'social-fetch', 'playlist-contents',
      'playlist_snapshot', jsonb_build_object('version', 'current', 'complete', true, 'total', count(*))
    from public_entries group by playlist_id;

    insert into catalog_observation (id, media_item_id, target_kind, target_id,
      provider, operation, subject_kind, subject_id, relationship_role, position, details)
    select 'track-' || playlist_id || '-' || position, track_id, 'track', track_id,
      'social-fetch', 'playlist-contents', 'playlist', playlist_id, 'playlist_entry', position,
      jsonb_build_object('version', 'current')
    from public_entries
    union all
    select 'entry-' || playlist_id || '-' || position, null, 'playlist-entry',
      'key-' || playlist_id || '-' || position, 'social-fetch', 'playlist-contents',
      'playlist', playlist_id, 'playlist_entry', position,
      jsonb_build_object('version', 'current', 'trackId', track_id)
    from public_entries;
  `)
  for (const table of [
    'artist',
    'playlist',
    'media_item',
    'library_track',
    'media_credit',
    'catalog_observation',
  ])
    await pool.query(`vacuum analyze ${table}`)
})

it('counts outside-library tracks and their public playlists in a populous artist header', async () => {
  const { getArtist } = await import('@/services/creators')
  const artist = await checkBudget('populous artist detail', 100_000, 10, () =>
    getArtist('artist-populous', { includeHistory: 'false' }),
  )
  expect(artist).toMatchObject({
    trackCount: 3000,
    outsideTrackCount: 2000,
    playlistCount: 40,
  })
})
