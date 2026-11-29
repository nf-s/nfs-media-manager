import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { fetchApiData } from './api'
import {
  findCachedEntry,
  findCachedRow,
  newerPlaceholder,
  readDeviceEntry,
  readDeviceRow,
} from './detail-placeholder'
import { trackPlaceholder } from './detail-placeholders/track'
import { installDeviceSeam, type DeviceAnswer } from './device-store/seam'
import { publishDeviceStoreStatus } from './device-store/status'
import { beginLibraryWrite, libraryWriteState } from './library-writes'

function trackRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'track-1',
    mediaType: 'track',
    title: 'Synthetic track',
    artworkUrl: null,
    releaseDate: '2024-03-01',
    artists: ['Example artist'],
    artistCredits: [{ id: 'artist-1', name: 'Example artist' }],
    albumName: 'Example album',
    album: null,
    albumLinkStrategy: null,
    trackTags: ['calm'],
    albumTags: [],
    artistTags: [],
    playlists: [],
    sources: ['spotify'],
    durationSec: 200,
    dateAdded: '2025-01-02T00:00:00.000Z',
    spotifyTrackId: null,
    spotifyMatch: 'unmatched',
    spotifyUrl: null,
    isrc: null,
    scrobbles: 7,
    lastListenedAt: '2026-01-04T00:00:00.000Z',
    ...overrides,
  }
}

function page(items: unknown[]) {
  return { items, page: 1, size: 50, hasMore: false }
}

/** Later than any write settled so far in this file. */
function fresh(offset = 0) {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1 + offset
}

test('a row on a cached Tracks Browse page is found, parsed and stripped of request-dependent fields', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['tracks', 'browse', 'identity', 1],
    page([
      trackRow({ id: 'other' }),
      trackRow({
        listeningScrobbles: 3,
        links: [
          {
            provider: 'spotify',
            label: 'Spotify',
            url: 'https://example.com/a',
          },
        ],
      }),
    ]),
    { updatedAt: fresh() },
  )
  const row = findCachedRow(client, trackPlaceholder, 'track-1')
  assert.equal(row?.title, 'Synthetic track')
  assert.equal(row?.scrobbles, 7)
  assert.equal(row !== undefined && 'listeningScrobbles' in row, false)
  assert.equal(row !== undefined && 'links' in row, false)
  assert.equal(findCachedRow(client, trackPlaceholder, 'missing'), undefined)
})

test('the most recently updated query wins', () => {
  const client = new QueryClient()
  const at = fresh()
  client.setQueryData(
    ['tracks', 'browse', 'older', 1],
    page([trackRow({ title: 'Older title' })]),
    { updatedAt: at },
  )
  client.setQueryData(
    ['album', 'album-1'],
    { tracks: [{ position: 1, track: trackRow({ title: 'Newer title' }) }] },
    { updatedAt: at + 10 },
  )
  assert.equal(
    findCachedRow(client, trackPlaceholder, 'track-1')?.title,
    'Newer title',
  )
})

test('invalidated queries, queries without data and rows that do not parse are skipped', async () => {
  const client = new QueryClient()
  const at = fresh()
  client.setQueryData(
    ['tracks', 'browse', 'kept', 1],
    page([trackRow({ title: 'Kept' })]),
    { updatedAt: at },
  )
  client.setQueryData(
    ['tracks', 'browse', 'invalid', 1],
    page([trackRow({ title: 'Invalidated' })]),
    { updatedAt: at + 30 },
  )
  await client.invalidateQueries({ queryKey: ['tracks', 'browse', 'invalid'] })
  client.setQueryData(
    ['tracks', 'browse', 'broken', 1],
    page([trackRow({ title: 42 }), 'not a row', null]),
    { updatedAt: at + 20 },
  )
  client.setQueryData(['tracks', 'browse', 'shape', 1], 'not a page', {
    updatedAt: at + 25,
  })
  await client
    .prefetchQuery({
      queryKey: ['tracks', 'browse', 'failed', 1],
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  assert.equal(
    findCachedRow(client, trackPlaceholder, 'track-1')?.title,
    'Kept',
  )
})

test('a grouped row is not used while an ungrouped copy of the row is', () => {
  const client = new QueryClient()
  const at = fresh()
  client.setQueryData(
    ['tracks', 'browse', 'grouped', 1],
    page([trackRow({ scrobbles: 40, recordingGroup: { versionCount: 3 } })]),
    { updatedAt: at + 10 },
  )
  assert.equal(findCachedRow(client, trackPlaceholder, 'track-1'), undefined)
  client.setQueryData(
    ['tracks', 'recording-versions', 'grouped', 'track-1', 1],
    page([trackRow({ scrobbles: 7 })]),
    { updatedAt: at },
  )
  assert.equal(findCachedRow(client, trackPlaceholder, 'track-1')?.scrobbles, 7)
})

test('playlist and library playlist entry pages hold track rows', () => {
  const client = new QueryClient()
  const at = fresh()
  client.setQueryData(
    ['playlist', 'playlist-1', 'entries', 'position', 'asc', '', [], 1],
    page([
      { entry: { kind: 'track', track: trackRow({ id: 'in-playlist' }) } },
      { entry: { kind: 'album', album: { id: 'album-1' } } },
    ]),
    { updatedAt: at },
  )
  client.setQueryData(
    ['library-playlists', 'entries', 'list-1', 1, 'updated', 1],
    page([{ id: 'entry-1', item: trackRow({ id: 'in-list' }) }]),
    { updatedAt: at },
  )
  assert.equal(
    findCachedRow(client, trackPlaceholder, 'in-playlist')?.id,
    'in-playlist',
  )
  assert.equal(
    findCachedRow(client, trackPlaceholder, 'in-list')?.id,
    'in-list',
  )
})

test('no row while a write is pending, and a seeded row only while no write has settled', async () => {
  const client = new QueryClient()
  const key = ['tracks', 'browse', 'writes', 1]
  client.setQueryData(key, page([trackRow()]), { updatedAt: Date.now() - 1 })
  assert.equal(
    findCachedRow(client, trackPlaceholder, 'track-1')?.id,
    'track-1',
  )
  const settle = beginLibraryWrite()
  assert.equal(findCachedRow(client, trackPlaceholder, 'track-1'), undefined)
  settle()
  assert.equal(findCachedRow(client, trackPlaceholder, 'track-1'), undefined)
  // Data that no recorded fetch brought is not used once a write has settled.
  client.setQueryData(key, page([trackRow({ title: 'Seeded' })]))
  assert.equal(findCachedRow(client, trackPlaceholder, 'track-1'), undefined)
  await client.fetchQuery({
    queryKey: key,
    queryFn: async () => page([trackRow({ title: 'After the write' })]),
  })
  assert.equal(
    findCachedRow(client, trackPlaceholder, 'track-1')?.title,
    'After the write',
  )
})

function envelope(data: unknown) {
  return Response.json({ statusCode: 200, message: 'OK', data })
}

test('a list request in flight across a write gives no row; one sent wholly after it does', async (t) => {
  let answerList: (response: Response) => void = () => undefined
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) =>
    (init.method ?? 'GET') === 'GET'
      ? new Promise<Response>((resolve) => {
          answerList = resolve
        })
      : Promise.resolve(envelope({})),
  )
  const client = new QueryClient()
  findCachedRow(client, trackPlaceholder, 'track-1')
  // The list's request leaves; the server reads the row before the edit.
  const list = client.fetchQuery({
    queryKey: ['tracks', 'browse', 'in-flight', 1],
    queryFn: ({ signal }) =>
      fetchApiData('http://api.test', '/api/v1/tracks/browse', z.unknown(), {
        signal,
      }),
  })
  await new Promise((resolve) => setTimeout(resolve, 2))
  await fetchApiData('http://api.test', '/api/v1/tracks/track-1', z.unknown(), {
    method: 'PATCH',
    body: JSON.stringify({ title: 'New title' }),
  })
  assert.equal(libraryWriteState().pending, 0)
  await new Promise((resolve) => setTimeout(resolve, 5))
  // Its answer, read before the write, arrives after the write settled.
  answerList(envelope(page([trackRow({ title: 'Old title' })])))
  await list
  assert.equal(findCachedRow(client, trackPlaceholder, 'track-1'), undefined)

  await client.fetchQuery({
    queryKey: ['tracks', 'browse', 'after', 1],
    queryFn: async () => page([trackRow({ title: 'New title' })]),
  })
  assert.equal(
    findCachedRow(client, trackPlaceholder, 'track-1')?.title,
    'New title',
  )
})

function seam(answer: (path: string) => Promise<DeviceAnswer>) {
  const paths: string[] = []
  installDeviceSeam({
    read: (path) => {
      paths.push(path)
      return answer(path)
    },
    beginWrite: () => () => undefined,
    unauthorized: () => undefined,
  })
  return paths
}

test('the copy answers its item read with the parsed row', async (t) => {
  t.after(() => installDeviceSeam(undefined))
  const paths = seam(async () => ({
    data: { entity: 'track', item: trackRow({ id: 'a/b' }) },
  }))
  const row = await readDeviceRow(trackPlaceholder, 'a/b')
  assert.equal(row?.title, 'Synthetic track')
  assert.deepEqual(paths, ['/api/v1/device/items/track/a%2Fb'])
})

test('no copy row when the seam is absent, does not answer, fails, or answers another entity or a rejected row', async (t) => {
  t.after(() => installDeviceSeam(undefined))
  installDeviceSeam(undefined)
  assert.equal(await readDeviceRow(trackPlaceholder, 'track-1'), null)
  seam(async () => undefined)
  assert.equal(await readDeviceRow(trackPlaceholder, 'track-1'), null)
  seam(async () => ({ data: { entity: 'track', item: { id: 'track-1' } } }))
  assert.equal(await readDeviceRow(trackPlaceholder, 'track-1'), null)
  seam(async () => ({ data: { entity: 'album', item: trackRow() } }))
  assert.equal(await readDeviceRow(trackPlaceholder, 'track-1'), null)
  seam(() => Promise.reject(new Error('Store failed')))
  assert.equal(await readDeviceRow(trackPlaceholder, 'track-1'), null)
})

test('an aborted copy read rejects with the signal reason', async (t) => {
  t.after(() => installDeviceSeam(undefined))
  const controller = new AbortController()
  const reason = new DOMException('Closed', 'AbortError')
  seam(() => {
    controller.abort(reason)
    return Promise.reject(reason)
  })
  await assert.rejects(
    readDeviceRow(trackPlaceholder, 'track-1', controller.signal),
    (error: unknown) => error === reason,
  )
})

test("a cached row comes with its query's data time", async () => {
  const client = new QueryClient()
  findCachedRow(client, trackPlaceholder, 'track-1')
  await client.fetchQuery({
    queryKey: ['tracks', 'browse', 'timed', 1],
    queryFn: async () => page([trackRow()]),
  })
  const query = client
    .getQueryCache()
    .find({ queryKey: ['tracks', 'browse', 'timed', 1] })
  assert.ok(query)
  const entry = findCachedEntry(client, trackPlaceholder, 'track-1')
  assert.equal(entry?.row.title, 'Synthetic track')
  assert.equal(entry?.dataUpdatedAt, query.state.dataUpdatedAt)
})

test("the copy's row comes with its last sync time as the read started, or null when unknown", async (t) => {
  t.after(() => installDeviceSeam(undefined))
  t.after(() => publishDeviceStoreStatus({ state: 'off' }))
  seam(async () => {
    // A sync completing during the read is not counted.
    publishDeviceStoreStatus({ state: 'ready', syncedAt: 2_000 })
    return { data: { entity: 'track', item: trackRow() } }
  })
  publishDeviceStoreStatus({ state: 'ready', syncedAt: 1_000 })
  assert.equal(
    (await readDeviceEntry(trackPlaceholder, 'track-1'))?.syncedAt,
    1_000,
  )
  publishDeviceStoreStatus({ state: 'other-tab' })
  const unknown = await readDeviceEntry(trackPlaceholder, 'track-1')
  assert.equal(unknown?.row.title, 'Synthetic track')
  assert.equal(unknown?.syncedAt, null)
  seam(async () => undefined)
  assert.equal(await readDeviceEntry(trackPlaceholder, 'track-1'), null)
})

test('the newer source gives the placeholder', () => {
  const cached = { row: { id: 'cached' }, dataUpdatedAt: 1_000 }
  const synced = (syncedAt: number | null) => ({
    row: { id: 'copy' },
    syncedAt,
  })
  // The copy synced after the list was fetched.
  assert.equal(newerPlaceholder(cached, synced(1_001))?.id, 'copy')
  // The list was fetched after the copy's last sync, or at the same time.
  assert.equal(newerPlaceholder(cached, synced(999))?.id, 'cached')
  assert.equal(newerPlaceholder(cached, synced(1_000))?.id, 'cached')
  // The copy's sync time is unknown.
  assert.equal(newerPlaceholder(cached, synced(null))?.id, 'cached')
  // One source only.
  assert.equal(newerPlaceholder(undefined, synced(null))?.id, 'copy')
  assert.equal(newerPlaceholder(cached, null)?.id, 'cached')
  assert.equal(newerPlaceholder(cached, undefined)?.id, 'cached')
  assert.equal(newerPlaceholder(undefined, null), undefined)
})
