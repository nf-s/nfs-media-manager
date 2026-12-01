import { z } from 'zod'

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
export type SeriesDirectoryQuery = z.infer<typeof SeriesDirectoryQuerySchema>
export type SeriesDirectoryDump = z.infer<typeof SeriesDirectoryDumpSchema>
