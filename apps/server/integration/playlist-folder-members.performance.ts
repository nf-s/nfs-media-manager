import { beforeAll, expect, it, vi } from 'vitest'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { database, pool, checkBudget } = createTrackPerformanceFixture()
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

beforeAll(async () => {
  await pool.query(`
    insert into playlist_folder (id, name, library, parent_id) values
      ('root', 'Root', 'tracks', null),
      ('child', 'Child', 'tracks', 'root');
    insert into library_playlist (id, library, type, name, view)
      select 'smart-' || n, 'tracks', 'smart', 'Smart ' || n, '{}'
      from generate_series(1, 11) n;
    insert into playlist_folder_member (library, folder_id, playlist_id, origin)
      select 'tracks', 'child', id, 'library' from library_playlist;
  `)
})

// The same 20,000 items contribute to eleven playlists. Materializing all
// occurrences for separate folder and playlist counts spills to disk.
it('counts overlapping smart playlists without spilling the folder entries', async () => {
  const { readPlaylistFolderEvidence } =
    await import('@/services/playlist-folder-members')
  const evidence = await checkBudget(
    'Overlapping playlist folder',
    690_000,
    2,
    () => readPlaylistFolderEvidence('tracks', 'root'),
  )
  expect(evidence.itemCount).toBe(20_000)
  expect(evidence.entryCount).toBe(220_000)
  expect(evidence.playlists.map((p) => p.itemCount)).toEqual(
    Array(11).fill(20_000),
  )
})

it('uses current recording membership across overlapping listening views', async () => {
  const { readPlaylistFolderEvidence } =
    await import('@/services/playlist-folder-members')
  const { refreshRecordingBrowseOrderForMaintenance } =
    await import('@/services/browse')
  await pool.query(`
    insert into playlist_folder (id, name, library) values ('heard', 'Heard', 'tracks');
    insert into lastfm_track_link (username, artist_key, track_key, track_media_item_id, strategy)
      select 'fixture', 'artist', 'name-' || n, 'track-' || n, 'name'
      from generate_series(1, 20000) n where n % 4 <> 0;
    insert into lastfm_scrobble (id, username, listened_at, artist_name, track_name, artist_key, track_key)
      select 'event-' || n, 'fixture', timestamp '2020-01-01' + n * interval '1 second',
        'Artist', 'Track', 'artist', 'name-' || n
      from generate_series(1, 20000) n where n % 4 <> 0;
  `)
  for (const { id, min, limit } of [
    { id: 'heard-once', min: 1 },
    { id: 'heard-twice', min: 2 },
    { id: 'latest', min: 1, limit: '10' },
  ]) {
    const view = {
      groupRecordings: 'true',
      listening: JSON.stringify({
        match: 'all',
        rules: [{ period: { kind: 'all' }, min }],
      }),
      sortBy: 'dateAdded',
      limitResults: limit,
    }
    await pool.query(
      `insert into library_playlist (id, library, type, name, view)
        values ($1, 'tracks', 'smart', $1, $2)`,
      [id, view],
    )
    await pool.query(
      `insert into playlist_folder_member (library, folder_id, playlist_id, origin)
        values ('tracks', 'heard', $1, 'library')`,
      [id],
    )
  }
  for (const table of ['lastfm_track_link', 'lastfm_scrobble'])
    await pool.query(`vacuum analyze ${table}`)
  const read = () => readPlaylistFolderEvidence('tracks', 'heard')
  const cold = await read()
  expect(cold.itemCount).toBe(14_250)
  expect(cold.entryCount).toBe(15_010)
  expect(cold.playlists.map((p) => p.itemCount)).toEqual([14_250, 750, 10])
  await pool.query(`
    insert into recording_browse_order_state (singleton, builder, maintenance_only, retry_after)
    values (true, current_user, true, statement_timestamp() - interval '1 second')
    on conflict (singleton) do update set maintenance_only = true, retry_after = excluded.retry_after
  `)
  expect(await refreshRecordingBrowseOrderForMaintenance()).toBe(true)
  for (const table of [
    'recording_browse_order',
    'recording_browse_order_member',
  ])
    await pool.query(`vacuum analyze ${table}`)
  expect(await checkBudget('Grouped listening folder', 6_000, 2, read)).toEqual(
    cold,
  )

  await pool.query(
    'alter table recording_browse_order_member rename to unavailable_members',
  )
  try {
    expect(await read()).toEqual(cold)
  } finally {
    await pool.query(
      'alter table unavailable_members rename to recording_browse_order_member',
    )
  }

  await pool.query(`update library_track set version_group_id = 'new-group',
    version_shown = media_item_id = 'track-17999'
    where media_item_id in ('track-17998', 'track-17999')`)
  const dirty = await read()
  expect(dirty.itemCount).toBe(14_249)
  expect(dirty.playlists.map((p) => p.itemCount)).toEqual([14_249, 751, 10])
})
