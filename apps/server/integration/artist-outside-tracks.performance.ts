import { beforeAll, expect, it, vi } from 'vitest'
import { ItemAppearanceQuerySchema } from '@repo/schemas/appearances'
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
  `)
  for (const table of [
    'artist',
    'playlist',
    'media_item',
    'library_track',
    'media_credit',
  ])
    await pool.query(`vacuum analyze ${table}`)
})

/** Rebuild just the observation data in the disposable fixture for each case. */
async function setPlaylistEvidence(history: boolean, current: boolean) {
  const historicalRows = `
    insert into catalog_observation (id, media_item_id, target_kind, target_id,
      provider, operation, subject_kind, subject_id, relationship_role, position)
    select 'entry-' || item.id || '-' || copy, item.id, 'track', item.id,
      'social-fetch', 'playlist-contents', 'playlist',
      'playlist-' || (1 + (abs(hashtext(item.id)) + copy) % 40), 'playlist_entry', copy
    from media_item item cross join generate_series(1, 2) copy
    where item.id like 'populous-outside-%' or item.id like 'outside-%';`
  const currentRows = `
    create temporary table public_entries on commit drop as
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
    select 'position-' || playlist_id || '-' || position, null, 'playlist-entry',
      'key-' || playlist_id || '-' || position, 'social-fetch', 'playlist-contents',
      'playlist', playlist_id, 'playlist_entry', position,
      jsonb_build_object('version', 'current', 'trackId', track_id)
    from public_entries;
  `
  await pool.query(`
    begin;
    truncate catalog_observation;
    ${history ? historicalRows : ''}
    ${current ? currentRows : ''}
    commit;
  `)
  await pool.query('vacuum analyze catalog_observation')
}

it.each([
  {
    label: 'populous artist detail',
    history: true,
    current: false,
    // This fixture read 2,927 blocks both with and without a separate
    // retained-entry existence check before the exact snapshot join.
    budget: 4_000,
    playlistCount: 0,
  },
  {
    label: 'populous artist with current public playlists',
    history: false,
    current: true,
    budget: 100_000,
    playlistCount: 40,
  },
  {
    label: 'populous artist with mixed public playlists',
    history: true,
    current: true,
    budget: 100_000,
    playlistCount: 40,
  },
])('$label', async ({ label, history, current, budget, playlistCount }) => {
  const { getArtist } = await import('@/services/creators')
  await setPlaylistEvidence(history, current)
  const artist = await checkBudget(label, budget, 10, () =>
    getArtist('artist-populous', { includeHistory: 'false' }),
  )
  expect(artist).toMatchObject({
    trackCount: 3000,
    outsideTrackCount: 2000,
    playlistCount,
  })
  if (history && current) {
    const { listItemAppearances } = await import('@/services/item-appearances')
    const narrow = await checkBudget(
      'narrow track public appearances',
      60_000,
      3,
      () =>
        listItemAppearances(
          'track',
          'populous-outside-1',
          ItemAppearanceQuerySchema.parse({ libraryScope: 'all' }),
        ),
    )
    expect(narrow.totalCount).toBe(2)
  }
})
