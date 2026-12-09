import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MATCH_CANDIDATES_STAGE,
  MatchCandidatesEvidenceSchema,
  MediaPluginManifestSchema,
  ProviderItemAmbiguousError,
  ProviderItemNotFoundError,
  ProviderRequestError,
  providerItemClassification,
  type MediaPluginScrapeContext,
  type MediaProviderPlugin,
  type PluginDiagnostic,
  type PluginReference,
} from '@repo/media-plugin-sdk'
import { musicbrainzPlugin } from '../musicbrainz'
import { lastfmPlugin } from '../lastfm'
import { discogsPlugin } from '../discogs'
import { spotifyPlugin } from '../spotify'
import {
  spotifyAlbumFixture,
  spotifyAlbumId,
  spotifyTokenFixture,
} from './fixtures/spotify'
import { getBuiltinScrapePlugin } from '../index'
import { getBuiltinProviderCatalog } from '@/lib/provider-catalog'
import { readAlbumProviderDetails } from '@/lib/album-provider-details'

const mbid = '11111111-1111-4111-8111-111111111111'
const artistMbid = '22222222-2222-4222-8222-222222222222'
const otherMbid = '33333333-3333-4333-8333-333333333333'
const group = {
  id: mbid,
  title: 'Example Album',
  'artist-credit': [
    {
      name: 'Example Artist',
      artist: { id: artistMbid, name: 'Example Artist' },
    },
  ],
  genres: [{ name: 'Ambient', id: otherMbid, count: 2 }],
  tags: [{ name: 'Dreamy', count: 1 }],
  'first-release-date': '2001',
}
const lastFmAlbum = {
  name: 'Example Album',
  artist: 'Example Artist',
  url: 'https://www.last.fm/music/Example+Artist/Example+Album',
  mbid,
  listeners: '0',
  playcount: '0',
  userplaycount: '0',
  tags: { tag: [{ name: 'Ambient' }] },
  tracks: { track: [{ name: 'Song', duration: '0' }] },
}
const release = {
  id: 22,
  title: 'Example Album',
  artists: [{ id: 10, name: 'Example Artist' }],
  country: 'AU',
  genres: ['Ambient'],
  styles: ['Drone'],
  community: { have: 0, want: 0, rating: { average: 0, count: 0 } },
  tracklist: [
    { type_: 'track', title: 'Song', position: 'A1', duration: '3:01' },
  ],
}
const master = { ...release, id: 11, main_release: 22, community: undefined }

function ref(
  provider: string,
  referenceType: string,
  externalId: string,
): PluginReference {
  return {
    referenceType,
    externalId,
    isPrimary: true,
    metadata: { sourceProvider: provider },
  }
}

function replies(...payloads: unknown[]) {
  const queue = [...payloads]
  return vi.fn<MediaPluginScrapeContext['request']>(async () => {
    if (!queue.length) throw new Error('Exceeded mocked request bound')
    return Response.json(queue.shift())
  })
}

function context(
  overrides: Partial<MediaPluginScrapeContext> = {},
): MediaPluginScrapeContext {
  return {
    mediaItemId: 'offline-album',
    mediaType: 'album',
    media: { title: 'Example Album', artists: ['Example Artist'] },
    existingReferences: [],
    secrets: {
      appName: 'OfflineTest',
      appVersion: '1.0',
      contact: 'offline@example.test',
      apiKey: 'offline-key',
      token: 'offline-token',
      username: 'offline-user',
    },
    request: replies(),
    log: vi.fn(async () => undefined),
    ...overrides,
  }
}

async function scrape(
  plugin: MediaProviderPlugin,
  ctx: MediaPluginScrapeContext,
) {
  if (!plugin.scrapeMediaItem) throw new Error('Missing scraper')
  return plugin.scrapeMediaItem(ctx)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-27T00:00:00Z'))
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Live HTTP is forbidden')
    }),
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('MusicBrainz album adapter', () => {
  it.each([
    {
      plugin: musicbrainzPlugin,
      provider: 'musicbrainz',
      type: 'release-group',
      first: mbid,
      second: otherMbid,
    },
    {
      plugin: discogsPlugin,
      provider: 'discogs',
      type: 'master',
      first: '11',
      second: '12',
    },
    {
      plugin: lastfmPlugin,
      provider: 'lastfm',
      type: 'mbid',
      first: mbid,
      second: otherMbid,
    },
  ])(
    'holds conflicting $provider $type identifiers before sending a request',
    async ({ plugin, provider, type, first, second }) => {
      const request = replies()
      await expect(
        scrape(
          plugin,
          context({
            existingReferences: [
              ref(provider, type, first),
              ref(provider, type, second),
            ],
            request,
          }),
        ),
      ).rejects.toBeInstanceOf(ProviderItemAmbiguousError)
      expect(request).not.toHaveBeenCalled()
    },
  )
  it('validates the entity and credits of an untyped historical album MBID before using it live', async () => {
    const legacy = ref('musicbrainz', 'mbid', otherMbid)
    const request = vi
      .fn<MediaPluginScrapeContext['request']>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        Response.json({
          ...group,
          id: otherMbid,
          'release-group': { id: mbid },
        }),
      )
      .mockResolvedValueOnce(Response.json(group))
    const result = await scrape(
      musicbrainzPlugin,
      context({ existingReferences: [legacy], request }),
    )
    expect(
      request.mock.calls.map(([url]) => new URL(String(url)).pathname),
    ).toEqual([
      '/ws/2/release-group/' + otherMbid,
      '/ws/2/release/' + otherMbid,
      '/ws/2/release-group/' + mbid,
    ])
    expect(result.normalized.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          referenceType: 'release-group',
          externalId: mbid,
        }),
        expect.objectContaining({
          referenceType: 'release',
          externalId: otherMbid,
        }),
      ]),
    )

    const mismatch = replies({
      ...group,
      id: otherMbid,
      title: 'Different release',
    })
    await expect(
      scrape(
        musicbrainzPlugin,
        context({ existingReferences: [legacy], request: mismatch }),
      ),
    ).rejects.toBeInstanceOf(ProviderItemNotFoundError)
    expect(mismatch).toHaveBeenCalledOnce()
  })

  it('checks for a rejected identity before choosing an exact title match', async () => {
    const alternative = { ...group, id: otherMbid }
    const request = replies(
      { count: 2, 'release-groups': [group, alternative] },
      alternative,
    )
    const result = await scrape(
      musicbrainzPlugin,
      context({
        request,
        isRejectedMatch: ({ externalId }) => externalId === mbid,
      }),
    )
    expect(result.normalized.references[0]?.externalId).toBe(otherMbid)
    expect(new URL(request.mock.calls[1]?.[0] ?? '').pathname).toContain(
      otherMbid,
    )
  })

  it('accepts unknown artist countries in searches and release-group lookups', async () => {
    const payload = {
      ...group,
      'artist-credit': [
        { artist: { id: artistMbid, name: 'Example Artist', country: null } },
      ],
    }
    const request = replies({ count: 1, 'release-groups': [payload] }, payload)
    const result = await scrape(musicbrainzPlugin, context({ request }))
    expect(result.normalized.references[0]?.externalId).toBe(mbid)
    expect(result.normalized.tags).toContainEqual(
      expect.objectContaining({ name: 'Ambient' }),
    )
    expect(result.payload).toEqual({ releaseGroup: payload })
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('keeps canonical identity while exposing release-group details and tag weights', async () => {
    const payload = {
      ...group,
      'primary-type': 'Album',
      'secondary-types': ['Live'],
      disambiguation: 'Festival recording',
      relations: [
        {
          type: 'official homepage',
          url: { resource: 'https://example.test/album' },
        },
      ],
    }
    const request = replies(payload)
    const result = await scrape(
      musicbrainzPlugin,
      context({
        media: {
          title: 'Canonical title',
          artists: ['Canonical artist'],
          releaseDate: '2000-01-01',
        },
        existingReferences: [ref('musicbrainz', 'release-group', mbid)],
        request,
      }),
    )
    expect(result.normalized.mediaPatch?.title).toBeUndefined()
    expect(result.normalized.mediaPatch?.releaseDate).toBeUndefined()
    expect(result.normalized.credits).toEqual([])
    expect(
      result.normalized.mediaPatch?.metadata?.['plugin.musicbrainz.details'],
    ).toMatchObject({
      notes: [{ label: 'Disambiguation', text: 'Festival recording' }],
      tags: [
        expect.objectContaining({ name: 'Ambient', kind: 'genre', count: 2 }),
        expect.objectContaining({ name: 'Dreamy', kind: 'tag', count: 1 }),
      ],
      links: [
        { label: 'official homepage', url: 'https://example.test/album' },
      ],
    })
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('uses a corrected owned release-group directly, identifies the application and normalizes provenance', async () => {
    const request = replies(group)
    const result = await scrape(
      musicbrainzPlugin,
      context({
        existingReferences: [ref('musicbrainz', 'release-group', mbid)],
        request,
      }),
    )
    expect(request).toHaveBeenCalledTimes(1)
    const [url, init] = request.mock.calls[0] ?? []
    expect(String(url)).toContain(`/release-group/${mbid}?`)
    expect(new URL(String(url)).searchParams.get('inc')).toBe(
      'artists+tags+genres+url-rels+series-rels',
    )
    expect(new Headers(init?.headers).get('user-agent')).toBe(
      'OfflineTest/1.0 (offline@example.test)',
    )
    expect(result.normalized.tags).toContainEqual({
      name: 'Ambient',
      kind: 'genre',
      source: 'musicbrainz',
      sourceId: otherMbid,
      rawName: 'Ambient',
    })
    expect(result.normalized.references[0]?.referenceType).toBe('release-group')
  })

  it('stops after a shared barcode miss even when album names are available', async () => {
    const request = replies({ releases: [] })
    await expect(
      scrape(
        musicbrainzPlugin,
        context({
          existingReferences: [ref('spotify', 'upc', '123456789012')],
          request,
        }),
      ),
    ).rejects.toBeInstanceOf(ProviderItemNotFoundError)
    expect(request).toHaveBeenCalledOnce()
    expect(
      new URL(String(request.mock.calls[0]?.[0])).searchParams.get('query'),
    ).toBe('barcode:123456789012')
  })

  it('accepts a unique barcode release group without requiring name context', async () => {
    const request = replies(
      { releases: [{ ...group, 'release-group': { id: mbid } }] },
      group,
    )
    await scrape(
      musicbrainzPlugin,
      context({
        media: undefined,
        existingReferences: [ref('spotify', 'upc', '123456789012')],
        request,
      }),
    )
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each(
    [[], [{ ...group, title: 'Unrelated' }]].map((groups) => ({ groups })),
  )('treats no exact search match as benign: $groups', async ({ groups }) => {
    const request = replies({ 'release-groups': groups })
    await expect(
      scrape(musicbrainzPlugin, context({ request })),
    ).rejects.toBeInstanceOf(ProviderItemNotFoundError)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('escapes Lucene punctuation in names', async () => {
    const request = replies({ 'release-groups': [] })
    await expect(
      scrape(
        musicbrainzPlugin,
        context({ media: { title: 'A" OR *:*', artists: ['A/B'] }, request }),
      ),
    ).rejects.toBeInstanceOf(ProviderItemNotFoundError)
    expect(
      new URL(String(request.mock.calls[0]?.[0])).searchParams.get('query'),
    ).toBe('releasegroup:"A\\" OR \\*\\:\\*" AND artist:"A\\/B"')
  })

  it('does not select a possibly ambiguous result outside the bounded search window', async () => {
    const request = replies({ count: 6, 'release-groups': [group] })
    await expect(
      scrape(musicbrainzPlugin, context({ request })),
    ).rejects.toThrow('bounded matching window')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not mark multiple exact matches as a definitive not-found', async () => {
    const request = replies({
      'release-groups': [group, { ...group, id: otherMbid }],
    })
    const result = scrape(musicbrainzPlugin, context({ request }))
    await expect(result).rejects.toThrow('ambiguous')
    await expect(result).rejects.not.toBeInstanceOf(ProviderItemNotFoundError)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('treats an unmatched shared barcode without names as a benign miss', async () => {
    const request = replies({ releases: [] })
    await expect(
      scrape(
        musicbrainzPlugin,
        context({
          media: undefined,
          existingReferences: [ref('spotify', 'upc', '123456789012')],
          request,
        }),
      ),
    ).rejects.toBeInstanceOf(ProviderItemNotFoundError)
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('Last.fm album adapter', () => {
  it('preserves zero counts and seconds with one MBID request', async () => {
    const request = replies({ album: lastFmAlbum })
    const result = await scrape(
      lastfmPlugin,
      context({ existingReferences: [ref('lastfm', 'mbid', mbid)], request }),
    )
    expect(request).toHaveBeenCalledTimes(1)
    expect(
      new URL(String(request.mock.calls[0]?.[0])).searchParams.get('mbid'),
    ).toBe(mbid)
    expect(result.normalized.mediaPatch?.metadata?.['browse']).toEqual({
      scrobbles: 0,
      popularityLastFm: 0,
      'plugin.lastfm.playcount': 0,
    })
    expect(result.normalized.tracks).toEqual([
      { title: 'Song', position: 1, durationSec: 0 },
    ])
  })

  it('respects a corrected URL ahead of an older MBID and never fetches the URL directly', async () => {
    const request = replies({ album: lastFmAlbum })
    await scrape(
      lastfmPlugin,
      context({
        existingReferences: [
          {
            ...ref('lastfm', 'url', lastFmAlbum.url),
            metadata: { sourceProvider: 'lastfm', manualOverride: true },
          },
          ref('lastfm', 'mbid', otherMbid),
        ],
        request,
      }),
    )
    const url = new URL(String(request.mock.calls[0]?.[0]))
    expect(url.hostname).toBe('ws.audioscrobbler.com')
    expect(url.searchParams.get('artist')).toBe('Example Artist')
    expect(url.searchParams.has('mbid')).toBe(false)
  })

  it('does not confuse a release-group with a Last.fm MBID', async () => {
    const request = replies({ album: lastFmAlbum })
    await scrape(
      lastfmPlugin,
      context({
        existingReferences: [ref('musicbrainz', 'release-group', mbid)],
        request,
      }),
    )
    const url = new URL(String(request.mock.calls[0]?.[0]))
    expect(url.searchParams.has('mbid')).toBe(false)
    expect(url.searchParams.get('album')).toBe('Example Album')
  })

  it.each([
    [{ error: 29, message: 'Rate limit exceeded' }, 'rate-limit'],
    [{ error: 10, message: 'Invalid API key' }, 'access-denied'],
    [{ error: 26, message: 'Suspended API key' }, 'access-denied'],
  ])(
    'classifies structured errors without retries: %j',
    async (payload, code) => {
      const request = replies(payload)
      await expect(
        scrape(lastfmPlugin, context({ request })),
      ).rejects.toMatchObject({ code })
      expect(request).toHaveBeenCalledTimes(1)
    },
  )

  it('distinguishes album-not-found from invalid parameters sharing error code 6', async () => {
    await expect(
      scrape(
        lastfmPlugin,
        context({ request: replies({ error: 6, message: 'Album not found' }) }),
      ),
    ).rejects.toBeInstanceOf(ProviderItemNotFoundError)
    await expect(
      scrape(
        lastfmPlugin,
        context({
          request: replies({ error: 6, message: 'Missing parameter' }),
        }),
      ),
    ).rejects.not.toBeInstanceOf(ProviderItemNotFoundError)
  })

  it('sets an immediate shared cooldown for a successful HTTP response containing error 29', async () => {
    const request = vi.fn(async () =>
      Response.json(
        { error: 29, message: 'Rate limit exceeded' },
        { headers: { 'Retry-After': '180' } },
      ),
    )
    await expect(
      scrape(lastfmPlugin, context({ request })),
    ).rejects.toMatchObject({
      code: 'rate-limit',
      retryAt: Date.now() + 180000,
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('rejects a different MBID instead of saving a mismatched corrected lookup', async () => {
    await expect(
      scrape(
        lastfmPlugin,
        context({
          existingReferences: [ref('lastfm', 'mbid', otherMbid)],
          request: replies({ album: lastFmAlbum }),
        }),
      ),
    ).rejects.toThrow('different MBID')
  })
})

describe('Discogs album adapter', () => {
  it('requires the remote-worker transport when the server has no credential', async () => {
    const request = replies(release)
    await scrape(
      discogsPlugin,
      context({
        existingReferences: [ref('discogs', 'release', '22')],
        secrets: {},
        request,
      }),
    )
    expect(request.mock.calls[0]?.[2]).toEqual({ requireLocalTransport: true })
    expect(
      new Headers(request.mock.calls[0]?.[1]?.headers).has('authorization'),
    ).toBe(false)
  })

  it('does not label a release country as artist country', async () => {
    const request = replies(release)
    const result = await scrape(
      discogsPlugin,
      context({
        existingReferences: [ref('discogs', 'release', '22')],
        request,
      }),
    )
    expect(
      result.normalized.mediaPatch?.metadata?.['browse'],
    ).not.toHaveProperty('country')
    expect(result.normalized.mediaPatch?.metadata?.['browse']).toMatchObject({
      'plugin.discogs.releaseCountry': 'AU',
      'plugin.discogs.have': 0,
      'plugin.discogs.want': 0,
    })
    expect(result.normalized.tracks[0]).not.toHaveProperty('externalId')
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('looks up master then only its main release, with explicit rating scope', async () => {
    const request = replies(master, { ...release, master_id: 11 })
    const result = await scrape(
      discogsPlugin,
      context({
        existingReferences: [ref('discogs', 'master', '11')],
        request,
      }),
    )
    expect(request).toHaveBeenCalledTimes(2)
    expect(
      request.mock.calls.map(([url]) => new URL(String(url)).pathname),
    ).toEqual(['/masters/11', '/releases/22'])
    expect(
      new Headers(request.mock.calls[0]?.[1]?.headers).get('authorization'),
    ).toBe('Discogs token=offline-token')
    expect(result.normalized.mediaPatch?.metadata?.['browse']).toEqual({
      ratingDiscogsValue: 0,
      ratingDiscogsVotes: 0,
      popularityDiscogs: 0,
      'plugin.discogs.releaseCountry': 'AU',
      'plugin.discogs.have': 0,
      'plugin.discogs.want': 0,
      'plugin.discogs.ratingScope': 'Main release 22 only',
    })
    expect(result.normalized.tags).toContainEqual({
      name: 'Drone',
      kind: 'style',
      source: 'discogs',
      rawName: 'Drone',
    })
    expect(result.normalized.tracks[0]?.durationSec).toBe(181)
  })

  it('respects a corrected release ahead of an older master and ignores another provider release', async () => {
    const request = replies(release)
    await scrape(
      discogsPlugin,
      context({
        existingReferences: [
          ref('musicbrainz', 'release', mbid),
          {
            ...ref('discogs', 'release', '22'),
            metadata: { sourceProvider: 'discogs', manualOverride: true },
          },
          ref('discogs', 'master', '11'),
        ],
        request,
      }),
    )
    expect(request).toHaveBeenCalledTimes(1)
    expect(new URL(String(request.mock.calls[0]?.[0])).pathname).toBe(
      '/releases/22',
    )
  })

  it('sends one barcode request on a miss with names available', async () => {
    const request = replies({ results: [] })
    await expect(
      scrape(
        discogsPlugin,
        context({
          existingReferences: [ref('spotify', 'upc', '123456789012')],
          request,
        }),
      ),
    ).rejects.toBeInstanceOf(ProviderItemNotFoundError)
    expect(request).toHaveBeenCalledOnce()
  })

  it.each([
    {
      source: 'Compilation',
      libraryType: 'album',
      exact: true,
      selected: false,
      ambiguous: true,
    },
    {
      source: 'Album',
      libraryType: 'album',
      exact: true,
      selected: false,
      ambiguous: false,
    },
    {
      source: 'Compilation',
      libraryType: 'compilation',
      exact: true,
      selected: false,
      ambiguous: false,
    },
    {
      source: 'Compilation',
      libraryType: 'album',
      exact: false,
      selected: false,
      ambiguous: false,
    },
    {
      source: 'Compilation',
      libraryType: 'album',
      exact: true,
      selected: true,
      ambiguous: false,
    },
  ])(
    'checks the scope of a later expanded $source for $libraryType (exact $exact, selected $selected)',
    async ({ source, libraryType, exact, selected, ambiguous }) => {
      const tracklist = Array.from({ length: 11 }, (_, i) => ({
        type_: 'track',
        title: `Track ${i + 1}`,
        position: String(i + 1),
      }))
      const candidate = { ...master, year: 2011, tracklist }
      const edition = {
        ...release,
        master_id: master.id,
        formats: [{ name: 'CD', descriptions: [source] }],
        tracklist,
      }
      const queryResult = {
        results: [
          {
            id: master.id,
            type: 'master',
            title: 'Example Artist - Example Album',
          },
        ],
      }
      const request = selected
        ? replies(candidate, edition)
        : replies(queryResult, candidate, edition)
      const attempt = scrape(
        discogsPlugin,
        context({
          request,
          media: {
            title: 'Example Album',
            artists: ['Example Artist'],
            releaseHints: [
              {
                source: 'spotify',
                title: 'Example Album',
                year: 2001,
                releaseType: libraryType,
                trackEvidence: {
                  libraryTracks: 5,
                  matchedTracks: 5,
                  exactSequence: exact,
                },
              },
            ],
          },
          existingReferences: selected
            ? [ref('discogs', 'master', String(master.id))]
            : [],
        }),
      )
      if (ambiguous)
        await expect(attempt).rejects.toBeInstanceOf(ProviderItemAmbiguousError)
      else
        expect((await attempt).normalized.references).toContainEqual(
          expect.objectContaining({
            referenceType: 'master',
            externalId: String(master.id),
          }),
        )
    },
  )

  it.each([
    { timings: 'different', selected: false, ambiguous: true },
    { timings: 'reordered', selected: false, ambiguous: false },
    { timings: 'live titles', selected: false, ambiguous: false },
    { timings: 'one shared song', selected: false, ambiguous: true },
    { timings: 'subtracks', selected: false, ambiguous: false },
    { timings: 'incomplete', selected: false, ambiguous: false },
    { timings: 'different', selected: true, ambiguous: false },
  ])(
    'checks disjoint track lists with $timings timings (selected $selected)',
    async ({ timings, selected, ambiguous }) => {
      const tracks = Array.from({ length: 8 }, (_, i) => ({
        title: `Library track ${i}`,
        durationSec: 60 * (i + 2),
      }))
      const tracklist = Array.from({ length: 6 }, (_, i) => ({
        type_: 'track',
        position: String(i + 1),
        title:
          timings === 'live titles'
            ? `Library track ${i} - Live`
            : timings === 'one shared song'
              ? `Library track 0 - Mix ${i}`
              : `Different title ${i}`,
        ...(timings === 'subtracks' && i === 0
          ? { sub_tracks: [{ title: 'First movement' }] }
          : {}),
        duration:
          timings === 'incomplete' && i === 0
            ? ''
            : `${timings === 'reordered' ? 8 - i : 20 + i}:00`,
      }))
      const candidate = { ...master, tracklist }
      const edition = { ...release, master_id: master.id, tracklist }
      const request = selected
        ? replies(candidate, edition)
        : replies(
            {
              results: [
                {
                  id: master.id,
                  type: 'master',
                  title: 'Example Artist - Example Album',
                },
              ],
            },
            candidate,
            edition,
          )
      const attempt = scrape(
        discogsPlugin,
        context({
          media: {
            title: 'Example Album',
            artists: ['Example Artist'],
            releaseHints: [
              {
                source: 'spotify',
                title: 'Example Album',
                trackEvidence: {
                  libraryTracks: tracks.length,
                  matchedTracks: tracks.length,
                  exactSequence: true,
                  tracks,
                },
              },
            ],
          },
          existingReferences: selected
            ? [ref('discogs', 'master', String(master.id))]
            : [],
          request,
        }),
      )
      if (ambiguous)
        await expect(attempt).rejects.toBeInstanceOf(ProviderItemAmbiguousError)
      else
        expect((await attempt).normalized.references).toContainEqual(
          expect.objectContaining({
            referenceType: 'master',
            externalId: String(master.id),
          }),
        )
    },
  )

  it.each([
    {
      scenario: 'a separately dated vinyl edition with longer recordings',
      hold: true,
    },
    { scenario: 'an explicitly selected edition', hold: false },
    { scenario: 'a digital release', hold: false },
    { scenario: 'a release group', hold: false },
    { scenario: 'one matching recording duration', hold: false },
    { scenario: 'an unknown track duration', hold: false },
    { scenario: 'a matching release date', hold: false },
    { scenario: 'an imprecise release date', hold: false },
    { scenario: 'a shorter program', hold: false },
  ])(
    'checks physical edition timing for $scenario',
    async ({ scenario, hold }) => {
      const spotifyDay = '2005-02-08'
      const titles = [
        'First Track',
        'Second Track',
        'Third Track',
        'Fourth Track',
        'Fifth Track',
      ]
      const tracks = titles
        .slice(0, scenario === 'a shorter program' ? 4 : 5)
        .map((title) => ({ title, durationSec: 240 }))
      const native = {
        ...release,
        released:
          scenario === 'a matching release date' ? spotifyDay : '2005-05-10',
        formats: [
          { name: scenario === 'a digital release' ? 'File' : 'Vinyl' },
        ],
        tracklist: tracks.map(({ title }, i) => ({
          title,
          type_: 'track',
          position: String(i + 1),
          duration:
            i === 0 && scenario === 'one matching recording duration'
              ? '4:00'
              : i === 0 && scenario === 'an unknown track duration'
                ? ''
                : '5:20',
        })),
      }
      const selected = scenario === 'an explicitly selected edition'
      const byMaster = scenario === 'a release group'
      const search = {
        results: [
          {
            id: byMaster ? master.id : release.id,
            type: byMaster ? 'master' : 'release',
            title: 'Example Artist - Example Album',
          },
        ],
      }
      const request = selected
        ? replies(native)
        : byMaster
          ? replies(
              search,
              { ...master, tracklist: native.tracklist },
              { ...native, master_id: master.id },
            )
          : replies(search, native)
      const attempt = scrape(
        discogsPlugin,
        context({
          request,
          media: {
            title: release.title,
            artists: ['Example Artist'],
            releaseHints: [
              {
                source: 'spotify',
                title: release.title,
                releaseDate:
                  scenario === 'an imprecise release date'
                    ? '2005'
                    : spotifyDay,
                trackEvidence: {
                  libraryTracks: tracks.length,
                  matchedTracks: tracks.length,
                  exactSequence: true,
                  tracks,
                },
              },
            ],
          },
          existingReferences: selected
            ? [ref('discogs', 'release', String(release.id))]
            : byMaster
              ? []
              : [ref('spotify', 'upc', '123456789012')],
        }),
      )
      if (hold) await expect(attempt).rejects.toThrow(/physical release/i)
      else
        await expect(attempt).resolves.toHaveProperty('normalized.references')
    },
  )

  it.each([
    { scenario: 'all four extended mixes', ambiguous: true },
    { scenario: 'an explicitly reviewed release', ambiguous: false },
    { scenario: 'one extended mix', ambiguous: false },
    { scenario: 'small version differences', ambiguous: false },
    {
      scenario: 'the library already identifies the extended versions',
      ambiguous: false,
    },
    { scenario: 'an unmeasured source track', ambiguous: false },
    { scenario: 'an ambiguous recording name', ambiguous: false },
    { scenario: 'a three-track EP', ambiguous: false },
    { scenario: 'a matching main release', ambiguous: false },
    {
      scenario: 'a master and main release with the same extended program',
      ambiguous: true,
    },
  ])(
    'checks automatic Discogs mix scope for $scenario',
    async ({ scenario, ambiguous }) => {
      const selected = scenario === 'an explicitly reviewed release'
      const byMaster =
        scenario === 'a matching main release' ||
        scenario === 'a master and main release with the same extended program'
      const libraryExtended =
        scenario === 'the library already identifies the extended versions'
      const names = [
        'First Recording',
        'Second Recording',
        'Third Recording',
        'Fourth Recording',
      ].slice(0, scenario === 'a three-track EP' ? 3 : 4)
      if (scenario === 'an ambiguous recording name')
        names[1] = 'First Recording'
      const tracks = names.map((title, index) => ({
        title: libraryExtended ? `${title} (Extended Version)` : title,
        durationSec: 160 + index * 15,
      }))
      const tracklist = tracks.map((track, index) => {
        const isExtended = scenario !== 'one extended mix' || index === 0
        const difference =
          scenario === 'small version differences' ? 35 : 100 + index * 5
        const seconds = track.durationSec + (isExtended ? difference : 0)
        return {
          type_: 'track',
          position: String(index + 1),
          title: isExtended ? `${names[index]} (Extended Mix)` : names[index],
          duration:
            scenario === 'an unmeasured source track' && index === 1
              ? ''
              : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
        }
      })
      const nativeRelease = {
        ...release,
        ...(byMaster ? { master_id: master.id } : {}),
        formats: [{ name: 'Digital', descriptions: ['EP'] }],
        tracklist:
          scenario === 'a matching main release'
            ? tracks.map((track, index) => ({
                type_: 'track',
                position: String(index + 1),
                title: track.title,
                duration: `${Math.floor(track.durationSec / 60)}:${String(track.durationSec % 60).padStart(2, '0')}`,
              }))
            : tracklist,
      }
      const result = {
        results: [
          {
            id: byMaster ? master.id : release.id,
            type: byMaster ? 'master' : 'release',
            title: 'Example Artist - Example Album',
          },
        ],
      }
      const request = selected
        ? replies(nativeRelease)
        : byMaster
          ? replies(result, { ...master, tracklist }, nativeRelease)
          : replies(result, nativeRelease)
      const attempt = scrape(
        discogsPlugin,
        context({
          request,
          media: {
            title: 'Example Album',
            artists: ['Example Artist'],
            releaseHints: [
              {
                source: 'spotify',
                title: 'Example Album',
                releaseType: 'single',
                trackEvidence: {
                  libraryTracks: tracks.length,
                  matchedTracks: tracks.length,
                  exactSequence: true,
                  tracks,
                },
              },
            ],
          },
          existingReferences: selected
            ? [ref('discogs', 'release', String(release.id))]
            : byMaster
              ? []
              : [ref('spotify', 'upc', '123456789012')],
        }),
      )
      if (ambiguous) {
        await expect(attempt).rejects.toBeInstanceOf(ProviderItemAmbiguousError)
      } else {
        expect((await attempt).normalized.references).toContainEqual(
          expect.objectContaining({
            referenceType: byMaster ? 'master' : 'release',
            externalId: String(byMaster ? master.id : release.id),
          }),
        )
      }
      expect(request).toHaveBeenCalledTimes(selected ? 1 : byMaster ? 3 : 2)
    },
  )

  it.each(['search', 'selected'])(
    'holds a %s master before retrieving its rejected main release',
    async (mode) => {
      const searched = mode === 'search'
      const request = searched
        ? replies(
            {
              results: [
                {
                  id: master.id,
                  type: 'master',
                  title: 'Example Artist - Example Album',
                },
              ],
            },
            master,
            release,
          )
        : replies(master, release)
      await expect(
        scrape(
          discogsPlugin,
          context({
            request,
            existingReferences: searched
              ? []
              : [ref('discogs', 'master', String(master.id))],
            isRejectedMatch: ({ referenceType, externalId }) =>
              referenceType === 'release' && externalId === String(release.id),
          }),
        ),
      ).rejects.toThrow(/main release.*rejected/i)
      expect(request).toHaveBeenCalledTimes(searched ? 2 : 1)
    },
  )

  it.each([
    { variant: 'the single appears on a full album', hold: true },
    { variant: 'the owner chose this album', hold: false },
    { variant: 'a single with bonus tracks', hold: false },
    { variant: 'the source contains a longer composition', hold: false },
    { variant: 'a continuous single with indexed movements', hold: false },
    {
      variant: 'the master has a different program from its main issue',
      hold: false,
    },
  ])('checks a one-track single when $variant', async ({ variant, hold }) => {
    const tracklist = [
      'Opening Track',
      'Second Track',
      'Example Song',
      'Later Track',
      'Final Track',
    ].map((title, index) => ({
      title,
      type_: 'track',
      position: String(index + 1),
      duration:
        variant === 'the source contains a longer composition'
          ? '12:00'
          : '3:00',
    }))
    const singleTitle =
      variant === 'a continuous single with indexed movements'
        ? 'Continuous Suite'
        : 'Example Song'
    const native = {
      ...release,
      master_id: master.id,
      tracklist,
      formats: [
        {
          name: 'Vinyl',
          descriptions: [
            variant === 'a single with bonus tracks' ? 'Single' : 'Album',
          ],
        },
      ],
    }
    const group = {
      ...master,
      tracklist:
        variant === 'the master has a different program from its main issue'
          ? [
              {
                type_: 'track',
                position: '1',
                title: singleTitle,
                duration: '3:00',
              },
            ]
          : tracklist,
    }
    const selected = variant === 'the owner chose this album'
    const request = selected
      ? replies(group, native)
      : replies(
          {
            results: [
              {
                id: master.id,
                type: 'master',
                title: 'Example Artist - Example Album',
              },
            ],
          },
          group,
          native,
        )
    const attempt = scrape(
      discogsPlugin,
      context({
        request,
        existingReferences: selected
          ? [ref('discogs', 'master', String(master.id))]
          : [],
        media: {
          title: release.title,
          artists: ['Example Artist'],
          releaseHints: [
            {
              source: 'spotify',
              title: release.title,
              releaseType: 'single',
              trackEvidence: {
                libraryTracks: 1,
                matchedTracks: 1,
                exactSequence: true,
                tracks: [{ title: singleTitle, durationSec: 180 }],
              },
            },
          ],
        },
      }),
    )
    if (hold) await expect(attempt).rejects.toThrow(/one-track single/i)
    else await expect(attempt).resolves.toHaveProperty('normalized.references')
  })

  it('skips barcode hits in a rejected master while accepting a different edition family', async () => {
    const request = replies(
      {
        results: [
          {
            id: 23,
            type: 'release',
            master_id: 11,
            title: 'Example Artist - Example Album',
          },
          {
            id: 22,
            type: 'release',
            master_id: 12,
            title: 'Example Artist - Example Album',
          },
        ],
      },
      { ...release, master_id: 12 },
    )
    const result = await scrape(
      discogsPlugin,
      context({
        existingReferences: [ref('spotify', 'upc', '123456789012')],
        isRejectedMatch: ({ referenceType, externalId }) =>
          referenceType === 'master' && externalId === '11',
        request,
      }),
    )
    expect(result.normalized.references).toContainEqual(
      expect.objectContaining({ referenceType: 'release', externalId: '22' }),
    )
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('checks the hydrated parent when an automatic release search omitted the master ID', async () => {
    const request = replies(
      { results: [] },
      {
        results: [
          { id: 22, type: 'release', title: 'Example Artist - Example Album' },
        ],
      },
      { ...release, master_id: 11 },
    )
    await expect(
      scrape(
        discogsPlugin,
        context({
          request,
          isRejectedMatch: ({ referenceType, externalId }) =>
            referenceType === 'master' && externalId === '11',
        }),
      ),
    ).rejects.toBeInstanceOf(ProviderItemAmbiguousError)
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('keeps a separately selected edition available after its master was rejected', async () => {
    const request = replies({ ...release, master_id: 11 })
    const result = await scrape(
      discogsPlugin,
      context({
        existingReferences: [ref('discogs', 'release', '22')],
        isRejectedMatch: ({ referenceType, externalId }) =>
          referenceType === 'master' && externalId === '11',
        request,
      }),
    )
    expect(result.normalized.references).toContainEqual(
      expect.objectContaining({ referenceType: 'release', externalId: '22' }),
    )
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('uses the search result master id, not master_id=0, and rejects unrelated main releases', async () => {
    const request = replies(
      {
        results: [
          {
            id: 11,
            type: 'master',
            master_id: 0,
            title: 'Example Artist - Example Album',
          },
        ],
      },
      master,
      { ...release, id: 99 },
    )
    await expect(scrape(discogsPlugin, context({ request }))).rejects.toThrow(
      'unrelated main release',
    )
    expect(new URL(String(request.mock.calls[1]?.[0])).pathname).toBe(
      '/masters/11',
    )
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('reports a validated empty search benignly without versions or ratings fanout', async () => {
    const request = replies({ results: [] }, { results: [] })
    await expect(
      scrape(discogsPlugin, context({ request })),
    ).rejects.toBeInstanceOf(ProviderItemNotFoundError)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('rejects ambiguous truncated search results without requesting another page', async () => {
    const request = replies({
      pagination: { items: 6 },
      results: [
        { id: 11, type: 'master', title: 'Example Artist - Example Album' },
      ],
    })
    await expect(scrape(discogsPlugin, context({ request }))).rejects.toThrow(
      'bounded matching window',
    )
    expect(request).toHaveBeenCalledTimes(1)
  })
})

const plugins = [musicbrainzPlugin, lastfmPlugin, discogsPlugin]

it.each([
  {
    plugin: musicbrainzPlugin,
    reference: ref('musicbrainz', 'release-group', mbid),
    payload: group,
    stored: { releaseGroup: group },
  },
  {
    plugin: discogsPlugin,
    reference: ref('discogs', 'release', '22'),
    payload: release,
    stored: { release },
  },
  {
    plugin: lastfmPlugin,
    reference: ref('lastfm', 'mbid', mbid),
    payload: { album: lastFmAlbum },
    stored: { album: lastFmAlbum },
  },
])(
  'persists the same readonly details without changing canonical identity: $plugin.manifest.id',
  async ({ plugin, reference, payload, stored }) => {
    const request = replies(payload)
    const input = context({
      media: {
        title: 'Canonical title',
        artists: ['Canonical artist'],
        releaseDate: '1999-01-01',
      },
      existingReferences: [reference],
      request,
    })
    const originalMedia = structuredClone(input.media)
    const originalReferences = structuredClone(input.existingReferences)
    const result = await scrape(plugin, input)
    expect(result.payload).toEqual(stored)
    const readDetails = readAlbumProviderDetails(
      plugin.manifest.id,
      result.payload,
    )
    expect(
      result.normalized.mediaPatch?.metadata?.[
        `plugin.${plugin.manifest.id}.details`
      ],
    ).toEqual(
      plugin === musicbrainzPlugin
        ? { ...readDetails, collections: [] }
        : readDetails,
    )
    expect(result.normalized.mediaPatch).not.toHaveProperty('title')
    expect(result.normalized.mediaPatch).not.toHaveProperty('releaseDate')
    expect(result.normalized.mediaPatch).not.toHaveProperty('summary')
    expect(result.normalized.credits).toEqual([])
    expect(
      result.normalized.tracks.every((track) => track.externalId === undefined),
    ).toBe(true)
    expect(input.media).toEqual(originalMedia)
    expect(input.existingReferences).toEqual(originalReferences)
    expect(request).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  },
)

describe.each(plugins)('$manifest.displayName shared safety', (plugin) => {
  it('registers the same validated manifest and never relaxes legacy request spacing', () => {
    expect(MediaPluginManifestSchema.safeParse(plugin.manifest).success).toBe(
      true,
    )
    expect(getBuiltinScrapePlugin(plugin.manifest.id)).toBe(plugin)
    expect(
      getBuiltinProviderCatalog().find(
        (entry) => entry.id === plugin.manifest.id,
      ),
    ).toMatchObject({
      ...plugin.manifest,
      displayName:
        plugin === musicbrainzPlugin
          ? 'MusicBrainz API'
          : plugin.manifest.displayName,
      supportsScrape: true,
      supportsLegacyImport: true,
    })
    expect(plugin.manifest.rateLimit.maxConcurrent).toBe(1)
  })
  it.each([400, 401, 403, 404, 429, 500, 503])(
    'never retries HTTP %i or calls it a benign miss',
    async (status) => {
      const request = vi.fn(
        async () =>
          new Response('not a success', {
            status,
            headers: { 'Retry-After': '120' },
          }),
      )
      const error = scrape(plugin, context({ request }))
      await expect(error).rejects.toBeInstanceOf(ProviderRequestError)
      await expect(error).rejects.toMatchObject({
        code:
          status === 429
            ? 'rate-limit'
            : [401, 403].includes(status)
              ? 'access-denied'
              : 'request-failed',
      })
      if (status === 429)
        await expect(error).rejects.toMatchObject({
          retryAt: Date.now() + 120000,
        })
      expect(request).toHaveBeenCalledTimes(1)
    },
  )
  it.each(
    [null, [], {}, { error: 'unexpected failure' }].map((body) => ({ body })),
  )(
    'rejects malformed bodies rather than marking them benign: $body',
    async ({ body }) => {
      const request = replies(body)
      await expect(
        scrape(plugin, context({ request })),
      ).rejects.not.toBeInstanceOf(ProviderItemNotFoundError)
      expect(request).toHaveBeenCalledTimes(1)
    },
  )
  it('preserves gateway error identity, retry time and recorded state', async () => {
    const error = new ProviderRequestError(
      'Gateway stopped request',
      'rate-limit',
      123456789,
      true,
    )
    const request = vi.fn(async () => {
      throw error
    })
    await expect(scrape(plugin, context({ request }))).rejects.toBe(error)
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('guards missing names and film contexts before transport', async () => {
    const request = replies()
    await expect(
      scrape(plugin, context({ media: undefined, request })),
    ).rejects.toThrow()
    await expect(
      scrape(plugin, context({ mediaType: 'film', request })),
    ).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })
  it('stops on malformed JSON and transport failures with no fallback', async () => {
    const invalidJson = vi.fn(async () => new Response('{bad'))
    await expect(
      scrape(plugin, context({ request: invalidJson })),
    ).rejects.toThrow()
    expect(invalidJson).toHaveBeenCalledTimes(1)
    const failure = new Error('Offline connection failure')
    const request = vi.fn(async () => {
      throw failure
    })
    await expect(scrape(plugin, context({ request }))).rejects.toBe(failure)
    expect(request).toHaveBeenCalledTimes(1)
  })
})

it.each([
  {
    plugin: musicbrainzPlugin,
    reference: ref('musicbrainz', 'release-group', '../bad'),
  },
  { plugin: lastfmPlugin, reference: ref('lastfm', 'mbid', '../bad') },
  {
    plugin: lastfmPlugin,
    reference: ref('lastfm', 'url', 'https://attacker.test/music/a/b'),
  },
  { plugin: discogsPlugin, reference: ref('discogs', 'release', '22?bad') },
  { plugin: discogsPlugin, reference: ref('discogs', 'master', '0') },
])(
  'rejects invalid owned $reference.referenceType before HTTP rather than searching',
  async ({ plugin, reference }) => {
    const request = replies()
    await expect(
      scrape(plugin, context({ existingReferences: [reference], request })),
    ).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  },
)

describe('match candidates of unmatched album lookups', () => {
  const thirdMbid = '44444444-4444-4444-8444-444444444444'

  function recorder() {
    return vi.fn<(diagnostic: PluginDiagnostic) => void>()
  }

  function candidatesOf(recordDiagnostic: ReturnType<typeof recorder>) {
    const recorded = recordDiagnostic.mock.calls
      .map(([diagnostic]) => diagnostic)
      .filter(({ stage }) => stage === MATCH_CANDIDATES_STAGE)
    expect(recorded).toHaveLength(1)
    return MatchCandidatesEvidenceSchema.parse(recorded[0]?.evidence)
  }

  async function failure(promise: Promise<unknown>) {
    try {
      await promise
    } catch (error) {
      return error
    }
    throw new Error('The lookup was expected to fail.')
  }

  describe('MusicBrainz', () => {
    it('classifies several exact release groups as ambiguous and records them first', async () => {
      const recordDiagnostic = recorder()
      const request = replies({
        count: 3,
        'release-groups': [
          { ...group, title: 'Example Album Live', id: thirdMbid },
          { ...group, 'primary-type': 'Album' },
          { ...group, id: otherMbid, 'first-release-date': '2003-04-05' },
        ],
      })
      const error = await failure(
        scrape(musicbrainzPlugin, context({ request, recordDiagnostic })),
      )
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).toContain('MusicBrainz search is ambiguous')
      expect(providerItemClassification(error)).toBe('ambiguous')
      expect(request).toHaveBeenCalledTimes(1)
      expect(candidatesOf(recordDiagnostic)).toEqual({
        reason: 'several-matches',
        total: 3,
        candidates: [
          {
            referenceType: 'release-group',
            externalId: mbid,
            title: 'Example Album',
            credits: ['Example Artist'],
            year: 2001,
            type: 'Album',
            url: `https://musicbrainz.org/release-group/${mbid}`,
            reason: 'several-matches',
            plausible: true,
          },
          expect.objectContaining({
            externalId: otherMbid,
            year: 2003,
            type: null,
            reason: 'several-matches',
            plausible: true,
          }),
          expect.objectContaining({
            externalId: thirdMbid,
            reason: 'title-mismatch',
            plausible: false,
          }),
        ],
      })
    })

    it('classifies a search beyond the bounded window as ambiguous', async () => {
      const recordDiagnostic = recorder()
      const error = await failure(
        scrape(
          musicbrainzPlugin,
          context({
            request: replies({ count: 6, 'release-groups': [group] }),
            recordDiagnostic,
          }),
        ),
      )
      expect(String(error)).toContain('bounded matching window')
      expect(providerItemClassification(error)).toBe('ambiguous')
      expect(candidatesOf(recordDiagnostic)).toMatchObject({
        reason: 'window-exceeded',
        total: 6,
        candidates: [
          { externalId: mbid, reason: 'window-exceeded', plausible: true },
        ],
      })
    })

    it('classifies a barcode shared by several release groups as ambiguous', async () => {
      const recordDiagnostic = recorder()
      const release = (id: string, groupId: string, date: string) => ({
        ...group,
        id,
        date,
        'release-group': { id: groupId, 'primary-type': 'EP' },
      })
      const error = await failure(
        scrape(
          musicbrainzPlugin,
          context({
            existingReferences: [ref('spotify', 'upc', '123456789012')],
            request: replies({
              releases: [
                release(thirdMbid, mbid, '2001-02-03'),
                release(artistMbid, otherMbid, '2002'),
              ],
            }),
            recordDiagnostic,
          }),
        ),
      )
      expect(String(error)).toContain('barcode match is ambiguous')
      expect(providerItemClassification(error)).toBe('ambiguous')
      expect(candidatesOf(recordDiagnostic)).toMatchObject({
        reason: 'several-matches',
        candidates: [
          {
            referenceType: 'release-group',
            externalId: mbid,
            year: 2001,
            type: 'EP',
            reason: 'several-matches',
            plausible: true,
          },
          { externalId: otherMbid, year: 2002, plausible: true },
        ],
      })
    })

    it('records rejected and mismatched release groups on a not-found', async () => {
      const recordDiagnostic = recorder()
      const error = await failure(
        scrape(
          musicbrainzPlugin,
          context({
            request: replies({
              'release-groups': [
                group,
                {
                  ...group,
                  id: otherMbid,
                  'artist-credit': [
                    {
                      name: 'Other Artist',
                      artist: { id: artistMbid, name: 'Other Artist' },
                    },
                  ],
                },
              ],
            }),
            isRejectedMatch: ({ externalId }) => externalId === mbid,
            recordDiagnostic,
          }),
        ),
      )
      expect(error).toBeInstanceOf(ProviderItemNotFoundError)
      expect(providerItemClassification(error)).toBe('not-found')
      expect(candidatesOf(recordDiagnostic)).toMatchObject({
        reason: 'rejected-identity',
        candidates: [
          { externalId: mbid, reason: 'rejected-identity', plausible: false },
          {
            externalId: otherMbid,
            credits: ['Other Artist'],
            reason: 'artist-mismatch',
            plausible: false,
          },
        ],
      })
    })

    it('classifies a missing title or artist as no identifier', async () => {
      const request = replies()
      const error = await failure(
        scrape(musicbrainzPlugin, context({ media: undefined, request })),
      )
      expect(providerItemClassification(error)).toBe('no-identifier')
      expect(request).not.toHaveBeenCalled()
    })
  })

  describe('Discogs', () => {
    it('records the master and release search results on a not-found', async () => {
      const recordDiagnostic = recorder()
      const request = replies(
        {
          results: [
            {
              id: 11,
              type: 'master',
              title: 'Example Artist - Other Album',
              year: '2001',
              format: ['Vinyl', 'LP', 'Album'],
            },
          ],
        },
        {
          results: [
            {
              id: 22,
              type: 'release',
              title: 'Other Artist - Example Album',
              year: 2002,
            },
          ],
        },
      )
      const error = await failure(
        scrape(discogsPlugin, context({ request, recordDiagnostic })),
      )
      expect(error).toBeInstanceOf(ProviderItemNotFoundError)
      expect(providerItemClassification(error)).toBe('not-found')
      expect(request).toHaveBeenCalledTimes(2)
      expect(candidatesOf(recordDiagnostic)).toEqual({
        reason: 'not-exact',
        total: null,
        candidates: [
          {
            referenceType: 'master',
            externalId: '11',
            title: 'Other Album',
            credits: ['Example Artist'],
            year: 2001,
            type: 'Album',
            url: 'https://www.discogs.com/master/11',
            reason: 'title-mismatch',
            plausible: false,
          },
          {
            referenceType: 'release',
            externalId: '22',
            title: 'Example Album',
            credits: ['Other Artist'],
            year: 2002,
            type: null,
            url: 'https://www.discogs.com/release/22',
            reason: 'artist-mismatch',
            plausible: false,
          },
        ],
      })
    })

    it('records tied masters on an ambiguous search', async () => {
      const recordDiagnostic = recorder()
      const error = await failure(
        scrape(
          discogsPlugin,
          context({
            request: replies({
              results: [
                {
                  id: 11,
                  type: 'master',
                  title: 'Example Artist - Example Album',
                },
                {
                  id: 12,
                  type: 'master',
                  title: 'Example Artist - Example Album',
                },
              ],
            }),
            recordDiagnostic,
          }),
        ),
      )
      expect(providerItemClassification(error)).toBe('ambiguous')
      expect(candidatesOf(recordDiagnostic)).toMatchObject({
        reason: 'several-matches',
        candidates: [
          { referenceType: 'master', externalId: '11', plausible: true },
          { referenceType: 'master', externalId: '12', plausible: true },
        ],
      })
    })

    it('records the fetched master whose main release was rejected', async () => {
      const recordDiagnostic = recorder()
      const request = replies(
        {
          results: [
            { id: 11, type: 'master', title: 'Example Artist - Example Album' },
          ],
        },
        master,
      )
      const error = await failure(
        scrape(
          discogsPlugin,
          context({
            request,
            recordDiagnostic,
            isRejectedMatch: ({ referenceType, externalId }) =>
              referenceType === 'release' && externalId === '22',
          }),
        ),
      )
      expect(String(error)).toContain('main release already rejected')
      expect(providerItemClassification(error)).toBe('ambiguous')
      expect(request).toHaveBeenCalledTimes(2)
      expect(candidatesOf(recordDiagnostic)).toEqual({
        reason: 'rejected-main-release',
        total: null,
        candidates: [
          {
            referenceType: 'master',
            externalId: '11',
            title: 'Example Album',
            credits: ['Example Artist'],
            year: null,
            type: null,
            url: 'https://www.discogs.com/master/11',
            reason: 'rejected-main-release',
            plausible: false,
          },
        ],
      })
    })

    it('records barcode results set aside by a rejected master', async () => {
      const recordDiagnostic = recorder()
      const error = await failure(
        scrape(
          discogsPlugin,
          context({
            existingReferences: [ref('spotify', 'upc', '123456789012')],
            request: replies({
              results: [
                {
                  id: 22,
                  type: 'release',
                  title: 'Example Artist - Example Album',
                  master_id: 11,
                },
              ],
            }),
            isRejectedMatch: ({ referenceType, externalId }) =>
              referenceType === 'master' && externalId === '11',
            recordDiagnostic,
          }),
        ),
      )
      expect(providerItemClassification(error)).toBe('not-found')
      expect(candidatesOf(recordDiagnostic)).toMatchObject({
        reason: 'rejected-identity',
        candidates: [
          { externalId: '22', reason: 'rejected-master', plausible: false },
        ],
      })
    })
  })

  describe('Spotify', () => {
    function spotifyContext(
      request: MediaPluginScrapeContext['request'],
      recordDiagnostic: ReturnType<typeof recorder>,
    ): MediaPluginScrapeContext {
      return {
        mediaItemId: 'offline-album',
        mediaType: 'album',
        media: { title: 'Example Album', artists: ['Example Artist'] },
        existingReferences: [],
        secrets: { clientId: 'client', clientSecret: 'secret' },
        request,
        recordDiagnostic,
        log: vi.fn(async () => undefined),
      }
    }
    const otherAlbumId = 'abcdefghijklmnopqrstuv'

    it('classifies two exact albums as ambiguous and records them', async () => {
      const recordDiagnostic = recorder()
      const request = replies(spotifyTokenFixture, {
        albums: {
          items: [
            { ...spotifyAlbumFixture(), album_type: 'album' },
            { ...spotifyAlbumFixture(), id: otherAlbumId },
            {
              ...spotifyAlbumFixture(),
              id: 'zyxwvutsrqponmlkjihgfe',
              name: 'Example Album (Live)',
            },
          ],
          total: 3,
        },
      })
      const error = await failure(
        scrape(spotifyPlugin, spotifyContext(request, recordDiagnostic)),
      )
      expect(String(error)).toContain('Spotify lookup is ambiguous')
      expect(providerItemClassification(error)).toBe('ambiguous')
      expect(request).toHaveBeenCalledTimes(2)
      expect(candidatesOf(recordDiagnostic)).toEqual({
        reason: 'several-matches',
        total: 3,
        candidates: [
          {
            referenceType: 'album',
            externalId: spotifyAlbumId,
            title: 'Example Album',
            credits: ['Example Artist'],
            year: 2020,
            type: 'album',
            url: `https://open.spotify.com/album/${spotifyAlbumId}`,
            reason: 'several-matches',
            plausible: true,
          },
          expect.objectContaining({
            externalId: otherAlbumId,
            reason: 'several-matches',
            plausible: true,
          }),
          expect.objectContaining({
            externalId: 'zyxwvutsrqponmlkjihgfe',
            reason: 'title-mismatch',
            plausible: false,
          }),
        ],
      })
    })

    it('classifies a search beyond the first page as ambiguous', async () => {
      const recordDiagnostic = recorder()
      const error = await failure(
        scrape(
          spotifyPlugin,
          spotifyContext(
            replies(spotifyTokenFixture, {
              albums: { items: [spotifyAlbumFixture()], total: 11 },
            }),
            recordDiagnostic,
          ),
        ),
      )
      expect(providerItemClassification(error)).toBe('ambiguous')
      expect(candidatesOf(recordDiagnostic)).toMatchObject({
        reason: 'window-exceeded',
        total: 11,
        candidates: [{ reason: 'window-exceeded', plausible: true }],
      })
    })

    it('records the search results of a not-found', async () => {
      const recordDiagnostic = recorder()
      const error = await failure(
        scrape(
          spotifyPlugin,
          spotifyContext(
            replies(spotifyTokenFixture, {
              albums: {
                items: [
                  {
                    ...spotifyAlbumFixture(),
                    artists: [{ id: 'artist-other', name: 'Other Artist' }],
                  },
                ],
                total: 1,
              },
            }),
            recordDiagnostic,
          ),
        ),
      )
      expect(error).toBeInstanceOf(ProviderItemNotFoundError)
      expect(providerItemClassification(error)).toBe('not-found')
      expect(candidatesOf(recordDiagnostic)).toMatchObject({
        reason: 'not-exact',
        candidates: [
          {
            externalId: spotifyAlbumId,
            credits: ['Other Artist'],
            reason: 'artist-mismatch',
            plausible: false,
          },
        ],
      })
    })

    it('sends an album whose fetched names differ from its search row to review', async () => {
      const recordDiagnostic = recorder()
      const error = await failure(
        scrape(
          spotifyPlugin,
          spotifyContext(
            replies(
              spotifyTokenFixture,
              { albums: { items: [spotifyAlbumFixture()], total: 1 } },
              { ...spotifyAlbumFixture(), name: 'Example Album (Remastered)' },
            ),
            recordDiagnostic,
          ),
        ),
      )
      expect(String(error)).toContain('identity changed after search')
      expect(providerItemClassification(error)).toBe('needs-review')
      expect(candidatesOf(recordDiagnostic)).toMatchObject({
        reason: 'detail-mismatch',
        candidates: [
          {
            externalId: spotifyAlbumId,
            title: 'Example Album (Remastered)',
            reason: 'detail-mismatch',
            plausible: false,
          },
        ],
      })
    })

    it('classifies an album with no ID, barcode or names as no identifier', async () => {
      const request = replies()
      const error = await failure(
        scrape(spotifyPlugin, {
          ...spotifyContext(request, recorder()),
          media: undefined,
        }),
      )
      expect(providerItemClassification(error)).toBe('no-identifier')
      expect(request).not.toHaveBeenCalled()
    })
  })

  describe('Last.fm', () => {
    const notFound = { error: 6, message: 'Album not found' }
    const search = {
      results: {
        albummatches: {
          album: [
            {
              name: 'Other Album',
              artist: 'Example Artist',
              url: 'https://www.last.fm/music/Example+Artist/Other+Album',
              mbid: '',
            },
            {
              name: 'Example Album',
              artist: 'Example Artist',
              url: lastFmAlbum.url,
              mbid,
            },
          ],
        },
      },
    }

    it('sends one album search after a miss and records its results', async () => {
      const recordDiagnostic = recorder()
      const request = replies(notFound, search)
      const error = await failure(
        scrape(lastfmPlugin, context({ request, recordDiagnostic })),
      )
      expect(error).toBeInstanceOf(ProviderItemNotFoundError)
      expect(String(error)).toContain('Last.fm album not found.')
      expect(providerItemClassification(error)).toBe('not-found')
      expect(request).toHaveBeenCalledTimes(2)
      const searchUrl = new URL(String(request.mock.calls[1]?.[0]))
      expect(searchUrl.searchParams.get('method')).toBe('album.search')
      expect(searchUrl.searchParams.get('album')).toBe('Example Album')
      expect(candidatesOf(recordDiagnostic)).toEqual({
        reason: 'lookup-miss',
        total: null,
        candidates: [
          {
            referenceType: 'mbid',
            externalId: mbid,
            title: 'Example Album',
            credits: ['Example Artist'],
            year: null,
            type: null,
            url: lastFmAlbum.url,
            reason: 'lookup-miss',
            plausible: true,
          },
          {
            referenceType: 'url',
            externalId: 'https://www.last.fm/music/Example+Artist/Other+Album',
            title: 'Other Album',
            credits: ['Example Artist'],
            year: null,
            type: null,
            url: 'https://www.last.fm/music/Example+Artist/Other+Album',
            reason: 'title-mismatch',
            plausible: false,
          },
        ],
      })
    })

    it('keeps the not-found ending when the extra search fails', async () => {
      const recordDiagnostic = recorder()
      const request = vi
        .fn<MediaPluginScrapeContext['request']>()
        .mockResolvedValueOnce(Response.json(notFound))
        .mockResolvedValueOnce(new Response(null, { status: 500 }))
      const error = await failure(
        scrape(lastfmPlugin, context({ request, recordDiagnostic })),
      )
      expect(error).toBeInstanceOf(ProviderItemNotFoundError)
      expect(String(error)).toContain('Last.fm album not found.')
      expect(request).toHaveBeenCalledTimes(2)
      expect(
        recordDiagnostic.mock.calls.some(
          ([diagnostic]) => diagnostic.stage === MATCH_CANDIDATES_STAGE,
        ),
      ).toBe(false)
    })

    it('records a rejected album it fetched', async () => {
      const recordDiagnostic = recorder()
      const request = replies({ album: lastFmAlbum })
      const error = await failure(
        scrape(
          lastfmPlugin,
          context({
            request,
            recordDiagnostic,
            isRejectedMatch: ({ externalId }) => externalId === mbid,
          }),
        ),
      )
      expect(providerItemClassification(error)).toBe('not-found')
      expect(request).toHaveBeenCalledTimes(1)
      expect(candidatesOf(recordDiagnostic)).toMatchObject({
        reason: 'rejected-identity',
        candidates: [
          {
            referenceType: 'mbid',
            externalId: mbid,
            reason: 'rejected-identity',
            plausible: false,
          },
        ],
      })
    })
  })
})
