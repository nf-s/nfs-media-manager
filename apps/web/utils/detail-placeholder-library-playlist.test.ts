import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import { findCachedRow, readDeviceRow } from './detail-placeholder'
import { libraryPlaylistPlaceholder } from './detail-placeholders/library-playlist'
import { installDeviceSeam } from './device-store/seam'
import {
  libraryPlaylistMembershipsKey,
  libraryPlaylistPickerKey,
} from './library-playlists'
import { libraryWriteState } from './library-writes'

function summary(overrides: Record<string, unknown> = {}) {
  return {
    id: 'list-1',
    library: 'tracks',
    type: 'playlist',
    name: 'Late Shift',
    entryCount: 6,
    view: null,
    updatedAt: '2026-01-05T00:00:00.000Z',
    ...overrides,
  }
}

/** A row of the Playlists directory, as `librarySummary` gives it. */
function directoryRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'list-1',
    inLibrary: true,
    name: 'Late Shift',
    source: null,
    ownerName: null,
    description: null,
    artworkUrl: null,
    spotifyUrl: null,
    importedAt: null,
    createdAt: '2025-01-02T00:00:00.000Z',
    trackCount: 0,
    linkedTrackCount: 0,
    albumCount: 0,
    presentation: 'tracks',
    durationSec: 0,
    origin: 'library',
    type: 'playlist',
    library: 'tracks',
    view: null,
    updatedAt: '2026-01-05T00:00:00.000Z',
    itemCount: 6,
    ...overrides,
  }
}

/** An imported playlist with the same ID, as the directory lists it. */
const imported = {
  name: 'Imported mix',
  source: 'spotify',
  importedAt: '2026-01-02T00:00:00.000Z',
  trackCount: 4,
  origin: 'imported',
  library: null,
  updatedAt: '2026-01-02T00:00:00.000Z',
  itemCount: 4,
}

function page(items: unknown[]) {
  return { items, page: 1, size: 50, hasMore: false }
}

const directoryKey = [
  'playlists',
  'browse',
  { library: 'tracks', q: '' },
  'name',
  'asc',
  1,
]

/** Later than any write settled so far in this file. */
function fresh(offset = 0) {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1 + offset
}

test("an item's playlists hold the row, without whether it holds the item", () => {
  const client = new QueryClient()
  client.setQueryData(
    libraryPlaylistMembershipsKey('tracks', 'track-1'),
    [summary({ containsItem: true })],
    { updatedAt: fresh() },
  )
  const row = findCachedRow(client, libraryPlaylistPlaceholder, 'list-1')
  assert.deepEqual(row, summary())
})

test('a picker page holds the row', () => {
  const client = new QueryClient()
  client.setQueryData(
    [...libraryPlaylistPickerKey('tracks', '', 'track-1'), 1],
    { items: [summary({ containsItem: false })], hasMore: false },
    { updatedAt: fresh() },
  )
  assert.deepEqual(
    findCachedRow(client, libraryPlaylistPlaceholder, 'list-1'),
    summary(),
  )
})

test('a directory row is mapped to the summary', () => {
  const client = new QueryClient()
  client.setQueryData(directoryKey, page([directoryRow()]), {
    updatedAt: fresh(),
  })
  assert.deepEqual(
    findCachedRow(client, libraryPlaylistPlaceholder, 'list-1'),
    summary(),
  )
})

test("a smart playlist's directory count is not its entry count", () => {
  const view = { q: 'night' }
  const client = new QueryClient()
  client.setQueryData(
    directoryKey,
    page([directoryRow({ type: 'smart', view, itemCount: 12 })]),
    { updatedAt: fresh() },
  )
  assert.deepEqual(
    findCachedRow(client, libraryPlaylistPlaceholder, 'list-1'),
    summary({ type: 'smart', view, entryCount: null }),
  )
})

test('a directory row without its library, type, view or update time is skipped', () => {
  for (const missing of [
    { library: null },
    { type: undefined },
    { updatedAt: null },
    { type: 'smart', view: undefined },
  ]) {
    const client = new QueryClient()
    client.setQueryData(directoryKey, page([directoryRow(missing)]), {
      updatedAt: fresh(),
    })
    assert.equal(
      findCachedRow(client, libraryPlaylistPlaceholder, 'list-1'),
      undefined,
      JSON.stringify(missing),
    )
  }
})

test('an imported row in the directory is not a library playlist', () => {
  const client = new QueryClient()
  client.setQueryData(directoryKey, page([directoryRow(imported)]), {
    updatedAt: fresh(),
  })
  assert.equal(
    findCachedRow(client, libraryPlaylistPlaceholder, 'list-1'),
    undefined,
  )
  // Read without a library, the directory lists imported rows without `origin`.
  client.setQueryData(
    ['playlists', 'browse', { q: '' }, 'name', 'asc', 1],
    page([
      directoryRow({ ...imported, origin: undefined, library: undefined }),
    ]),
    { updatedAt: fresh(10) },
  )
  assert.equal(
    findCachedRow(client, libraryPlaylistPlaceholder, 'list-1'),
    undefined,
  )
})

test("the copy's library playlist item read gives the row", async (t) => {
  t.after(() => installDeviceSeam(undefined))
  const paths: string[] = []
  installDeviceSeam({
    read: async (path) => {
      paths.push(path)
      return { data: { entity: 'library_playlist', item: summary() } }
    },
    beginWrite: () => () => undefined,
    unauthorized: () => undefined,
  })
  assert.deepEqual(
    await readDeviceRow(libraryPlaylistPlaceholder, 'list-1'),
    summary(),
  )
  assert.deepEqual(paths, ['/api/v1/device/items/library_playlist/list-1'])
})
