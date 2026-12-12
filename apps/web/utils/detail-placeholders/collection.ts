import type { z } from 'zod'
import { CollectionSummarySchema } from '@repo/schemas/collections'
import type { MediaScope } from '../media-scope'
import {
  pageItems,
  property,
  type PlaceholderKind,
} from '../detail-placeholder'

/**
 * A collection's name and series identity. The member count depends on the
 * table's library scope and the links on its visible columns, so both are
 * left out.
 */
const CollectionPlaceholderSchema = CollectionSummarySchema.pick({
  id: true,
  name: true,
  series: true,
})
export type CollectionPlaceholder = z.infer<typeof CollectionPlaceholderSchema>

function collectionPlaceholder(
  mediaType: MediaScope,
): PlaceholderKind<CollectionPlaceholder> {
  return {
    resource: `${mediaType}-collection`,
    schema: CollectionPlaceholderSchema,
    sources: [
      {
        queryKey: ['playlists', 'browse', { library: `${mediaType}s` }],
        rows: (data) =>
          pageItems(data).map((row) => property(row, 'collection')),
      },
      { queryKey: [`${mediaType}-collections`, 'browse'], rows: pageItems },
    ],
  }
}

/** Where a collection's row is cached: the Collections table of its library. */
export const collectionPlaceholders: Record<
  MediaScope,
  PlaceholderKind<CollectionPlaceholder>
> = {
  album: collectionPlaceholder('album'),
  film: collectionPlaceholder('film'),
}
