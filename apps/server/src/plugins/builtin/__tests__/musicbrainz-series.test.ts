import { describe, expect, it, vi } from 'vitest'
import type {
  MediaPluginScrapeContext,
  MediaPluginTestContext,
} from '@repo/media-plugin-sdk'
import { musicbrainzPlugin } from '../musicbrainz'

const rankedSeriesId = '11111111-1111-4111-8111-111111111111'
const unrankedSeriesId = '22222222-2222-4222-8222-222222222222'
const albumId = '33333333-3333-4333-8333-333333333333'
const artistId = '44444444-4444-4444-8444-444444444444'
const laterAlbumId = '55555555-5555-4555-8555-555555555555'
const tiedAlbumId = '66666666-6666-4666-8666-666666666666'
const unrankedAlbumId = '77777777-7777-4777-8777-777777777777'
const membershipTypeId = '01018437-91d8-36b9-bf89-3f885d53b5bd'
const seriesName = 'Example Album Picks'
const album = {
  id: albumId,
  title: 'First Album',
  'artist-credit': [
    { name: 'First Artist', artist: { id: artistId, name: 'Artist' } },
  ],
  'first-release-date': '2001-02-03',
  'primary-type': 'Album',
}

function context(payload: unknown) {
  return {
    request: vi.fn<MediaPluginTestContext['request']>(async () =>
      Response.json(payload),
    ),
    secrets: {
      appName: 'OfflineTest',
      appVersion: '1.0',
      contact: 'offline@example.test',
    },
  }
}

function albumContext(payload: unknown) {
  return {
    ...context(payload),
    mediaItemId: 'fixture-album',
    mediaType: 'album',
    existingReferences: [
      {
        referenceType: 'release-group',
        externalId: albumId,
        isPrimary: true,
        metadata: { sourceProvider: 'musicbrainz' },
      },
    ],
    log: vi.fn(async () => undefined),
  } satisfies MediaPluginScrapeContext
}

function seriesRelationship(id: string, number?: string) {
  return {
    type: 'part of',
    'type-id': membershipTypeId,
    direction: 'forward',
    'target-type': 'series',
    series: { id, name: seriesName, type: 'Release group series' },
    'ordering-key': 11,
    'attribute-values': number === undefined ? {} : { number },
  }
}

function albumRelationship(id: string, title: string, number?: string) {
  return {
    type: 'part of',
    'type-id': membershipTypeId,
    direction: 'backward',
    'target-type': 'release_group',
    release_group: { id, title },
    'ordering-key': 12,
    'attribute-values': number === undefined ? {} : { number },
  }
}

describe('MusicBrainz release group series', () => {
  it('discovers distinct memberships during the normal album request and retains their evidence', async () => {
    const ranked = seriesRelationship(rankedSeriesId, '05')
    const ctx = albumContext({
      ...album,
      relations: [
        ranked,
        seriesRelationship(unrankedSeriesId),
        { ...ranked, direction: 'backward' },
        { ...ranked, 'target-type': 'release' },
        { ...ranked, type: 'recorded during' },
        { ...ranked, 'type-id': artistId },
        seriesRelationship('not-an-mbid', '2'),
        {
          type: 'official homepage',
          url: { resource: 'https://example.test/album' },
        },
      ],
    })
    const scrape = musicbrainzPlugin.scrapeMediaItem
    const readStoredCollections = musicbrainzPlugin.readStoredCollections
    if (!scrape || !readStoredCollections)
      throw new Error('Missing MusicBrainz album entry points')
    const result = await scrape(ctx)
    expect(ctx.request).toHaveBeenCalledTimes(1)
    const url = new URL(String(ctx.request.mock.calls[0]?.[0]))
    expect(url.pathname).toBe(`/ws/2/release-group/${albumId}`)
    expect(url.searchParams.get('inc')).toBe(
      'artists+tags+genres+url-rels+series-rels',
    )
    expect(result.normalized.playlists).toEqual([
      {
        externalId: rankedSeriesId,
        name: seriesName,
        kind: 'collection',
        position: 5,
      },
      {
        externalId: unrankedSeriesId,
        name: seriesName,
        kind: 'collection',
        position: 0,
      },
    ])
    expect(
      result.normalized.mediaPatch?.metadata?.['plugin.musicbrainz.details'],
    ).toMatchObject({
      collections: [
        { id: rankedSeriesId, name: seriesName, position: 5 },
        { id: unrankedSeriesId, name: seriesName, position: 0 },
      ],
      links: [
        { label: 'official homepage', url: 'https://example.test/album' },
      ],
    })
    expect(readStoredCollections(result.payload)).toEqual([
      { id: rankedSeriesId, name: seriesName },
      { id: unrankedSeriesId, name: seriesName },
    ])
  })

  it('reads all release group relationships in an explicit scan and preserves gaps, ties and unranked albums', async () => {
    const series = {
      id: rankedSeriesId,
      name: seriesName,
      type: 'Release group series',
      relations: [
        albumRelationship(tiedAlbumId, 'Tied Album', '7'),
        {
          ...albumRelationship(albumId, album.title, '2'),
          release_group: album,
        },
        albumRelationship(unrankedAlbumId, 'Unranked Album', 'bonus'),
        {
          ...albumRelationship(laterAlbumId, 'Later Album', '7'),
          'target-type': 'release-group',
          release_group: undefined,
          'release-group': { id: laterAlbumId, title: 'Later Album' },
        },
        { ...albumRelationship(albumId, 'Non-member'), direction: 'forward' },
        {
          ...albumRelationship(albumId, 'Non-member'),
          'target-type': 'recording',
        },
        { ...albumRelationship(albumId, 'Non-member'), 'type-id': artistId },
      ],
    }
    const ctx = context(series)
    const readPage = musicbrainzPlugin.fetchAlbumCollectionPage
    if (!readPage) throw new Error('Missing MusicBrainz series scan')
    const result = await readPage({
      ...ctx,
      externalId: rankedSeriesId,
      page: 1,
    })
    expect(ctx.request).toHaveBeenCalledTimes(1)
    const url = new URL(String(ctx.request.mock.calls[0]?.[0]))
    expect(url.pathname).toBe(`/ws/2/series/${rankedSeriesId}`)
    expect(url.searchParams.get('inc')).toBe(
      'release-group-rels+artist-credits+url-rels',
    )
    expect(result).toEqual({
      name: seriesName,
      externalId: rankedSeriesId,
      referenceType: 'release-group',
      page: 1,
      pages: 1,
      totalGroups: 4,
      groupIds: [albumId, laterAlbumId, tiedAlbumId, unrankedAlbumId],
      groups: [
        {
          externalId: albumId,
          title: 'First Album',
          artists: ['First Artist'],
          year: 2001,
          releaseType: 'Album',
          position: 2,
          torrents: [],
        },
        {
          externalId: laterAlbumId,
          title: 'Later Album',
          artists: [],
          position: 7,
          torrents: [],
        },
        {
          externalId: tiedAlbumId,
          title: 'Tied Album',
          artists: [],
          position: 7,
          torrents: [],
        },
        {
          externalId: unrankedAlbumId,
          title: 'Unranked Album',
          artists: [],
          position: 0,
          torrents: [],
        },
      ],
    })
  })

  it('validates scan identity, series type, and member IDs before reporting a page', async () => {
    const readPage = musicbrainzPlugin.fetchAlbumCollectionPage
    if (!readPage) throw new Error('Missing MusicBrainz series scan')
    const valid = {
      id: rankedSeriesId,
      name: seriesName,
      type: 'Release group series',
      relations: [],
    }
    const request = (payload: unknown) => ({
      ...context(payload),
      externalId: rankedSeriesId,
      page: 1,
    })
    const ctx = request(valid)
    await expect(
      readPage({ ...ctx, externalId: 'not-an-mbid' }),
    ).rejects.toThrow()
    await expect(readPage({ ...ctx, page: 2 })).rejects.toThrow(
      'only have one page',
    )
    expect(ctx.request).not.toHaveBeenCalled()
    await expect(
      readPage(request({ ...valid, id: unrankedSeriesId })),
    ).rejects.toThrow('returned a different series')
    await expect(
      readPage(request({ ...valid, type: 'Tour' })),
    ).rejects.toThrow()
    await expect(
      readPage(
        request({
          ...valid,
          relations: [albumRelationship('not-an-mbid', 'Invalid Album')],
        }),
      ),
    ).rejects.toThrow()
  })
})
