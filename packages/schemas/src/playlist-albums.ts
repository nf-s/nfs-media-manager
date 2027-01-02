import { z } from 'zod'
import {
  AlbumSimilarSourceSchema,
  COLLECTION_SIMILAR_LIMIT,
  COLLECTION_SIMILAR_SHARED_LIST_LIMIT,
  CollectionSimilarItemSchema,
} from './collection-similar'
import { TidalSimilarItemSchema } from './tidal'

export const PlaylistAlbumsQuerySchema = z.object({
  source: AlbumSimilarSourceSchema.default('lists'),
})

export const PlaylistAlbumEvidenceSchema = z.object({
  id: z.string(),
  title: z.string(),
  position: z.number().int().positive(),
})

const count = z.number().int().nonnegative()
export const PlaylistAlbumsSchema = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('lists'),
    items: z.array(CollectionSimilarItemSchema).max(COLLECTION_SIMILAR_LIMIT),
  }),
  z.object({
    source: z.literal('tidal'),
    albums: count,
    read: count,
    items: z
      .array(
        z.object({
          item: TidalSimilarItemSchema,
          links: count.positive(),
          evidence: z
            .array(PlaylistAlbumEvidenceSchema)
            .min(1)
            .max(COLLECTION_SIMILAR_SHARED_LIST_LIMIT),
        }),
      )
      .max(COLLECTION_SIMILAR_LIMIT),
  }),
])
export type PlaylistAlbums = z.infer<typeof PlaylistAlbumsSchema>
