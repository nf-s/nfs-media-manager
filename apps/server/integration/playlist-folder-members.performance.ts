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
