import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import { findCachedRow, readDeviceRow } from './detail-placeholder'
import { artistPlaceholder } from './detail-placeholders/artist'
import { installDeviceSeam } from './device-store/seam'
import { libraryWriteState } from './library-writes'

function artistRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'artist-1',
    name: 'Example artist',
    sortName: null,
    createdAt: '2025-01-02T00:00:00.000Z',
    inLibrary: true,
    artworkUrl: null,
    albumCount: 2,
    trackCount: 9,
    playlistCount: 3,
    scrobbleCount: 40,
    ...overrides,
  }
}

/** Later than any write settled so far in this file. */
function fresh() {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1
}

test('a row on a cached Artists Browse page is found and stripped of request-dependent fields', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['artists', 'browse', '{}', 1],
    {
      items: [
        artistRow({ id: 'other' }),
        artistRow({
          listeningScrobbles: 5,
          listeningMonths: [1, 4],
          links: [
            {
              provider: 'spotify',
              label: 'Spotify',
              url: 'https://open.spotify.com/artist/1234567890ABCDEFGHIJKL',
            },
          ],
        }),
      ],
      page: 1,
      size: 50,
      hasMore: false,
    },
    { updatedAt: fresh() },
  )
  const row = findCachedRow(client, artistPlaceholder, 'artist-1')
  assert.equal(row?.name, 'Example artist')
  assert.equal(row?.playlistCount, 3)
  assert.equal(row !== undefined && 'listeningScrobbles' in row, false)
  assert.equal(row !== undefined && 'listeningMonths' in row, false)
  assert.equal(row !== undefined && 'links' in row, false)
  assert.equal(findCachedRow(client, artistPlaceholder, 'missing'), undefined)
})

test("the copy's artist item read gives the row", async (t) => {
  t.after(() => installDeviceSeam(undefined))
  const paths: string[] = []
  installDeviceSeam({
    read: async (path) => {
      paths.push(path)
      return { data: { entity: 'artist', item: artistRow() } }
    },
    beginWrite: () => () => undefined,
    unauthorized: () => undefined,
  })
  const row = await readDeviceRow(artistPlaceholder, 'artist-1')
  assert.equal(row?.name, 'Example artist')
  assert.deepEqual(paths, ['/api/v1/device/items/artist/artist-1'])
})
