import { z } from 'zod'
import {
  SimilarMatchReviewSchema,
  TidalSimilarJobSchema,
  TidalSimilarTrackSchema,
} from './tidal'
import {
  PlaylistDetailQuerySchema,
  PlaylistSyncScheduleSchema,
  TrackListItemSchema,
} from './tracks'

export const SOUNDCHARTS_PLACEMENTS_TASK = 'soundcharts-placements'
export const SOUNDCHARTS_SNAPSHOT_TASK = 'soundcharts-playlist-snapshot'
export const SPOTIFY_LISTING_TASK = 'public-spotify-playlist'
export const DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER = 'groundsocial'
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
export const PublicPlaylistLimitSchema = z
  .number()
  .int()
  .min(100)
  .max(10_000)
  .multipleOf(100)
export const PublicPlaylistSyncSettingsSchema = z.object({
  limit: PublicPlaylistLimitSchema.nullable(),
  mode: z.enum(['new', 'full']),
  schedule: PlaylistSyncScheduleSchema,
})
export type PublicPlaylistSyncSettings = z.infer<
  typeof PublicPlaylistSyncSettingsSchema
>
export const PublicPlaylistReadSchema = z.object({
  action: z.enum(['load', 'more', 'sync', 'full']),
  limit: PublicPlaylistLimitSchema.nullable(),
  version: SoundchartsIdSchema.optional(),
})
export type PublicPlaylistRead = z.infer<typeof PublicPlaylistReadSchema>
const SoundchartsPlacementSortBySchema = z.enum([
  'subscriberCount',
  'position',
  'entryDate',
  'positionDate',
])
const SoundchartsPlacementSortOrderSchema = z.enum(['asc', 'desc'])
export type SoundchartsPlacementSort = {
  sortBy: z.infer<typeof SoundchartsPlacementSortBySchema>
  sortOrder: z.infer<typeof SoundchartsPlacementSortOrderSchema>
}
export const defaultSoundchartsPlacementSort = {
  sortBy: 'subscriberCount',
  sortOrder: 'desc',
} satisfies SoundchartsPlacementSort
const SoundchartsPlacementSortSchema = z.object({
  sortBy: SoundchartsPlacementSortBySchema.default(
    defaultSoundchartsPlacementSort.sortBy,
  ),
  sortOrder: SoundchartsPlacementSortOrderSchema.default(
    defaultSoundchartsPlacementSort.sortOrder,
  ),
})
export function soundchartsPlacementSortKey(sort: SoundchartsPlacementSort) {
  return `${sort.sortBy}:${sort.sortOrder}`
}
export const SoundchartsPlacementsQuerySchema =
  SoundchartsPlacementSortSchema.extend({
    platform: SoundchartsPlatformSchema,
    offset: z.coerce.number().int().nonnegative().max(100_000).default(0),
  })
export type SoundchartsPlacementsQuery = z.infer<
  typeof SoundchartsPlacementsQuerySchema
>
export const SoundchartsSnapshotQuerySchema = z.object({
  seedTrackId: SoundchartsIdSchema.optional(),
  offset: z.coerce.number().int().nonnegative().max(10_000).default(0),
  version: SoundchartsIdSchema.optional(),
})
export const SoundchartsSnapshotEntriesQuerySchema =
  SoundchartsSnapshotQuerySchema.pick({
    offset: true,
  }).extend({
    version: SoundchartsIdSchema,
    ...PlaylistDetailQuerySchema.pick({
      q: true,
      sortBy: true,
      direction: true,
    }).shape,
  })
export type SoundchartsSnapshotEntriesQuery = z.infer<
  typeof SoundchartsSnapshotEntriesQuerySchema
>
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
  discoveryProvider: z
    .enum(['spotify', 'soundcharts', 'social-fetch', 'groundsocial'])
    .optional(),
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
    positionAt: z.iso.datetime().nullable().optional(),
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
  responseJobId: z.string().optional(),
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
  /** Present when the entry reached its library track by title and artist alone. */
  libraryMatch: z
    .object({ basis: z.literal('track-name'), value: z.string().min(1) })
    .optional(),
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
  legacyOrder: z.literal(true).optional(),
})
export const SoundchartsPlaylistSchema = readState.extend({
  syncSettings: PublicPlaylistSyncSettingsSchema.optional(),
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
      limited: z.boolean().optional(),
      canResume: z.boolean().optional(),
      pauseReason: z.string().optional(),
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

type SoundchartsPlacement = z.infer<typeof placement>

function placementSortValue(
  item: SoundchartsPlacement,
  field: SoundchartsPlacementSort['sortBy'],
) {
  if (field === 'subscriberCount') return item.subscriberCount ?? null
  if (field === 'position') return item.position
  const date = field === 'entryDate' ? item.enteredAt : item.positionAt
  return date ? Date.parse(date) : null
}

/** Rank the available placements and keep one row per canonical playlist. */
export function rankSoundchartsPlacements(
  items: SoundchartsPlacement[],
  sort: SoundchartsPlacementSort,
) {
  const ordered = items
    .map((item) => ({
      item,
      value: placementSortValue(item, sort.sortBy),
    }))
    .sort((a, b) => {
      if (a.value === null || b.value === null) {
        if (a.value !== b.value) return a.value === null ? 1 : -1
      } else if (a.value !== b.value) {
        return sort.sortOrder === 'asc' ? a.value - b.value : b.value - a.value
      }
      return a.item.playlistId.localeCompare(b.item.playlistId)
    })
  const unique = new Map<string, SoundchartsPlacement>()
  for (const { item } of ordered) {
    if (!unique.has(item.playlistId)) unique.set(item.playlistId, item)
  }
  return [...unique.values()]
}

export type SoundchartsPlaylist = z.infer<typeof SoundchartsPlaylistSchema>
export const SoundchartsSnapshotEntriesSchema =
  SoundchartsPlaylistSchema.shape.snapshot
    .unwrap()
    .pick({ provider: true, jobId: true, nextOffset: true, entries: true })
    .extend({
      provider: PlaylistProviderSchema,
      totalCount: z.number().int().nonnegative().optional(),
      maxScrobbles: z.number().int().nonnegative().optional(),
    })
