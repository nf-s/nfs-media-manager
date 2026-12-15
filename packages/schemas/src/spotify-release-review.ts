import { z } from 'zod'
import { PaginatedDataSchema } from './common'
import { spotifyIdPattern } from './playback'
import { SpotifyAlbumReferenceInputSchema } from './spotify-album-reference'

const count = z.number().int().nonnegative()
const trackId = SpotifyAlbumReferenceInputSchema.shape.trackId

export const SpotifyReleaseParamsSchema = z.object({
  spotifyAlbumId: z.string().regex(spotifyIdPattern),
})
export const SpotifyReleaseConflictSchema = z.discriminatedUnion('action', [
  SpotifyReleaseParamsSchema.extend({
    action: z.literal('review-spotify-release'),
  }),
  z.object({
    action: z.literal('open-chosen-album'),
    targetId: z.string().min(1),
    targetTitle: z.string(),
    changeId: z.string().min(1),
  }),
])
export const SpotifyReleaseQuerySchema = z.strictObject({
  trackId: trackId.optional(),
})
export const SpotifyReleaseChoiceSchema = SpotifyReleaseQuerySchema.extend({
  targetId: z.string().min(1).max(500),
  revision: z.string().min(1).max(128),
})
export type SpotifyReleaseChoice = z.infer<typeof SpotifyReleaseChoiceSchema>

const impact = SpotifyReleaseParamsSchema.extend({
  libraryTracks: count,
  outsideTracks: count,
})
export const SpotifyReleaseSummarySchema = impact.extend({
  title: z.string(),
  artists: z.array(z.string()),
  candidateCount: count,
  hidden: z.boolean(),
})
export type SpotifyReleaseSummary = z.infer<typeof SpotifyReleaseSummarySchema>
export const SpotifyReleasePageSchema = PaginatedDataSchema(
  SpotifyReleaseSummarySchema,
)
export type SpotifyReleasePage = z.infer<typeof SpotifyReleasePageSchema>

export const SpotifyReleaseCandidateSchema = z.object({
  id: z.string(),
  title: z.string(),
  artists: z.array(z.string()),
  releaseDate: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  inLibrary: z.boolean(),
  hidden: z.boolean(),
  editionOfId: z.string().nullable(),
  trackCount: count,
  listsTrack: z.boolean().nullable(),
  spotifyObservation: z.boolean(),
  spotifySnapshot: z.boolean(),
  spotifyReference: z.boolean(),
  spotifyUrl: z.boolean(),
  musicBrainzRule: z.string().nullable(),
  musicBrainzReleaseId: z.string().nullable(),
  copiedUrl: z.boolean(),
  manualSpotifyMatch: z.literal(true).optional(),
  strongerEvidence: z.literal(true).optional(),
  sharedBarcode: z.literal(true).optional(),
  keepSeparateChangeId: z.string().nullable().optional(),
  blocked: z.string().nullable(),
})
export type SpotifyReleaseCandidate = z.infer<
  typeof SpotifyReleaseCandidateSchema
>
export const SpotifyReleaseReviewSchema = impact.extend({
  revision: z.string(),
  previousTargetId: z.string().nullable(),
  tracks: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      inLibrary: z.boolean(),
      rejected: z.boolean().optional(),
    }),
  ),
  candidates: z.array(SpotifyReleaseCandidateSchema),
  blocked: z.string().nullable(),
})
export type SpotifyReleaseReview = z.infer<typeof SpotifyReleaseReviewSchema>
