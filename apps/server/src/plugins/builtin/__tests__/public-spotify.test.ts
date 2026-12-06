import { describe, expect, it, vi } from 'vitest'
import {
  ProviderItemNotFoundError,
  ProviderRequestError,
  type MediaPluginTestContext,
} from '@repo/media-plugin-sdk'
import { getBuiltinScrapePlugin } from '../index'
import {
  fetchSpotifyListingPage,
  groundsocialPlugin,
  socialFetchPlugin,
  spotifyListingCapturePolicy,
} from '../public-spotify'

const playlistId = 'Abcdefghijklmnopqrst01'
const trackId = 'Abcdefghijklmnopqrst02'
const albumId = 'Abcdefghijklmnopqrst03'
const otherId = 'Abcdefghijklmnopqrst04'
const secrets = { apiKey: 'fixture-api-key' }
const addedAt = '2026-11-03T01:00:00Z'
const artworkUrl = 'https://i.scdn.co/image/sample-cover'
const trackUrl = `https://open.spotify.com/track/${trackId}`
const trackUri = `spotify:track:${trackId}`
const socialTrack = {
  type: 'track',
  id: trackId,
  url: trackUrl,
  title: 'Reading Room',
  durationMs: 129800,
  playable: true,
  artists: [{ displayName: 'Sample Quartet' }],
  album: { albumId, title: 'After Hours', coverArtUrl: artworkUrl },
  isrc: 'AAXYZ2600001',
}
const groundTrack = {
  type: 'track',
  id: trackId,
  uri: trackUri,
  external_urls: { spotify: trackUrl },
  name: 'Reading Room',
  duration_ms: 129800,
  is_playable: true,
  artists: [{ name: 'Sample Quartet' }],
  album: { id: albumId, name: 'After Hours', images: [{ url: artworkUrl }] },
  external_ids: { isrc: 'AAXYZ2600001' },
}

function socialPage({
  items = [socialTrack],
  total = items.length,
  nextCursor = null,
  id = playlistId,
}: {
  items?: unknown[]
  total?: number | null
  nextCursor?: string | null
  id?: string
} = {}) {
  return {
    data: {
      lookupStatus: 'found',
      playlist: { playlistId: id, itemCount: total },
      items,
      page: { hasMore: nextCursor !== null, nextCursor },
    },
    meta: { creditsCharged: 1 },
  }
}

function groundPage({
  items = [{ added_at: addedAt, track: groundTrack }],
  total = items.length,
  nextCursor = null,
  offset = 0,
  id = playlistId,
}: {
  items?: unknown[]
  total?: number
  nextCursor?: string | null
  offset?: number
  id?: string
} = {}) {
  return {
    playlist: { id, uri: `spotify:playlist:${id}`, snapshot_id: 'revision-1' },
    tracks: { items, total, offset },
    next_cursor: nextCursor,
  }
}

function respond(body: unknown, init?: ResponseInit) {
  return vi
    .fn<MediaPluginTestContext['request']>()
    .mockImplementation(async () => Response.json(body, init))
}

describe('public Spotify playlist providers', () => {
  it('registers distinct providers and sends each credential only to its own endpoint', async () => {
    expect(getBuiltinScrapePlugin('social-fetch')).toBe(socialFetchPlugin)
    expect(getBuiltinScrapePlugin('groundsocial')).toBe(groundsocialPlugin)

    const social = respond(socialPage())
    const ground = respond(groundPage())
    await fetchSpotifyListingPage(
      'social-fetch',
      social,
      secrets,
      playlistId,
      null,
      0,
    )
    await fetchSpotifyListingPage(
      'groundsocial',
      ground,
      secrets,
      playlistId,
      null,
      0,
    )

    expect(social).toHaveBeenCalledExactlyOnceWith(
      new URL(
        `https://api.socialfetch.dev/v1/spotify/playlist?playlistId=${playlistId}`,
      ),
      {
        headers: new Headers({
          Accept: 'application/json',
          'x-api-key': secrets.apiKey,
        }),
        redirect: 'manual',
      },
      { notFoundOn404: true },
    )
    expect(ground).toHaveBeenCalledExactlyOnceWith(
      new URL(
        `https://api.groundsocial.dev/v1/spotify/playlists/${playlistId}`,
      ),
      {
        headers: new Headers({
          Accept: 'application/json',
          Authorization: `Bearer ${secrets.apiKey}`,
        }),
        redirect: 'manual',
      },
      { notFoundOn404: true },
    )
  })

  it('keeps Social Fetch repeats, restrictions, nulls and podcast episodes in source order', async () => {
    const request = respond(
      socialPage({
        items: [
          socialTrack,
          { ...socialTrack, playable: false },
          null,
          {
            type: 'episode',
            title: 'Radio Hour',
            id: otherId,
            url: `https://open.spotify.com/episode/${otherId}`,
          },
          {
            type: 'track',
            title: 'Local Demo',
            uri: 'spotify:local:artist:album:demo:120',
          },
          {
            type: 'track',
            title: 'Missing ID',
            id: 'unavailable',
            url: trackUrl,
          },
        ],
      }),
    )
    const result = await fetchSpotifyListingPage(
      'social-fetch',
      request,
      secrets,
      playlistId,
      null,
      0,
    )
    expect(result).toMatchObject({
      total: 6,
      nextCursor: null,
      revision: null,
      creditsCharged: 1,
    })
    expect(result.entries).toMatchObject([
      {
        position: 1,
        spotifyId: trackId,
        title: 'Reading Room',
        artists: ['Sample Quartet'],
        album: 'After Hours',
        spotifyAlbumId: albumId,
        artworkUrl,
        durationSec: 130,
        isrc: 'AAXYZ2600001',
        unavailableReason: null,
      },
      {
        position: 2,
        spotifyId: trackId,
        unavailableReason: 'Restricted on Spotify',
      },
      {
        position: 3,
        spotifyId: null,
        unavailableReason: 'Unavailable on Spotify',
      },
      {
        position: 4,
        spotifyId: null,
        nativeId: otherId,
        unavailableReason: 'Podcast episode',
      },
      { position: 5, spotifyId: null, unavailableReason: 'Local Spotify file' },
      {
        position: 6,
        spotifyId: null,
        unavailableReason: 'Spotify track ID unavailable',
      },
    ])
  })

  it('normalizes Groundsocial offsets, credits, added dates and conflicting references', async () => {
    const request = respond(
      groundPage({
        items: [
          { added_at: addedAt, track: groundTrack },
          { track: { ...groundTrack, uri: `spotify:track:${otherId}` } },
          { track: null, is_local: true },
          null,
        ],
        total: 6,
        offset: 2,
      }),
      { headers: { 'x-credits-charged': '1' } },
    )
    const result = await fetchSpotifyListingPage(
      'groundsocial',
      request,
      secrets,
      playlistId,
      'page_2=',
      2,
    )
    expect(result).toMatchObject({
      total: 6,
      nextCursor: null,
      revision: 'revision-1',
      creditsCharged: 1,
    })
    expect(result.entries).toMatchObject([
      {
        position: 3,
        spotifyId: trackId,
        nativeUri: trackUri,
        addedAt,
        unavailableReason: null,
      },
      {
        position: 4,
        spotifyId: null,
        nativeUri: null,
        unavailableReason: 'Conflicting Spotify track references',
      },
      { position: 5, spotifyId: null, unavailableReason: 'Local Spotify file' },
      {
        position: 6,
        spotifyId: null,
        unavailableReason: 'Unavailable on Spotify',
      },
    ])
    expect(String(request.mock.calls[0]?.[0])).toBe(
      `https://api.groundsocial.dev/v1/spotify/playlists/${playlistId}?after=page_2%3D`,
    )
  })

  it('checks cursors before dispatch and follows only the selected provider', async () => {
    const request = respond(
      socialPage({
        total: 3,
        items: [socialTrack, socialTrack],
        nextCursor: '2',
      }),
    )
    await expect(
      fetchSpotifyListingPage(
        'social-fetch',
        request,
        secrets,
        'playlist/credential',
        null,
        0,
      ),
    ).rejects.toThrow('verified Spotify playlist ID')
    await expect(
      fetchSpotifyListingPage(
        'social-fetch',
        request,
        secrets,
        playlistId,
        '2',
        3,
      ),
    ).rejects.toThrow('valid Spotify playlist page cursor')
    await expect(
      fetchSpotifyListingPage(
        'groundsocial',
        request,
        secrets,
        playlistId,
        'https://redirect.example.invalid/?key=fixture',
        2,
      ),
    ).rejects.toThrow('valid Spotify playlist page cursor')
    expect(request).not.toHaveBeenCalled()

    const first = await fetchSpotifyListingPage(
      'social-fetch',
      request,
      secrets,
      playlistId,
      null,
      0,
    )
    expect(first.nextCursor).toBe('2')
    request.mockResolvedValueOnce(Response.json(socialPage({ total: 3 })))
    await expect(
      fetchSpotifyListingPage(
        'social-fetch',
        request,
        secrets,
        playlistId,
        first.nextCursor,
        2,
      ),
    ).resolves.toMatchObject({ entries: [{ position: 3, spotifyId: trackId }] })
    expect(String(request.mock.calls[1]?.[0])).toBe(
      `https://api.socialfetch.dev/v1/spotify/playlist?playlistId=${playlistId}&cursor=2`,
    )
  })

  it('rejects another playlist, inconsistent offsets, gaps, repeated cursors and oversized totals', async () => {
    const differentPlaylist = respond(socialPage({ id: otherId }))
    await expect(
      fetchSpotifyListingPage(
        'social-fetch',
        differentPlaylist,
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toThrow('different Spotify playlist')
    const gap = respond(socialPage({ total: 2 }))
    await expect(
      fetchSpotifyListingPage(
        'social-fetch',
        gap,
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toThrow('incomplete or inconsistent')
    const cursorGap = respond(socialPage({ total: 4, nextCursor: '2' }))
    await expect(
      fetchSpotifyListingPage(
        'social-fetch',
        cursorGap,
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toThrow('incomplete or inconsistent')
    const wrongOffset = respond(groundPage({ offset: 1 }))
    await expect(
      fetchSpotifyListingPage(
        'groundsocial',
        wrongOffset,
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toThrow('wrong Spotify playlist offset')
    const repeatedCursor = respond(
      groundPage({ offset: 1, total: 3, nextCursor: 'repeat' }),
    )
    await expect(
      fetchSpotifyListingPage(
        'groundsocial',
        repeatedCursor,
        secrets,
        playlistId,
        'repeat',
        1,
      ),
    ).rejects.toThrow('incomplete or inconsistent')
    const oversized = respond(groundPage({ total: 10001 }))
    await expect(
      fetchSpotifyListingPage(
        'groundsocial',
        oversized,
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toThrow('invalid Spotify playlist page')
  })

  it('distinguishes confirmed empty, unavailable, stale, throttled and out-of-credit responses', async () => {
    const empty = socialPage({ items: [] })
    await expect(
      fetchSpotifyListingPage(
        'social-fetch',
        respond(empty),
        secrets,
        playlistId,
        null,
        0,
      ),
    ).resolves.toMatchObject({ total: 0, entries: [] })
    const missing = {
      data: { ...empty.data, lookupStatus: 'not_found', playlist: null },
    }
    await expect(
      fetchSpotifyListingPage(
        'social-fetch',
        respond(missing),
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toBeInstanceOf(ProviderItemNotFoundError)
    const stale = { ...empty, meta: { stale: true, creditsCharged: 0 } }
    await expect(
      fetchSpotifyListingPage(
        'social-fetch',
        respond(stale),
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toThrow('stale Spotify playlist page')
    const refused = vi
      .fn<MediaPluginTestContext['request']>()
      .mockRejectedValue(
        new ProviderRequestError(
          'Provider request failed (HTTP 402)',
          'request-failed',
          null,
          true,
          {
            diagnostics: {
              source: 'provider-response',
              httpStatus: 402,
              responseReceivedAt: addedAt,
              quotaError: false,
            },
          },
        ),
      )
    await expect(
      fetchSpotifyListingPage(
        'groundsocial',
        refused,
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toMatchObject({
      code: 'access-denied',
      message: 'Groundsocial credits or spending allowance are exhausted.',
      recorded: true,
    })
    const throttled = new ProviderRequestError(
      'Retry later',
      'rate-limit',
      123456,
      true,
    )
    refused.mockRejectedValue(throttled)
    await expect(
      fetchSpotifyListingPage(
        'groundsocial',
        refused,
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toBe(throttled)
    const transient = new ProviderRequestError(
      'Service unavailable',
      'request-failed',
      123456,
      true,
    )
    refused.mockRejectedValue(transient)
    await expect(
      fetchSpotifyListingPage(
        'groundsocial',
        refused,
        secrets,
        playlistId,
        null,
        0,
      ),
    ).rejects.toBe(transient)
  })

  it('exercises each provider connection over its documented API', async () => {
    const social = respond({
      data: {
        user: { id: 'user-fixture' },
        workspace: { id: 'workspace-fixture' },
      },
    })
    await socialFetchPlugin.testConnection?.({ request: social, secrets })
    expect(String(social.mock.calls[0]?.[0])).toBe(
      'https://api.socialfetch.dev/v1/whoami',
    )
    const publicTestId = '37i9dQZF1DXcBWIGoYBM5M'
    const ground = respond(groundPage({ id: publicTestId }))
    await groundsocialPlugin.testConnection?.({ request: ground, secrets })
    expect(String(ground.mock.calls[0]?.[0])).toBe(
      `https://api.groundsocial.dev/v1/spotify/playlists/${publicTestId}`,
    )
  })

  it('retains replayable public catalog evidence without account fields or credentials', async () => {
    const url = new URL(
      `https://api.groundsocial.dev/v1/spotify/playlists/${playlistId}`,
    )
    const policy = spotifyListingCapturePolicy('groundsocial')
    const input = groundPage({
      items: [
        {
          added_at: addedAt,
          added_by: { id: 'private-user-fixture' },
          track: {
            ...groundTrack,
            name: `Reading Room ${secrets.apiKey}`,
            authorization: secrets.apiKey,
          },
        },
      ],
    })
    const capture = policy(url)?.sanitizeBody?.(
      {
        state: 'captured',
        text: JSON.stringify({
          ...input,
          playlist: {
            ...input.playlist,
            owner: { id: 'private-owner-fixture' },
          },
        }),
      },
      'application/json',
      [secrets.apiKey],
    )
    expect(capture?.state).toBe('captured')
    if (capture?.state !== 'captured')
      throw new Error('Missing formatted capture')
    expect(capture.text).not.toContain(secrets.apiKey)
    expect(capture.text).not.toContain('private-owner-fixture')
    expect(capture.text).not.toContain('private-user-fixture')
    const replay: unknown = JSON.parse(capture.text)
    await expect(
      fetchSpotifyListingPage(
        'groundsocial',
        respond(replay),
        secrets,
        playlistId,
        null,
        0,
      ),
    ).resolves.toMatchObject({ entries: [{ position: 1, spotifyId: trackId }] })
    expect(policy(new URL('https://api.groundsocial.dev/v1/me'))).toBeNull()
    expect(
      policy(
        new URL(
          `https://api.socialfetch.dev/v1/spotify/playlist?playlistId=${playlistId}`,
        ),
      ),
    ).toBeNull()
  })
})
