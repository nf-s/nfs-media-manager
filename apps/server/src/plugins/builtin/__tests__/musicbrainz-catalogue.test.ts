import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  JsonValue,
  MediaPluginScrapeContext,
  MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import { clearTidalTokenCache } from '@/lib/tidal-api'
import { resolveMusicBrainzCatalogue } from '../musicbrainz-catalogue'
import { musicbrainzPlugin } from '../musicbrainz'
import { spotifyPlugin } from '../spotify'
import { tidalPlugin } from '../tidal'
import { discogsPlugin } from '../discogs'
import {
  forcedAlbumAddress,
  savedForcedAlbumAddress,
  verifyForcedAlbumAddress,
} from '@/services/forced-album-address'
import {
  spotifyAlbumFixture,
  spotifyAlbumId,
  spotifyTokenFixture,
} from './fixtures/spotify'
import {
  tidalAlbumFixture,
  tidalAlbumId,
  tidalAlbumsDocument,
  tidalTokenFixture,
  tidalTrackRange,
} from './fixtures/tidal'

const groupId = '11111111-1111-4111-8111-111111111111'
const editionId = '22222222-2222-4222-8222-222222222222'
const artistId = '33333333-3333-4333-8333-333333333333'
const mergedGroup = '44444444-4444-4444-8444-444444444444'
const seriesId = '55555555-5555-4555-8555-555555555555'
const otherEditionId = '66666666-6666-4666-8666-666666666666'
const barcode = '012345678901'
const titleKey = 'title:example album\texample artist'
const barcodeKey = `barcode:${barcode.padStart(14, '0')}`
const snapshot = { revision: 'fixture-revision', snapshotDate: '2026-11-28' }
const group = {
  id: groupId,
  title: 'Example Album',
  'artist-credit': [
    {
      name: 'Example Artist',
      artist: { id: artistId, name: 'Example Artist', country: null },
    },
  ],
  'first-release-date': '2020-05',
  'primary-type': 'Album',
  relations: [
    {
      type: 'part of',
      'type-id': '01018437-91d8-36b9-bf89-3f885d53b5bd',
      direction: 'forward',
      'target-type': 'series',
      series: { id: seriesId, name: 'Fixture series' },
      'attribute-values': { number: '4' },
    },
  ],
}
const spotifyRelation = {
  type: 'free streaming',
  'type-id': '08445ccf-7b99-4438-9f9a-fb9ac18099ee',
  direction: 'forward',
  'target-type': 'url',
  url: { resource: `https://open.spotify.com/album/${spotifyAlbumId}` },
}
const tidalRelation = {
  type: 'streaming',
  'type-id': '320adf26-96fa-4183-9045-1f5f32f833cb',
  direction: 'forward',
  'target-type': 'url',
  url: { resource: `https://listen.tidal.com/browse/album/${tidalAlbumId}` },
}
const edition = {
  id: editionId,
  title: group.title,
  'artist-credit': group['artist-credit'],
  barcode,
  'track-count': 1,
  relations: [spotifyRelation, tidalRelation],
}
const candidates = {
  kind: 'candidates',
  groupIds: [groupId],
  editionIds: [editionId],
  truncated: false,
}
const rows: Record<string, JsonValue> = {
  [`group:${groupId}`]: { kind: 'group', group },
  [`group:${mergedGroup}`]: { kind: 'group', group },
  [`edition:${editionId}`]: { kind: 'edition', groupId, edition },
  [barcodeKey]: candidates,
  [titleKey]: { ...candidates, editionIds: [] },
}
const storedTags = {
  releaseGroupId: groupId,
  tags: [{ rawName: 'Ambient', sourceKind: 'genre', count: 3 }],
  coverage: { releaseGroupId: groupId, genres: true, tags: true },
}
const options = {
  hasArtwork: false,
  hasDiscogsCommunity: false,
  previousDetails: storedTags,
}
const ref = (
  sourceProvider: string,
  referenceType: string,
  externalId: string,
) => ({
  referenceType,
  externalId,
  isPrimary: true,
  metadata: { sourceProvider },
})

function context(
  overrides: Partial<MediaPluginScrapeContext> = {},
  records = rows,
) {
  return {
    mediaItemId: 'fixture-album',
    mediaType: 'album',
    albumCatalogue: options,
    media: { title: group.title, artists: ['Example Artist'] },
    existingReferences: [],
    secrets: {
      appName: 'OfflineTest',
      appVersion: '1.0',
      contact: 'offline@example.test',
      clientId: 'fixture-client',
      clientSecret: 'fixture-secret',
    },
    request: vi.fn<MediaPluginScrapeContext['request']>(async () => {
      throw new Error('Unexpected API request')
    }),
    lookupMusicBrainzCatalogue: vi.fn(async (key: string) =>
      records[key] ? { ...snapshot, value: records[key] } : null,
    ),
    recordCatalogueEvidence: vi.fn(),
    log: vi.fn(async () => undefined),
    ...overrides,
  } satisfies MediaPluginScrapeContext
}

function replies(...payloads: unknown[]) {
  const queue = [...payloads]
  return vi.fn<MediaPluginScrapeContext['request']>(async () => {
    if (!queue.length) throw new Error('Unexpected API request')
    return Response.json(queue.shift())
  })
}

function scrape(plugin: MediaProviderPlugin, ctx: MediaPluginScrapeContext) {
  if (!plugin.scrapeMediaItem) throw new Error('Missing scraper')
  return plugin.scrapeMediaItem(ctx)
}

describe('forced album address lookup', () => {
  const discogsMaster = {
    id: 17,
    title: group.title,
    artists: [{ id: 3, name: 'Example Artist' }],
    main_release: 24,
  }
  const discogsRelease = { ...discogsMaster, id: 24, master_id: 17 }
  const { items, tracks } = tidalTrackRange(1)
  const forcedRows: Record<string, JsonValue> = {
    ...rows,
    [`group:${groupId}`]: {
      kind: 'group',
      group: {
        ...group,
        relations: [
          {
            type: 'discogs',
            'type-id': '99e550f3-5ab4-3110-b5b9-fe01d970b126',
            'target-type': 'url',
            direction: 'forward',
            ended: false,
            url: { resource: 'https://www.discogs.com/master/17' },
          },
        ],
      },
    },
    [`spotify:${spotifyAlbumId}`]: candidates,
    [`tidal:${tidalAlbumId}`]: candidates,
  }
  it.each([
    {
      plugin: musicbrainzPlugin,
      foreign: ref('spotify', 'album', spotifyAlbumId),
      targetId: groupId,
      responses: [group],
      paths: [`/ws/2/release-group/${groupId}`],
    },
    {
      plugin: spotifyPlugin,
      foreign: ref('musicbrainz', 'release', editionId),
      targetId: spotifyAlbumId,
      responses: [spotifyTokenFixture, spotifyAlbumFixture()],
      paths: ['/api/token', `/v1/albums/${spotifyAlbumId}`],
    },
    {
      plugin: tidalPlugin,
      foreign: ref('musicbrainz', 'release', editionId),
      targetId: tidalAlbumId,
      responses: [
        tidalTokenFixture,
        tidalAlbumsDocument([tidalAlbumFixture(items)], tracks),
      ],
      paths: ['/v1/oauth2/token', '/v2/albums'],
    },
    {
      plugin: discogsPlugin,
      foreign: ref('musicbrainz', 'release-group', groupId),
      targetId: '17',
      responses: [discogsMaster, discogsRelease],
      paths: ['/masters/17', '/releases/24'],
    },
  ])(
    'uses only the live target routes for $plugin.manifest.id after a typed bridge',
    async ({ plugin, foreign, targetId, responses, paths }) => {
      clearTidalTokenCache()
      const provider = plugin.manifest.id
      const fixture = context({}, forcedRows)
      const lookup = vi.fn(fixture.lookupMusicBrainzCatalogue)
      const openLookup = vi.fn(() => lookup)
      const resolved = await forcedAlbumAddress({
        ...fixture.media,
        provider,
        references: [foreign],
        rejected: [],
        coreDismissed: async () => false,
        openLookup,
      })
      const address = resolved?.address
      if (!address) throw new Error('Expected a proven forced address')
      expect(address.reference.externalId).toBe(targetId)
      expect(
        lookup.mock.calls.every(([key]) => !key.startsWith('title:')),
      ).toBe(true)
      expect(lookup.mock.calls.length).toBeLessThanOrEqual(3)
      const request = replies(...responses)
      const result = await scrape(plugin, {
        ...fixture,
        albumCatalogue: undefined,
        lookupMusicBrainzCatalogue: undefined,
        request,
        existingReferences: [address.reference, foreign],
      })
      expect(
        request.mock.calls.map(([url]) => new URL(String(url)).pathname),
      ).toEqual(paths)
      if (provider === 'tidal')
        expect(
          new URL(String(request.mock.calls[1]?.[0])).searchParams.get(
            'filter[id]',
          ),
        ).toBe(targetId)
      expect(() => verifyForcedAlbumAddress(address, result)).not.toThrow()
      expect(result.payload).not.toHaveProperty('catalogue')
      expect(
        savedForcedAlbumAddress(
          { catalogueAttempts: [address.evidence] },
          provider,
        ),
      ).toEqual(address.reference)

      openLookup.mockClear()
      await expect(
        forcedAlbumAddress({
          ...fixture.media,
          provider,
          references: [foreign, address.reference],
          rejected: [],
          coreDismissed: async () => false,
          openLookup,
        }),
      ).resolves.toBeUndefined()
      expect(openLookup).not.toHaveBeenCalled()
    },
  )

  it('does not read pack records for a group-only streaming address, a wrong type, or a dismissal', async () => {
    const lookup = context({}, forcedRows).lookupMusicBrainzCatalogue
    const seed = {
      title: group.title,
      artists: ['Example Artist'],
      provider: 'spotify',
      rejected: [],
      openLookup: () => lookup,
    }
    for (const reference of [
      ref('musicbrainz', 'release-group', groupId),
      ref('musicbrainz', 'recording', editionId),
    ])
      await expect(
        forcedAlbumAddress({
          ...seed,
          references: [reference],
          coreDismissed: async () => false,
        }),
      ).resolves.toBeUndefined()
    await expect(
      forcedAlbumAddress({
        ...seed,
        references: [ref('musicbrainz', 'release', editionId)],
        coreDismissed: async () => true,
      }),
    ).resolves.toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()
  })

  it('leaves a missing mapping unresolved and rejects a vetoed proven destination', async () => {
    const fixture = context({}, forcedRows)
    const base = {
      ...fixture.media,
      provider: 'spotify',
      openLookup: () => fixture.lookupMusicBrainzCatalogue,
      coreDismissed: async () => false,
    }
    const missing = await forcedAlbumAddress({
      ...base,
      references: [ref('tidal', 'album', '999999999')],
      rejected: [],
    })
    expect(missing?.address).toBeUndefined()
    await expect(
      forcedAlbumAddress({
        ...base,
        references: [ref('musicbrainz', 'release', editionId)],
        rejected: [
          {
            provider: 'spotify',
            sourceProvider: 'spotify',
            referenceType: 'album',
            identifier: spotifyAlbumId,
            aliases: [],
          },
        ],
      }),
    ).rejects.toThrow('previously rejected')
  })

  it('does not fall back to names when live Spotify disagrees with a proven edition', async () => {
    const fixture = context({}, forcedRows)
    const resolved = await forcedAlbumAddress({
      ...fixture.media,
      provider: 'spotify',
      references: [ref('musicbrainz', 'release', editionId)],
      openLookup: () => fixture.lookupMusicBrainzCatalogue,
      rejected: [],
      coreDismissed: async () => false,
    })
    const address = resolved?.address
    if (!address) throw new Error('Missing confirmed edition')
    const request = replies(spotifyTokenFixture, {
      ...spotifyAlbumFixture(),
      name: 'An unrelated album',
    })
    const result = await scrape(spotifyPlugin, {
      ...fixture,
      albumCatalogue: undefined,
      lookupMusicBrainzCatalogue: undefined,
      request,
      existingReferences: [address.reference],
    })
    expect(() => verifyForcedAlbumAddress(address, result)).toThrow(
      'could not confirm',
    )
    expect(
      request.mock.calls.map(([url]) => new URL(String(url)).pathname),
    ).toEqual(['/api/token', '/v1/albums/' + spotifyAlbumId])
  })
})

describe('MusicBrainz snapshot coverage and identity', () => {
  it('saves core and prior tag evidence without an API call and keeps series membership', async () => {
    const ctx = context({
      existingReferences: [ref('musicbrainz', 'release-group', mergedGroup)],
    })
    const result = await scrape(musicbrainzPlugin, ctx)
    expect(ctx.request).not.toHaveBeenCalled()
    expect(ctx.lookupMusicBrainzCatalogue).toHaveBeenCalledWith(
      `group:${mergedGroup}`,
    )
    expect(result.normalized.references[0]?.externalId).toBe(groupId)
    expect(result.normalized.playlists).toEqual([
      {
        externalId: seriesId,
        name: 'Fixture series',
        kind: 'collection',
        position: 4,
      },
    ])
    expect(
      result.normalized.mediaPatch?.metadata?.['plugin.musicbrainz.details'],
    ).toMatchObject({ tags: [{ name: 'Ambient', kind: 'genre', count: 3 }] })
    expect(result.payload).toMatchObject({
      catalogue: {
        ...snapshot,
        mode: 'snapshot',
        missingFields: [],
        carriedFields: ['genres', 'tags'],
        releaseGroup: group,
      },
    })
    expect(ctx.recordCatalogueEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ releaseGroup: group }),
    )
  })

  it('checks live for uncovered tag fields using the resolved group, retaining both sources', async () => {
    const liveReleaseGroup = {
      id: groupId,
      title: group.title,
      'artist-credit': group['artist-credit'],
      tags: [{ name: 'Live tag', count: 2 }],
    }
    const request = replies(liveReleaseGroup)
    const ctx = context({
      albumCatalogue: {
        ...options,
        previousDetails: { ...storedTags, releaseGroupId: mergedGroup },
      },
      request,
    })
    const result = await scrape(musicbrainzPlugin, ctx)
    expect(ctx.lookupMusicBrainzCatalogue).toHaveBeenCalledWith(titleKey)
    expect(request).toHaveBeenCalledTimes(1)
    expect(new URL(String(request.mock.calls[0]?.[0])).pathname).toBe(
      `/ws/2/release-group/${groupId}`,
    )
    expect(result.payload).toMatchObject({
      catalogue: {
        mode: 'mixed',
        missingFields: ['genres', 'tags'],
        releaseGroup: group,
        liveReleaseGroup,
        liveFields: ['tags'],
      },
      releaseGroup: { ...group, tags: [{ name: 'Live tag', count: 2 }] },
    })
    expect(result.normalized.playlists[0]?.externalId).toBe(seriesId)
    expect(result.normalized.tags).toContainEqual(
      expect.objectContaining({ name: 'Live tag' }),
    )
  })

  it('fetches only the uncovered kind and keeps verified empty results for the next scrape', async () => {
    const request = replies({
      id: groupId,
      title: group.title,
      'artist-credit': group['artist-credit'],
      genres: [],
      tags: [],
    })
    const ctx = context({
      albumCatalogue: {
        ...options,
        previousDetails: { releaseGroupId: groupId, tags: storedTags.tags },
      },
      request,
    })
    const result = await scrape(musicbrainzPlugin, ctx)
    expect(result.payload).toMatchObject({
      catalogue: {
        mode: 'mixed',
        missingFields: ['tags'],
        carriedFields: ['genres'],
        liveFields: ['tags'],
      },
      releaseGroup: { genres: [{ name: 'Ambient', count: 3 }], tags: [] },
    })
    const coverage =
      result.normalized.mediaPatch?.metadata?.[
        'plugin.musicbrainz.groupCoverage'
      ]
    expect(coverage).toEqual({
      releaseGroupId: groupId,
      genres: true,
      tags: true,
    })
    const next = context({
      albumCatalogue: {
        ...options,
        previousDetails: {
          releaseGroupId: groupId,
          tags: storedTags.tags,
          coverage: coverage ?? null,
        },
      },
    })
    expect((await scrape(musicbrainzPlugin, next)).payload).toMatchObject({
      catalogue: { mode: 'snapshot', missingFields: [] },
    })
    expect(next.request).not.toHaveBeenCalled()
  })

  it('keeps a changed live group separate from the old snapshot and edition', async () => {
    const liveReleaseGroup = {
      id: mergedGroup,
      title: group.title,
      'artist-credit': group['artist-credit'],
      genres: [],
      tags: [{ name: 'Current tag' }],
    }
    const request = replies(liveReleaseGroup)
    const ctx = context({
      albumCatalogue: { ...options, previousDetails: undefined },
      existingReferences: [ref('musicbrainz', 'release', editionId)],
      request,
    })
    const result = await scrape(musicbrainzPlugin, ctx)
    expect(result.payload).toMatchObject({
      catalogue: { releaseGroup: group, liveReleaseGroup },
      releaseGroup: liveReleaseGroup,
    })
    expect(result.normalized.references).toEqual([
      {
        referenceType: 'release-group',
        externalId: mergedGroup,
        isPrimary: true,
      },
    ])
    expect(result.normalized.playlists).toEqual([])
  })

  it('checks live for genres when prior evidence covers tags only', async () => {
    const request = replies({
      id: groupId,
      title: group.title,
      'artist-credit': group['artist-credit'],
      genres: [],
    })
    const result = await scrape(
      musicbrainzPlugin,
      context({
        albumCatalogue: {
          ...options,
          previousDetails: {
            releaseGroupId: groupId,
            tags: [{ rawName: 'Existing tag', sourceKind: 'tag' }],
          },
        },
        request,
      }),
    )
    expect(request).toHaveBeenCalledTimes(1)
    expect(result.payload).toMatchObject({
      catalogue: {
        missingFields: ['genres'],
        carriedFields: ['tags'],
        liveFields: ['genres'],
      },
      releaseGroup: { genres: [], tags: [{ name: 'Existing tag' }] },
    })
  })

  it('gives the current manual edition precedence over an older group for snapshot and explicit refresh', async () => {
    const manualEdition = {
      ...ref('musicbrainz', 'release', editionId),
      metadata: { sourceProvider: 'musicbrainz', manualOverride: true },
    }
    const existingReferences = [
      manualEdition,
      ref('musicbrainz', 'release-group', mergedGroup),
    ]
    const snapshotResult = await scrape(
      musicbrainzPlugin,
      context(
        { existingReferences },
        {
          ...rows,
          [`group:${mergedGroup}`]: {
            kind: 'group',
            group: { ...group, id: mergedGroup },
          },
        },
      ),
    )
    expect(
      snapshotResult.normalized.references.map(({ externalId }) => externalId),
    ).toEqual([groupId, editionId])
    const request = replies(
      { id: editionId, 'release-group': { id: groupId } },
      group,
    )
    const liveResult = await scrape(
      musicbrainzPlugin,
      context({ albumCatalogue: undefined, existingReferences, request }),
    )
    expect(
      liveResult.normalized.references.map(({ externalId }) => externalId),
    ).toEqual([groupId, editionId])
    expect(
      request.mock.calls.map(([url]) => new URL(String(url)).pathname),
    ).toEqual([`/ws/2/release/${editionId}`, `/ws/2/release-group/${groupId}`])
  })

  it('reads the live group on explicit re-scrape without inspecting the snapshot', async () => {
    const request = replies(group)
    const ctx = context({
      albumCatalogue: undefined,
      existingReferences: [ref('musicbrainz', 'release-group', groupId)],
      request,
    })
    const result = await scrape(musicbrainzPlugin, ctx)
    expect(ctx.lookupMusicBrainzCatalogue).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
    expect(result.payload).toEqual({ releaseGroup: group })
  })

  it('uses the live bounded name search after a snapshot miss', async () => {
    const request = replies({ 'release-groups': [group], count: 1 }, group)
    const ctx = context({ request }, {})
    const result = await scrape(musicbrainzPlugin, ctx)
    expect(ctx.lookupMusicBrainzCatalogue).toHaveBeenCalledWith(titleKey)
    expect(request).toHaveBeenCalledTimes(2)
    expect(result.payload).toEqual({ releaseGroup: group })
  })

  it('does not infer an edition from title alone or two editions of the same group', async () => {
    const nameMatch = await resolveMusicBrainzCatalogue(context())
    expect(nameMatch).toMatchObject({ groupId, matchedBy: 'title-and-artist' })
    expect(nameMatch?.edition).toBeUndefined()
    const barcodeMatch = await resolveMusicBrainzCatalogue(
      context(
        { existingReferences: [ref('spotify', 'upc', barcode)] },
        {
          ...rows,
          [barcodeKey]: {
            ...candidates,
            editionIds: [editionId, otherEditionId],
          },
          [`edition:${otherEditionId}`]: {
            kind: 'edition',
            groupId,
            edition: { ...edition, id: otherEditionId },
          },
        },
      ),
    )
    expect(barcodeMatch).toMatchObject({ groupId, matchedBy: 'barcode' })
    expect(barcodeMatch?.edition).toBeUndefined()
  })

  it('opens independently corroborated edition links without a streaming provider call', async () => {
    const ctx = context({
      existingReferences: [ref('discogs', 'upc', barcode)],
    })
    const result = await scrape(musicbrainzPlugin, ctx)
    expect(ctx.request).not.toHaveBeenCalled()
    expect(result.payload).toMatchObject({
      catalogue: {
        editionLinks: [
          {
            service: 'spotify',
            label: 'Spotify',
            externalId: spotifyAlbumId,
            url: spotifyRelation.url.resource,
          },
          {
            service: 'tidal',
            label: 'TIDAL',
            externalId: tidalAlbumId,
            url: tidalRelation.url.resource,
          },
        ],
      },
    })
    expect(
      result.normalized.references.map(({ referenceType }) => referenceType),
    ).toEqual(['release-group'])
  })

  it('omits a MusicBrainz link when the owner chose a different streaming edition', async () => {
    const ctx = context({
      existingReferences: [
        ref('musicbrainz', 'release', editionId),
        {
          ...ref('spotify', 'album', 'ZZZZZZZZZZZZZZZZZZZZZZ'),
          metadata: { sourceProvider: 'spotify', manualOverride: true },
        },
      ],
    })
    const result = await scrape(musicbrainzPlugin, ctx)
    expect(ctx.request).not.toHaveBeenCalled()
    expect(result.payload).toMatchObject({
      catalogue: {
        editionLinks: [{ service: 'tidal', externalId: tidalAlbumId }],
      },
    })
  })

  it('honors the manual release group and blocks a rejected canonical redirect', async () => {
    const corrected = context({
      existingReferences: [ref('musicbrainz', 'release-group', mergedGroup)],
      isCatalogueMatchRejected: (provider, reference) =>
        provider === 'musicbrainz' && reference.externalId === groupId,
    })
    expect(await resolveMusicBrainzCatalogue(corrected)).toBeNull()
    const ctx = context(
      {
        existingReferences: [
          ref('musicbrainz', 'release-group', groupId),
          ref('spotify', 'upc', barcode),
        ],
      },
      {
        ...rows,
        [`edition:${editionId}`]: {
          kind: 'edition',
          groupId: mergedGroup,
          edition,
        },
      },
    )
    const match = await resolveMusicBrainzCatalogue(ctx)
    expect(match).toMatchObject({ groupId, matchedBy: 'release-group' })
    expect(match?.edition).toBeUndefined()
  })
})

describe('MusicBrainz typed streaming links', () => {
  beforeEach(() => clearTidalTokenCache())

  it('skips Spotify search while retaining a live Spotify album and track read', async () => {
    const request = replies(spotifyTokenFixture, spotifyAlbumFixture())
    const ctx = context({
      existingReferences: [ref('discogs', 'upc', barcode)],
      request,
    })
    const result = await scrape(spotifyPlugin, ctx)
    expect(request).toHaveBeenCalledTimes(2)
    expect(new URL(String(request.mock.calls[1]?.[0])).pathname).toBe(
      `/v1/albums/${spotifyAlbumId}`,
    )
    expect(result.normalized.tracks[0]?.title).toBe('Opening')
    expect(result.payload).toMatchObject({
      catalogue: {
        ...snapshot,
        provider: 'musicbrainz',
        releaseId: editionId,
        release: edition,
      },
    })
  })

  it('ignores a group link, wrong release relation and rejected ID before the live Spotify search', async () => {
    const wrongRelations = [
      { ...spotifyRelation, 'type-id': '320adf26-96fa-4183-9045-1f5f32f833cb' },
      {
        ...spotifyRelation,
        url: { resource: `https://open.spotify.com/track/${spotifyAlbumId}` },
      },
      { ...spotifyRelation, attributes: ['video'] },
      { ...spotifyRelation, ended: true },
      {
        ...spotifyRelation,
        url: { resource: `https://other.example/album/${spotifyAlbumId}` },
      },
    ]
    const replacement = {
      ...spotifyAlbumFixture(),
      id: 'ZZZZZZZZZZZZZZZZZZZZZZ',
    }
    for (const relations of [wrongRelations, [spotifyRelation]]) {
      const request = replies(
        spotifyTokenFixture,
        { albums: { items: [replacement], total: 1 } },
        replacement,
      )
      const ctx = context(
        {
          existingReferences: [ref('discogs', 'upc', barcode)],
          request,
          isCatalogueMatchRejected: (provider, reference) =>
            relations !== wrongRelations &&
            provider === 'spotify' &&
            reference.externalId === spotifyAlbumId,
        },
        {
          ...rows,
          [`group:${groupId}`]: {
            kind: 'group',
            group: { ...group, relations: [spotifyRelation] },
          },
          [`edition:${editionId}`]: {
            kind: 'edition',
            groupId,
            edition: { ...edition, relations },
          },
        },
      )
      const result = await scrape(spotifyPlugin, ctx)
      expect(new URL(String(request.mock.calls[1]?.[0])).pathname).toBe(
        '/v1/search',
      )
      expect(result.normalized.references[0]?.externalId).toBe(replacement.id)
    }
  })

  it('reads TIDAL by an exact typed edition link and verifies the live barcode', async () => {
    const { items, tracks } = tidalTrackRange(1)
    const document = tidalAlbumsDocument([tidalAlbumFixture(items)], tracks)
    const request = replies(tidalTokenFixture, document)
    const ctx = context({
      existingReferences: [ref('discogs', 'upc', barcode)],
      request,
    })
    const result = await scrape(tidalPlugin, ctx)
    expect(request).toHaveBeenCalledTimes(2)
    const params = new URL(String(request.mock.calls[1]?.[0])).searchParams
    expect(params.get('filter[id]')).toBe(tidalAlbumId)
    expect(params.has('filter[barcodeId]')).toBe(false)
    expect(result.payload).toMatchObject({
      catalogue: { releaseId: editionId, externalId: tidalAlbumId },
    })
    expect(result.normalized.tracks).toHaveLength(1)
  })

  it('falls back to the Spotify UPC when the TIDAL response disagrees with the edition', async () => {
    const { items, tracks } = tidalTrackRange(1)
    const wrongBarcode = tidalAlbumsDocument(
      [tidalAlbumFixture(items, { barcodeId: '000000000000' })],
      tracks,
    )
    const correct = tidalAlbumsDocument([tidalAlbumFixture(items)], tracks)
    const request = replies(tidalTokenFixture, wrongBarcode, correct)
    const ctx = context({
      existingReferences: [ref('spotify', 'upc', barcode)],
      request,
    })
    const result = await scrape(tidalPlugin, ctx)
    expect(
      new URL(String(request.mock.calls[2]?.[0])).searchParams.get(
        'filter[barcodeId]',
      ),
    ).toBe(barcode)
    expect(result.normalized.references[0]?.metadata?.['matchedBy']).toBe('upc')
    expect(ctx.recordCatalogueEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ releaseId: editionId }),
    )
  })
})
