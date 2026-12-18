import {
  ProviderRequestError,
  type MediaPluginTestContext,
} from '@repo/media-plugin-sdk'
import {
  GROUNDSOCIAL_PLAYLIST_SEARCH_LIMIT,
  PublicSpotifyPlaylistSearchInputSchema,
} from '@repo/schemas/public-spotify-playlists'
import { z } from 'zod'
import type { PublicProviderCapturePolicy } from '@/lib/provider-response-history'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import {
  SpotifyPublicArtwork,
  SpotifyPublicLink,
  publicSpotifyProviderUrl,
  publicSpotifyResponseCapture,
  requestPublicSpotifyJson,
  spotifyPublicReferencesMatch,
  type SpotifyListingProvider,
} from './public-spotify'

const SEARCH_PATH = '/v1/spotify/search'
const SOCIAL_FETCH_SEARCH_LIMIT = 20
const PlaylistName = z.string().trim().min(1).max(500)

export type PublicSpotifyPlaylistSearchResult = {
  spotifyPlaylistId: string
  name: string
  url: string
  artworkUrl: string | null
}

const SocialFetchSearchResponse = z.object({
  data: z.object({
    playlists: z.array(z.unknown()).max(SOCIAL_FETCH_SEARCH_LIMIT),
  }),
})
const SocialFetchPlaylist = z.object({
  playlistId: SpotifyIdSchema,
  title: PlaylistName,
  playlistUrl: SpotifyPublicLink,
  coverArtUrl: SpotifyPublicArtwork,
})

const GroundsocialSearchResponse = z.object({
  playlists: z.object({
    items: z.array(z.unknown()).max(GROUNDSOCIAL_PLAYLIST_SEARCH_LIMIT),
  }),
})
const GroundsocialPlaylist = z.object({
  type: z.literal('playlist'),
  id: SpotifyIdSchema,
  name: PlaylistName,
  uri: z.string().max(80),
  external_urls: z.object({ spotify: SpotifyPublicLink }),
  images: z
    .array(z.object({ url: SpotifyPublicArtwork }))
    .max(20)
    .catch([]),
})

function socialFetchResults(raw: unknown) {
  const response = SocialFetchSearchResponse.safeParse(raw).data
  return response?.data.playlists.flatMap((candidate) => {
    const playlist = SocialFetchPlaylist.safeParse(candidate).data
    if (
      !playlist ||
      !spotifyPublicReferencesMatch(
        'playlist',
        playlist.playlistId,
        null,
        playlist.playlistUrl,
      )
    )
      return []
    return {
      spotifyPlaylistId: playlist.playlistId,
      name: playlist.title,
      url: playlist.playlistUrl,
      artworkUrl: playlist.coverArtUrl ?? null,
    }
  })
}

function groundsocialResults(raw: unknown) {
  const response = GroundsocialSearchResponse.safeParse(raw).data
  return response?.playlists.items.flatMap((candidate) => {
    const playlist = GroundsocialPlaylist.safeParse(candidate).data
    if (
      !playlist ||
      !spotifyPublicReferencesMatch(
        'playlist',
        playlist.id,
        playlist.uri,
        playlist.external_urls.spotify,
      )
    )
      return []
    return {
      spotifyPlaylistId: playlist.id,
      name: playlist.name,
      url: playlist.external_urls.spotify,
      artworkUrl: playlist.images.find(({ url }) => url != null)?.url ?? null,
    }
  })
}

const providerResults = {
  'social-fetch': socialFetchResults,
  groundsocial: groundsocialResults,
}

function parseResults(provider: SpotifyListingProvider, raw: unknown) {
  const results = providerResults[provider](raw)
  if (!results) return undefined
  const firstById = new Map<string, PublicSpotifyPlaylistSearchResult>()
  for (const result of results) {
    if (!firstById.has(result.spotifyPlaylistId))
      firstById.set(result.spotifyPlaylistId, result)
  }
  return [...firstById.values()]
}

function searchUrl(provider: SpotifyListingProvider, query: string) {
  const url = publicSpotifyProviderUrl(provider, SEARCH_PATH)
  if (provider === 'social-fetch') {
    url.searchParams.set('query', query)
  } else {
    url.searchParams.set('q', query)
    url.searchParams.set('type', 'playlist')
    url.searchParams.set('limit', String(GROUNDSOCIAL_PLAYLIST_SEARCH_LIMIT))
  }
  return url
}

export async function searchPublicSpotifyPlaylists(
  provider: SpotifyListingProvider,
  request: MediaPluginTestContext['request'],
  secrets: Record<string, string>,
  query: string,
): Promise<PublicSpotifyPlaylistSearchResult[]> {
  const search =
    PublicSpotifyPlaylistSearchInputSchema.shape.query.safeParse(query).data
  if (search === undefined)
    throw new ProviderRequestError(
      'Enter a playlist name of up to 200 characters.',
      'request-failed',
    )

  const { raw } = await requestPublicSpotifyJson(
    provider,
    request,
    secrets,
    searchUrl(provider, search),
    false,
  )
  const results = parseResults(provider, raw)
  if (results === undefined)
    throw new ProviderRequestError(
      'The search provider returned an invalid Spotify playlist response.',
      'request-failed',
    )
  return results
}

export function publicSpotifySearchCapturePolicy(
  provider: SpotifyListingProvider,
): PublicProviderCapturePolicy {
  return (url, init) => {
    const query = url.searchParams.get(
      provider === 'social-fetch' ? 'query' : 'q',
    )
    if (
      query === null ||
      url.href !== searchUrl(provider, query).href ||
      (init?.method ?? 'GET').toUpperCase() !== 'GET' ||
      init?.body != null
    )
      return null

    return publicSpotifyResponseCapture((raw) => {
      const results = parseResults(provider, raw)
      if (results === undefined) return undefined
      // Keep the public references. Search text, titles and owner fields can contain personal information.
      return {
        playlists: results.map(({ spotifyPlaylistId, url }) => ({
          spotifyPlaylistId,
          url,
        })),
      }
    }, 'invalid_playlist_search_response')
  }
}
