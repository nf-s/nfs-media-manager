import { z } from 'zod'
import { MediaTypeSchema } from '@repo/schemas/common'
import { TagHierarchyNodeSchema, TagSchema } from '@repo/schemas/tags'
import { parseTagDetailId } from '../detail-inspector'
import {
  listAt,
  pageItems,
  property,
  type PlaceholderKind,
} from '../detail-placeholder'

/** A row of the All or Hidden tags table: every header fact but the subtag count. */
const TagRowPlaceholderSchema = TagSchema.pick({
  mediaType: true,
  id: true,
  name: true,
  mediaCount: true,
  trackCount: true,
  sourceCount: true,
  hidden: true,
})
/** A node of the tag hierarchy, with its answer's media type: no track or source count. */
const TagNodePlaceholderSchema = TagHierarchyNodeSchema.pick({
  id: true,
  name: true,
  hidden: true,
  mediaCount: true,
}).extend({ mediaType: MediaTypeSchema })

const TagPlaceholderSchema = z.union([
  TagRowPlaceholderSchema,
  TagNodePlaceholderSchema,
])
export type TagPlaceholder = z.infer<typeof TagPlaceholderSchema>

/**
 * Where a tag's row is cached: the All and Hidden tags tables and the tag
 * hierarchy. The detail's ID is the drawer's, `album:<id>` or `film:<id>`.
 */
export const tagPlaceholder: PlaceholderKind<TagPlaceholder> = {
  resource: 'tag',
  schema: TagPlaceholderSchema,
  matches: (raw, id) => {
    const target = parseTagDetailId(id)
    return (
      target !== null &&
      property(raw, 'mediaType') === target.mediaType &&
      property(raw, 'id') === target.id
    )
  },
  sources: [
    { queryKey: ['tags', 'virtual'], rows: pageItems },
    {
      queryKey: ['tags', 'hierarchy'],
      rows: (data) => {
        const mediaType = property(data, 'mediaType')
        return listAt(data, 'nodes').map((node) =>
          typeof node === 'object' && node !== null
            ? { ...node, mediaType }
            : node,
        )
      },
    },
  ],
}
