import { beforeAll, expect, it, vi } from 'vitest'
import { ArtistOutsideTrackQuerySchema } from '@repo/schemas/creators'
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
    insert into catalog_observation (id, media_item_id, target_kind, target_id,
      provider, operation, subject_kind, subject_id, relationship_role, position)
    select 'entry-' || item.id || '-' || copy, item.id, 'track', item.id,
      'social-fetch', 'playlist-contents', 'playlist',
      'playlist-' || (1 + (abs(hashtext(item.id)) + copy) % 40), 'playlist_entry', copy
    from media_item item cross join generate_series(1, 2) copy
    where item.id like 'populous-outside-%' or item.id like 'outside-%';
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

it('reads the artist detail of a populous artist with its outside-library count', async () => {
  const { getArtist } = await import('@/services/creators')
  // About 3,000 blocks and 10 statements here, as before the outside-library
  // count, which the detail's grouped credit scan already reads.
  const artist = await checkBudget('populous artist detail', 4_000, 10, () =>
    getArtist('artist-populous', { includeHistory: 'false' }),
  )
  expect(artist).toMatchObject({ trackCount: 3000, outsideTrackCount: 2000 })
})

it('pages the outside-library tracks of a populous artist with the playlists that listed them', async () => {
  const { listArtistOutsideTracks } = await import('@/services/creators')
  const query = ArtistOutsideTrackQuerySchema.parse({ size: '10' })
  const first = await checkBudget(
    'populous artist outside-library tracks, first page',
    // About 7,300 blocks here.
    9_000,
    4,
    () => listArtistOutsideTracks('artist-populous', query),
  )
  expect(first).toMatchObject({ totalCount: 2000, pageCount: 200 })
  expect(first.items.map((track) => track.title)[0]).toBe(
    'Populous outside 00001',
  )
  expect(first.items.every((track) => track.foundIn.length > 0)).toBe(true)
  const last = await checkBudget(
    'populous artist outside-library tracks, last page',
    9_000,
    4,
    () =>
      listArtistOutsideTracks(
        'artist-populous',
        ArtistOutsideTrackQuerySchema.parse({ size: '10', page: '200' }),
      ),
  )
  expect(last.items.map((track) => track.title).at(-1)).toBe(
    'Populous outside 02000',
  )
})
