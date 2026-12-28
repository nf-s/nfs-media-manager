import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { libraryPlaylistsKey } from '@/utils/library-playlists'
import { LibraryPlaylistLibrarySchema } from '@repo/schemas/browse'
import { usePlaylistFolderMutation } from './playlist-folders'
import type {
  PlaylistFolderMember,
  PlaylistFolderTree,
} from '@repo/schemas/playlist-folders'
import {
  prefetchPlaylistDirectory,
  usePlaylistDirectoryWindow,
  type PlaylistDirectoryScope,
} from './playlist-directory-window'

test('navigation warms only page one of the matching flat or folded directory', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new QueryClient()
  const reads: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    reads.push(url)
    const library = url.searchParams.get('library')
    const folders =
      library === 'tracks'
        ? ['Zulu', 'Alpha', 'Empty'].map((name) => ({
            id: name,
            name,
            parentId: null,
            library,
            updatedAt: '2026-01-01T00:00:00Z',
          }))
        : []
    const members = folders.slice(0, 2).map(({ id }) => ({
      origin: 'library',
      playlistId: 'playlist-' + id,
      folderId: id,
    }))
    const data = url.pathname.endsWith('/folders')
      ? { folders, members }
      : { items: [], page: 1, size: 100, hasMore: false }
    return Response.json({ statusCode: 200, message: 'OK', data })
  })
  try {
    for (const library of LibraryPlaylistLibrarySchema.options) {
      for (let i = 0; i < 2; i++)
        await prefetchPlaylistDirectory(client, 'https://example.test', library)
      const filters = {
        library,
        q: '',
        ...(library === 'tracks' ? { parentFolder: 'root' } : {}),
      }
      const key = ['playlists', 'browse', filters]
      assert.ok(client.getQueryData([...key, 'name', 'asc', 1]))
      assert.equal(client.getQueryData([...key, 'name', 'desc', 1]), undefined)
      assert.equal(client.getQueryData([...key, 'name', 'asc', 2]), undefined)
      const calls = reads.filter(
        (url) => url.searchParams.get('library') === library,
      )
      assert.deepEqual(
        calls.map((url) => url.pathname),
        [
          '/api/v1/library-playlists/folders',
          '/api/v1/playlists/browse-page',
          ...(library === 'tracks' ? ['/api/v1/playlists/browse-page'] : []),
        ],
      )
      if (library === 'tracks') {
        assert.equal(calls[2]?.searchParams.get('parentFolder'), 'Alpha')
        assert.equal(calls[2]?.searchParams.get('page'), '1')
      }
      assert.deepEqual(Object.fromEntries(calls[1]?.searchParams ?? []), {
        ...filters,
        sortBy: 'name',
        direction: 'asc',
        page: '1',
        size: '100',
      })
    }
  } finally {
    client.clear()
  }
})

test('clearing the session while folders load does not start a playlist read', async (t) => {
  const client = new QueryClient()
  let finish: ((response: Response) => void) | undefined
  const reads = t.mock.method(
    globalThis,
    'fetch',
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve
      }),
  )
  const pending = prefetchPlaylistDirectory(
    client,
    'https://example.test',
    'albums',
  )
  assert.ok(finish)
  await client.cancelQueries()
  client.clear()
  finish(
    Response.json({
      statusCode: 200,
      message: 'OK',
      data: { folders: [], members: [] },
    }),
  )
  await pending
  assert.equal(reads.mock.callCount(), 1)
  assert.equal(client.getQueryCache().getAll().length, 0)
})

test('move picker excludes direct destination membership and windows the source tree', () => {
  const client = new QueryClient()
  const tree: PlaylistFolderTree = {
    folders: [
      {
        id: 'source',
        name: 'B Source',
        parentId: null,
        library: 'albums',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'destination',
        name: 'A Destination',
        parentId: null,
        library: 'albums',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'nested',
        name: 'Nested',
        parentId: 'destination',
        library: 'albums',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
    members: [
      {
        origin: 'library',
        playlistId: 'already-here',
        folderId: 'destination',
      },
      { origin: 'library', playlistId: 'nested-playlist', folderId: 'nested' },
      ...Array.from<unknown, PlaylistFolderMember>({ length: 205 }, (_, i) => ({
        origin: 'library',
        playlistId: `source-${i}`,
        folderId: 'source',
      })),
    ],
  }
  const request: PlaylistDirectoryScope = {
    apiBaseUrl: 'https://example.test',
    filters: { library: 'albums', q: '', playlistFolderLibrary: 'albums' },
    sortBy: 'name',
    direction: 'asc',
  }
  function View({ scrollTop }: { scrollTop: number }) {
    const { groups } = usePlaylistDirectoryWindow(
      tree,
      new Set(['destination', 'source']),
      210,
      request,
      'list',
      {
        columns: 1,
        gap: 0,
        rowHeight: 48,
        viewportHeight: 240,
        scrollTop,
        headerHeight: 0,
      },
      'destination',
    )
    assert.deepEqual(
      groups.map((group) =>
        group.kind === 'folder' ? group.folder.id : group.parentId,
      ),
      ['destination', 'nested', 'source', 'source', null],
    )
    const heading = groups.find(
      (group) => group.kind === 'folder' && group.folder.id === 'destination',
    )
    assert.ok(heading?.kind === 'folder')
    assert.equal(heading.playlistCount, 1)
    const source = groups.find(
      (group) => group.kind === 'items' && group.parentId === 'source',
    )
    assert.ok(source?.kind === 'items')
    assert.equal(source.total, 205)
    assert.ok(source.slots.length < 15)
    assert.deepEqual(
      source.pages.map((page) => page.number).sort(),
      scrollTop ? [1, 2] : [1],
    )
    const root = groups.find(
      (group) => group.kind === 'items' && group.parentId === null,
    )
    assert.ok(root?.kind === 'items')
    assert.equal(root.total, 3)
    assert.equal(root.pages.length, 0)
    return null
  }
  try {
    for (const scrollTop of [0, 123 * 48]) {
      renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <View scrollTop={scrollTop} />
        </QueryClientProvider>,
      )
    }
  } finally {
    client.clear()
  }
})

test('overlapping folder saves cannot restore an older directory tree', async (t) => {
  const client = new QueryClient()
  const saves: (() => Promise<unknown>)[] = []
  function NewFolder({ name }: { name: string }) {
    const folder = usePlaylistFolderMutation('albums')
    saves.push(() =>
      folder.mutateAsync({ action: 'create', name, parentId: null }),
    )
    return null
  }
  const folders = ['First', 'Second'].map((name) => ({
    id: name,
    name,
    library: 'albums',
    parentId: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  }))
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    const count = ++calls
    if (count === 1) await held
    return Response.json({
      statusCode: 200,
      message: 'OK',
      data: {
        tree: { folders: folders.slice(0, count), members: [] },
        undo: null,
      },
    })
  })
  try {
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        {folders.map(({ name }) => (
          <NewFolder key={name} name={name} />
        ))}
      </QueryClientProvider>,
    )
    const saved = Promise.all(saves.map((save) => save()))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(calls, 1)
    release()
    await saved
    assert.equal(calls, 2)
    assert.deepEqual(
      client.getQueryData([...libraryPlaylistsKey, 'folders', 'albums']),
      { folders, members: [] },
    )
  } finally {
    release()
    client.clear()
  }
})
