import { z } from 'zod'
import {
  DirectionSchema,
  PaginatedDataSchema,
  PaginationQuerySchema,
} from './common'

/**
 * What a manual matching decision was made about. A library item is named by
 * its own ID; a scrobbled name by its Last.fm keys; a suggestion or a group
 * of possible duplicates by the key its list gives it.
 */
export const MatchDecisionSubjectKindSchema = z.enum([
  'album',
  'film',
  'artist',
  'track',
  /** A scrobbled artist and album name. */
  'scrobble-album',
  /** A scrobbled artist and track name. */
  'scrobble-track',
  /** One recommendation in a track's or album's Similar tab. */
  'similar-suggestion',
  'collection-member',
  'series-member',
  'film-person',
  'film-collection',
  'mix-billing',
  'film-import',
])
export type MatchDecisionSubjectKind = z.infer<
  typeof MatchDecisionSubjectKindSchema
>

/** What the owner decided. */
export const MatchDecisionActionSchema = z.enum([
  /** Chose one of the records listed for the subject. */
  'choose-candidate',
  /**
   * Saved an identifier with no listed candidate recorded as its source:
   * typed or pasted, or, with origin `unrecorded`, saved before decisions
   * were recorded, when a choice from a list and a typed identifier were
   * stored alike.
   */
  'enter-identifier',
  /** Marked a match wrong, unlinked it or kept two records separate. */
  'reject-match',
  /** Handed the subject back to automatic matching. */
  'restore-automatic',
  /** Reversed an earlier decision or an automatic match. */
  'undo',
  'no-match',
])
export type MatchDecisionAction = z.infer<typeof MatchDecisionActionSchema>

/** Where the chosen identity came from. */
export const MatchDecisionOriginSchema = z.enum([
  /** The candidates a job kept when it ended without a match. */
  'job-candidates',
  /** Candidates stored outside a job: a review list, a tie, a suggestion. */
  'stored-candidates',
  /** A search the owner ran for this decision. */
  'search',
  /** An identifier the owner typed. */
  'identifier',
  /** One action applied to several subjects. */
  'bulk-review',
  /** An action on the subject's current match, with no list to choose from. */
  'current-match',
  /** The action does not say where the choice came from. */
  'unspecified',
  /** Made before decisions were recorded. */
  'unrecorded',
])
export type MatchDecisionOrigin = z.infer<typeof MatchDecisionOriginSchema>

/**
 * How a lookup ended without a match. `not-found`: the provider listed no
 * record the matcher could accept. `ambiguous`: several records could be the
 * item. `needs-review`: the matcher found a likely record and declined it,
 * because its details did not agree or its rules send it to a person.
 * `no-identifier`: the provider looks records up by an identifier the item
 * does not have.
 */
export const MatchClassificationSchema = z.enum([
  'not-found',
  'ambiguous',
  'needs-review',
  'no-identifier',
])
export type MatchClassification = z.infer<typeof MatchClassificationSchema>

const text = (max: number) => z.string().trim().min(1).max(max)

/**
 * The library's or the provider's description of a record when the decision
 * was made. Catalogue fields only.
 */
export const MatchDecisionIdentitySchema = z
  .object({
    title: text(1000).nullable(),
    credits: z.array(text(500)).max(50),
    year: z.number().int().min(0).max(9999).nullable(),
  })
  .strict()
export type MatchDecisionIdentity = z.infer<typeof MatchDecisionIdentitySchema>

/**
 * One provider record a lookup or the owner had to choose from. A lookup that
 * ends without a match records these in its `match.candidates` diagnostic,
 * and a decision stores the same fields with a `rank`. `reason` is why the
 * matcher did not accept the record and `plausible` whether it counted as a
 * possible match; both stay null where a provider does not report them.
 * Catalogue fields only: no account, file or credential fields.
 */
export const MatchCandidateRecordSchema = z
  .object({
    referenceType: text(100).nullable(),
    externalId: text(2048).nullable(),
    title: text(1000).nullable(),
    credits: z.array(text(500)).max(50),
    year: z.number().int().min(0).max(9999).nullable(),
    /** The provider's kind of record, such as Album or EP. */
    type: text(100).nullable(),
    url: z.string().url().max(2048).nullable(),
    reason: text(200).nullable(),
    plausible: z.boolean().nullable(),
  })
  .strict()
export type MatchCandidateRecord = z.infer<typeof MatchCandidateRecordSchema>

/** The stage name of the diagnostic that holds a lookup's candidates. */
export const MATCH_CANDIDATES_STAGE = 'match.candidates'
/** The most candidates one lookup records. */
export const MATCH_CANDIDATES_LIMIT = 20

/**
 * The evidence of a `match.candidates` diagnostic: the lookup's overall
 * reason code, how many records the provider reported for the search when it
 * says (it can be more than the list holds), and the candidates, plausible
 * ones first.
 */
export const MatchCandidatesEvidenceSchema = z
  .object({
    reason: text(200).nullable(),
    total: z.number().int().nonnegative().nullable(),
    candidates: z.array(MatchCandidateRecordSchema).max(MATCH_CANDIDATES_LIMIT),
  })
  .strict()
export type MatchCandidatesEvidence = z.infer<
  typeof MatchCandidatesEvidenceSchema
>

/** A candidate as stored with a decision. */
export const MatchDecisionCandidateSchema = MatchCandidateRecordSchema.extend({
  /** The position in the list the matcher or the owner saw, from 1. */
  rank: z.number().int().positive().max(1000),
}).strict()
export type MatchDecisionCandidate = z.infer<
  typeof MatchDecisionCandidateSchema
>

export const MATCH_DECISION_CANDIDATE_LIMIT = 50
export const MatchDecisionCandidatesSchema = z
  .array(MatchDecisionCandidateSchema)
  .max(MATCH_DECISION_CANDIDATE_LIMIT)

/**
 * References to the rows the existing writer made for the same decision and
 * other short facts about it, by name. Values are identifiers, labels and
 * counts.
 */
export const MatchDecisionDetailsSchema = z.record(
  z.string().min(1).max(60),
  z.union([
    z.string().max(2048),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.string().max(2048)).max(100),
  ]),
)
export type MatchDecisionDetails = z.infer<typeof MatchDecisionDetailsSchema>

/**
 * What a request that stores a chosen identifier says about the choice, so
 * choosing a listed candidate and typing an identifier are recorded apart.
 * `jobId` names the job whose kept candidates were listed; the server copies
 * them from that job. `candidate` is the chosen record as it was listed.
 */
export const MatchChoiceSchema = z
  .object({
    origin: z.enum([
      'job-candidates',
      'stored-candidates',
      'search',
      'identifier',
      'bulk-review',
    ]),
    /** The original failed lookup for a single or bulk candidate choice. */
    jobId: z.string().trim().min(1).max(100).optional(),
    /** The text of the search that listed the candidate. */
    query: z.string().trim().min(1).max(200).optional(),
    candidate: z
      .object({
        title: z.string().trim().max(1000).nullable(),
        credits: z.array(z.string().trim().max(500)).max(50),
        releaseDate: z.string().trim().max(40).nullable(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    ({ origin, jobId }) =>
      !jobId || origin === 'job-candidates' || origin === 'bulk-review',
    {
      path: ['jobId'],
      message: 'A job is named only for candidates that job kept.',
    },
  )
export type MatchChoice = z.infer<typeof MatchChoiceSchema>

export const MatchDecisionSchema = z.object({
  id: z.string(),
  subject: z.object({
    kind: z.string(),
    id: z.string(),
    identity: MatchDecisionIdentitySchema,
  }),
  provider: z.string(),
  step: z.string(),
  action: z.string(),
  /** The identity chosen or rejected; null when the action names none. */
  chosen: z
    .object({
      referenceType: z.string().nullable(),
      externalId: z.string().nullable(),
      identity: MatchDecisionIdentitySchema.nullable(),
    })
    .nullable(),
  origin: z.string(),
  matcher: z.object({
    jobId: z.string().nullable(),
    jobItemId: z.string().nullable(),
    classification: z.string().nullable(),
    reasonCode: z.string().nullable(),
    candidates: MatchDecisionCandidatesSchema.nullable(),
  }),
  details: MatchDecisionDetailsSchema.nullable(),
  note: z.string().nullable(),
  decidedByUserId: z.string().nullable(),
  decidedAt: z.string().datetime(),
  /** The later decision that replaced or undid this one. */
  supersededById: z.string().nullable(),
})
export type MatchDecision = z.infer<typeof MatchDecisionSchema>

const filter = z.string().trim().min(1).max(200).optional()

export const MatchDecisionListQuerySchema = PaginationQuerySchema.extend({
  library: z.enum(['track', 'album', 'artist', 'film']).optional(),
  q: filter,
  sortBy: z
    .enum([
      'item',
      'provider',
      'step',
      'reason',
      'action',
      'candidates',
      'when',
    ])
    .optional(),
  direction: DirectionSchema.optional(),
  provider: filter,
  step: filter,
  /** The matcher's reason code, such as `title-mismatch`. */
  reason: filter,
  action: MatchDecisionActionSchema.optional(),
  origin: MatchDecisionOriginSchema.optional(),
  subjectKind: MatchDecisionSubjectKindSchema.optional(),
  subjectId: z.string().trim().min(1).max(2048).optional(),
  /** Decisions made at or after this date or time. */
  from: z.string().date().or(z.string().datetime()).optional(),
  /** Decisions made before this time, or through the end of this date. */
  to: z.string().date().or(z.string().datetime()).optional(),
})
  .strict()
  .refine(({ subjectId, subjectKind }) => !subjectId || Boolean(subjectKind), {
    path: ['subjectKind'],
    message: 'Name the kind of subject with its ID.',
  })
export type MatchDecisionListQuery = z.infer<
  typeof MatchDecisionListQuerySchema
>

export const MatchDecisionPageSchema = PaginatedDataSchema(MatchDecisionSchema)
export type MatchDecisionPage = z.infer<typeof MatchDecisionPageSchema>

export const MatchReportQuerySchema = PaginationQuerySchema.extend({
  provider: filter,
  step: filter,
  reason: filter,
}).strict()
export type MatchReportQuery = z.infer<typeof MatchReportQuerySchema>

export const MatchReportGroupSchema = z.object({
  provider: z.string(),
  step: z.string(),
  reason: z.string().nullable(),
  count: z.number().int().positive(),
  decisions: z.array(
    z.object({
      kind: z.string(),
      library: MatchDecisionIdentitySchema,
      action: z.string(),
      chosen: MatchDecisionSchema.shape.chosen,
      superseded: z.boolean(),
    }),
  ),
})
export type MatchReportGroup = z.infer<typeof MatchReportGroupSchema>
export const MatchReportPageSchema = PaginatedDataSchema(MatchReportGroupSchema)
