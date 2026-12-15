import { z } from 'zod'
import { AlbumRymUrlSchema } from './album-urls'

export const VerifiedRymReleaseSchema = AlbumRymUrlSchema.refine((value) => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return url.pathname.startsWith('/release/') && !url.search && !url.hash
}, 'Enter a Rate Your Music release URL without query parameters.')
export const AlbumAdmissionConfirmationSchema = z.object({
  jobId: z.string().min(1).max(200),
  url: VerifiedRymReleaseSchema,
})
export type AlbumAdmissionConfirmation = z.infer<
  typeof AlbumAdmissionConfirmationSchema
>

export const ALBUM_ADMISSION_METADATA_TASK = 'album-admission-metadata'
export const AlbumAdmissionProviderSchema = z.enum([
  'spotify',
  'musicbrainz',
  'discogs',
  'lastfm',
  'serply',
])
export const AlbumAdmissionStageSchema = z.enum([
  'core',
  'spotify',
  'core-after-spotify',
  'musicbrainz',
  'discogs',
  'lastfm',
  'serply',
])
export const AlbumAdmissionStepSchema = z.object({
  stage: AlbumAdmissionStageSchema,
  status: z.enum(['saved', 'skipped', 'review', 'failed', 'cancelled']),
  childJobId: z.string().optional(),
  message: z.string().optional(),
})
export const AlbumAdmissionStateSchema = z.object({
  steps: z.array(AlbumAdmissionStepSchema),
  waitingFor: z.string().optional(),
  confirmedRymJobId: z.string().optional(),
})
export const AlbumAdmissionOptionsSchema = z.object({
  albumId: z.string().min(1),
  albumAdmission: AlbumAdmissionStateSchema,
})
export const AlbumAdmissionAddressSchema = z.object({
  referenceType: z.string(),
  externalId: z.string(),
})
