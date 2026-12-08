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
 * `track` and `track-redirect` are an MBID given without an entity type that
 * is a release track's ID, current or merged: the match is the track's
 * recording.
 */
export const MusicBrainzLocalMatchMethodSchema = z.enum([
  'mbid',
  'mbid-redirect',
  'track',
  'track-redirect',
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

/** Most inputs one recording lookup accepts. */
export const MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT = 200
/** A recording lookup's deadline when the caller gives none, and the range it may set. */
export const MUSICBRAINZ_LOCAL_LOOKUP_TIMEOUT_MS = 4_000
export const MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS = 500
export const MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS = 20_000
/** Most recordings a recording lookup answers for one key. */
export const MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT = 20

/** A lookup's key is the caller's label only; it is never sent to the database. */
const lookupKey = z.string().min(1).max(2000)

/**
 * One track to look up. `mbid` is a MusicBrainz ID of unknown type: a
 * recording's or a release track's, current or merged. `artist` and `title`
 * come together and are matched when there is no `mbid`, when the `mbid`
 * finds no recording, and when the recordings it finds carry no ISRC and no
 * Spotify track ID.
 */
export const MusicBrainzLocalRecordingLookupInputSchema = z
  .object({
    key: lookupKey,
    mbid: MusicBrainzIdSchema.optional(),
    artist: text.optional(),
    title: text.optional(),
  })
  .refine(
    (input) => (input.artist === undefined) === (input.title === undefined),
    { message: 'Give artist and title together' },
  )
  .refine((input) => input.mbid !== undefined || input.artist !== undefined, {
    message: 'Give an mbid or an artist and title',
  })
export type MusicBrainzLocalRecordingLookupInput = z.input<
  typeof MusicBrainzLocalRecordingLookupInputSchema
>

/** One lookup: a bounded batch with unique keys and a deadline. */
export const MusicBrainzLocalRecordingLookupRequestSchema = z.object({
  inputs: z
    .array(MusicBrainzLocalRecordingLookupInputSchema)
    .max(MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT)
    .refine(
      (inputs) =>
        new Set(inputs.map((input) => input.key)).size === inputs.length,
      { message: 'Lookup keys must be unique within a batch' },
    ),
  timeoutMs: z
    .number()
    .int()
    .min(MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS)
    .max(MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS)
    .default(MUSICBRAINZ_LOCAL_LOOKUP_TIMEOUT_MS),
})
export type MusicBrainzLocalRecordingLookupRequest = z.infer<
  typeof MusicBrainzLocalRecordingLookupRequestSchema
>

/** The methods a recording lookup reports: the first four are ID matches, the last two name matches. */
export const MusicBrainzLocalRecordingLookupMethodSchema =
  MusicBrainzLocalMatchMethodSchema.extract([
    'mbid',
    'mbid-redirect',
    'track',
    'track-redirect',
    'name',
    'name-artist-part',
  ])
export type MusicBrainzLocalRecordingLookupMethod = z.infer<
  typeof MusicBrainzLocalRecordingLookupMethodSchema
>

/**
 * A recording's identifiers and nothing else. The lists are sorted. The
 * service track IDs come from URL relationships that have not ended.
 */
export const MusicBrainzLocalRecordingIdentifiersSchema = z.object({
  mbid: MusicBrainzIdSchema,
  method: MusicBrainzLocalRecordingLookupMethodSchema,
  lengthMs: z.number().int().nullable(),
  isrcs: z.array(z.string()),
  spotifyTrackIds: z.array(z.string()),
  tidalTrackIds: z.array(z.string()),
})
export type MusicBrainzLocalRecordingIdentifiers = z.infer<
  typeof MusicBrainzLocalRecordingIdentifiersSchema
>

/**
 * Why a lookup answered nothing. `not-configured`: this runtime has no local
 * database. `unreachable`: it could not be reached. `timeout`: the deadline
 * came before any key was answered. `out-of-date`: the answering side is older
 * than this contract. `error`: the lookup failed.
 */
export const MusicBrainzLocalLookupUnavailableReasonSchema = z.enum([
  'not-configured',
  'unreachable',
  'timeout',
  'out-of-date',
  'error',
])
export type MusicBrainzLocalLookupUnavailableReason = z.infer<
  typeof MusicBrainzLocalLookupUnavailableReasonSchema
>

/**
 * A lookup that answered nothing; never returned for a miss. `retryAfterMs` is
 * how long to wait before asking again, or null when asking again cannot help
 * until the configuration or the answering side changes.
 */
export const MusicBrainzLocalLookupUnavailableSchema = z.object({
  status: z.literal('unavailable'),
  reason: MusicBrainzLocalLookupUnavailableReasonSchema,
  retryAfterMs: z.number().int().nonnegative().nullable(),
})
export type MusicBrainzLocalLookupUnavailable = z.infer<
  typeof MusicBrainzLocalLookupUnavailableSchema
>

/**
 * The answer to a recording lookup. `ok` has one result per input, in input
 * order: `matched`, `unmatched` (looked for and not found) or `skipped` (the
 * deadline came before the key's name was tried; `recordings` then holds what
 * its MBID found, if anything). `recordings` holds ID matches
 * first, then name matches, those with an ISRC or a Spotify track ID first and
 * then by MBID; `truncated` says more matched than are listed. `unavailable`
 * means no key was answered and is never returned for a miss; `retryAfterMs`
 * is how long to wait before asking again, or null when asking again cannot
 * help until the configuration or the answering side changes.
 */
export const MusicBrainzLocalRecordingLookupResultSchema = z.discriminatedUnion(
  'status',
  [
    z.object({
      status: z.literal('ok'),
      exportName: z.string(),
      elapsedMs: z.number().int().nonnegative(),
      results: z.array(
        z.object({
          key: lookupKey,
          outcome: z.enum(['matched', 'unmatched', 'skipped']),
          truncated: z.boolean(),
          recordings: z
            .array(MusicBrainzLocalRecordingIdentifiersSchema)
            .max(MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT),
        }),
      ),
    }),
    MusicBrainzLocalLookupUnavailableSchema,
  ],
)
export type MusicBrainzLocalRecordingLookupResult = z.infer<
  typeof MusicBrainzLocalRecordingLookupResultSchema
>

/** Most entries one album credit lookup accepts, over all its albums. */
export const MUSICBRAINZ_LOCAL_ALBUM_CREDIT_ENTRY_LIMIT =
  MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT
/**
 * How far an entry's duration may be from a release track's length for a
 * title to pair them: the ID pass's tolerance for a recording that fits.
 */
export const MUSICBRAINZ_LOCAL_ALBUM_CREDIT_DURATION_TOLERANCE_MS = 5_000

const spotifyId = z.string().regex(/^[A-Za-z0-9]{22}$/)

/**
 * One track of a Spotify album as a provider listed it. `key` is the caller's
 * label, unique within the lookup. `durationMs` checks a pairing by title.
 */
export const MusicBrainzLocalAlbumCreditEntrySchema = z.object({
  key: lookupKey,
  spotifyTrackId: spotifyId.optional(),
  title: text,
  durationMs: z.number().int().positive().optional(),
})
export type MusicBrainzLocalAlbumCreditEntry = z.input<
  typeof MusicBrainzLocalAlbumCreditEntrySchema
>

/** One Spotify album with the entries listed on it. */
export const MusicBrainzLocalAlbumCreditAlbumSchema = z.object({
  spotifyAlbumId: spotifyId,
  entries: z.array(MusicBrainzLocalAlbumCreditEntrySchema).min(1),
})
export type MusicBrainzLocalAlbumCreditAlbum = z.input<
  typeof MusicBrainzLocalAlbumCreditAlbumSchema
>

/** One album credit lookup: each album once, a bounded number of entries with unique keys, and a deadline. */
export const MusicBrainzLocalAlbumCreditLookupRequestSchema = z.object({
  albums: z
    .array(MusicBrainzLocalAlbumCreditAlbumSchema)
    .refine(
      (albums) =>
        new Set(albums.map((album) => album.spotifyAlbumId)).size ===
        albums.length,
      { message: 'Give each Spotify album once' },
    )
    .refine(
      (albums) =>
        albums.reduce((count, album) => count + album.entries.length, 0) <=
        MUSICBRAINZ_LOCAL_ALBUM_CREDIT_ENTRY_LIMIT,
      { message: 'Too many entries in one lookup' },
    )
    .refine(
      (albums) => {
        const keys = albums.flatMap((album) =>
          album.entries.map((entry) => entry.key),
        )
        return new Set(keys).size === keys.length
      },
      { message: 'Entry keys must be unique within a lookup' },
    ),
  timeoutMs: z
    .number()
    .int()
    .min(MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS)
    .max(MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS)
    .default(MUSICBRAINZ_LOCAL_LOOKUP_TIMEOUT_MS),
})
export type MusicBrainzLocalAlbumCreditLookupRequest = z.infer<
  typeof MusicBrainzLocalAlbumCreditLookupRequestSchema
>

/**
 * An artist credit as MusicBrainz writes it. `name` is the whole credit, such
 * as `A feat. B`; each artist has its own name, the name it is credited under
 * and the Spotify artist IDs of its URL relationships that have not ended,
 * sorted, usually one or none.
 */
export const MusicBrainzLocalAlbumCreditSchema = z.object({
  name: z.string(),
  artists: z.array(
    z.object({
      mbid: MusicBrainzIdSchema,
      name: z.string(),
      creditedAs: z.string(),
      joinPhrase: z.string(),
      spotifyArtistIds: z.array(z.string()),
    }),
  ),
})
export type MusicBrainzLocalAlbumCredit = z.infer<
  typeof MusicBrainzLocalAlbumCreditSchema
>

/** How an entry was paired with a release track. */
export const MusicBrainzLocalAlbumCreditMethodSchema = z.enum([
  'spotify-track',
  'title',
])
export type MusicBrainzLocalAlbumCreditMethod = z.infer<
  typeof MusicBrainzLocalAlbumCreditMethodSchema
>

/**
 * The release track an entry was paired with. `lengthMs` is the track's own
 * length, else its recording's, null when MusicBrainz has neither.
 */
export const MusicBrainzLocalAlbumCreditTrackSchema = z.object({
  mbid: MusicBrainzIdSchema,
  recordingMbid: MusicBrainzIdSchema,
  mediumPosition: z.number().int(),
  position: z.number().int(),
  title: z.string(),
  lengthMs: z.number().int().nullable(),
  artistCredit: MusicBrainzLocalAlbumCreditSchema,
})
export type MusicBrainzLocalAlbumCreditTrack = z.infer<
  typeof MusicBrainzLocalAlbumCreditTrackSchema
>

/**
 * One album's answer. `matched`: one release was chosen among the
 * `linkedReleases` that link the Spotify album and none of the others
 * disagrees with it; `release` is that release and each entry is `paired`
 * with one of its tracks, `unpaired` (no track fits) or `ambiguous` (several
 * do). `unmatched`: no release links the album. `conflict`: the linked
 * releases credit different artists on a track, and nothing is answered.
 */
export const MusicBrainzLocalAlbumCreditAnswerSchema = z.object({
  spotifyAlbumId: z.string(),
  outcome: z.enum(['matched', 'unmatched', 'conflict']),
  linkedReleases: z.number().int().nonnegative(),
  release: z
    .object({
      mbid: MusicBrainzIdSchema,
      releaseGroupMbid: MusicBrainzIdSchema,
      title: z.string(),
      artistCredit: MusicBrainzLocalAlbumCreditSchema,
    })
    .nullable(),
  entries: z.array(
    z.object({
      key: lookupKey,
      outcome: z.enum(['paired', 'unpaired', 'ambiguous']),
      method: MusicBrainzLocalAlbumCreditMethodSchema.nullable(),
      track: MusicBrainzLocalAlbumCreditTrackSchema.nullable(),
    }),
  ),
})
export type MusicBrainzLocalAlbumCreditAnswer = z.infer<
  typeof MusicBrainzLocalAlbumCreditAnswerSchema
>

/**
 * The answer to an album credit lookup. `ok` has one answer per album, in
 * request order, each with one entry per requested entry, in request order.
 * `unavailable` means nothing was answered.
 */
export const MusicBrainzLocalAlbumCreditLookupResultSchema =
  z.discriminatedUnion('status', [
    z.object({
      status: z.literal('ok'),
      exportName: z.string(),
      elapsedMs: z.number().int().nonnegative(),
      albums: z.array(MusicBrainzLocalAlbumCreditAnswerSchema),
    }),
    MusicBrainzLocalLookupUnavailableSchema,
  ])
export type MusicBrainzLocalAlbumCreditLookupResult = z.infer<
  typeof MusicBrainzLocalAlbumCreditLookupResultSchema
>

/**
 * The version of the lookup service's wire format. The hosted client answers
 * `unavailable` with `out-of-date` when the service reports another one.
 */
export const MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION = 1

/**
 * The largest lookup request body the service accepts: the largest valid
 * request (200 inputs, each with a 2,000-character key, artist and title) at
 * six bytes per character, the most JSON can spend on one.
 */
export const MUSICBRAINZ_LOCAL_LOOKUP_BODY_LIMIT_BYTES = 8 * 1024 * 1024

/** The version every service answer carries; read before the rest of it. */
export const MusicBrainzLocalLookupServiceVersionSchema = z.object({
  contractVersion: z.number().int().nonnegative(),
})

/** The service's answer to `POST /v1/lookup`. */
export const MusicBrainzLocalLookupServiceAnswerSchema = z.object({
  contractVersion: z.literal(MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION),
  result: MusicBrainzLocalRecordingLookupResultSchema,
})
export type MusicBrainzLocalLookupServiceAnswer = z.infer<
  typeof MusicBrainzLocalLookupServiceAnswerSchema
>

/** The service's answer to `POST /v1/album-credits`. */
export const MusicBrainzLocalAlbumCreditServiceAnswerSchema = z.object({
  contractVersion: z.literal(MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION),
  result: MusicBrainzLocalAlbumCreditLookupResultSchema,
})
export type MusicBrainzLocalAlbumCreditServiceAnswer = z.infer<
  typeof MusicBrainzLocalAlbumCreditServiceAnswerSchema
>

/**
 * The service's answer to `GET /v1/status`. `exportName` is null when the
 * service could not read its database; `buildCommit` when it was started
 * outside a Git checkout.
 */
export const MusicBrainzLocalLookupServiceStatusSchema = z.object({
  contractVersion: z.literal(MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION),
  exportName: z.string().nullable(),
  buildCommit: z.string().nullable(),
})
export type MusicBrainzLocalLookupServiceStatus = z.infer<
  typeof MusicBrainzLocalLookupServiceStatusSchema
>

/**
 * Whether this runtime can answer recording lookups. `carrier` is how it
 * reaches the local database: `local` in-process, `service` through the lookup
 * service, null when neither is configured. `reason` says why `reachable` is
 * false. `contractVersion` and `buildCommit` are the answering side's;
 * `exportName` is null when it could not be read.
 */
export const MusicBrainzLocalLookupStatusSchema = z.object({
  configured: z.boolean(),
  carrier: z.enum(['local', 'service']).nullable(),
  reachable: z.boolean(),
  reason: MusicBrainzLocalLookupUnavailableReasonSchema.nullable(),
  exportName: z.string().nullable(),
  contractVersion: z.number().int().positive().nullable(),
  buildCommit: z.string().nullable(),
  elapsedMs: z.number().int().nonnegative(),
})
export type MusicBrainzLocalLookupStatus = z.infer<
  typeof MusicBrainzLocalLookupStatusSchema
>
