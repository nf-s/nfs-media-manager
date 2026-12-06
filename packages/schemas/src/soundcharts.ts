import { z } from 'zod'
import { TidalSimilarJobSchema } from './tidal'
import { TrackListItemSchema } from './tracks'

export const SOUNDCHARTS_PLACEMENTS_TASK = 'soundcharts-placements'
export const SOUNDCHARTS_SNAPSHOT_TASK = 'soundcharts-playlist-snapshot'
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
export const SoundchartsFetchQuerySchema = z.object({
  refresh: z.enum(['true', 'false']).optional(),
})

const source = z.object({
  playlistId: z.string(),
  name: z.string(),
  platform: SoundchartsPlatformSchema,
  storefront: z.string().nullable(),
  curator: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  sourceUrl: z.url({ protocol: /^https?$/ }).nullable(),
})
const placement = source.extend({
  position: z.number().int().positive().nullable(),
  reportedCount: z.number().int().nonnegative().nullable(),
  observedAt: z.string(),
  jobId: z.string(),
  responseId: z.string(),
})
const linkedTrack = TrackListItemSchema.pick({
  id: true,
  title: true,
  artists: true,
  album: true,
  albumName: true,
  artworkUrl: true,
  spotifyTrackId: true,
  playbackSpotifyTrackId: true,
}).extend({
  inLibrary: z.boolean(),
  durationSec: z.number().int().nonnegative().nullish(),
})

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
  source,
  placement: placement.nullable(),
  snapshot: z
    .object({
      observedAt: z.string(),
      jobId: z.string(),
      responseId: z.string(),
      seedPositions: z.array(z.number().int().positive()),
      total: z.number().int().nonnegative(),
      nextOffset: z.number().int().positive().nullable(),
      entries: z.array(
        z.object({
          position: z.number().int().positive(),
          title: z.string().nullable(),
          artist: z.string().nullable(),
          track: linkedTrack.nullable(),
        }),
      ),
    })
    .nullable(),
})
export type SoundchartsPlacementPage = z.infer<
  typeof SoundchartsPlacementPageSchema
>
export type SoundchartsPlaylist = z.infer<typeof SoundchartsPlaylistSchema>
