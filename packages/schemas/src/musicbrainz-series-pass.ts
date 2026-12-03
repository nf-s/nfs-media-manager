import { z } from 'zod'
import { MusicBrainzIdSchema } from './musicbrainz-core'

/** The task that writes one window of MusicBrainz series from the local MusicBrainz database. */
export const MUSICBRAINZ_SERIES_PASS_TASK = 'musicbrainz-local-series-pass'

/** Member entity types, in the spelling the series and member tables store. */
export const MusicBrainzSeriesMemberTypeSchema = z.enum([
  'artist',
  'event',
  'recording',
  'release',
  'release_group',
  'series',
  'work',
])
export type MusicBrainzSeriesMemberType = z.infer<
  typeof MusicBrainzSeriesMemberTypeSchema
>

/** Series types whose members are albums or editions and have an album collection. */
export const musicBrainzAlbumSeriesMemberTypes: readonly MusicBrainzSeriesMemberType[] =
  ['release', 'release_group']

/** A series as the local database holds it. */
export const MusicBrainzSeriesPassSeriesSchema = z.object({
  id: MusicBrainzIdSchema,
  name: z.string(),
  type: z.string(),
  typeId: MusicBrainzIdSchema,
  entityType: MusicBrainzSeriesMemberTypeSchema,
  ordering: z.string(),
  disambiguation: z.string(),
  aliases: z.array(z.string()),
})
export type MusicBrainzSeriesPassSeries = z.infer<
  typeof MusicBrainzSeriesPassSeriesSchema
>

/** A relationship between two series, with the MusicBrainz relationship ID. */
export const MusicBrainzSeriesPassRelationshipSchema = z.object({
  id: z.number().int(),
  source: MusicBrainzIdSchema,
  target: MusicBrainzIdSchema,
  type: z.string(),
  typeId: MusicBrainzIdSchema,
  forward: z.string(),
  reverse: z.string(),
  ended: z.boolean(),
  linkOrder: z.number().int(),
  number: z.string().nullable(),
})
export type MusicBrainzSeriesPassRelationship = z.infer<
  typeof MusicBrainzSeriesPassRelationshipSchema
>

/** One membership: a MusicBrainz relationship that places an entity in a series. */
export const MusicBrainzSeriesPassMemberSchema = z.object({
  seriesId: MusicBrainzIdSchema,
  /** The MusicBrainz relationship ID, which survives exports. */
  relationId: z.number().int(),
  /** Position in the series, from 1, in MusicBrainz display order. */
  ordinal: z.number().int().positive(),
  entityType: MusicBrainzSeriesMemberTypeSchema,
  entityId: MusicBrainzIdSchema,
  title: z.string(),
  artistCredit: z.string().nullable(),
  /** The number as the source wrote it, such as `12`, `12a` or `Vol. 3`. */
  number: z.string().nullable(),
  linkOrder: z.number().int(),
  ended: z.boolean(),
  /** The release group of a release-group or release member; null for other types. */
  releaseGroupId: MusicBrainzIdSchema.nullable(),
})
export type MusicBrainzSeriesPassMember = z.infer<
  typeof MusicBrainzSeriesPassMemberSchema
>

/** What decided a link: the MBID kind that identifies the linked item. */
export const MusicBrainzSeriesLinkBasisSchema = z.enum([
  'release',
  'release-group',
  'recording',
  'artist',
  'series',
])
export type MusicBrainzSeriesLinkBasis = z.infer<
  typeof MusicBrainzSeriesLinkBasisSchema
>

export const MusicBrainzSeriesLinkTargetSchema = z.enum([
  'album',
  'track',
  'artist',
  'series',
])
export type MusicBrainzSeriesLinkTarget = z.infer<
  typeof MusicBrainzSeriesLinkTargetSchema
>

/** A library item the app identifies with a member's MBID. */
export const MusicBrainzSeriesPassCandidateSchema = z.object({
  id: z.string().min(1),
  /** The MBID kind that identifies the item with the member. */
  basis: MusicBrainzSeriesLinkBasisSchema.exclude(['series']),
  /** False for a shadow. Artists are always true. */
  inLibrary: z.boolean(),
  /** False when the item was identified by artist and title only. */
  byId: z.boolean(),
})
export type MusicBrainzSeriesPassCandidate = z.infer<
  typeof MusicBrainzSeriesPassCandidateSchema
>

/** The step of the link order that left one item. `only` means one item qualified. */
export const MusicBrainzSeriesLinkStepSchema = z.enum([
  'only',
  'owned',
  'collection',
  'id',
  'lowest-id',
])
export type MusicBrainzSeriesLinkStep = z.infer<
  typeof MusicBrainzSeriesLinkStepSchema
>

export const MusicBrainzSeriesPassLinkSchema = z.object({
  /**
   * `kept`: the row already holds a link, which is never replaced. `set`: the
   * pass links the row. `none`: nothing in the library qualifies, or the
   * member type has no library item.
   */
  state: z.enum(['kept', 'set', 'none']),
  target: MusicBrainzSeriesLinkTargetSchema.nullable(),
  id: z.string().nullable(),
  basis: MusicBrainzSeriesLinkBasisSchema.nullable(),
  decidedBy: MusicBrainzSeriesLinkStepSchema.nullable(),
  /** The link the row holds is not among the items its MBID identifies. */
  conflict: z.boolean(),
  /** Items that qualified, after vetoes. */
  candidates: z.number().int().nonnegative(),
  /** Items left out because an Undo vetoed them for this relationship. */
  vetoed: z.number().int().nonnegative(),
})
export type MusicBrainzSeriesPassLink = z.infer<
  typeof MusicBrainzSeriesPassLinkSchema
>

/** One window of series in MBID order. `after` is the last series MBID of the previous window. */
export const MusicBrainzSeriesPassWindowSchema = z.object({
  runId: z.string().min(1).max(100),
  after: MusicBrainzIdSchema.nullable(),
  limit: z.number().int().min(1).max(5000),
})
export type MusicBrainzSeriesPassWindow = z.infer<
  typeof MusicBrainzSeriesPassWindowSchema
>

const count = z.number().int().nonnegative()

/**
 * What one window of the pass writes, or what a dry run predicts. `links`
 * counts links set, keyed `<target>/<basis>`.
 */
export const MusicBrainzSeriesPassWritesSchema = z.object({
  seriesInserted: count,
  seriesUpdated: count,
  seriesRemoved: count,
  relationshipsInserted: count,
  relationshipsUpdated: count,
  relationshipsRemoved: count,
  membersInserted: count,
  membersUpdated: count,
  membersRemoved: count,
  historyRows: count,
  /** Links of other series' members to a series that has gone, cleared before it goes. */
  memberLinksCleared: count,
  links: z.record(z.string(), count),
  collectionsCreated: count,
  collectionItemsAdded: count,
  collectionItemsRemoved: count,
})
export type MusicBrainzSeriesPassWrites = z.infer<
  typeof MusicBrainzSeriesPassWritesSchema
>
