import { z } from 'zod'
import { JsonValueSchema } from './common'
import { AlbumProviderDetailsSchema } from './album-provider-details'

export const MusicBrainzCoreAlbumDataSchema = z.object({
  groupId: z.uuid(),
  releaseId: z.uuid().optional(),
  revision: z.string(),
  snapshotDate: z.iso.date(),
  details: AlbumProviderDetailsSchema.nullable(),
  record: JsonValueSchema,
  editions: z.array(
    z.object({
      id: z.uuid(),
      title: z.string(),
      disambiguation: z.string().optional(),
    }),
  ),
  nextPage: z.number().int().positive().nullable(),
  detailCoverage: z.enum(['reference-record', 'expanded']),
})

export type MusicBrainzCoreAlbumData = z.infer<
  typeof MusicBrainzCoreAlbumDataSchema
>
