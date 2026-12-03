import { z } from 'zod'
import { MusicBrainzIdSchema } from './musicbrainz-core'

/** The task that creates one window of shadow albums for MusicBrainz series members the library lacks. */
export const MUSICBRAINZ_SERIES_SHADOWS_TASK =
  'musicbrainz-local-series-shadows'

/** The catalog observation each created shadow album carries; its subject is the run. */
export const musicBrainzSeriesShadowsObservation = {
  provider: 'musicbrainz',
  operation: 'musicbrainz-local-series-shadows',
  subjectKind: 'import',
  relationshipRole: 'series-member',
} as const

/** The `source` of the reference and observation a created shadow album carries. */
export const musicBrainzSeriesShadowsSource = 'MusicBrainz local database'

/** One album or edition membership of a release group, by MusicBrainz relationship. */
export const MusicBrainzSeriesShadowMemberSchema = z.object({
  seriesId: MusicBrainzIdSchema,
  relationId: z.number().int(),
  entityType: z.enum(['release', 'release_group']),
  /** The member's own MBID: the release group, or the release of an edition series. */
  entityId: MusicBrainzIdSchema,
})
export type MusicBrainzSeriesShadowMember = z.infer<
  typeof MusicBrainzSeriesShadowMemberSchema
>

/** A release group that is a series member, as the local database holds it. */
export const MusicBrainzSeriesShadowGroupSchema = z.object({
  id: MusicBrainzIdSchema,
  title: z.string(),
  artists: z.array(
    z.object({
      mbid: MusicBrainzIdSchema,
      /** The name as the release group credits it. */
      creditedAs: z.string(),
      joinPhrase: z.string(),
    }),
  ),
  /** The first release date as MusicBrainz holds it: `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
  firstReleaseDate: z.string().nullable(),
  /** The group's earliest release that MusicBrainz records artwork for. */
  coverArtReleaseId: MusicBrainzIdSchema.nullable(),
  members: z.array(MusicBrainzSeriesShadowMemberSchema).min(1),
})
export type MusicBrainzSeriesShadowGroup = z.infer<
  typeof MusicBrainzSeriesShadowGroupSchema
>

/**
 * `create`: no library album stands for the group and a member lacks one.
 * `held`: an album is identified with the release group. `linked`: every
 * member already has an album. `taken`: the shadow's ID belongs to an item
 * that is not identified with the group, which is left as it is.
 */
export const MusicBrainzSeriesShadowDecisionSchema = z.enum([
  'create',
  'held',
  'linked',
  'taken',
])
export type MusicBrainzSeriesShadowDecision = z.infer<
  typeof MusicBrainzSeriesShadowDecisionSchema
>

/** One window of release groups in MBID order. `after` is the last MBID of the previous window. */
export const MusicBrainzSeriesShadowsWindowSchema = z.object({
  runId: z.string().min(1).max(100),
  after: MusicBrainzIdSchema.nullable(),
  limit: z.number().int().min(1).max(5000),
})
export type MusicBrainzSeriesShadowsWindow = z.infer<
  typeof MusicBrainzSeriesShadowsWindowSchema
>

const count = z.number().int().nonnegative()

/** What one window writes, or what a dry run predicts: one row per table for each shadow album. */
export const MusicBrainzSeriesShadowsWritesSchema = z.object({
  /** `media_item` rows, each with its `album` row. */
  albums: count,
  /** `provider_reference` rows: the release group of each album. */
  references: count,
  /** `catalog_observation` rows: the run that created each album. */
  observations: count,
})
export type MusicBrainzSeriesShadowsWrites = z.infer<
  typeof MusicBrainzSeriesShadowsWritesSchema
>
