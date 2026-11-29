import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import { findCachedRow, readDeviceRow } from './detail-placeholder'
import { playlistPlaceholder } from './detail-placeholders/playlist'
import { installDeviceSeam } from './device-store/seam'
import { libraryWriteState } from './library-writes'

function importedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'playlist-1',
    name: 'Synthetic mix',
    createdAt: '2025-01-02T00:00:00.000Z',
    source: 'spotify',
    ownerName: 'Example owner',
    description: 'Late songs.',
    artworkUrl: null,
    spotifyUrl: 'https://open.spotify.com/playlist/1234567890ABCDEFGHIJKL',
    importedAt: '2026-01-02T00:00:00.000Z',
    trackCount: 4,
    linkedTrackCount: 3,
    albumCount: 2,
    durationSec: 900,
    sync: {
      syncable: true,
      schedule: 'daily',
      lastCheckedAt: '2026-01-02T00:00:00.000Z',
      nextScheduledAt: '2026-01-03T00:00:00.000Z',
      job: {
        jobId: 'job-1',
        status: 'running',
        errorMessage: null,
        finishedAt: null,
        progress: null,
      },
    },
    ...overrides,
  }
}

/** A library playlist as the directory lists it, with the same ID as the imported row. */
const libraryRow = importedRow({
  name: 'Library list',
  source: null,
  ownerName: null,
  description: null,
  spotifyUrl: null,
  importedAt: null,
  trackCount: 0,
  linkedTrackCount: 0,
  albumCount: 0,
  durationSec: 0,
  origin: 'library',
  type: 'playlist',
  library: 'tracks',
  view: null,
  updatedAt: '2026-01-05T00:00:00.000Z',
  itemCount: 6,
})

function page(items: unknown[]) {
  return { items, page: 1, size: 50, hasMore: false }
}

/** Later than any write settled so far in this file. */
function fresh(offset = 0) {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1 + offset
}

test('a directory row is found without its sync job or its library count', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['playlists', 'browse', { library: 'tracks', q: '' }, 'name', 'asc', 1],
    page([importedRow({ origin: 'imported', itemCount: 4 })]),
    { updatedAt: fresh() },
  )
  const row = findCachedRow(client, playlistPlaceholder, 'playlist-1')
  assert.equal(row?.name, 'Synthetic mix')
  assert.equal(row?.sync.schedule, 'daily')
  assert.equal(row !== undefined && 'job' in row.sync, false)
  assert.equal(row !== undefined && 'itemCount' in row, false)
})

test('a picker page holds imported rows', () => {
  const client = new QueryClient()
  client.setQueryData(['playlists', 'picker', '', 1], page([importedRow()]), {
    updatedAt: fresh(),
  })
  assert.equal(
    findCachedRow(client, playlistPlaceholder, 'playlist-1')?.name,
    'Synthetic mix',
  )
})

test('a library row in the directory is not an imported playlist', () => {
  const client = new QueryClient()
  const at = fresh()
  client.setQueryData(
    ['playlists', 'browse', { library: 'tracks', q: '' }, 'name', 'asc', 1],
    page([libraryRow]),
    { updatedAt: at + 10 },
  )
  assert.equal(
    findCachedRow(client, playlistPlaceholder, 'playlist-1'),
    undefined,
  )
  client.setQueryData(
    ['playlists', 'browse', { q: '' }, 'name', 'asc', 1],
    page([importedRow()]),
    { updatedAt: at },
  )
  assert.equal(
    findCachedRow(client, playlistPlaceholder, 'playlist-1')?.name,
    'Synthetic mix',
  )
})

test("the copy's playlist item read gives the row", async (t) => {
  t.after(() => installDeviceSeam(undefined))
  const paths: string[] = []
  const { sync, ...rest } = importedRow()
  installDeviceSeam({
    read: async (path) => {
      paths.push(path)
      return {
        data: {
          entity: 'playlist',
          item: { ...rest, sync: { ...sync, job: undefined } },
        },
      }
    },
    beginWrite: () => () => undefined,
    unauthorized: () => undefined,
  })
  const row = await readDeviceRow(playlistPlaceholder, 'playlist-1')
  assert.equal(row?.name, 'Synthetic mix')
  assert.deepEqual(paths, ['/api/v1/device/items/playlist/playlist-1'])
})
