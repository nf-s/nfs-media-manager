import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AlbumCollectionRosterQuerySchema } from '@repo/schemas/album-collections'

const mocks = vi.hoisted(() => ({
  local: vi.fn(),
  loadAlbums: vi.fn(),
  members: vi.fn(),
}))

/** `rosterLocalAlbums` reads one select; it answers the saved albums. */
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({ where: () => mocks.local() }),
      }),
    }),
  },
}))
vi.mock('../media', () => ({ loadAlbums: mocks.loadAlbums }))
vi.mock('../musicbrainz-series-directory', () => ({
  requireSavedAlbumSeries: async () => ({ id: 'series-fixture' }),
}))
vi.mock('../musicbrainz-series-members', () => ({
  seriesMemberPageSize: 50,
  seriesMemberTotal: async () => 2,
  seriesMemberRows: async () => mocks.members(),
  seriesMemberFromRow: <T>(row: T) => row,
}))

import { getAlbumCollectionRoster } from '../album-collection-roster'

const timestamp = '2026-01-01T00:00:00.000Z'
const member = {
  entityType: 'release_group',
  artist: 'Fixture Ensemble',
  number: null,
  sourceOrder: 0,
  ended: false,
  matchId: null,
}
const saved = {
  ...member,
  relationId: 1,
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Saved member',
  savedAlbumId: 'album-saved',
}
const unsaved = {
  ...member,
  relationId: 2,
  id: '11111111-1111-4111-8111-111111111112',
  title: 'Unsaved member',
  savedAlbumId: null,
}
const browseItem = {
  id: 'album-saved',
  mediaType: 'album',
  slug: 'saved-member',
  title: 'Saved member',
  originalTitle: null,
  summary: null,
  artworkUrl: null,
  releaseDate: null,
  sourceLabel: null,
  metadata: null,
  tags: [],
  credits: [],
  links: [],
  providerReferences: [],
  playlists: [],
  createdAt: timestamp,
  updatedAt: timestamp,
  artistTags: [],
  dateAdded: null,
  durationSec: 1800,
  spotifyUrl: null,
  trackCount: 8,
}

describe('album series roster', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.members.mockResolvedValue([saved, unsaved])
    mocks.local.mockResolvedValue([
      {
        id: 'album-saved',
        artworkUrl: null,
        releaseDate: null,
        coreAlbum: null,
        durationSec: 1800,
        source: 'Fixture',
        dateAdded: null,
        inScope: true,
      },
    ])
    mocks.loadAlbums.mockResolvedValue([browseItem])
  })

  it("adds each saved member's Albums Browse item, read once for the page", async () => {
    const page = await getAlbumCollectionRoster(
      'collection-fixture',
      AlbumCollectionRosterQuerySchema.parse({}),
    )
    expect(mocks.loadAlbums).toHaveBeenCalledExactlyOnceWith(
      ['album-saved'],
      undefined,
    )
    expect(page.items).toMatchObject([
      {
        position: 1,
        title: 'Saved member',
        seriesMember: { savedAlbumId: 'album-saved' },
        browseItem: { id: 'album-saved', mediaType: 'album', trackCount: 8 },
      },
      {
        position: 2,
        title: 'Unsaved member',
        seriesMember: { savedAlbumId: null },
        browseItem: null,
      },
    ])
  })

  it('reads Browse items once for a page sorted by a local value', async () => {
    const page = await getAlbumCollectionRoster(
      'collection-fixture',
      AlbumCollectionRosterQuerySchema.parse({ sortBy: 'durationSec' }),
    )
    expect(mocks.loadAlbums).toHaveBeenCalledTimes(1)
    expect(page.items.map((row) => row.browseItem?.id ?? null)).toEqual([
      'album-saved',
      null,
    ])
  })
})
