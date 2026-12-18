import { z } from 'zod'
import { PlaylistProviderSchema } from './soundcharts'
import { SpotifyPlaylistImportDestinationSchema } from './tracks'

const playlistId = z.string().regex(/^[A-Za-z0-9]{22}$/)
export const PUBLIC_SPOTIFY_SEARCH_TASK = 'public-spotify-playlist-search'
export const PUBLIC_SPOTIFY_URL_LOOKUP_TASK =
  'public-spotify-playlist-url-lookup'
const offset = z.number().int().nonnegative()
export const PublicSpotifyPlaylistSearchProviderSchema = PlaylistProviderSchema

export function parsePublicSpotifyPlaylistInput(
  input: string,
):
  | { kind: 'query'; query: string }
  | { kind: 'url'; spotifyPlaylistId: string }
  | { kind: 'invalid' } {
  const value = input.trim()
  if (
    !/^(?:[\w+.-]+:\/\/|https?:|spotify:|\/\/|open\.spotify\.com\b|spotify\.link\b)/i.test(
      value,
    )
  )
    return { kind: 'query', query: value }

  const match =
    /^https:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?playlist\/([A-Za-z0-9]{22})\/?(?:[?#]\S*)?$/i.exec(
      value,
    )
  const id = match?.[1]
  return id ? { kind: 'url', spotifyPlaylistId: id } : { kind: 'invalid' }
}

export const PublicSpotifyPlaylistSearchInputSchema = z
  .object({
    provider: PublicSpotifyPlaylistSearchProviderSchema,
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine(
        (value) => parsePublicSpotifyPlaylistInput(value).kind === 'query',
        'Enter a playlist name to search.',
      ),
    offset: offset.optional(),
  })
  .refine(
    ({ provider, offset }) => provider === 'soundcharts' || !offset,
    'This provider does not support more results.',
  )
export const PublicSpotifyPlaylistSearchResultSchema = z.object({
  spotifyPlaylistId: playlistId,
  name: z.string().min(1).max(500),
  url: z.url(),
  artworkUrl: z.url().nullable(),
  subscriberCount: z.number().int().nonnegative().nullish(),
  soundchartsPlaylistId: z.guid().optional(),
})
export const GROUNDSOCIAL_PLAYLIST_SEARCH_LIMIT = 50
export const PublicSpotifyPlaylistSearchPageSchema = z.object({
  playlists: z
    .array(PublicSpotifyPlaylistSearchResultSchema)
    .max(GROUNDSOCIAL_PLAYLIST_SEARCH_LIMIT),
  nextOffset: offset.nullish(),
})
export const PublicSpotifyPlaylistSearchSchema =
  PublicSpotifyPlaylistSearchPageSchema.extend({
    jobId: z.string(),
    provider: PublicSpotifyPlaylistSearchProviderSchema,
  })
export const OpenPublicSpotifyPlaylistInputSchema = z.object({
  jobId: z.string().min(1).max(200),
  spotifyPlaylistId: playlistId,
})
export const OpenPublicSpotifyPlaylistUrlInputSchema = z.object({
  provider: PublicSpotifyPlaylistSearchProviderSchema,
  url: z
    .string()
    .trim()
    .max(2048)
    .refine(
      (value) => parsePublicSpotifyPlaylistInput(value).kind === 'url',
      'Enter an open.spotify.com playlist URL.',
    ),
})
export const PublicSpotifyPlaylistUrlLookupSchema = z.object({
  spotifyPlaylistId: playlistId,
})
export const PublicSpotifyPlaylistAddressSchema = z.object({
  playlistId: z.string().trim().min(1).max(200),
})
/** `refresh` reads the playlist again through its selected source before importing. */
export const PublicSpotifyPlaylistImportInputSchema =
  PublicSpotifyPlaylistAddressSchema.extend({
    refresh: z.boolean().optional(),
    destination: SpotifyPlaylistImportDestinationSchema.optional(),
  })
