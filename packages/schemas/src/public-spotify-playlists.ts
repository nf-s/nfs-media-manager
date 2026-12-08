import { z } from 'zod'
import { SpotifyListingProviderSchema } from './soundcharts'

const playlistId = z.string().regex(/^[A-Za-z0-9]{22}$/)
export const PUBLIC_SPOTIFY_SEARCH_TASK = 'public-spotify-playlist-search'

export const PublicSpotifyPlaylistSearchInputSchema = z.object({
  provider: SpotifyListingProviderSchema,
  query: z.string().trim().min(1).max(200),
})
export const PublicSpotifyPlaylistSearchResultSchema = z.object({
  spotifyPlaylistId: playlistId,
  name: z.string().min(1).max(500),
  url: z.url(),
  artworkUrl: z.url().nullable(),
})
export const PublicSpotifyPlaylistSearchSchema = z.object({
  jobId: z.string(),
  provider: SpotifyListingProviderSchema,
  playlists: z.array(PublicSpotifyPlaylistSearchResultSchema).max(20),
})
export const OpenPublicSpotifyPlaylistInputSchema = z.object({
  jobId: z.string().min(1).max(200),
  spotifyPlaylistId: playlistId,
})
export const PublicSpotifyPlaylistAddressSchema = z.object({
  playlistId: z.string().trim().min(1).max(200),
})
/** `refresh` reads the playlist again through its selected source before importing. */
export const PublicSpotifyPlaylistImportInputSchema =
  PublicSpotifyPlaylistAddressSchema.extend({
    refresh: z.boolean().optional(),
  })
