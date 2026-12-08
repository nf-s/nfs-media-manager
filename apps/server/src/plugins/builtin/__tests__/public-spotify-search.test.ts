import type { MediaPluginTestContext } from '@repo/media-plugin-sdk'
import { describe, expect, it, vi } from 'vitest'
import {
  publicSpotifySearchCapturePolicy,
  searchPublicSpotifyPlaylists,
} from '../public-spotify-search'

const firstId = 'Abcdefghijklmnopqrst01'
const secondId = 'Abcdefghijklmnopqrst02'
const secrets = { apiKey: 'fixture-api-key' }
const artworkUrl = 'https://image-cdn-ak.spotifycdn.com/image/synthetic-cover'
const spotifyUrl = (id: string) => `https://open.spotify.com/playlist/${id}`
const socialPlaylist = (id: string, title: string) => ({
  playlistId: id,
  title,
  playlistUrl: spotifyUrl(id),
  coverArtUrl: artworkUrl,
  description: 'synthetic description',
  owner: { userId: 'fixture-identity', displayName: 'Example Owner' },
})
const groundPlaylist = (id: string, name: string) => ({
  type: 'playlist',
  id,
  name,
  uri: `spotify:playlist:${id}`,
  external_urls: { spotify: spotifyUrl(id) },
  images: [{ url: artworkUrl, height: 300, width: 300 }],
  description: 'synthetic description',
  owner: { display_name: 'Example Owner' },
})

function respond(body: unknown, init?: ResponseInit) {
  return vi
    .fn<MediaPluginTestContext['request']>()
    .mockImplementation(async () => Response.json(body, init))
}

describe('public Spotify playlist search', () => {
  it('uses the Social Fetch query parameter and only returns verified playlists in order', async () => {
    const request = respond({
      data: {
        query: 'Early & Late',
        playlists: [
          socialPlaylist(firstId, 'After Hours'),
          {
            ...socialPlaylist(firstId, 'Wrong URL'),
            playlistUrl: spotifyUrl(secondId),
          },
          socialPlaylist('invalid', 'Invalid ID'),
          socialPlaylist(firstId, 'Duplicate lower-ranked result'),
          {
            ...socialPlaylist(secondId, 'First Light'),
            playlistUrl: `https://open.spotify.com/intl-de/playlist/${secondId}?si=fixture`,
            coverArtUrl: 'https://example.invalid/cover',
          },
        ],
        tracks: [{ trackId: firstId, title: 'A different kind of result' }],
      },
    })

    await expect(
      searchPublicSpotifyPlaylists(
        'social-fetch',
        request,
        secrets,
        ' Early & Late ',
      ),
    ).resolves.toEqual([
      {
        spotifyPlaylistId: firstId,
        name: 'After Hours',
        url: spotifyUrl(firstId),
        artworkUrl,
      },
      {
        spotifyPlaylistId: secondId,
        name: 'First Light',
        url: spotifyUrl(secondId),
        artworkUrl: null,
      },
    ])
    expect(request).toHaveBeenCalledExactlyOnceWith(
      new URL(
        'https://api.socialfetch.dev/v1/spotify/search?query=Early+%26+Late',
      ),
      {
        headers: new Headers({
          Accept: 'application/json',
          'x-api-key': secrets.apiKey,
        }),
        redirect: 'manual',
      },
      undefined,
    )
  })

  it('limits Groundsocial to one playlist-only page and rejects conflicting resource identities', async () => {
    const request = respond({
      playlists: {
        total: 27,
        items: [
          {
            ...groundPlaylist(secondId, 'After Hours'),
            images: [{ url: `${artworkUrl}?token=fixture` }],
          },
          {
            ...groundPlaylist(firstId, 'Conflicting URI'),
            uri: `spotify:playlist:${secondId}`,
          },
          { ...groundPlaylist(firstId, 'Other kind'), type: 'album' },
          groundPlaylist(firstId, 'First Light'),
        ],
      },
      next_cursor: 'some-page-cursor',
    })

    await expect(
      searchPublicSpotifyPlaylists('groundsocial', request, secrets, 'Night'),
    ).resolves.toEqual([
      {
        spotifyPlaylistId: secondId,
        name: 'After Hours',
        url: spotifyUrl(secondId),
        artworkUrl,
      },
      {
        spotifyPlaylistId: firstId,
        name: 'First Light',
        url: spotifyUrl(firstId),
        artworkUrl,
      },
    ])
    expect(request).toHaveBeenCalledExactlyOnceWith(
      new URL(
        'https://api.groundsocial.dev/v1/spotify/search?q=Night&type=playlist&limit=20',
      ),
      {
        headers: new Headers({
          Accept: 'application/json',
          Authorization: `Bearer ${secrets.apiKey}`,
        }),
        redirect: 'manual',
      },
      undefined,
    )
  })

  it('distinguishes empty results from invalid responses and validates the query before sending it', async () => {
    const empty = respond({ data: { playlists: [] } })
    const invalid = respond({ data: { tracks: [] } })
    const oversized = respond({
      playlists: {
        items: Array.from({ length: 21 }, () =>
          groundPlaylist(firstId, 'Sample'),
        ),
      },
    })
    await expect(
      searchPublicSpotifyPlaylists('social-fetch', empty, secrets, 'sample'),
    ).resolves.toEqual([])
    await expect(
      searchPublicSpotifyPlaylists('social-fetch', invalid, secrets, 'sample'),
    ).rejects.toThrow('invalid Spotify playlist response')
    await expect(
      searchPublicSpotifyPlaylists(
        'groundsocial',
        oversized,
        secrets,
        'sample',
      ),
    ).rejects.toThrow('invalid Spotify playlist response')
    const unused = respond({})
    await expect(
      searchPublicSpotifyPlaylists(
        'groundsocial',
        unused,
        secrets,
        ' '.repeat(2),
      ),
    ).rejects.toThrow('Enter a playlist name')
    await expect(
      searchPublicSpotifyPlaylists(
        'social-fetch',
        unused,
        secrets,
        'x'.repeat(201),
      ),
    ).rejects.toThrow('Enter a playlist name')
    expect(unused).not.toHaveBeenCalled()
  })

  it('does not follow redirects, retry, or switch providers when the selected request fails', async () => {
    const request = respond(
      { error: { code: 'insufficient_credits' } },
      { status: 402 },
    )
    await expect(
      searchPublicSpotifyPlaylists('groundsocial', request, secrets, 'sample'),
    ).rejects.toMatchObject({
      message: 'Groundsocial credits or spending allowance are exhausted.',
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('only captures evidence for the exact selected search and strips query echoes, identity fields and secrets', () => {
    const groundsocial = publicSpotifySearchCapturePolicy('groundsocial')
    const socialFetch = publicSpotifySearchCapturePolicy('social-fetch')
    const destination = new URL(
      'https://api.socialfetch.dev/v1/spotify/search?query=sample+query',
    )
    const options = socialFetch(destination)
    expect(groundsocial(destination)).toBeNull()
    expect(socialFetch(new URL(`${destination.href}&after=cursor`))).toBeNull()
    expect(socialFetch(destination, { method: 'POST' })).toBeNull()

    const capture = options?.sanitizeBody?.(
      {
        state: 'captured',
        text: JSON.stringify({
          data: {
            query: 'sample query',
            playlists: [socialPlaylist(firstId, secrets.apiKey)],
          },
          meta: { workspaceId: 'fixture-account' },
        }),
      },
      'application/json',
      [secrets.apiKey],
    )
    expect(capture).toEqual({
      state: 'captured',
      redacted: true,
      text: JSON.stringify({
        playlists: [{ spotifyPlaylistId: firstId, url: spotifyUrl(firstId) }],
      }),
    })
  })
})
