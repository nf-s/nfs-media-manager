import { z } from 'zod'

export const MusicBrainzCoreKindSchema = z.enum(['album', 'track', 'artist'])
export const MusicBrainzCoreReferenceTypeSchema = z.enum([
  'release',
  'release-group',
  'recording',
  'artist',
])
export const MusicBrainzIdSchema = z
  .string()
  .regex(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i)
  .transform((id) => id.toLowerCase())
export const MusicBrainzCoreScopeSchema = z.object({
  kind: MusicBrainzCoreKindSchema,
  id: z.string().min(1).max(500),
})
export type MusicBrainzCoreScope = z.infer<typeof MusicBrainzCoreScopeSchema>

export const MusicBrainzCoreSelectionSchema = z
  .object({
    referenceType: MusicBrainzCoreReferenceTypeSchema,
    externalId: MusicBrainzIdSchema,
  })
  .strict()
export type MusicBrainzCoreSelection = z.infer<
  typeof MusicBrainzCoreSelectionSchema
>

export const MusicBrainzCoreEvidenceSchema = z.object({
  revision: z.string(),
  snapshotDate: z.string(),
  matchedBy: z.string(),
  comparison: z
    .object({
      title: z.string(),
      sourceTitle: z.string(),
      artists: z.array(z.string()),
      sourceArtists: z.array(z.string()),
      releaseDate: z.string().optional(),
      sourceDate: z.string().optional(),
      durationSec: z.number().nonnegative().optional(),
      sourceDurationSec: z.number().nonnegative().optional(),
    })
    .optional(),
  identities: z.array(
    z.object({
      provider: z.string(),
      referenceType: z.string(),
      externalId: z.string(),
    }),
  ),
})
export const MusicBrainzCoreStateSchema = z.object({
  status: z.enum(['automatic', 'manual', 'dismissed']),
  evidence: MusicBrainzCoreEvidenceSchema,
  updatedAt: z.string().datetime(),
})
export type MusicBrainzCoreState = z.infer<typeof MusicBrainzCoreStateSchema>

export const MusicBrainzSourcesSchema = z.object({
  core: MusicBrainzCoreStateSchema.nullable(),
  liveRecording: z
    .object({
      externalId: MusicBrainzIdSchema,
      manual: z.boolean().default(false),
      updatedAt: z.string().datetime(),
    })
    .nullable(),
})

export const MusicBrainzSourceActionSchema = z.discriminatedUnion('action', [
  MusicBrainzCoreScopeSchema.extend({
    action: z.literal('choose-core'),
    selection: MusicBrainzCoreSelectionSchema,
  }).strict(),
  MusicBrainzCoreScopeSchema.extend({
    action: z.literal('dismiss-core'),
    updatedAt: z.string().datetime(),
  }).strict(),
  MusicBrainzCoreScopeSchema.extend({
    action: z.literal('choose-live-recording'),
    kind: z.literal('track'),
    externalId: MusicBrainzIdSchema,
  }).strict(),
])
