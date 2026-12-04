import { z } from 'zod'
import {
  CreatorIdSchema,
  JsonValueSchema,
  PaginationQuerySchema,
} from './common'
import {
  LibraryChangeKindSchema,
  TrackMergeCautionSchema,
} from './library-changes'
import { TrackMatchIdSchema } from './tracks'
import { TrackRecordingLookupEvidenceSchema } from './track-recording-lookup'

export const DuplicateReviewConfidenceSchema = z.enum([
  'high',
  'medium',
  'low',
  'excluded',
])
export const DuplicateReviewDecisionSchema = z.enum([
  'applied',
  'held',
  'grouped',
])

export const DuplicateReviewQuerySchema = PaginationQuerySchema.extend({
  q: z.string().trim().max(200).optional(),
  kind: LibraryChangeKindSchema.optional(),
  decision: DuplicateReviewDecisionSchema.optional(),
  confidence: DuplicateReviewConfidenceSchema.optional(),
  size: PaginationQuerySchema.shape.size.default(25),
})
export type DuplicateReviewQuery = z.infer<typeof DuplicateReviewQuerySchema>

export const DuplicateReviewPairSchema = z.object({
  kind: LibraryChangeKindSchema,
  leftId: z.string(),
  rightId: z.string(),
  leftTitle: z.string(),
  rightTitle: z.string(),
  confidence: DuplicateReviewConfidenceSchema,
  decision: DuplicateReviewDecisionSchema,
  evidence: z.array(z.string()),
  details: z.record(z.string(), JsonValueSchema),
  reason: z.string().nullable(),
  targetId: z.string().nullable(),
  targetTitle: z.string().nullable(),
  changeId: z.string().nullable(),
  undone: z.boolean(),
})
export type DuplicateReviewPair = z.infer<typeof DuplicateReviewPairSchema>

export const DuplicateReviewGroupSummarySchema = z.object({
  pairCount: z.number().int().positive(),
  confidence: DuplicateReviewConfidenceSchema.nullable(),
  decision: DuplicateReviewDecisionSchema.nullable(),
})

export const DuplicateReviewPageSchema = z.object({
  review: z
    .object({
      id: z.string(),
      reviewedAt: z.iso.datetime({ offset: true }),
      pairCount: z.number().int().nonnegative(),
      mergeCount: z.number().int().nonnegative(),
    })
    .nullable(),
  items: z.array(DuplicateReviewPairSchema),
  page: z.number().int().positive(),
  size: z.number().int().positive(),
  totalCount: z.number().int().nonnegative(),
  pageCount: z.number().int().nonnegative(),
})
export type DuplicateReviewPage = z.infer<typeof DuplicateReviewPageSchema>

/**
 * Why tracks were found as possible duplicates. `link`: a scrobbled name one
 * track owns already counts towards another. `key`: the same first artist and
 * the same title once credits and remaster notes are left out.
 */
export const TrackDuplicateRuleSchema = z.enum(['link', 'key'])
export type TrackDuplicateRule = z.infer<typeof TrackDuplicateRuleSchema>

export const TrackDuplicateMemberSchema = z.object({
  id: z.string(),
  title: z.string(),
  by: z.string(),
})

/** What Merge does to a group, for the words on its row. */
export const TrackDuplicateMergeSchema = z.object({
  /** The track that is kept. */
  keep: TrackDuplicateMemberSchema,
  /** Other tracks that stay under the kept track as versions. */
  versions: z.number().int().nonnegative(),
  /** Tracks that are removed; their scrobbled names and plays move to the kept track. */
  removed: z.number().int().nonnegative(),
  /** Removed tracks that are Last.fm records: no album position or playlist entry of their own. */
  removedRecords: z.number().int().nonnegative(),
})
export type TrackDuplicateMerge = z.infer<typeof TrackDuplicateMergeSchema>

/** Tracks that look like the same track twice. */
export const TrackDuplicateGroupSchema = z.object({
  id: z.string(),
  rule: TrackDuplicateRuleSchema,
  /** What matched, worded for the group row, strongest first. */
  evidence: z.array(z.string()),
  /** What the merge plan would raise. Any caution opens the review. */
  cautions: z.array(TrackMergeCautionSchema),
  memberCount: z.number().int().min(2),
  /** Scrobbles of the most played member. */
  scrobbles: z.number().int().nonnegative(),
  /** Every member, the track a merge keeps first. */
  memberIds: z.array(z.string()),
  /** Null when a member can no longer be read. */
  merge: TrackDuplicateMergeSchema.nullable(),
  /** A count of reviewed pairs and any shared confidence and decision. */
  reviewSummary: DuplicateReviewGroupSummarySchema.optional(),
  /** Historical decisions for pairs in this group, returned on track details. */
  reviewPairs: z.array(DuplicateReviewPairSchema).optional(),
})
export type TrackDuplicateGroup = z.infer<typeof TrackDuplicateGroupSchema>

/** A group in the rows of the Possible duplicates view of Tracks → Matches. */
export const TrackDuplicateLayoutGroupSchema = TrackDuplicateGroupSchema.extend(
  {
    /** Zero-based row of the group's first member in the order Matches lists. */
    offset: z.number().int().nonnegative(),
    /** Members the current search and filters show. */
    rowCount: z.number().int().positive(),
  },
)
export type TrackDuplicateLayoutGroup = z.infer<
  typeof TrackDuplicateLayoutGroupSchema
>

export const TrackDuplicateLayoutSchema = z.object({
  /** Rows of the view, the same as the Matches count. */
  totalRows: z.number().int().nonnegative(),
  groups: z.array(TrackDuplicateLayoutGroupSchema),
})
export type TrackDuplicateLayout = z.infer<typeof TrackDuplicateLayoutSchema>

export const TrackDuplicateCountQuerySchema = z.object({
  /** Only groups with a track credited to this artist. */
  creatorId: CreatorIdSchema.optional(),
})
export type TrackDuplicateCountQuery = z.infer<
  typeof TrackDuplicateCountQuerySchema
>

export const TrackDuplicateCountSchema = z.object({
  count: z.number().int().nonnegative(),
  /** False until the groups have been worked out once. */
  ready: z.boolean(),
})
export type TrackDuplicateCount = z.infer<typeof TrackDuplicateCountSchema>

/** The groups a track is in, for the notice on its page. */
export const TrackDuplicatesSchema = z.object({
  items: z.array(
    TrackDuplicateGroupSchema.extend({
      /** The other members, in group order. */
      others: z.array(TrackDuplicateMemberSchema),
    }),
  ),
})
export type TrackDuplicates = z.infer<typeof TrackDuplicatesSchema>

export const TrackDuplicateRecordingCheckSchema = z
  .object({
    groupId: z.string().min(1).max(200),
    trackIds: z.tuple([TrackMatchIdSchema, TrackMatchIdSchema]),
  })
  .strict()
  .refine(({ trackIds: [left, right] }) => left !== right, {
    message: 'Select two different tracks',
  })
export type TrackDuplicateRecordingCheck = z.infer<
  typeof TrackDuplicateRecordingCheckSchema
>

const TrackDuplicateRecordingMemberSchema = TrackDuplicateMemberSchema.extend({
  evidence: TrackRecordingLookupEvidenceSchema.nullable(),
})

export const TrackDuplicateRecordingComparisonSchema = z.object({
  relation: z.enum(['same', 'different', 'name-overlap', 'unresolved']),
  tracks: z.array(TrackDuplicateRecordingMemberSchema).length(2),
})
export type TrackDuplicateRecordingComparison = z.infer<
  typeof TrackDuplicateRecordingComparisonSchema
>

export const TrackSeparationRequestSchema = z
  .object({ trackIds: z.array(TrackMatchIdSchema).min(2).max(50) })
  .strict()
  .refine(
    ({ trackIds }) => new Set(trackIds).size === trackIds.length,
    'Each track can be selected once',
  )
export type TrackSeparationRequest = z.infer<
  typeof TrackSeparationRequestSchema
>
