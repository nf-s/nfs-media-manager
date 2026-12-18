import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ProviderItemAmbiguousError,
  ProviderItemNotFoundError,
  ProviderRequestError,
  type MediaPluginTestContext,
} from '@repo/media-plugin-sdk'
import {
  fetchSoundchartsPlacements,
  fetchSoundchartsRecording,
  fetchSoundchartsSnapshot,
  lookupSoundchartsSpotifyPlaylist,
  searchSoundchartsSpotifyPlaylists,
  soundchartsPlugin,
  soundchartsSpotifyPlaylistLookupCapturePolicy,
  soundchartsSpotifyPlaylistSearchCapturePolicy,
  soundchartsToken,
} from '../soundcharts'

const recordingId = '11111111-1111-c111-8111-111111111111'
const playlistId = '22222222-2222-4222-8222-222222222222'
const spotifyId = 'Abcdefghijklmnopqrst01'
const appleId = 'pl.ab1234567890'
const isrc = 'AAXYZ2600001'
const token = 'fixture-token'
const date = '2026-12-03T01:00:00+00:00'

function respond(body: unknown) {
  return vi
    .fn<MediaPluginTestContext['request']>()
    .mockResolvedValue(Response.json(body))
}

const playlist = {
  uuid: playlistId,
  name: 'Night Signals',
  platform: 'spotify',
  identifier: spotifyId,
  latestTrackCount: 4,
}
const track = {
  uuid: recordingId,
  name: 'Reading Room (Evening Mix)',
  creditName: 'Sample Artist',
}

afterEach(() => vi.unstubAllGlobals())

describe('Soundcharts OAuth', () => {
  it('coalesces concurrent exchanges and replaces cached tokens when credentials rotate', async () => {
    const secrets = { clientId: 'test-client', clientSecret: 'test-secret' }
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          access_token: token,
          token_type: 'bearer',
          expires_in: 3600,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'second-fixture-token',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const gatedRequest = vi.fn<MediaPluginTestContext['request']>()
    await Promise.all([
      expect(soundchartsToken(secrets)).resolves.toBe(token),
      soundchartsPlugin.testConnection?.({ secrets, request: gatedRequest }),
    ])
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://account.soundcharts.com/oauth/token',
      {
        method: 'POST',
        redirect: 'manual',
        signal: expect.any(AbortSignal),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from('test-client:test-secret').toString('base64')}`,
        },
        body: 'grant_type=client_credentials',
      },
    )
    expect(gatedRequest).not.toHaveBeenCalled()
    await expect(
      soundchartsToken({ ...secrets, clientSecret: 'rotated-test-secret' }),
    ).resolves.toBe('second-fixture-token')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('rejects an OAuth redirect without reading its body or following the location', async () => {
    const response = new Response('unused fixture body', {
      status: 307,
      headers: { Location: 'https://redirect.example.invalid/' },
    })
    const readToken = vi.spyOn(response, 'json')
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response)
    vi.stubGlobal('fetch', fetch)

    await expect(
      soundchartsToken({
        clientId: 'redirect-client',
        clientSecret: 'fixture',
      }),
    ).rejects.toMatchObject({
      code: 'request-failed',
      message: 'Soundcharts OAuth failed (HTTP 307).',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(readToken).not.toHaveBeenCalled()
  })

  it('reports unauthorized OAuth and 429 without including the returned body', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          new Response('fixture-sensitive-error', { status: 401 }),
        )
        .mockResolvedValueOnce(
          new Response('fixture-sensitive-error', {
            status: 429,
            headers: { 'Retry-After': '600' },
          }),
        ),
    )
    const secrets = {
      clientId: 'denied-test-client',
      clientSecret: 'test-secret',
    }
    await expect(soundchartsToken(secrets)).rejects.toMatchObject({
      code: 'access-denied',
      message: 'Soundcharts OAuth credentials were refused.',
    })
    await expect(soundchartsToken(secrets)).rejects.toMatchObject({
      code: 'rate-limit',
      message: 'Soundcharts OAuth is rate limited.',
      retryAt: expect.any(Number),
    })
  })
})

describe('Soundcharts Spotify playlists', () => {
  const otherSpotifyId = 'Abcdefghijklmnopqrst02'
  const spotifyUrl = `https://open.spotify.com/playlist/${spotifyId}`
  const artworkUrl = 'https://i.scdn.co/image/sample'
  const descriptor = {
    spotifyPlaylistId: spotifyId,
    soundchartsPlaylistId: playlistId,
    name: playlist.name,
    url: spotifyUrl,
    artworkUrl,
    subscriberCount: 0,
  }
  const rawPlaylist = {
    ...playlist,
    imageUrl: artworkUrl,
    latestSubscriberCount: 0,
  }

  it('keeps provider relevance order and advances over non-Spotify, invalid and duplicate matches', async () => {
    const request = vi
      .fn<MediaPluginTestContext['request']>()
      .mockResolvedValueOnce(
        Response.json({
          items: [
            { ...rawPlaylist, platform: 'youtube' },
            { ...rawPlaylist, identifier: appleId },
            rawPlaylist,
            { ...rawPlaylist, latestSubscriberCount: 999 },
            {
              ...rawPlaylist,
              url: `https://open.spotify.com/track/${spotifyId}`,
            },
          ],
          page: { offset: 0, limit: 5, total: 8, next: 'unused-fixture-link' },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          items: [
            { ...rawPlaylist, platform: 'apple-music' },
            { ...rawPlaylist, platform: 'amazon' },
            { ...rawPlaylist, platform: 'tidal' },
          ],
          page: { offset: 5, limit: 3, total: 10 },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          items: [
            {
              ...playlist,
              identifier: otherSpotifyId,
              imageUrl: 'http://invalid.test/',
            },
            {
              ...rawPlaylist,
              latestSubscriberCount: 500,
              url: `${spotifyUrl}?si=foo`,
            },
          ],
          page: { offset: 8, limit: 3, total: 10, next: null },
        }),
      )
    const query = 'Night / Day & Rain'
    const first = await searchSoundchartsSpotifyPlaylists(query, 0, {
      request,
      token,
    })
    expect(first).toEqual({ playlists: [descriptor], nextOffset: 5 })
    expect(request).toHaveBeenCalledTimes(1)
    const second = await searchSoundchartsSpotifyPlaylists(query, 5, {
      request,
      token,
    })
    expect(second).toEqual({ playlists: [], nextOffset: 8 })
    expect(request).toHaveBeenCalledTimes(2)
    const third = await searchSoundchartsSpotifyPlaylists(query, 8, {
      request,
      token,
    })
    expect(third).toEqual({
      playlists: [
        {
          ...descriptor,
          spotifyPlaylistId: otherSpotifyId,
          url: `https://open.spotify.com/playlist/${otherSpotifyId}`,
          artworkUrl: null,
          subscriberCount: null,
        },
        { ...descriptor, subscriberCount: 500 },
      ],
      nextOffset: null,
    })
    expect(request).toHaveBeenCalledTimes(3)
    for (const [index, offset] of [0, 5, 8].entries()) {
      expect(request).toHaveBeenNthCalledWith(
        index + 1,
        new URL(
          `https://customer.api.soundcharts.com/api/v2/playlist/search/Night%20%2F%20Day%20%26%20Rain?offset=${offset}&limit=20`,
        ),
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
          },
        },
        { notFoundOn404: true },
      )
    }
  })

  it('distinguishes missing search results from malformed pages, rejects invalid input and preserves provider failures', async () => {
    const missing = vi
      .fn<MediaPluginTestContext['request']>()
      .mockRejectedValue(new ProviderItemNotFoundError('Fixture not found'))
    await expect(
      searchSoundchartsSpotifyPlaylists('Night', 0, {
        request: missing,
        token,
      }),
    ).resolves.toEqual({ playlists: [], nextOffset: null })

    const denied = new ProviderRequestError(
      'Fixture entitlement',
      'access-denied',
    )
    const unauthorized = vi
      .fn<MediaPluginTestContext['request']>()
      .mockRejectedValue(denied)
    await expect(
      searchSoundchartsSpotifyPlaylists('Night', 0, {
        request: unauthorized,
        token,
      }),
    ).rejects.toBe(denied)

    for (const page of [
      { offset: 0, limit: 20, total: 2 },
      { offset: 1, limit: 20, total: 1 },
      { offset: 0, limit: 21, total: 1 },
    ]) {
      const request = respond({ items: [rawPlaylist], page })
      await expect(
        searchSoundchartsSpotifyPlaylists('Night', 0, { request, token }),
      ).rejects.toMatchObject({ code: 'request-failed' })
      expect(request).toHaveBeenCalledTimes(1)
    }

    const request = vi.fn<MediaPluginTestContext['request']>()
    await expect(
      searchSoundchartsSpotifyPlaylists('..', 0, { request, token }),
    ).rejects.toMatchObject({ code: 'request-failed' })
    await expect(
      searchSoundchartsSpotifyPlaylists('Night', -1, { request, token }),
    ).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })

  it('looks up an exact Spotify ID with one metadata request and distinguishes 404 from wrong identity', async () => {
    const request = respond({
      object: {
        ...rawPlaylist,
        url: `https://open.spotify.com/intl-en/playlist/${spotifyId}?si=fixture`,
      },
    })
    await expect(
      lookupSoundchartsSpotifyPlaylist(spotifyId, { request, token }),
    ).resolves.toEqual(descriptor)
    expect(request).toHaveBeenCalledExactlyOnceWith(
      new URL(
        `https://customer.api.soundcharts.com/api/v2.8/playlist/by-platform/spotify/${spotifyId}`,
      ),
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
      },
      { notFoundOn404: true },
    )
    const missing = vi
      .fn<MediaPluginTestContext['request']>()
      .mockRejectedValue(new ProviderItemNotFoundError('Fixture not found'))
    await expect(
      lookupSoundchartsSpotifyPlaylist(spotifyId, { request: missing, token }),
    ).resolves.toBeNull()

    for (const object of [
      { ...rawPlaylist, identifier: otherSpotifyId },
      { ...rawPlaylist, platform: 'apple-music' },
      {
        ...rawPlaylist,
        url: `https://open.spotify.com/playlist/${otherSpotifyId}`,
      },
      { ...rawPlaylist, uuid: 'invalid' },
    ]) {
      await expect(
        lookupSoundchartsSpotifyPlaylist(spotifyId, {
          request: respond({ object }),
          token,
        }),
      ).rejects.toMatchObject({ code: 'request-failed' })
    }
  })

  it('records playlist identity, subscriber evidence and continuation without search terms or titles', () => {
    const object = {
      ...rawPlaylist,
      owner: { name: 'Fixture Owner', identifier: 'owner-fixture-id' },
      description: 'Private fixture text',
    }
    const search = soundchartsSpotifyPlaylistSearchCapturePolicy(
      new URL(
        'https://customer.api.soundcharts.com/api/v2/playlist/search/Night?offset=0&limit=20',
      ),
    )
    const lookup = soundchartsSpotifyPlaylistLookupCapturePolicy(
      new URL(
        `https://customer.api.soundcharts.com/api/v2.8/playlist/by-platform/spotify/${spotifyId}`,
      ),
    )
    expect(search?.omitRequestPath).toBe(true)
    expect(lookup?.omitRequestPath).toBeUndefined()
    const evidence = {
      spotifyPlaylistId: spotifyId,
      soundchartsPlaylistId: playlistId,
      url: spotifyUrl,
      subscriberCount: 0,
    }
    const searchEvidence = search?.sanitizeBody?.(
      {
        state: 'captured',
        text: JSON.stringify({
          items: [object],
          page: {
            offset: 0,
            limit: 1,
            total: 2,
            next: 'private fixture query',
          },
        }),
        redacted: false,
      },
      'application/json',
      [],
    )
    const lookupEvidence = lookup?.sanitizeBody?.(
      {
        state: 'captured',
        text: JSON.stringify({ object }),
        redacted: false,
      },
      'application/json',
      [],
    )
    if (
      searchEvidence?.state !== 'captured' ||
      lookupEvidence?.state !== 'captured'
    )
      throw new Error('Fixture playlist evidence was not captured')
    expect(searchEvidence.redacted).toBe(true)
    expect(JSON.parse(searchEvidence.text)).toEqual({
      playlists: [evidence],
      nextOffset: 1,
    })
    expect(lookupEvidence.redacted).toBe(true)
    expect(JSON.parse(lookupEvidence.text)).toEqual({ playlist: evidence })
  })
})

describe('Soundcharts catalogue', () => {
  it('prefers the exact Spotify recording and corroborates ISRC by version, artist and duration', async () => {
    const object = { ...track, duration: 260, isrc: { value: isrc } }
    const exact = respond({ object })
    const seed = {
      isrc,
      title: track.name,
      artists: [track.creditName],
      durationSec: 260,
    }
    await expect(
      fetchSoundchartsRecording(exact, token, { ...seed, spotifyId }),
    ).resolves.toBe(recordingId)
    expect(exact).toHaveBeenCalledWith(
      new URL(
        `https://customer.api.soundcharts.com/api/v2.25/song/by-platform/spotify/${spotifyId}`,
      ),
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
      },
      { notFoundOn404: true },
    )
    const byIsrc = respond({ object })
    await expect(
      fetchSoundchartsRecording(byIsrc, token, { ...seed, spotifyId: null }),
    ).resolves.toBe(recordingId)
    expect(byIsrc.mock.calls[0]?.[0]).toEqual(
      new URL(
        `https://customer.api.soundcharts.com/api/v2.25/song/by-isrc/${isrc}`,
      ),
    )

    const conflicts = [
      { ...seed, title: 'Reading Room (Daytime Mix)' },
      { ...seed, artists: ['A Different Artist'] },
      { ...seed, durationSec: 270 },
      { ...seed, isrc: 'AAXYZ2600002' },
    ]
    for (const conflict of conflicts)
      await expect(
        fetchSoundchartsRecording(respond({ object }), token, {
          ...conflict,
          spotifyId: null,
        }),
      ).rejects.toBeInstanceOf(ProviderItemAmbiguousError)
  })

  it('reads one page per platform and keeps the provider date and exact storefront', async () => {
    const request = respond({
      related: track,
      items: [
        {
          playlist: {
            ...playlist,
            latestSubscriberCount: 0,
            latestCrawlDate: date,
            type: 'curators_listeners',
          },
          position: 2,
          positionDate: date,
          peakPosition: 1,
          peakPositionDate: date,
          entryDate: date,
        },
      ],
      page: { offset: 40, limit: 20, total: 41 },
    })
    const spotify = await fetchSoundchartsPlacements(
      request,
      token,
      recordingId,
      'spotify',
      40,
    )
    expect(spotify).toMatchObject({
      total: 41,
      nextOffset: null,
      placements: [
        {
          providerPlaylistId: playlistId,
          platformPlaylistId: spotifyId,
          territory: null,
          reportedPosition: 2,
          reportedTrackCount: 4,
          subscriberCount: 0,
          playlistType: 'curators_listeners',
          lastCrawledAt: new Date(date).toISOString(),
          peakPosition: 1,
          peakPositionAt: new Date(date).toISOString(),
          enteredAt: new Date(date).toISOString(),
          sourceObservedAt: new Date(date),
        },
      ],
    })
    expect(request.mock.calls[0]?.[0]).toEqual(
      new URL(
        `https://customer.api.soundcharts.com/api/v2.20/song/${recordingId}/playlist/current/spotify?currentOnly=1&type=curators_listeners&offset=40&limit=100&sortBy=subscriberCount&sortOrder=desc`,
      ),
    )
    const applePlaylist = {
      ...playlist,
      platform: 'apple-music',
      countryCode: 'AU',
      identifier: appleId,
    }
    const apple = respond({
      related: track,
      items: [{ playlist: applePlaylist }],
      page: {
        offset: 0,
        limit: 1,
        next: 'page-link-is-not-followed',
        total: 3,
      },
    })
    await expect(
      fetchSoundchartsPlacements(apple, token, recordingId, 'apple-music', 0),
    ).resolves.toMatchObject({
      nextOffset: 1,
      placements: [
        {
          platformPlaylistId: appleId,
          territory: 'AU',
          reportedPosition: null,
        },
      ],
    })
    expect(apple.mock.calls[0]?.[0]).toEqual(
      new URL(
        `https://customer.api.soundcharts.com/api/v2.20/song/${recordingId}/playlist/current/apple-music?currentOnly=1&type=all&countryCode=AU&offset=0&limit=100&sortBy=subscriberCount&sortOrder=desc`,
      ),
    )
    const wrongMarket = respond({
      related: track,
      items: [{ playlist: { ...applePlaylist, countryCode: 'US' } }],
      page: { offset: 0, limit: 20, total: 1 },
    })
    await expect(
      fetchSoundchartsPlacements(
        wrongMarket,
        token,
        recordingId,
        'apple-music',
        0,
      ),
    ).rejects.toThrow('storefront')
  })

  it('distinguishes empty discovery from a malformed or truncated page', async () => {
    await expect(
      fetchSoundchartsPlacements(
        respond({
          related: track,
          items: [],
          page: { offset: 0, limit: 20, total: 0 },
        }),
        token,
        recordingId,
        'spotify',
        0,
      ),
    ).resolves.toEqual({ total: 0, nextOffset: null, placements: [] })
    await expect(
      fetchSoundchartsPlacements(
        respond({
          related: track,
          items: [],
          page: { offset: 0, limit: 20, total: 1 },
        }),
        token,
        recordingId,
        'spotify',
        0,
      ),
    ).rejects.toThrow('incomplete')
  })

  it('keeps a placement whose playlist has no name', async () => {
    await expect(
      fetchSoundchartsPlacements(
        respond({
          related: track,
          items: [{ playlist }, { playlist: { ...playlist, name: '' } }],
          page: { offset: 0, limit: 20, total: 2 },
        }),
        token,
        recordingId,
        'spotify',
        0,
      ),
    ).resolves.toMatchObject({
      placements: [{ title: 'Night Signals' }, { title: 'Untitled playlist' }],
    })
  })

  it('reads 100 placements in one request and continues at the actual end of a saved page', async () => {
    const request = respond({
      related: track,
      items: Array.from({ length: 100 }, () => ({ playlist })),
      page: { offset: 20, limit: 100, total: 121 },
    })
    const page = await fetchSoundchartsPlacements(
      request,
      token,
      recordingId,
      'spotify',
      20,
    )
    expect(page.placements).toHaveLength(100)
    expect(page.nextOffset).toBe(120)
    expect(request).toHaveBeenCalledTimes(1)
    expect(String(request.mock.calls[0]?.[0])).toContain('offset=20&limit=100')
  })

  it('keeps the selected ordering when reading the next Spotify placement page', async () => {
    const request = vi
      .fn<MediaPluginTestContext['request']>()
      .mockResolvedValueOnce(
        Response.json({
          related: track,
          items: [{ playlist, entryDate: date }],
          page: { offset: 0, limit: 1, total: 2 },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          related: track,
          items: [{ playlist, entryDate: '2026-12-04T00:00:00Z' }],
          page: { offset: 1, limit: 1, total: 2 },
        }),
      )
    const sort = {
      sortBy: 'entryDate',
      sortOrder: 'asc',
    } satisfies NonNullable<Parameters<typeof fetchSoundchartsPlacements>[5]>
    const first = await fetchSoundchartsPlacements(
      request,
      token,
      recordingId,
      'spotify',
      0,
      sort,
    )
    if (first.nextOffset === null)
      throw new Error('Fixture placement page is missing a continuation')
    const second = await fetchSoundchartsPlacements(
      request,
      token,
      recordingId,
      'spotify',
      first.nextOffset,
      sort,
    )
    expect(first.placements[0]?.enteredAt).toBe(new Date(date).toISOString())
    expect(second.placements[0]?.enteredAt).toBe('2026-12-04T00:00:00.000Z')
    expect(second.nextOffset).toBeNull()
    expect(
      request.mock.calls.map(([value]) => {
        const url = new URL(String(value))
        return ['type', 'sortBy', 'sortOrder', 'offset'].map((key) =>
          url.searchParams.get(key),
        )
      }),
    ).toEqual([
      ['curators_listeners', 'entryDate', 'asc', '0'],
      ['curators_listeners', 'entryDate', 'asc', '1'],
    ])
  })

  it('keeps ordered repeats and unresolved entries and uses the snapshot count', async () => {
    const request = respond({
      related: {
        playlist: {
          ...playlist,
          description: 'Synthetic playlist description',
          genres: ['House'],
          latestSubscriberCount: 25,
        },
        date,
      },
      items: [
        { position: 3, song: track, entryDate: date },
        { position: 1, song: track },
        {
          position: 2,
          song: { name: 'Unidentified entry', creditName: 'Unknown' },
        },
      ],
      page: { offset: 0, limit: 3, total: 3 },
    })
    const snapshot = await fetchSoundchartsSnapshot(
      request,
      token,
      playlistId,
      'spotify',
    )
    expect(snapshot).toMatchObject({
      sourceObservedAt: new Date(date),
      playlistMetadata: {
        description: 'Synthetic playlist description',
        genres: ['House'],
        subscriberCount: 25,
      },
      entries: [
        { position: 1, recordingId },
        { position: 2, recordingId: null, title: 'Unidentified entry' },
        { position: 3, recordingId, addedAt: new Date(date).toISOString() },
      ],
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reads successive pages on the catalogue endpoint and preserves source order', async () => {
    const related = { playlist, date }
    const request = vi.fn<MediaPluginTestContext['request']>(async (input) => {
      const url = new URL(String(input))
      expect(url.origin).toBe('https://customer.api.soundcharts.com')
      const offset = Number(url.searchParams.get('offset') ?? '0')
      return Response.json({
        related,
        items: [{ position: offset + 1, song: track }],
        page: {
          offset,
          limit: 1,
          total: 2,
          next: offset ? null : url.pathname + '?offset=1&limit=1',
        },
      })
    })
    const result = await fetchSoundchartsSnapshot(
      request,
      token,
      playlistId,
      'spotify',
    )
    expect(result.entries.map((row) => row.position)).toEqual([1, 2])
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each([
    'changed date',
    'changed total',
    'repeated offset',
    'missing position',
  ])('refuses to publish a multi-page snapshot with a %s', async (fault) => {
    const request = vi
      .fn<MediaPluginTestContext['request']>()
      .mockResolvedValueOnce(
        Response.json({
          related: { playlist, date },
          items: [{ position: 1, song: track }],
          page: { offset: 0, total: 2, next: '?offset=1' },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          related: {
            playlist,
            date: fault === 'changed date' ? '2026-12-04T01:00:00Z' : date,
          },
          items: [
            { position: fault === 'missing position' ? 3 : 2, song: null },
          ],
          page: {
            offset: fault === 'repeated offset' ? 0 : 1,
            total: fault === 'changed total' ? 3 : 2,
          },
        }),
      )
    await expect(
      fetchSoundchartsSnapshot(request, token, playlistId, 'spotify'),
    ).rejects.toThrow('incomplete')
  })

  it('rejects incomplete snapshots and accepts complete empty snapshots', async () => {
    const inquire = (body: unknown) =>
      fetchSoundchartsSnapshot(respond(body), token, playlistId, 'spotify')
    const related = { playlist, date }
    const items = [{ position: 1, song: track }]
    await expect(
      inquire({ related, items, page: { offset: 0, total: 10_001 } }),
    ).rejects.toThrow('10,000-track snapshot limit')
    await expect(
      inquire({ related, items, page: { offset: 0, total: 2 } }),
    ).rejects.toThrow('incomplete')
    await expect(
      inquire({
        related,
        items,
        page: { offset: 0, total: 1, next: 'unexpected-page' },
      }),
    ).rejects.toThrow('incomplete')
    await expect(
      inquire({
        related,
        items: [{ position: 2, song: null }],
        page: { offset: 0, total: 1 },
      }),
    ).rejects.toThrow('incomplete')
    await expect(
      inquire({ related, items: [], page: { offset: 0, total: 0 } }),
    ).resolves.toMatchObject({ entries: [] })
  })
})
