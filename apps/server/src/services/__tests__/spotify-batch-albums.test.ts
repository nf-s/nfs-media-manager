import { beforeEach, expect, it, vi } from 'vitest'
import type { confirmedSpotifyAlbumId } from '@/lib/album-match-identities'

type AlbumEvidence = Parameters<typeof confirmedSpotifyAlbumId>[0]
type Album = {
  id: string
  album: { spotifyUrl: string | null }
  providerReferences: AlbumEvidence['references']
  referenceOverrides: AlbumEvidence['overrides']
}

const mocks = vi.hoisted(() => ({
  albums: vi.fn<() => Promise<Album[]>>(),
  rejections:
    vi.fn<
      typeof import('../album-match-rejections').readAlbumMatchRejectionsForItems
    >(),
}))
vi.mock('@/lib/db', () => ({
  db: { query: { mediaItem: { findMany: mocks.albums } } },
}))
vi.mock('../album-match-rejections', () => ({
  readAlbumMatchRejectionsForItems: mocks.rejections,
}))

import { spotifyBatchAlbumTargets } from '../spotify-batch-albums'

const first = '1'.repeat(22)
const second = '2'.repeat(22)
const url = `https://open.spotify.com/album/${first}`
const reference = (externalId: string, referenceType = 'album') => ({
  provider: 'spotify',
  referenceType,
  externalId,
})
function album(
  id: string,
  providerReferences: Album['providerReferences'],
  referenceOverrides: Album['referenceOverrides'] = [],
): Album {
  return {
    id,
    album: { spotifyUrl: null },
    providerReferences,
    referenceOverrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.rejections.mockResolvedValue(new Map())
})

it('keeps job order and duplicate IDs with one bulk read of each kind', async () => {
  mocks.albums.mockResolvedValue([
    album('manual', [reference(first)], [reference(first), reference(second)]),
    album('owned', [reference(url, 'spotify_album'), reference(first)]),
  ])
  const targets = await spotifyBatchAlbumTargets([
    { id: 'one', mediaItemId: 'owned' },
    { id: 'two', mediaItemId: 'missing' },
    { id: 'three', mediaItemId: 'manual' },
    { id: 'four', mediaItemId: 'owned' },
  ])
  expect([...targets]).toEqual([
    ['one', first],
    ['three', second],
    ['four', first],
  ])
  expect(mocks.albums).toHaveBeenCalledTimes(1)
  expect(mocks.rejections).toHaveBeenCalledTimes(1)
})

it('leaves speculative, conflicting and unaccepted addresses to the normal lookup', async () => {
  const rows = [
    { ...album('display', []), album: { spotifyUrl: url } },
    album('other', [{ ...reference(first, 'spotify'), provider: 'other' }]),
    album('invalid', [reference('invalid')]),
    album('unverified', [
      { ...reference(first), metadata: { verified: false } },
    ]),
    album('superseded', [
      { ...reference(first), metadata: { superseded: true } },
    ]),
    album('conflict', [reference(first), reference(second)]),
    album('manual', [], [reference(first), reference(second, 'spotify')]),
    album(
      'cross-override',
      [reference(first)],
      [{ ...reference(second, 'spotify'), provider: 'musicbrainz' }],
    ),
    album(
      'overlapping-override',
      [reference(first)],
      [reference(second), { ...reference(first), provider: 'imdb' }],
    ),
    album('core', [
      reference(first),
      {
        provider: 'musicbrainz-core',
        referenceType: 'spotify-album',
        externalId: second,
        metadata: { sourceSnapshotId: 'fixture', revision: 'test' },
      },
    ]),
  ]
  mocks.albums.mockResolvedValue(rows)
  const targets = await spotifyBatchAlbumTargets(
    rows.map(({ id }) => ({ id, mediaItemId: id })),
  )
  expect([...targets]).toEqual([])
})

it('respects rejected aliases without reviving a previous manual choice', async () => {
  mocks.albums.mockResolvedValue([
    album(
      'rejected',
      [reference(first)],
      [reference(first), reference(second)],
    ),
    album('accepted', [reference(second)]),
  ])
  mocks.rejections.mockResolvedValue(
    new Map([
      [
        'rejected',
        [
          {
            provider: 'spotify',
            sourceProvider: 'spotify',
            snapshotId: 'fixture',
            referenceType: 'url',
            identifier: `https://open.spotify.com/album/${second}`,
            aliases: [reference(second, 'spotify_album')],
            rejectedAt: '2026-01-01T00:00:00Z',
          },
        ],
      ],
    ]),
  )
  expect([
    ...(await spotifyBatchAlbumTargets([
      { id: 'one', mediaItemId: 'rejected' },
      { id: 'two', mediaItemId: 'accepted' },
    ])),
  ]).toEqual([['two', second]])
})

it('does no work for an empty selection', async () => {
  expect(await spotifyBatchAlbumTargets([])).toEqual(new Map())
  expect(mocks.albums).not.toHaveBeenCalled()
  expect(mocks.rejections).not.toHaveBeenCalled()
})
