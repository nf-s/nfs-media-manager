import { z } from 'zod'
import {
  DirectionSchema,
  PaginatedDataSchema,
  PaginationQuerySchema,
} from './common'

export const PlaylistListsQuerySchema = PaginationQuerySchema.extend({
  q: z.string().trim().max(200).optional(),
  sortBy: z.enum(['shared', 'name']).default('shared'),
  direction: DirectionSchema.default('desc'),
  listId: z.string().trim().min(1).max(200).optional(),
})
export type PlaylistListsQuery = z.infer<typeof PlaylistListsQuerySchema>

const ListSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string().nullable(),
  shared: z.number().int().positive(),
})
export type PlaylistList = z.infer<typeof ListSchema>

const AlbumSchema = z.object({
  id: z.string(),
  title: z.string(),
  artists: z.array(z.string()),
})

export const PlaylistListsPageSchema = z.discriminatedUnion('kind', [
  PaginatedDataSchema(ListSchema).extend({ kind: z.literal('lists') }),
  PaginatedDataSchema(AlbumSchema).extend({ kind: z.literal('albums') }),
])
export type PlaylistListsPage = z.infer<typeof PlaylistListsPageSchema>
