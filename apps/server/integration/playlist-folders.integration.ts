import { expect, it, vi } from 'vitest'
import { PlaylistBrowseQuerySchema } from '@repo/schemas/tracks'
import { LibraryPlaylistListQuerySchema } from '@repo/schemas/library-playlists'
import { PLAYLIST_FOLDER_FILTER_FIELD } from '@repo/schemas/browse'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { database, pool } = createTrackPerformanceFixture()
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

it('keeps local placements, children and selection positions intact across moves and undo', async () => {
  const { changePlaylistFolders: change, readPlaylistFolders: read } =
    await import('@/services/playlist-folders')
  const {
    createLibraryPlaylist: create,
    listLibraryPlaylists: list,
    updateLibraryPlaylist: update,
  } = await import('@/services/library-playlists')
  const { listPlaylistBrowsePage: page, countPlaylists: count } =
    await import('@/services/playlist-directory')
  await pool.query(
    "insert into playlist(id,name,kind,source) values ('test-import','Fixture night','playlist','spotify')",
  )
  const { tree } = await change('tracks', {
    action: 'create',
    name: 'Nested test',
    parentId: null,
  })
  const root = tree.folders[0]?.id
  if (!root) throw new Error('Missing parent')
  const sub = (
    await change('tracks', { action: 'create', name: 'Inside', parentId: root })
  ).tree.folders.find((f) => f.parentId === root)?.id
  if (!sub) throw new Error('Missing child')
  await expect(
    change('tracks', {
      action: 'move',
      folders: [root],
      playlists: [],
      parentId: sub,
    }),
  ).rejects.toThrow(/inside itself/)
  await expect(
    change('tracks', { action: 'create', name: 'inside', parentId: null }),
  ).rejects.toThrow(/already/)
  await expect(
    create(
      { type: 'playlist', library: 'albums', name: 'Rejected', folderId: root },
      null,
    ),
  ).rejects.toThrow(/no longer/)
  expect(
    (
      await list(
        LibraryPlaylistListQuerySchema.parse({
          library: 'albums',
          q: 'Rejected',
        }),
      )
    ).items,
  ).toHaveLength(0)
  const { playlist } = await create(
    {
      type: 'playlist',
      library: 'tracks',
      name: 'Fixture repeat',
      folderId: sub,
    },
    null,
  )
  const smart = await create(
    {
      type: 'smart',
      library: 'tracks',
      name: 'Fixture smart',
      folderId: sub,
      view: { q: 'Test' },
    },
    null,
  )
  const view = {
    filters: JSON.stringify([
      { field: PLAYLIST_FOLDER_FILTER_FIELD, value: root, mode: 'required' },
    ]),
  }
  await expect(update(smart.playlist.id, { view })).rejects.toThrow(/itself/)
  await expect(
    create(
      { type: 'smart', library: 'tracks', name: 'Self', folderId: root, view },
      null,
    ),
  ).rejects.toThrow(/itself/)
  const sent = { origin: 'imported', playlistId: 'test-import' } satisfies {
    origin: 'imported'
    playlistId: string
  }
  const move = await change('tracks', {
    action: 'move',
    parentId: sub,
    folders: [],
    playlists: [sent],
  })
  expect((await read('albums')).members).toEqual([])
  expect(move.tree.members).toHaveLength(3)
  expect(
    (
      await list(
        LibraryPlaylistListQuerySchema.parse({
          library: 'tracks',
          q: 'Nested test',
          searchFolders: 'true',
        }),
      )
    ).items.map((x) => x.id),
  ).toContain(playlist.id)
  const all = PlaylistBrowseQuerySchema.parse({
    library: 'tracks',
    q: 'Nested test',
    playlistFolderLibrary: 'tracks',
  })
  const query = { ...all, parentFolder: sub }
  expect((await count(query)).totalCount).toBe(3)
  expect((await count({ ...query, parentFolder: 'root' })).totalCount).toBe(0)
  const full = await page(all)
  const branch = await page({ ...query, page: 2, size: 1 })
  expect(branch.items[0]?.id).toBe(full.items[1]?.id)
  expect(branch.items[0]?.directoryPosition).toBe(1)
  expect(
    (
      await page(
        PlaylistBrowseQuerySchema.parse({
          playlistFolderLibrary: 'tracks',
          name: 'Nested test',
        }),
      )
    ).items.map((x) => x.id),
  ).toContain('test-import')
  const removed = await change('tracks', { action: 'remove', id: sub })
  expect(removed.tree.members.every((m) => m.folderId === root)).toBe(true)
  if (!removed.undo || !move.undo) throw new Error('Undo unavailable')
  await expect(change('tracks', move.undo)).rejects.toThrow(/changed/)
  const restored = await change('tracks', removed.undo)
  expect(restored.tree).toEqual(move.tree)
  await change('tracks', {
    action: 'move',
    folders: [],
    playlists: [sent],
    parentId: null,
  })
  expect((await read('tracks')).members.map((m) => m.playlistId)).not.toContain(
    'test-import',
  )
  await change('tracks', { action: 'rename', id: root, name: 'Renamed test' })
  const last = await change('tracks', { action: 'remove', id: root })
  if (!last.undo) throw new Error('Undo unavailable')
  await create(
    { type: 'playlist', library: 'tracks', name: 'Renamed test' },
    null,
  )
  await expect(change('tracks', last.undo)).rejects.toThrow(/now in use/)
  expect(
    (await read('tracks')).folders.find((f) => f.id === sub)?.parentId,
  ).toBeNull()
  expect(
    (await pool.query("select name from playlist where id='test-import'"))
      .rows[0]?.name,
  ).toBe('Fixture night')
})
