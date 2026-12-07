import { z } from 'zod'
import {
  SimilarMatchReviewSchema,
  TidalSimilarJobSchema,
  TidalSimilarTrackSchema,
} from './tidal'
import { TrackListItemSchema } from './tracks'

export const SOUNDCHARTS_PLACEMENTS_TASK = 'soundcharts-placements'
export const SOUNDCHARTS_SNAPSHOT_TASK = 'soundcharts-playlist-snapshot'
export const SPOTIFY_LISTING_TASK = 'public-spotify-playlist'
export const SpotifyListingProviderSchema = z.enum([
  'social-fetch',
  'groundsocial',
])
export const PlaylistProviderSchema = SpotifyListingProviderSchema.or(
  z.literal('soundcharts'),
)
export type PlaylistProvider = z.infer<typeof PlaylistProviderSchema>
export const SOUNDCHARTS_CACHE_MS = 24 * 60 * 60 * 1000
export const SoundchartsPlatformSchema = z.enum(['spotify', 'apple-music'])
export type SoundchartsPlatform = z.infer<typeof SoundchartsPlatformSchema>
export const soundchartsPlatformLabels: Record<SoundchartsPlatform, string> = {
  spotify: 'Spotify',
  'apple-music': 'Apple Music',
}

export const SoundchartsIdSchema = z.string().trim().min(1).max(200)
export const SoundchartsPlacementsQuerySchema = z.object({
  platform: SoundchartsPlatformSchema,
  offset: z.coerce.number().int().nonnegative().max(100_000).default(0),
})
export const SoundchartsSnapshotQuerySchema = z.object({
  seedTrackId: SoundchartsIdSchema.optional(),
  offset: z.coerce.number().int().nonnegative().max(10_000).default(0),
  version: SoundchartsIdSchema.optional(),
})
export const SoundchartsSnapshotEntriesQuerySchema =
  SoundchartsSnapshotQuerySchema.pick({
    offset: true,
  }).extend({ version: SoundchartsIdSchema })
export const SoundchartsFetchQuerySchema = z.object({
  refresh: z.enum(['true', 'false']).optional(),
})

export const SoundchartsPlaylistMetadataSchema = z.object({
  curator: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  genres: z.array(z.string()).nullable().optional(),
  subscriberCount: z.number().int().nonnegative().nullable().optional(),
  trackCount: z.number().int().nonnegative().nullable().optional(),
  playlistType: z.string().nullable().optional(),
  countryCode: z.string().nullable().optional(),
  lastCrawledAt: z.iso.datetime().nullable().optional(),
})
export const SoundchartsPlacementMetadataSchema = z.object({
  peakPosition: z.number().int().positive().nullable().optional(),
  peakPositionAt: z.iso.datetime().nullable().optional(),
  enteredAt: z.iso.datetime().nullable().optional(),
  exitedAt: z.iso.datetime().nullable().optional(),
})
export type SoundchartsPlaylistMetadata = z.infer<
  typeof SoundchartsPlaylistMetadataSchema
>
export type SoundchartsPlacementMetadata = z.infer<
  typeof SoundchartsPlacementMetadataSchema
>

const source = SoundchartsPlaylistMetadataSchema.extend({
  playlistId: z.string(),
  name: z.string(),
  platform: SoundchartsPlatformSchema,
  storefront: z.string().nullable(),
  curator: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  sourceUrl: z.url({ protocol: /^https?$/ }).nullable(),
  metadataReceipt: z
    .object({
      observedAt: z.string(),
      jobId: z.string(),
      responseId: z.string(),
    })
    .optional(),
})
const placement = source
  .extend(SoundchartsPlacementMetadataSchema.shape)
  .extend({
    position: z.number().int().positive().nullable(),
    reportedCount: z.number().int().nonnegative().nullable(),
    observedAt: z.string(),
    jobId: z.string(),
    responseId: z.string(),
  })
const linkedTrack = TidalSimilarTrackSchema.extend({
  ...TrackListItemSchema.pick({
    artists: true,
    playbackSpotifyTrackId: true,
  }).shape,
  spotifyAlbumId: TidalSimilarTrackSchema.shape.spotifyAlbumId.default(null),
})

export const SoundchartsPlaylistEntrySchema = z.object({
  artists: z.array(z.string()).optional(),
  album: z.string().nullish(),
  dateAdded: z.string().nullish(),
  spotifyId: z.string().nullable().optional(),
  spotifyAlbumId: z.string().nullable().optional(),
  unavailableReason: z.string().nullable().optional(),
  responseId: z.string().optional(),
  key: z.string(),
  position: z.number().int().positive(),
  recordingId: z.string().nullable(),
  title: z.string().nullable(),
  artist: z.string().nullable(),
  artworkUrl: z.string().url().nullable(),
  durationSec: z.number().int().nonnegative().nullable(),
  track: linkedTrack.nullable(),
  matchReview: SimilarMatchReviewSchema.optional(),
})
export type SoundchartsPlaylistEntry = z.infer<
  typeof SoundchartsPlaylistEntrySchema
>

const readState = z.object({
  configured: z.boolean(),
  job: TidalSimilarJobSchema.nullable(),
  stale: z.boolean(),
})
export const SoundchartsPlacementPageSchema = readState.extend({
  observedAt: z.string().nullable(),
  items: z.array(placement),
  nextOffset: z.number().int().nonnegative().nullable(),
})
export const SoundchartsPlaylistSchema = readState.extend({
  selectedProvider: PlaylistProviderSchema.optional(),
  joinRequired: z.boolean().optional(),
  providers: z
    .array(
      z.object({
        provider: PlaylistProviderSchema,
        unavailableReason: z.string().nullable(),
      }),
    )
    .optional(),
  source,
  placement: placement.nullable(),
  snapshot: z
    .object({
      provider: PlaylistProviderSchema.optional(),
      complete: z.boolean().optional(),
      loaded: z.number().int().nonnegative().optional(),
      observedAt: z.string(),
      jobId: z.string(),
      responseId: z.string(),
      seedPositions: z.array(z.number().int().positive()),
      total: z.number().int().nonnegative(),
      nextOffset: z.number().int().positive().nullable(),
      entries: z.array(SoundchartsPlaylistEntrySchema),
    })
    .nullable(),
})
export type SoundchartsPlacementPage = z.infer<
  typeof SoundchartsPlacementPageSchema
>
export type SoundchartsPlaylist = z.infer<typeof SoundchartsPlaylistSchema>
export const SoundchartsSnapshotEntriesSchema =
  SoundchartsPlaylistSchema.shape.snapshot
    .unwrap()
    .pick({ provider: true, jobId: true, nextOffset: true, entries: true })
    .extend({ provider: PlaylistProviderSchema })
