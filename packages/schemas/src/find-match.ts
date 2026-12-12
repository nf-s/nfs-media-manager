import { z } from 'zod'
import {
  DirectionSchema,
  PaginatedDataSchema,
  PaginationQuerySchema,
} from './common'
import {
  MatchClassificationSchema,
  MatchDecisionCandidatesSchema,
  MatchDecisionIdentitySchema,
} from './match-decisions'
import { ProviderSiteUrlSchema } from './provider'
import { LastFmUrlSchema } from './provider-identification'

/** The library items Find match serves. */
export const MatchKindSchema = z.enum(['album', 'film', 'artist', 'track'])
export type MatchKind = z.infer<typeof MatchKindSchema>

export const MatchSearchInputSchema = z
  .object({
    kind: MatchKindSchema,
    id: z.string().min(1).max(500),
    provider: z.string().min(1).max(100),
    /** Replaces the item's own title and creator as the search text. */
    q: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    ({ kind, provider }) =>
      kind !== 'track' ||
      ['musicbrainz', 'musicbrainz-core'].includes(provider),
    {
      path: ['provider'],
      message: 'This provider does not offer track matching.',
    },
  )
export type MatchSearchInput = z.input<typeof MatchSearchInputSchema>

/** One provider record the item could be matched to. */
export const MatchCandidateSchema = z.object({
  catalogMediaItemId: z.string().optional(),
  /** The reference type stored when this candidate is chosen. */
  referenceType: z.string().min(1),
  externalId: z.string().min(1),
  title: z.string().min(1),
  /** The artist, director or other creator. */
  subtitle: z.string().nullable(),
  /** A year or an ISO date. */
  releaseDate: z.string().nullable(),
  artworkUrl: ProviderSiteUrlSchema.nullable(),
  /** The candidate on the provider's site. */
  url: ProviderSiteUrlSchema.nullable(),
  /** The identifier stored for the item now. */
  current: z.boolean(),
})
export type MatchCandidate = z.infer<typeof MatchCandidateSchema>

export const MatchSearchResultSchema = z.object({
  provider: z.string(),
  /** The text searched: the owner's, or the item's title and creator. */
  query: z.string(),
  items: z.array(MatchCandidateSchema).max(20),
})
export type MatchSearchResult = z.infer<typeof MatchSearchResultSchema>

export const UnresolvedMatchQuerySchema = z.object({
  kind: MatchKindSchema,
  id: z.string().min(1).max(500),
  jobId: z.string().min(1).max(100).optional(),
})
export type UnresolvedMatchQuery = z.infer<typeof UnresolvedMatchQuerySchema>

/**
 * A candidate a failed lookup kept, read from the job's stored diagnostics.
 * `type` is the provider's kind of record, `reason` the matcher's code for
 * not accepting it and `plausible` whether it counted as a possible match;
 * each is null where the lookup did not record it.
 */
export const StoredMatchCandidateSchema = MatchCandidateSchema.extend({
  type: z.string().nullable(),
  reason: z.string().nullable(),
  plausible: z.boolean().nullable(),
})
export type StoredMatchCandidate = z.infer<typeof StoredMatchCandidateSchema>

/**
 * A provider whose latest lookup for the item failed to match. `outcome` is
 * how it ended: it found nothing (`not-found`), found several records
 * (`ambiguous`), declined a likely record (`needs-review`) or had no
 * identifier to look up (`no-identifier`). `reason` is the lookup's own
 * reason code, when it recorded one. `candidates` holds the records the
 * lookup kept, listed without a new request. `suggested` is a provider whose
 * match another provider's confirmed record lacks or contradicts (SONO-22);
 * `jobId` is then that record's job.
 */
export const UnresolvedMatchSchema = z.object({
  provider: z.string(),
  jobId: z.string(),
  outcome: z.enum([...MatchClassificationSchema.options, 'suggested']),
  reason: z.string().nullable(),
  candidates: z.array(StoredMatchCandidateSchema).max(20),
})
export type UnresolvedMatch = z.infer<typeof UnresolvedMatchSchema>

export const UnresolvedMatchListSchema = z.object({
  /** The item's own search text, as a search without `q` uses it. */
  query: z.string().nullable(),
  items: z.array(UnresolvedMatchSchema).max(100),
})
export type UnresolvedMatchList = z.infer<typeof UnresolvedMatchListSchema>

const reviewKind = z.enum(['album', 'film', 'artist'])
const reviewTarget = z.enum(['album', 'artist', 'film', 'person', 'collection'])
const providerId = z.string().trim().min(1).max(100)
export const NeedsMatchQuerySchema = PaginationQuerySchema.extend({
  kind: MatchKindSchema,
  q: z.string().trim().min(1).max(200).optional(),
  sortBy: z
    .enum(['item', 'provider', 'reason', 'candidates', 'when'])
    .optional(),
  direction: DirectionSchema.optional(),
  provider: providerId.optional(),
  reason: z.string().trim().min(1).max(200).optional(),
}).strict()
export type NeedsMatchQuery = z.infer<typeof NeedsMatchQuerySchema>

export const NeedsMatchPageSchema = PaginatedDataSchema(
  z.object({
    id: z.string(),
    identity: MatchDecisionIdentitySchema,
    jobId: z.string().nullable(),
    review: z
      .object({
        revision: z.string(),
        sourceId: z.string(),
        sourceName: z.string().nullable(),
        scrobble: z
          .object({ artistKey: z.string(), trackKey: z.string() })
          .optional(),
        target: reviewTarget.nullable(),
        candidates: MatchDecisionCandidatesSchema,
      })
      .optional(),
    provider: z.string(),
    step: z.string(),
    outcome: MatchClassificationSchema,
    reason: z.string().nullable(),
    candidateCount: z.number().int().nonnegative(),
    /** Only an unambiguous match to independent recording credits is eligible for bulk review. */
    recordingMatch: z
      .object({
        externalId: z.string(),
        title: z.string(),
        tracks: z
          .array(z.object({ id: z.string(), title: z.string() }))
          .min(1)
          .max(20),
      })
      .optional(),
    attemptedAt: z.string().datetime().nullable(),
  }),
)
export type NeedsMatchPage = z.infer<typeof NeedsMatchPageSchema>

export const ReviewChoiceSchema = z
  .object({
    id: z.string().min(1).max(500),
    revision: z.string().min(1).max(500),
    targetId: z.string().min(1).max(500),
  })
  .strict()
export type ReviewChoice = z.infer<typeof ReviewChoiceSchema>
export const ReviewTargetsQuerySchema = PaginationQuerySchema.extend({
  target: reviewTarget,
  q: z.string().trim().min(1).max(200),
}).strict()
export const ReviewTargetsPageSchema = PaginatedDataSchema(
  z.object({ id: z.string(), identity: MatchDecisionIdentitySchema }),
)

export const MatchAvailabilitySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('no-match'),
      kind: reviewKind,
      id: z.string().min(1).max(500),
      provider: providerId,
      jobId: z.string().min(1).max(100),
    })
    .strict(),
  z
    .object({
      action: z.literal('restore-automatic'),
      decisionId: z.string().min(1).max(100),
    })
    .strict(),
])
export type MatchAvailability = z.infer<typeof MatchAvailabilitySchema>
export const MatchAvailabilityResultSchema = z.object({
  decisionId: z.string(),
})

const albumCandidate = z.object({ albumId: z.string().trim().min(1).max(500) })
export const AlbumCandidatePreviewInputSchema = z.union([
  albumCandidate
    .extend({
      provider: z.literal('discogs'),
      referenceType: z.enum(['master', 'release']),
      externalId: z
        .string()
        .max(16)
        .regex(/^[1-9]\d*$/)
        .refine((id) => Number.isSafeInteger(Number(id))),
    })
    .strict(),
  albumCandidate
    .extend({
      provider: z.literal('lastfm'),
      referenceType: z.literal('url'),
      externalId: z.string().max(1000).pipe(LastFmUrlSchema),
    })
    .strict(),
  albumCandidate
    .extend({
      provider: z.literal('lastfm'),
      referenceType: z.literal('mbid'),
      externalId: z.string().uuid(),
    })
    .strict(),
])
export type AlbumCandidatePreviewInput = z.infer<
  typeof AlbumCandidatePreviewInputSchema
>

export const AlbumCandidatePreviewSchema = z.object({
  title: z.string().min(1),
  artists: z.array(z.string().min(1)),
  url: ProviderSiteUrlSchema,
  date: z.string().nullable(),
  masterId: z.string().nullable(),
  mainReleaseId: z.string().nullable(),
  trackCount: z.number().int().nonnegative(),
  tracks: z
    .array(
      z.object({
        catalogMediaItemId: z.string().optional(),
        title: z.string().min(1),
        position: z.number().int().positive(),
        durationSec: z.number().int().nonnegative().nullable(),
      }),
    )
    .max(500),
})
