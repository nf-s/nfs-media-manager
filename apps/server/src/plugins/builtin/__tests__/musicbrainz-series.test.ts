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
})
