import { z } from 'zod'
import { MusicBrainzIdSchema } from './musicbrainz-core'
import {
  MusicBrainzIdPassItemKindSchema,
  MusicBrainzIdPassItemSchema,
  MusicBrainzIdPassResolutionSchema,
} from './musicbrainz-id-pass'
import {
  MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT,
  MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
  MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS,
  MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS,
  MUSICBRAINZ_LOCAL_LOOKUP_TIMEOUT_MS,
  MusicBrainzLocalLookupUnavailableSchema,
} from './musicbrainz-local'

/*
 * The ID pass lookup of the MusicBrainz lookup service. It lives apart from
 * `musicbrainz-local`, which `musicbrainz-id-pass` imports: building it there
 * on the ID pass's schemas would make the two modules import each other.
 */

/** Most items one ID pass lookup accepts. */
export const MUSICBRAINZ_LOCAL_ID_PASS_ITEM_LIMIT =
  MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT

/**
 * One ID pass lookup: items of one kind, each once, as the ID pass reads them
 * from the library, and a deadline.
 */
export const MusicBrainzLocalIdPassLookupRequestSchema = z
  .object({
    kind: MusicBrainzIdPassItemKindSchema,
    items: z
      .array(MusicBrainzIdPassItemSchema)
      .min(1)
      .max(MUSICBRAINZ_LOCAL_ID_PASS_ITEM_LIMIT)
      .refine(
        (items) => new Set(items.map((item) => item.id)).size === items.length,
        { message: 'Give each item once' },
      ),
    timeoutMs: z
      .number()
      .int()
      .min(MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS)
      .max(MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS)
      .default(MUSICBRAINZ_LOCAL_LOOKUP_TIMEOUT_MS),
  })
  .refine(
    (request) => request.items.every((item) => item.kind === request.kind),
    {
      message: 'Every item must be of the lookup kind',
    },
  )
export type MusicBrainzLocalIdPassLookupRequest = z.infer<
  typeof MusicBrainzLocalIdPassLookupRequestSchema
>

/** A recording's name, disambiguation and length (ms), for the held-MBID rule. */
export const MusicBrainzLocalIdPassRecordingSchema = z.object({
  mbid: MusicBrainzIdSchema,
  name: z.string(),
  comment: z.string(),
  length: z.number().int().nullable(),
})
export type MusicBrainzLocalIdPassRecording = z.infer<
  typeof MusicBrainzLocalIdPassRecordingSchema
>

/**
 * The answer to an ID pass lookup. `ok` has one resolution per item, in item
 * order: what the local database knows of it, not a decision. `recordings`
 * holds the facts of every recording that a track whose IDs reach several
 * recordings reaches. `unavailable` means nothing was answered.
 */
export const MusicBrainzLocalIdPassLookupResultSchema = z.discriminatedUnion(
  'status',
  [
    z.object({
      status: z.literal('ok'),
      exportName: z.string(),
      elapsedMs: z.number().int().nonnegative(),
      resolutions: z.array(MusicBrainzIdPassResolutionSchema),
      recordings: z.array(MusicBrainzLocalIdPassRecordingSchema),
    }),
    MusicBrainzLocalLookupUnavailableSchema,
  ],
)
export type MusicBrainzLocalIdPassLookupResult = z.infer<
  typeof MusicBrainzLocalIdPassLookupResultSchema
>

/** The service's answer to `POST /v1/id-pass`. */
export const MusicBrainzLocalIdPassServiceAnswerSchema = z.object({
  contractVersion: z.literal(MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION),
  result: MusicBrainzLocalIdPassLookupResultSchema,
})
export type MusicBrainzLocalIdPassServiceAnswer = z.infer<
  typeof MusicBrainzLocalIdPassServiceAnswerSchema
>
