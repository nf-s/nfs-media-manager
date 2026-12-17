import { z } from 'zod'
import {
  DirectionSchema,
  PaginatedDataSchema,
  PaginationQuerySchema,
} from './common'
import { TidalSimilarJobSchema } from './tidal'
import { PlaylistExploreBudgetSchema } from './playlist-explore'
import { PlaylistSummarySchema } from './tracks'

export const PLAYLIST_OVERLAP_TASK = 'soundcharts-playlist-explore'
export const PlaylistOverlapJobSchema = z.object({ jobId: z.string().min(1) })

export const PlaylistOverlapQuerySchema = PaginationQuerySchema.extend({
  q: z.string().trim().max(200).optional(),
  sortBy: z.enum(['links', 'name']).default('links'),
  direction: DirectionSchema.default('desc'),
})
export type PlaylistOverlapQuery = z.infer<typeof PlaylistOverlapQuerySchema>

export const PlaylistOverlapReadSchema = z.object({
  confirmation: z.string().min(1).max(100),
  refresh: z.boolean().optional(),
})

const count = z.number().int().nonnegative()

const TrackSchema = z.object({
  id: z.string().nullable(),
  title: z.string(),
  artists: z.array(z.string()),
  position: count,
})

export const PlaylistOverlapSchema = PlaylistSummarySchema.pick({
  id: true,
  name: true,
  artworkUrl: true,
  spotifyUrl: true,
}).extend({
  links: count,
  evidence: z.array(
    z.object({
      track: count,
      position: z.number().int().positive().nullable(),
      observedAt: z.iso.datetime(),
    }),
  ),
})
export type PlaylistOverlap = z.infer<typeof PlaylistOverlapSchema>

export const PlaylistOverlapPageSchema = PaginatedDataSchema(
  PlaylistOverlapSchema,
).extend({
  tracks: z.array(
    TrackSchema.extend({
      state: z.enum([
        'read',
        'missing',
        'partial',
        'stale',
        'unavailable',
        'unmatched',
      ]),
    }),
  ),
  confirmation: PlaylistOverlapReadSchema.shape.confirmation,
  refresh: z
    .object({
      confirmation: PlaylistOverlapReadSchema.shape.confirmation,
      pending: count,
      lookups: count,
      resume: z.boolean().optional(),
    })
    .optional(),
  configured: z.boolean(),
  budget: PlaylistExploreBudgetSchema.nullable().default(null),
  job: TidalSimilarJobSchema.nullable(),
  pending: count,
  lookups: count,
})
export type PlaylistOverlapPage = z.infer<typeof PlaylistOverlapPageSchema>
