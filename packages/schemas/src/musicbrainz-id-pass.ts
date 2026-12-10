import { z } from 'zod'
import { MusicBrainzIdSchema } from './musicbrainz-core'
import {
  MusicBrainzLocalEntityTypeSchema,
  MusicBrainzLocalMatchMethodSchema,
} from './musicbrainz-local'

/** The task that resolves one window of library items against the local MusicBrainz database. */
export const MUSICBRAINZ_ID_PASS_TASK = 'musicbrainz-local-id-pass'

export const MusicBrainzIdPassItemKindSchema = z.enum([
  'album',
  'artist',
  'track',
])
export type MusicBrainzIdPassItemKind = z.infer<
  typeof MusicBrainzIdPassItemKindSchema
>

const service = z.string().min(1).max(100)
const kind = z.string().min(1).max(100)
const value = z.string().min(1).max(2000)

/**
 * An identifier in the resolver's vocabulary: `spotify`/`album`/ID,
 * `musicbrainz`/`release-group`/MBID, `isrc`/`isrc`/code, `barcode`/`barcode`/digits.
 */
export const MusicBrainzIdPassIdentitySchema = z.object({
  service,
  kind,
  value,
})
export type MusicBrainzIdPassIdentity = z.infer<
  typeof MusicBrainzIdPassIdentitySchema
>

/**
 * One library item and what the library holds for it. `origin` is `pass` for a
 * value an earlier run of this pass selected and nothing has confirmed since;
 * every other value is the library's own and is never replaced.
 */
export const MusicBrainzIdPassItemSchema = z.object({
  kind: MusicBrainzIdPassItemKindSchema,
  id: z.string().min(1),
  /** False for a shadow. Artists are always true. */
  inLibrary: z.boolean(),
  /** Album or track title; null for an artist. */
  title: z.string().nullable(),
  /** Credited artist of an album or track; the name of an artist. */
  artist: z.string().nullable(),
  identities: z.array(
    MusicBrainzIdPassIdentitySchema.extend({
      origin: z.enum(['library', 'pass']),
    }),
  ),
  /** Albums: the number of tracks the library holds, or null when it holds none. */
  trackCount: z.number().int().positive().nullable(),
  /** Albums: ISRCs and service track IDs of the album's tracks. */
  trackIdentities: z.array(MusicBrainzIdPassIdentitySchema),
})
export type MusicBrainzIdPassItem = z.infer<typeof MusicBrainzIdPassItemSchema>

/** Facts about the release that supplied a candidate, for choosing between candidates. */
export const MusicBrainzIdPassReleaseSchema = z.object({
  mbid: MusicBrainzIdSchema,
  /** The release's row ID in the export, the last deterministic tie-break. */
  rowId: z.number().int(),
  status: z.string().nullable(),
  formats: z.array(z.string()),
  trackCount: z.number().int(),
  /** Earliest release event as `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
  firstDate: z.string().nullable(),
  /** ISO codes of the release's countries; `XW` is a worldwide release. */
  countries: z.array(z.string()),
  barcode: z.string().nullable(),
  /** How many of the item's `trackIdentities` this release's recordings carry. */
  sharedTrackIdentities: z.number().int(),
})
export type MusicBrainzIdPassRelease = z.infer<
  typeof MusicBrainzIdPassReleaseSchema
>

/** One external ID the database holds for the item's entity, with what supplied it. */
export const MusicBrainzIdPassCandidateSchema =
  MusicBrainzIdPassIdentitySchema.extend({
    source: z.object({
      entityType: MusicBrainzLocalEntityTypeSchema,
      mbid: MusicBrainzIdSchema,
    }),
    /** Name of the MusicBrainz relationship type; null for the entity's own MBID, an ISRC or a barcode. */
    linkType: z.string().nullable(),
    ended: z.boolean(),
    /** Set when `source` is a release. */
    release: MusicBrainzIdPassReleaseSchema.nullable(),
  })
export type MusicBrainzIdPassCandidate = z.infer<
  typeof MusicBrainzIdPassCandidateSchema
>

export const MusicBrainzIdPassMatchSchema = z.object({
  entityType: MusicBrainzLocalEntityTypeSchema,
  mbid: MusicBrainzIdSchema,
  method: MusicBrainzLocalMatchMethodSchema,
  ended: z.boolean().nullable(),
  /** The identity of the item that matched; null for a match by artist and title. */
  input: MusicBrainzIdPassIdentitySchema.nullable(),
  /**
   * The entity the item is identified with through this match: the release
   * group of a release-group or release match, the artist or the recording.
   */
  target: z.object({
    entityType: z.enum(['release-group', 'artist', 'recording']),
    mbid: MusicBrainzIdSchema,
  }),
})
export type MusicBrainzIdPassMatch = z.infer<
  typeof MusicBrainzIdPassMatchSchema
>

/** The resolver's answer for one item. `candidates` covers every target in `matches`. */
export const MusicBrainzIdPassResolutionSchema = z.object({
  kind: MusicBrainzIdPassItemKindSchema,
  id: z.string().min(1),
  matches: z.array(MusicBrainzIdPassMatchSchema),
  candidates: z.array(
    MusicBrainzIdPassCandidateSchema.extend({
      /** The target entity this candidate belongs to. */
      target: MusicBrainzIdSchema,
    }),
  ),
})
export type MusicBrainzIdPassResolution = z.infer<
  typeof MusicBrainzIdPassResolutionSchema
>

/**
 * How an item was identified: by one of its IDs, by artist and title when it
 * holds no ID, or by artist and title when MusicBrainz knows none of its IDs.
 */
export const MusicBrainzIdPassBasisSchema = z.enum([
  'id',
  'name',
  'name-fallback',
])
export type MusicBrainzIdPassBasis = z.infer<
  typeof MusicBrainzIdPassBasisSchema
>

export const MusicBrainzIdPassUnresolvedSchema = z.enum([
  /** Nothing in the database matches. */
  'no-match',
  /** Several entities fit the artist and title. */
  'ambiguous-name',
  /** One of the item's IDs belongs to several entities. */
  'ambiguous-id',
  /** The item's IDs lead to different entities. */
  'ids-disagree',
  /** Only a name match exists and name matches are not accepted for this item. */
  'name-not-accepted',
])
export type MusicBrainzIdPassUnresolved = z.infer<
  typeof MusicBrainzIdPassUnresolvedSchema
>

/** The step of the selection order that left one ID. `only` means there was one candidate. */
export const MusicBrainzIdPassStepSchema = z.enum([
  'only',
  'library',
  'release',
  'edition',
  'official',
  'most-linked',
  'original',
])
export type MusicBrainzIdPassStep = z.infer<typeof MusicBrainzIdPassStepSchema>

export const MusicBrainzIdPassSelectionStateSchema = z.enum([
  /** The library holds no ID for this service and kind: `value` becomes the working ID. */
  'new',
  /** The library's own ID is among the candidates. Nothing is written to the library. */
  'confirmed',
  /** The library's own ID is not among the candidates. Nothing is written; the case is listed. */
  'conflict',
  /** An earlier run selected the same ID. Nothing is written. */
  'kept',
  /** An earlier run selected a different ID: the working ID moves to `value`. */
  'replaced',
])
export type MusicBrainzIdPassSelectionState = z.infer<
  typeof MusicBrainzIdPassSelectionStateSchema
>

export const MusicBrainzIdPassSelectionSchema = z.object({
  service,
  kind,
  state: MusicBrainzIdPassSelectionStateSchema,
  /** The selected ID; for `conflict`, null. */
  value: value.nullable(),
  decidedBy: MusicBrainzIdPassStepSchema.nullable(),
  /** The candidate that supplies `value`. */
  candidate: MusicBrainzIdPassCandidateSchema.nullable(),
  /** Every distinct candidate value for this service and kind. */
  candidateValues: z.array(value),
  /** What the item held before this run for this service and kind. */
  heldValues: z.array(value),
})
export type MusicBrainzIdPassSelection = z.infer<
  typeof MusicBrainzIdPassSelectionSchema
>

/** What the pass decides for one item. Persisting it is a separate step. */
export const MusicBrainzIdPassDecisionSchema = z.object({
  kind: MusicBrainzIdPassItemKindSchema,
  id: z.string().min(1),
  inLibrary: z.boolean(),
  basis: MusicBrainzIdPassBasisSchema.nullable(),
  identity: MusicBrainzIdPassMatchSchema.nullable(),
  unresolved: MusicBrainzIdPassUnresolvedSchema.nullable(),
  /** Every candidate of the identified entity, stored as evidence. Empty when unresolved. */
  evidence: z.array(MusicBrainzIdPassCandidateSchema),
  selections: z.array(MusicBrainzIdPassSelectionSchema),
})
export type MusicBrainzIdPassDecision = z.infer<
  typeof MusicBrainzIdPassDecisionSchema
>

/** One window of one kind of item. `after` is the last item ID of the previous window. */
export const MusicBrainzIdPassWindowSchema = z.object({
  runId: z.string().min(1).max(100),
  kind: MusicBrainzIdPassItemKindSchema,
  after: z.string().nullable(),
  limit: z.number().int().min(1).max(20000),
  /** Accept an exact, unique name match for an item whose IDs MusicBrainz does not know. */
  nameFallback: z.boolean(),
})
export type MusicBrainzIdPassWindow = z.infer<
  typeof MusicBrainzIdPassWindowSchema
>

/** Most items one page of marked items holds, as many as one lookup accepts. */
export const MUSICBRAINZ_ID_PASS_PAGE_LIMIT = 200

/** Most marks one page reads, so its job's options stay small. */
export const MUSICBRAINZ_ID_PASS_PAGE_MARK_LIMIT = 1000

/**
 * One page of items of one kind marked since they were added or gained an
 * identifier, looked up through the MusicBrainz lookup service. The held-MBID
 * rule is on and name fallback off; unlike a window with `heldMbid`, a page
 * writes every decision, which is what a normal run and a held-MBID run write
 * together. `marks` are the keys of the marks the page read, removed when it
 * is written.
 */
export const MusicBrainzIdPassPageSchema = z.object({
  runId: MusicBrainzIdPassWindowSchema.shape.runId,
  kind: MusicBrainzIdPassItemKindSchema,
  ids: z.array(z.string().min(1)).min(1).max(MUSICBRAINZ_ID_PASS_PAGE_LIMIT),
  nameFallback: z.literal(false),
  heldMbid: z.literal(true),
  marks: z
    .array(z.number().int().positive())
    .min(1)
    .max(MUSICBRAINZ_ID_PASS_PAGE_MARK_LIMIT),
})
export type MusicBrainzIdPassPage = z.infer<typeof MusicBrainzIdPassPageSchema>
