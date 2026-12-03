import { z } from 'zod'
import { MusicBrainzIdSchema } from './musicbrainz-core'

/** Entity types of the local MusicBrainz database, spelled as in MusicBrainz addresses. */
export const MusicBrainzLocalEntityTypeSchema = z.enum([
  'area',
  'artist',
  'event',
  'genre',
  'instrument',
  'label',
  'place',
  'recording',
  'release',
  'release-group',
  'series',
  'work',
])
export type MusicBrainzLocalEntityType = z.infer<
  typeof MusicBrainzLocalEntityTypeSchema
>

const key = z.string().min(1).max(500)
const text = z.string().trim().min(1).max(2000)

/**
 * One thing to resolve. `key` is the caller's own label and comes back on every
 * answer row; it must be unique within a batch.
 */
export const MusicBrainzLocalInputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('mbid'),
    key,
    mbid: MusicBrainzIdSchema,
    entityType: MusicBrainzLocalEntityTypeSchema.optional(),
  }),
  z.object({
    type: z.literal('external-id'),
    key,
    service: z.string().min(1).max(100),
    kind: z.string().min(1).max(100),
    value: text,
  }),
  z.object({ type: z.literal('url'), key, url: text }),
  z.object({ type: z.literal('isrc'), key, isrc: text }),
  z.object({ type: z.literal('barcode'), key, barcode: text }),
  z.object({ type: z.literal('album'), key, artist: text, title: text }),
  z.object({ type: z.literal('recording'), key, artist: text, title: text }),
  z.object({ type: z.literal('artist'), key, name: text }),
])
export type MusicBrainzLocalInput = z.infer<typeof MusicBrainzLocalInputSchema>

/**
 * A row of the resolver's input relation. Text inputs carry keys computed with
 * the app's own key functions, never in SQL.
 */
export const MusicBrainzLocalInputRowSchema = z.object({
  key,
  type: z.enum([
    'mbid',
    'external-id',
    'url',
    'isrc',
    'barcode',
    'album',
    'recording',
    'artist',
  ]),
  entityType: MusicBrainzLocalEntityTypeSchema.nullable(),
  service: z.string().nullable(),
  kind: z.string().nullable(),
  value: z.string().nullable(),
  artistKey: z.string().nullable(),
  artistPartKeys: z.array(z.string()),
  titleKey: z.string().nullable(),
  baseTitleKey: z.string().nullable(),
})
export type MusicBrainzLocalInputRow = z.infer<
  typeof MusicBrainzLocalInputRowSchema
>

/**
 * How an input reached an entity. Every method is an exact comparison:
 * `name` compares the app's normalized keys of the whole title and artist
 * credit, `name-artist-part` matched one artist of a split credit,
 * `release-name` matched the title of a release whose group is titled
 * differently, `base-name` matched after edition wording was removed, and
 * `url` matched the exact address of one of the entity's URL relationships.
 */
export const MusicBrainzLocalMatchMethodSchema = z.enum([
  'mbid',
  'mbid-redirect',
  'external-id',
  'url',
  'isrc',
  'barcode',
  'name',
  'name-artist-part',
  'release-name',
  'base-name',
])

export const MusicBrainzLocalMatchSchema = z.object({
  key,
  entityType: MusicBrainzLocalEntityTypeSchema,
  mbid: MusicBrainzIdSchema,
  method: MusicBrainzLocalMatchMethodSchema,
  /**
   * Set for `external-id` and `url`: the relationship that carries the ID or
   * address has ended.
   */
  ended: z.boolean().nullable(),
  /**
   * Release groups this entity leads to: itself, the group of a release, or
   * the groups a recording appears on, each with the release that links them.
   */
  releaseGroups: z.array(
    z.object({
      mbid: MusicBrainzIdSchema,
      releaseMbid: MusicBrainzIdSchema.nullable(),
    }),
  ),
})
export type MusicBrainzLocalMatch = z.infer<typeof MusicBrainzLocalMatchSchema>

/** A similar name found by trigram search. It is a suggestion, never a match. */
export const MusicBrainzLocalCandidateSchema = z.object({
  key,
  entityType: MusicBrainzLocalEntityTypeSchema,
  mbid: MusicBrainzIdSchema,
  name: z.string(),
  artistCredit: z.string().nullable(),
  method: z.enum(['trigram-artist', 'trigram-title']),
  score: z.number().min(0).max(1),
})
export type MusicBrainzLocalCandidate = z.infer<
  typeof MusicBrainzLocalCandidateSchema
>

const source = z.object({
  entityType: MusicBrainzLocalEntityTypeSchema,
  mbid: MusicBrainzIdSchema,
})

/**
 * A URL relationship. `service`, `kind` and `value` are set when the app's URL
 * parser recognises the address; otherwise the row is a plain link. `source`
 * is the entity the relationship is attached to.
 */
export const MusicBrainzLocalLinkSchema = z.object({
  source,
  url: z.string(),
  linkType: z.string(),
  ended: z.boolean(),
  service: z.string().nullable(),
  kind: z.string().nullable(),
  value: z.string().nullable(),
})
export type MusicBrainzLocalLink = z.infer<typeof MusicBrainzLocalLinkSchema>

const seriesReference = z.object({
  mbid: MusicBrainzIdSchema,
  name: z.string(),
  type: z.string(),
  memberType: z.string(),
  ordering: z.string(),
})

/** How a series hangs under its parent: `part of` a series of series, or a `subseries`. */
const seriesParentRelationship = z.enum(['part of', 'subseries'])

/** One place an entity holds in a series, with the series' own parents. */
export const MusicBrainzLocalSeriesMembershipSchema = z.object({
  source,
  series: seriesReference,
  position: z.number().int().positive(),
  /** The number as the source wrote it, such as `12`, `12a` or `Vol. 3`. */
  number: z.string().nullable(),
  ended: z.boolean(),
  ancestors: z.array(
    z.object({
      series: seriesReference,
      childMbid: MusicBrainzIdSchema,
      relationship: seriesParentRelationship,
      /** Null for a `subseries` edge, which has no position or number. */
      position: z.number().int().positive().nullable(),
      number: z.string().nullable(),
      depth: z.number().int().positive(),
    }),
  ),
})
export type MusicBrainzLocalSeriesMembership = z.infer<
  typeof MusicBrainzLocalSeriesMembershipSchema
>

const creditedArtist = z.object({
  mbid: MusicBrainzIdSchema,
  name: z.string(),
  creditedAs: z.string(),
  joinPhrase: z.string(),
})
const artistCredit = z.object({
  name: z.string(),
  artists: z.array(creditedArtist),
})
const partialDate = z.string().regex(/^\d{4}(-\d{2}(-\d{2})?)?$/)

export const MusicBrainzLocalReleaseSchema = z.object({
  mbid: MusicBrainzIdSchema,
  title: z.string(),
  disambiguation: z.string(),
  artistCredit,
  status: z.string().nullable(),
  packaging: z.string().nullable(),
  barcode: z.string().nullable(),
  coverArt: z.enum(['absent', 'present', 'darkened']).nullable(),
  events: z.array(
    z.object({
      date: partialDate.nullable(),
      country: z.string().nullable(),
    }),
  ),
  labels: z.array(
    z.object({
      mbid: MusicBrainzIdSchema.nullable(),
      name: z.string().nullable(),
      catalogNumber: z.string().nullable(),
    }),
  ),
  media: z.array(
    z.object({
      position: z.number().int(),
      format: z.string().nullable(),
      trackCount: z.number().int(),
    }),
  ),
})

/**
 * A release group with every release in it. `links` holds the relationships of
 * the group and of each release; nothing is merged or chosen between them.
 */
export const MusicBrainzLocalAlbumSchema = z.object({
  mbid: MusicBrainzIdSchema,
  title: z.string(),
  disambiguation: z.string(),
  primaryType: z.string().nullable(),
  secondaryTypes: z.array(z.string()),
  firstReleaseDate: partialDate.nullable(),
  artistCredit,
  releases: z.array(MusicBrainzLocalReleaseSchema),
  links: z.array(MusicBrainzLocalLinkSchema),
  series: z.array(MusicBrainzLocalSeriesMembershipSchema),
})
export type MusicBrainzLocalAlbum = z.infer<typeof MusicBrainzLocalAlbumSchema>

const alias = z.object({
  name: z.string(),
  sortName: z.string(),
  locale: z.string().nullable(),
  type: z.string().nullable(),
  primary: z.boolean(),
})

export const MusicBrainzLocalArtistSchema = z.object({
  mbid: MusicBrainzIdSchema,
  name: z.string(),
  sortName: z.string(),
  disambiguation: z.string(),
  type: z.string().nullable(),
  area: z.string().nullable(),
  aliases: z.array(alias),
  /** Other names this artist is credited under on releases and recordings. */
  creditedNames: z.array(z.string()),
  links: z.array(MusicBrainzLocalLinkSchema),
  series: z.array(MusicBrainzLocalSeriesMembershipSchema),
})
export type MusicBrainzLocalArtist = z.infer<
  typeof MusicBrainzLocalArtistSchema
>

export const MusicBrainzLocalRecordingSchema = z.object({
  mbid: MusicBrainzIdSchema,
  title: z.string(),
  disambiguation: z.string(),
  lengthMs: z.number().int().nullable(),
  video: z.boolean(),
  artistCredit,
  isrcs: z.array(z.string()),
  aliases: z.array(alias),
  links: z.array(MusicBrainzLocalLinkSchema),
  series: z.array(MusicBrainzLocalSeriesMembershipSchema),
  /** Tracks that use the recording, up to the caller's limit. `appearanceCount` is the full number. */
  appearanceCount: z.number().int(),
  appearances: z.array(
    z.object({
      releaseGroupMbid: MusicBrainzIdSchema,
      releaseMbid: MusicBrainzIdSchema,
      trackMbid: MusicBrainzIdSchema,
      mediumPosition: z.number().int(),
      trackPosition: z.number().int(),
      trackNumber: z.string(),
    }),
  ),
})
export type MusicBrainzLocalRecording = z.infer<
  typeof MusicBrainzLocalRecordingSchema
>

export const MusicBrainzLocalSeriesSchema = z.object({
  mbid: MusicBrainzIdSchema,
  name: z.string(),
  disambiguation: z.string(),
  type: z.string(),
  memberType: z.string(),
  ordering: z.string(),
  memberCount: z.number().int(),
  parents: z.array(
    z.object({
      series: seriesReference,
      relationship: seriesParentRelationship,
      /** Null for a `subseries` edge, which has no position or number. */
      position: z.number().int().positive().nullable(),
      number: z.string().nullable(),
    }),
  ),
  links: z.array(MusicBrainzLocalLinkSchema),
  members: z.array(
    z.object({
      entityType: MusicBrainzLocalEntityTypeSchema,
      mbid: MusicBrainzIdSchema,
      name: z.string(),
      artistCredit: z.string().nullable(),
      position: z.number().int().positive(),
      number: z.string().nullable(),
      ended: z.boolean(),
    }),
  ),
})
export type MusicBrainzLocalSeries = z.infer<
  typeof MusicBrainzLocalSeriesSchema
>

export const MusicBrainzLocalExportSchema = z.object({
  exportName: z.string(),
  exportTimestamp: z.string(),
  schemaSequence: z.number().int(),
  schemaCommit: z.string(),
  builtAt: z.string(),
})
export type MusicBrainzLocalExport = z.infer<
  typeof MusicBrainzLocalExportSchema
>

export const MusicBrainzLocalResolutionSchema = z.object({
  results: z.array(
    z.object({
      key,
      matches: z.array(MusicBrainzLocalMatchSchema.omit({ key: true })),
      candidates: z.array(MusicBrainzLocalCandidateSchema.omit({ key: true })),
    }),
  ),
  albums: z.array(MusicBrainzLocalAlbumSchema),
  artists: z.array(MusicBrainzLocalArtistSchema),
  recordings: z.array(MusicBrainzLocalRecordingSchema),
})
export type MusicBrainzLocalResolution = z.infer<
  typeof MusicBrainzLocalResolutionSchema
>
