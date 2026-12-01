import { z } from 'zod'
import { MusicBrainzCoreAlbumPinSchema } from './musicbrainz-core'
import { MusicBrainzCoreSeriesCreditsSchema } from './album-artist-credits'

export const SeriesDirectoryRowSchema = z.object({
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
export const SeriesDirectoryDumpSchema = z.object({
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  snapshotDate: z.iso.date(),
  series: z.array(SeriesDirectoryRowSchema).min(1),
  relationships: z.array(SeriesRelationshipSchema),
})
export const SeriesDirectoryItemSchema = SeriesDirectoryRowSchema.extend({
  snapshotDate: z.iso.date(),
  revision: z.string(),
  collectionId: z.string().nullable(),
})
export const SeriesDirectoryQuerySchema = z.object({
  q: z.string().trim().max(200).default(''),
  type: z.string().max(100).default(''),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  size: z.coerce.number().int().min(1).max(100).default(50),
})
export const SeriesDirectoryPageSchema = z.object({
  items: z.array(SeriesDirectoryItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  types: z.array(z.object({ name: z.string(), count: z.number().int() })),
})
export const SeriesDirectoryDetailSchema = SeriesDirectoryItemSchema.extend({
  relationships: z.array(
    SeriesRelationshipSchema.extend({
      direction: z.enum(['forward', 'reverse']),
      label: z.string(),
      relativeRole: z.enum(['parent', 'child']).nullable(),
      relatedId: z.uuid(),
      relatedName: z.string(),
      relatedType: z.string(),
    }),
  ),
})
export const SeriesMembersQuerySchema = z.object({
  page: SeriesDirectoryQuerySchema.shape.page,
})
export const SeriesMemberSchema = z.object({
  relationId: z.number().int().positive(),
  entityType: z.enum([
    'release_group',
    'release',
    'recording',
    'artist',
    'work',
    'event',
    'series',
  ]),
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
export const SeriesMembersPageSchema = SeriesMemberRosterPageSchema.extend({
  revision: z.string(),
  snapshotDate: z.iso.date(),
  members: z.array(SeriesMemberMatchSchema),
})
export const SeriesMemberCountSchema = SeriesMemberRosterPageSchema.pick({
  total: true,
})
export type SeriesDirectoryQuery = z.infer<typeof SeriesDirectoryQuerySchema>
export type SeriesDirectoryDump = z.infer<typeof SeriesDirectoryDumpSchema>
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
  series: SeriesDirectoryItemSchema,
  member: SeriesMemberMatchSchema,
  revision: z.string(),
  snapshotDate: z.iso.date(),
  albumPin: MusicBrainzCoreAlbumPinSchema.nullable(),
  artworkUrl: z.string().nullable(),
})

export const CoreAlbumSeriesPageSchema = z.object({
  entityType: z.enum(['release_group', 'release']),
  id: z.uuid(),
  groupId: z.uuid().optional(),
  page: z.int().positive(),
  pageSize: z.literal(50),
  total: z.int().nonnegative(),
  memberships: z
    .array(
      z.object({
        seriesId: z.uuid(),
        seriesName: z.string(),
        relationId: z.int().positive(),
        number: z.string().nullable(),
        sourceOrder: z.int(),
        sourcePosition: z.int().positive().optional(),
        ended: z.boolean(),
        rosterPage: z.int().positive(),
      }),
    )
    .max(50),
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
