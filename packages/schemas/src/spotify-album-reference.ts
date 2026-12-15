import { z } from 'zod'

export const SPOTIFY_TRACK_ALBUM_LOOKUP_TASK = 'spotify-track-album-lookup'

export const SpotifyAlbumReferenceInputSchema = z.object({
  trackId: z.string().min(1).max(500),
  spotifyAlbumId: z
    .string()
    .regex(/^[A-Za-z0-9]{22}$/)
    .optional(),
  add: z.boolean().optional(),
  /** Only an explicit read or addition may contact Spotify. */
  read: z.boolean().optional(),
})
export type SpotifyAlbumReferenceInput = z.infer<
  typeof SpotifyAlbumReferenceInputSchema
>

export const SpotifyAlbumReferenceResultSchema = z.object({
  mediaItemId: z.string(),
  metadataJobId: z.string().min(1).optional(),
})

/** A legacy track may have no stored parent yet. */
export const SpotifyAlbumResolutionSchema =
  SpotifyAlbumReferenceResultSchema.extend({
    mediaItemId: SpotifyAlbumReferenceResultSchema.shape.mediaItemId.nullable(),
  })
