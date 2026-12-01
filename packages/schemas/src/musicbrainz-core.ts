import { z } from 'zod'

export const MusicBrainzCoreKindSchema = z.enum(['album', 'track', 'artist'])
export const MusicBrainzCoreReferenceTypeSchema = z.enum([
  'release',
  'release-group',
  'recording',
  'artist',
])
export const musicBrainzIdPattern =
  /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
export const MusicBrainzIdSchema = z
  .string()
  .regex(musicBrainzIdPattern)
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

const MusicBrainzCoreRedirectSchema = MusicBrainzCoreSelectionSchema.extend({
  canonicalId: MusicBrainzIdSchema,
})
export type MusicBrainzCoreRedirect = z.infer<
  typeof MusicBrainzCoreRedirectSchema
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
  redirects: z.array(MusicBrainzCoreRedirectSchema).max(6).optional(),
})
export const MusicBrainzCoreStateSchema = z.object({
  status: z.enum(['automatic', 'manual', 'dismissed']),
  evidence: MusicBrainzCoreEvidenceSchema,
  updatedAt: z.string().datetime(),
})
export type MusicBrainzCoreState = z.infer<typeof MusicBrainzCoreStateSchema>

export const MusicBrainzCoreAlbumPinSchema = z.object({
  groupId: MusicBrainzIdSchema,
  releaseId: MusicBrainzIdSchema.optional(),
  revision: z.string().min(1),
  snapshotDate: z.iso.date(),
  mirrorCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/i)
    .optional(),
})
export const MusicBrainzCoreAlbumImportSchema =
  MusicBrainzCoreAlbumPinSchema.extend({ updatedAt: z.iso.datetime() })
export type MusicBrainzCoreAlbumPin = z.infer<
  typeof MusicBrainzCoreAlbumPinSchema
>

const MusicBrainzRecordingChoiceSchema = z.object({
  externalId: MusicBrainzIdSchema,
  manual: z.boolean().default(false),
  updatedAt: z.string().datetime(),
})

export const MusicBrainzRecordingIdentitySchema =
  MusicBrainzRecordingChoiceSchema.extend({ provider: z.string().min(1) })

export const MusicBrainzCoreSeriesMembershipSchema = z.object({
  id: MusicBrainzIdSchema,
  name: z.string().trim().min(1),
  position: z.number().int().nonnegative(),
})

export const CoreAlbumAddressSchema = z.object({
  service: z.enum(['discogs', 'lastfm', 'rym', 'spotify', 'tidal']),
  referenceType: z.enum(['master', 'release', 'url', 'rym-url', 'album']),
  externalId: z.string().min(1),
  url: z.url(),
  scope: z.enum(['release-group', 'release']),
  musicBrainzId: MusicBrainzIdSchema,
})
export type CoreAlbumAddress = z.infer<typeof CoreAlbumAddressSchema>

export const coreAlbumAddressServiceNames: Record<
  CoreAlbumAddress['service'],
  string
> = {
  discogs: 'Discogs',
  lastfm: 'Last.fm',
  rym: 'Rate Your Music',
  spotify: 'Spotify',
  tidal: 'TIDAL',
}

const CoreAlbumProviderAddressSchema = CoreAlbumAddressSchema.extend({
  provider: z.string(),
})

export const MusicBrainzSourcesSchema = z.object({
  core: MusicBrainzCoreStateSchema.nullable(),
  coreImport: MusicBrainzCoreAlbumImportSchema.nullable().optional(),
  coreAlbum: MusicBrainzCoreAlbumPinSchema.nullable().optional(),
  coreAlbumAddresses: z.array(CoreAlbumAddressSchema).optional(),
  coreProviderAddresses: z.array(CoreAlbumProviderAddressSchema).optional(),
  coreSeries: z.array(MusicBrainzCoreSeriesMembershipSchema).optional(),
  liveRecording: MusicBrainzRecordingChoiceSchema.nullable(),
  recording: MusicBrainzRecordingIdentitySchema.nullable().optional(),
  liveReadAt: z.string().datetime().nullable().optional(),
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
