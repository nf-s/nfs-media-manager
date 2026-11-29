import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import { findCachedRow, readDeviceRow } from './detail-placeholder'
import { albumPlaceholder } from './detail-placeholders/album'
import { filmPlaceholder } from './detail-placeholders/film'
import { installDeviceSeam } from './device-store/seam'
import { libraryWriteState } from './library-writes'

const timestamp = '2026-01-01T00:00:00.000Z'

function mediaRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-1',
    slug: 'synthetic-item',
    title: 'Synthetic item',
    originalTitle: null,
    summary: null,
    artworkUrl: null,
    releaseDate: '2024-03-01',
    sourceLabel: null,
    metadata: null,
    tags: [],
    credits: [],
    links: [],
    providerReferences: [],
    playlists: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  }
}

function albumRow(overrides: Record<string, unknown> = {}) {
  return mediaRow({
    mediaType: 'album',
    artistTags: [],
    dateAdded: null,
    durationSec: 1800,
    spotifyUrl: null,
    trackCount: 8,
    ...overrides,
  })
}

function filmRow(overrides: Record<string, unknown> = {}) {
  return mediaRow({
    mediaType: 'film',
    runtimeMinutes: 95,
    watched: false,
    sourceKind: null,
    budget: null,
    boxOffice: null,
    ...overrides,
  })
}

function page(items: unknown[]) {
  return { items, page: 1, size: 50, totalCount: items.length, pageCount: 1 }
}

/** Later than any write settled so far in this file. */
function fresh() {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1
}

/** Metadata selection rows carry provider freshness beside the list row. */
const selectionFields = {
  hasLegacyImport: false,
  lastScrapedAt: null,
  hasProviderIdentifier: true,
  providerFreshness: {},
}

test('each cache that lists albums gives the album row, without request-dependent fields', () => {
  const sources: [unknown[], (id: string) => unknown][] = [
    [
      ['albums', 'browse', 'identity', 1],
      (id) => page([albumRow({ id, listeningScrobbles: 4 })]),
    ],
    [
      ['albums', 'title-suggestions', [], false, {}],
      (id) => page([albumRow({ id })]),
    ],
    [
      ['album-selection', 'provider=fixture', 1],
      (id) => page([albumRow({ id, ...selectionFields })]),
    ],
    [['album-picker', 'synthetic'], (id) => page([albumRow({ id })])],
    [
      ['artist-overview', '/api/v1/artists/artist-1', 'albums', 'page=1'],
      (id) => page([albumRow({ id })]),
    ],
    [
      ['library-playlists', 'entries', 'list-1', 1],
      (id) =>
        page([
          {
            id: 'entry-1',
            position: 1,
            addedAt: timestamp,
            item: albumRow({ id }),
          },
        ]),
    ],
  ]
  const client = new QueryClient()
  for (const [index, [key, data]] of sources.entries())
    client.setQueryData(key, data(`album-${index}`), { updatedAt: fresh() })
  for (const index of sources.keys()) {
    const row = findCachedRow(client, albumPlaceholder, `album-${index}`)
    assert.equal(row?.id, `album-${index}`)
    assert.equal(row?.trackCount, 8)
    assert.equal(row !== undefined && 'listeningScrobbles' in row, false)
    assert.equal(row !== undefined && 'providerFreshness' in row, false)
  }
})

test('each cache that lists films gives the film row', () => {
  const sources: [unknown[], (id: string) => unknown][] = [
    [['films', 'browse', 'identity', 1], (id) => page([filmRow({ id })])],
    [
      ['films', 'title-suggestions', [], false, {}],
      (id) => page([filmRow({ id })]),
    ],
    [
      ['film-selection', 'provider=fixture', 1],
      (id) => page([filmRow({ id, ...selectionFields })]),
    ],
    [
      ['library-playlists', 'entries', 'list-2', 1],
      (id) =>
        page([
          {
            id: 'entry-2',
            position: 1,
            addedAt: timestamp,
            item: filmRow({ id }),
          },
        ]),
    ],
  ]
  const client = new QueryClient()
  for (const [index, [key, data]] of sources.entries())
    client.setQueryData(key, data(`film-${index}`), { updatedAt: fresh() })
  for (const index of sources.keys()) {
    const row = findCachedRow(client, filmPlaceholder, `film-${index}`)
    assert.equal(row?.id, `film-${index}`)
    assert.equal(row?.runtimeMinutes, 95)
    assert.equal(row !== undefined && 'providerFreshness' in row, false)
  }
})

test('a row of the other media type is not used', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['library-playlists', 'entries', 'list-3', 1],
    page([{ id: 'entry-3', position: 1, addedAt: timestamp, item: filmRow() }]),
    { updatedAt: fresh() },
  )
  client.setQueryData(['films', 'browse', 'identity', 1], page([filmRow()]), {
    updatedAt: fresh(),
  })
  assert.equal(findCachedRow(client, albumPlaceholder, 'item-1'), undefined)
  assert.equal(findCachedRow(client, filmPlaceholder, 'item-1')?.id, 'item-1')
  client.clear()
  client.setQueryData(
    ['artist-overview', '/api/v1/artists/artist-1', 'albums', 'page=1'],
    page([albumRow()]),
    { updatedAt: fresh() },
  )
  assert.equal(findCachedRow(client, filmPlaceholder, 'item-1'), undefined)
})

test("the copy's item read answers each kind with its own entity only", async (t) => {
  t.after(() => installDeviceSeam(undefined))
  const paths: string[] = []
  // The copy answers an album whatever it is asked; the film kind rejects it.
  installDeviceSeam({
    read: async (path) => {
      paths.push(path)
      return { data: { entity: 'album', item: albumRow({ id: 'a/b' }) } }
    },
    beginWrite: () => () => undefined,
    unauthorized: () => undefined,
  })
  assert.equal(
    (await readDeviceRow(albumPlaceholder, 'a/b'))?.title,
    'Synthetic item',
  )
  assert.equal(await readDeviceRow(filmPlaceholder, 'a/b'), null)
  assert.deepEqual(paths, [
    '/api/v1/device/items/album/a%2Fb',
    '/api/v1/device/items/film/a%2Fb',
  ])
})
