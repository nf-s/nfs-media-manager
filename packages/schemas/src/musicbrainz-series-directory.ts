import { z } from 'zod'
import { DirectionSchema } from './common'
import { MusicBrainzCoreAlbumPinSchema } from './musicbrainz-core'
import { MusicBrainzCoreSeriesCreditsSchema } from './album-artist-credits'

export const SeriesRowSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  type: z.string(),
  typeId: z.uuid(),
  entityType: z.string(),
  ordering: z.string(),
  disambiguation: z.string(),
  aliases: z.array(z.string()),
})
export const SeriesRelationshipSchema = z.object({
  id: z.number().int(),
  source: z.uuid(),
  target: z.uuid(),
  type: z.string(),
  typeId: z.uuid(),
  forward: z.string(),
  reverse: z.string(),
  ended: z.boolean(),
  linkOrder: z.number().int(),
  number: z.string().nullable(),
})
export const SeriesItemSchema = SeriesRowSchema.extend({
  snapshotDate: z.iso.date(),
  revision: z.string(),
  collectionId: z.string().nullable(),
})
/** A series with its parent, child and other related series. */
export const SeriesDetailSchema = SeriesItemSchema.extend({
  relationships: z.array(
    SeriesRelationshipSchema.extend({
      direction: z.enum(['forward', 'reverse']),
      label: z.string(),
      relativeRole: z.enum(['parent', 'child']).nullable(),
      relatedId: z.uuid(),
      relatedName: z.string(),
      relatedType: z.string(),
      relatedCollectionId: z.string().nullable(),
    }),
  ),
})
export type SeriesDetail = z.infer<typeof SeriesDetailSchema>
export const SeriesMembersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000000).default(1),
})
export const SeriesMemberEntityTypeSchema = z.enum([
  'release_group',
  'release',
  'recording',
  'artist',
  'work',
  'event',
  'series',
])
export type SeriesMemberEntityType = z.infer<
  typeof SeriesMemberEntityTypeSchema
>
export const SeriesMemberSchema = z.object({
  relationId: z.number().int().positive(),
  entityType: SeriesMemberEntityTypeSchema,
  id: z.uuid(),
  title: z.string(),
  artist: z.string().nullable(),
  number: z.string().nullable(),
  sourceOrder: z.number().int(),
  sourcePosition: z.int().positive().optional(),
  ended: z.boolean(),
  uniqueCreditTitle: z.boolean().optional(),
  groupId: z.uuid().optional(),
  releaseDate: z
    .string()
    .regex(/^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/)
    .optional(),
  coverArtReleaseId: z.uuid().optional(),
  artistCredits: z
    .array(
      MusicBrainzCoreSeriesCreditsSchema.shape.credits.element.extend({
        joinPhrase: z.string(),
      }),
    )
    .optional(),
})
export const SeriesMemberRosterPageSchema = z.object({
  seriesId: z.uuid(),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.literal(50),
  members: z.array(SeriesMemberSchema).max(50),
})
export type SeriesMemberRosterPage = z.infer<
  typeof SeriesMemberRosterPageSchema
>
export const SeriesMemberMatchSchema = SeriesMemberSchema.omit({
  uniqueCreditTitle: true,
}).extend({
  savedAlbumId: z.string().nullable(),
  localArtistId: z.string().optional(),
  localTrackId: z.string().optional(),
  matchId: z.string().nullable(),
  matchReason: z.string().optional(),
})
export const SeriesMemberSortSchema = z.enum(['position', 'title', 'artist'])
export type SeriesMemberSort = z.infer<typeof SeriesMemberSortSchema>
/** A page of a series' members: searched, filtered by type and sorted before paging. */
export const SeriesMemberListQuerySchema = SeriesMembersQuerySchema.extend({
  q: z.string().trim().max(200).optional(),
  sortBy: SeriesMemberSortSchema.default('position'),
  direction: DirectionSchema.default('asc'),
  entityTypes: z
    .string()
    .max(200)
    .transform((value) => [...new Set(value.split(','))])
    .pipe(z.array(SeriesMemberEntityTypeSchema).min(1))
    .optional(),
})
export type SeriesMemberListQuery = z.infer<typeof SeriesMemberListQuerySchema>
export const SeriesMembersPageSchema = SeriesMemberRosterPageSchema.extend({
  revision: z.string(),
  snapshotDate: z.iso.date(),
  members: z.array(SeriesMemberMatchSchema),
  /** The member types in the whole series, for the type filter. */
  entityTypes: z.array(SeriesMemberEntityTypeSchema),
})
export const SeriesMemberCountSchema = SeriesMemberRosterPageSchema.pick({
  total: true,
})
export type SeriesMember = z.infer<typeof SeriesMemberMatchSchema>
export const coreSeriesAlbumMetadataKey = 'plugin.musicbrainz-core.seriesAlbum'
const appliedCoreDate = SeriesMemberSchema.pick({ releaseDate: true }).extend({
  appliedReleaseDate: z.literal(true),
})

/** Keep the source precision while this is still the date applied by the import. */
export function partialCoreAlbumDate(
  canonical: string | null,
  metadata: unknown,
) {
  const pin = appliedCoreDate.safeParse(metadata).data
  return pin?.releaseDate &&
    pin.releaseDate.length < 10 &&
    coreSeriesMemberDate(pin) === canonical
    ? pin.releaseDate
    : undefined
}

/** Core records whether an edition has artwork. Its front can still be absent. */
export function coreSeriesCoverArtUrl(
  member: Pick<SeriesMember, 'coverArtReleaseId'>,
) {
  return member.coverArtReleaseId
    ? `https://coverartarchive.org/release/${member.coverArtReleaseId}/front-500`
    : null
}

/** SQL album dates use UTC; the original partial date stays on the source member. */
export function coreSeriesMemberDate(
  member: Pick<SeriesMember, 'releaseDate'>,
) {
  const value = member.releaseDate
  if (!value) return null
  const date =
    value.length === 4
      ? value + '-01-01'
      : value.length === 7
        ? value + '-01'
        : value
  return z.iso.date().safeParse(date).success ? date + 'T00:00:00.000Z' : null
}

export const SeriesAlbumMemberDetailSchema = z.object({
  series: SeriesItemSchema,
  member: SeriesMemberMatchSchema,
  revision: z.string(),
  snapshotDate: z.iso.date(),
  albumPin: MusicBrainzCoreAlbumPinSchema.nullable(),
  artworkUrl: z.string().nullable(),
})

export const AlbumCollectionEvidenceSchema = z.object({
  provider: z.string(),
  source: z.string(),
  rank: z.string().nullable(),
  sourceId: z.string().optional(),
  seriesId: z.uuid().optional(),
  relationId: z.int().positive().optional(),
  rosterPage: z.int().positive().optional(),
  sourceOrder: z.int().optional(),
  sourcePosition: z.int().positive().optional(),
  storedPosition: z.int().nonnegative().optional(),
  ended: z.boolean().optional(),
  revision: z.string().optional(),
  snapshotDate: z.string().optional(),
  entityType: z.enum(['release', 'release_group']).optional(),
  entityId: z.uuid().optional(),
  explanation: z.string().optional(),
})
export const AlbumCollectionMembershipSchema = z.object({
  name: z.string(),
  collectionId: z.string().nullable(),
  seriesId: z.uuid().nullable(),
  evidence: z.array(AlbumCollectionEvidenceSchema),
})
export type AlbumCollectionMembership = z.infer<
  typeof AlbumCollectionMembershipSchema
>
export const AlbumCollectionMembershipPageSchema = z.object({
  items: z.array(AlbumCollectionMembershipSchema),
  nextPage: z.int().positive().nullable(),
})
export const AlbumCollectionMembershipQuerySchema = z.object({
  page: SeriesMembersQuerySchema.shape.page,
  seriesId: z.uuid().optional(),
  seriesRelation: z.coerce.number().int().positive().optional(),
  seriesPage: z.coerce.number().int().positive().max(1000000).optional(),
})

const seriesCollectionPrefix = 'musicbrainz-series:'
/** The same prefix in links and selections saved before the series pass. */
const olderSeriesCollectionPrefix = 'core-series:'

/**
 * The collection detail ID of a series: its collection when it has one, or
 * `musicbrainz-series:<MBID>` for a series listed without a collection.
 */
export function seriesCollectionId(series: {
  id: string
  collectionId: string | null
}) {
  return series.collectionId ?? seriesCollectionPrefix + series.id
}

/**
 * The series MBID of a collection detail ID that names a series alone:
 * `musicbrainz-series:<MBID>`, or `core-series:<MBID>` as older links and
 * saved selections name it.
 */
export function parseSeriesCollectionId(id: string) {
  const prefix = [seriesCollectionPrefix, olderSeriesCollectionPrefix].find(
    (candidate) => id.startsWith(candidate),
  )
  if (!prefix) return null
  return z.uuid().safeParse(id.slice(prefix.length)).data ?? null
}
