import '@hono/zod-openapi'
import { performance } from 'node:perf_hooks'
import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ItemAppearanceQuerySchema } from '@repo/schemas/appearances'
import { ArtistPlaylistQuerySchema } from '@repo/schemas/creators'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { pool, database, logQuery } = createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))

const artistId = 'artist-target'
const warmups = 3
const runs = 15

// Beside the fixture's 20,000 library tracks on 1,000 albums: one artist
// credited on 30 albums of 12 tracks and on 40 tracks of other albums. 200
// imported playlists hold two of its tracks each, every tenth also one of its
// albums, beside 20 other tracks each; 2,000 other imported playlists hold 20
// other tracks each. 25 playlists made in the app (and 200 others), 5
// collections (and 50 others), 5,000 outside-library tracks, 200 public
// playlists with complete snapshots of 5 entries and 300 stored placements.
beforeAll(async () => {
  await pool.query(`
    insert into artist (id, name) values ('${artistId}', 'Target artist');
    insert into media_item (id, slug, media_type, title, in_library)
    select 'target-album-' || a, 'target-album-' || a, 'album', 'Target album ' || a, true
    from generate_series(1, 30) a;
    insert into album (media_item_id) select 'target-album-' || a from generate_series(1, 30) a;
    insert into media_item (id, slug, media_type, title, in_library)
    select 'target-track-' || a || '-' || t, 'target-track-' || a || '-' || t, 'track',
      'Target track ' || a || '-' || t, true
    from generate_series(1, 30) a cross join generate_series(1, 12) t;
    insert into library_track (media_item_id, album_media_item_id, album_name)
    select 'target-track-' || a || '-' || t, 'target-album-' || a, 'Target album ' || a
    from generate_series(1, 30) a cross join generate_series(1, 12) t;
    insert into track (id, album_media_item_id, track_media_item_id, title, position)
    select 'target-entry-' || a || '-' || t, 'target-album-' || a,
      'target-track-' || a || '-' || t, 'Target track ' || a || '-' || t, t
    from generate_series(1, 30) a cross join generate_series(1, 12) t;
    insert into media_item (id, slug, media_type, title, in_library)
    select 'target-feature-' || n, 'target-feature-' || n, 'track', 'Target feature ' || n, true
    from generate_series(1, 40) n;
    insert into library_track (media_item_id, album_media_item_id, album_name)
    select 'target-feature-' || n, 'album-' || (n * 17), 'Fixture album ' || (n * 17)
    from generate_series(1, 40) n;

    -- Credited on every album, on three in four album tracks and on the features.
    insert into media_credit (media_item_id, artist_id, role)
    select 'target-album-' || a, '${artistId}', 'artist' from generate_series(1, 30) a;
    insert into media_credit (media_item_id, artist_id, role)
    select 'target-track-' || a || '-' || t, '${artistId}', 'artist'
    from generate_series(1, 30) a cross join generate_series(1, 12) t where t % 4 <> 0;
    insert into media_credit (media_item_id, artist_id, role)
    select 'target-feature-' || n, '${artistId}', 'artist' from generate_series(1, 40) n;

    create temporary table target_tracks as
    select row_number() over (order by id) - 1 as n, id from media_item
    where id like 'target-track-%' or id like 'target-feature-%';

    insert into playlist (id, name, kind, source, spotify_id, added_to_library)
    select 'imported-' || n, 'Imported playlist ' || lpad(n::text, 4, '0'), 'playlist',
      'spotify', 'spotify-imported-' || n, true
    from generate_series(1, 2200) n;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'imported-' || p, t.id, min(slot)
    from generate_series(1, 200) p
    cross join generate_series(0, 1) slot
    join target_tracks t on t.n = case when slot = 0 then p * 7 % 400 else (p * 13 + 5) % 400 end
    group by p, t.id;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'imported-' || p, 'target-album-' || (p / 10), 3
    from generate_series(10, 200, 10) p;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'imported-' || p, 'track-' || (1 + (p * 37 + slot * 997) % 20000), 10 + slot
    from generate_series(1, 2200) p cross join generate_series(1, 20) slot
    on conflict do nothing;

    insert into playlist (id, name, kind, added_to_library)
    select 'collection-' || n, 'Collection ' || n, 'collection', true from generate_series(1, 55) n;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'collection-' || n, 'target-album-' || (n * 6 - slot), slot + 1
    from generate_series(1, 5) n cross join generate_series(0, 2) slot;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'collection-' || n, 'album-' || (n * 13 + slot), slot + 1
    from generate_series(6, 55) n cross join generate_series(0, 9) slot;

    insert into library_playlist (id, library, type, name, view)
    select 'app-tracks-' || n, 'tracks', 'playlist', 'App playlist ' || n, null
    from generate_series(1, 220) n;
    insert into library_playlist (id, library, type, name, view)
    select 'app-albums-' || n, 'albums', 'playlist', 'App album playlist ' || n, null
    from generate_series(1, 5) n;
    insert into library_playlist_entry (id, playlist_id, position, media_item_id, batch_id)
    select 'app-target-' || p || '-' || slot, 'app-tracks-' || p, slot, t.id, 'batch-seed'
    from generate_series(1, 20) p cross join generate_series(1, 5) slot
    join target_tracks t on t.n = (p * 19 + slot * 3) % 400;
    insert into library_playlist_entry (id, playlist_id, position, media_item_id, batch_id)
    select 'app-other-' || p || '-' || slot, 'app-tracks-' || p, 10 + slot,
      'track-' || (1 + (p * 53 + slot * 211) % 20000), 'batch-seed'
    from generate_series(1, 220) p cross join generate_series(1, 10) slot;
    insert into library_playlist_entry (id, playlist_id, position, media_item_id, batch_id)
    select 'app-album-' || p || '-' || slot, 'app-albums-' || p, slot,
      'target-album-' || (p * 5 + slot), 'batch-seed'
    from generate_series(1, 5) p cross join generate_series(1, 3) slot;

    insert into media_item (id, slug, media_type, title, in_library)
    select 'outside-' || n, 'outside-' || n, 'track', 'Outside track ' || n, false
    from generate_series(1, 5000) n;
    insert into library_track (media_item_id, album_name)
    select 'outside-' || n, 'Listed album' from generate_series(1, 5000) n;
    insert into media_credit (media_item_id, artist_id, role)
    select 'outside-' || n, 'artist-' || ((n - 1) % 1000 + 1), 'artist'
    from generate_series(1, 5000) n;

    -- Public playlists: each has a complete snapshot of five entries, a tenth of
    -- them listing one of the artist's tracks.
    insert into playlist (id, name, kind, catalog_provider, catalog_external_id)
    select 'public-' || n, 'Public playlist ' || lpad(n::text, 4, '0'), 'playlist',
      'soundcharts', 'soundcharts-' || n
    from generate_series(1, 200) n;
    insert into catalog_observation (id, target_kind, target_id, provider, operation,
      relationship_role, details)
    select 'snapshot-' || n, 'playlist', 'public-' || n, 'soundcharts', 'playlist-contents',
      'playlist_snapshot', jsonb_build_object('version', 'v-' || n, 'complete', true, 'total', 5)
    from generate_series(1, 200) n;
    create temporary table public_entry as
    select g.p as n, slot, case when slot = 1 and g.p % 10 = 0 then t.id
      else 'outside-' || (1 + (g.p * 31 + slot * 101) % 5000) end as track_id
    from generate_series(1, 200) g(p) cross join generate_series(1, 5) slot
    left join target_tracks t on t.n = g.p * 3 % 400;
    insert into catalog_observation (id, media_item_id, target_kind, target_id, provider,
      operation, subject_kind, subject_id, relationship_role, position, details)
    select 'entry-' || n || '-' || slot, null, 'playlist-entry', 'entry-key-' || n || '-' || slot,
      'soundcharts', 'playlist-contents', 'playlist', 'public-' || n, 'playlist_entry', slot,
      jsonb_build_object('version', 'v-' || n, 'trackId', track_id)
    from public_entry
    union all
    select 'entry-track-' || n || '-' || slot, track_id, 'track', track_id,
      'soundcharts', 'playlist-contents', 'playlist', 'public-' || n, 'playlist_entry', slot,
      jsonb_build_object('version', 'v-' || n, 'trackId', track_id)
    from public_entry;
    insert into catalog_observation (id, target_kind, target_id, provider, operation,
      subject_kind, subject_id, relationship_role)
    select 'placement-' || g.p, 'playlist', 'public-' || (1 + g.p % 200), 'soundcharts',
      'soundcharts-placement', 'track',
      case when g.p <= 30 then (select id from target_tracks where target_tracks.n = g.p * 11 % 400)
        else 'outside-' || g.p end,
      'playlist_placement'
    from generate_series(1, 300) g(p);
  `)
  for (const table of [
    'artist',
    'media_item',
    'album',
    'track',
    'library_track',
    'media_credit',
    'playlist',
    'playlist_item',
    'library_playlist',
    'library_playlist_entry',
    'catalog_observation',
  ])
    await pool.query(`vacuum analyze ${table}`)
})

const CountRowsSchema = z.array(z.object({ count: z.coerce.number() }))

async function seededSizes() {
  const sizes: Record<string, number> = {}
  for (const [label, query] of Object.entries({
    targetCredits: `select count(*) from media_credit where artist_id = '${artistId}'`,
    targetImportedMemberships: `select count(*) from playlist_item where playlist_id like 'imported-%'
      and (media_item_id like 'target-%')`,
    mediaItems: 'select count(*) from media_item',
    libraryTracks: 'select count(*) from library_track',
    albums: 'select count(*) from album',
    playlists: 'select count(*) from playlist',
    playlistItems: 'select count(*) from playlist_item',
    libraryPlaylists: 'select count(*) from library_playlist',
    libraryPlaylistEntries: 'select count(*) from library_playlist_entry',
    catalogObservations: 'select count(*) from catalog_observation',
    mediaCredits: 'select count(*) from media_credit',
  })) {
    const [row] = CountRowsSchema.parse((await pool.query(query)).rows)
    sizes[label] = row?.count ?? 0
  }
  return sizes
}

type Statement = { label: string; text: string; params: unknown[] }

/** The statements one call runs, as the service sent them. */
async function capture(read: () => Promise<unknown>) {
  logQuery.mockClear()
  await read()
  return logQuery.mock.calls.map(([text, params]) => ({ text, params }))
}

function pick(
  statements: { text: string; params: unknown[] }[],
  label: string,
  matches: (text: string) => boolean,
): Statement {
  const found = statements.find(({ text }) => matches(text))
  if (!found) throw new Error(`Missing statement: ${label}`)
  return { label, ...found }
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

async function medianMs(read: () => Promise<unknown>) {
  for (let run = 0; run < warmups; run++) await read()
  const times: number[] = []
  for (let run = 0; run < runs; run++) {
    const started = performance.now()
    await read()
    times.push(performance.now() - started)
  }
  return median(times)
}

const PlanRowsSchema = z.array(z.object({ 'QUERY PLAN': z.string() }))

async function explain({ label, text, params }: Statement) {
  const { rows } = await pool.query(
    `explain (analyze, buffers, verbose, format text) ${text}`,
    params,
  )
  const plan = PlanRowsSchema.parse(rows)
    .map((row) => row['QUERY PLAN'])
    .join('\n')
  return `===== ${label} =====\n-- SQL\n${text}\n-- params ${JSON.stringify(params)}\n-- plan\n${plan}\n`
}

it('compares the artist playlist membership query with the artist Appears in query', async () => {
  const { listArtistPlaylists } = await import('@/services/creators')
  const { listItemAppearances } = await import('@/services/item-appearances')
  const oldQuery = ArtistPlaylistQuerySchema.parse({ size: 100 })
  const newQuery = ItemAppearanceQuerySchema.parse({
    size: 100,
    libraryScope: 'all',
  })
  const oldCall = () => listArtistPlaylists(artistId, oldQuery)
  const newCall = () => listItemAppearances('artist', artistId, newQuery)

  const oldStatements = await capture(oldCall)
  const oldCount = pick(oldStatements, 'old count', (text) =>
    /^select count\(\*\)/i.test(text.trim()),
  )
  const oldPage = pick(
    oldStatements,
    'old page',
    (text) => text.includes('"memberships"') && /\border by\b/i.test(text),
  )
  const newStatements = await capture(newCall)
  const newRows = pick(newStatements, 'new appearance rows', (text) =>
    text.includes('item_tracks as materialized'),
  )

  const timings = {
    oldCountStatement: await medianMs(() =>
      pool.query(oldCount.text, oldCount.params),
    ),
    oldPageStatement: await medianMs(() =>
      pool.query(oldPage.text, oldPage.params),
    ),
    oldBothStatementsParallel: await medianMs(() =>
      Promise.all([
        pool.query(oldCount.text, oldCount.params),
        pool.query(oldPage.text, oldPage.params),
      ]),
    ),
    newRowsStatement: await medianMs(() =>
      pool.query(newRows.text, newRows.params),
    ),
    oldFullCall: await medianMs(oldCall),
    newFullCall: await medianMs(newCall),
  }

  const plans = [
    await explain(oldCount),
    await explain(oldPage),
    await explain(newRows),
  ]

  // Every page of both, for the imported playlists each lists.
  const oldRows: { id: string; tracks: number; albums: number }[] = []
  for (let page = 1; ; page++) {
    const result = await listArtistPlaylists(artistId, { ...oldQuery, page })
    for (const item of result.items)
      oldRows.push({
        id: item.id,
        tracks: item.trackCount,
        albums: item.albumCount,
      })
    if (page >= result.pageCount) break
  }
  const newRowsRead: { id: string; tracks: number; albums: number }[] = []
  const newKinds = new Map<string, number>()
  for (let page = 1; ; page++) {
    const result = await listItemAppearances('artist', artistId, {
      ...newQuery,
      page,
    })
    for (const item of result.items) {
      const kind = `${item.entity}:${item.inLibrary ? 'library' : 'outside'}`
      newKinds.set(kind, (newKinds.get(kind) ?? 0) + 1)
      if (item.entity === 'playlist' && item.inLibrary)
        newRowsRead.push({
          id: item.id,
          tracks: item.itemTrackCount ?? -1,
          albums: item.itemAlbumCount ?? -1,
        })
    }
    if (page >= result.pageCount) break
  }
  const byId = (a: { id: string }, b: { id: string }) =>
    a.id.localeCompare(b.id)

  process.stdout.write(
    [
      `seeded: ${JSON.stringify(await seededSizes())}`,
      `old rows: ${oldRows.length}; new rows by kind: ${JSON.stringify(Object.fromEntries(newKinds))}`,
      `median ms over ${runs} runs after ${warmups} warm-ups: ${JSON.stringify(
        Object.fromEntries(
          Object.entries(timings).map(([key, value]) => [
            key,
            Number(value.toFixed(2)),
          ]),
        ),
      )}`,
      '----- EXPLAIN BEGIN -----',
      ...plans,
      '----- EXPLAIN END -----',
      '',
    ].join('\n'),
  )

  expect(oldRows.length).toBeGreaterThan(0)
  expect([...newRowsRead].sort(byId)).toEqual([...oldRows].sort(byId))
}, 600_000)
