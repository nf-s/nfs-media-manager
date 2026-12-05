import { z } from 'zod'
import { CatalogScopeQuerySchema, LibraryScopeSchema } from './catalog'
import { LIBRARY_PLAYLIST_SELECTION_MAX } from './library-playlists'

export const BrowseSourceTargetSchema = z.enum([
  'tracks',
  'albums',
  'artists',
  'films',
  'mixes',
  'albums/collections',
  'tracks/playlists',
  'albums/playlists',
  'films/playlists',
  'mixes/playlists',
])
export const BrowseSourceActionSchema = z.enum(['scrape', 'members', 'sync'])

const ItemIds = z
  .array(
    z
      .string()
      .min(1)
      .max(200)
      .refine((id) => !id.includes('\0')),
  )
  .max(LIBRARY_PLAYLIST_SELECTION_MAX)
const SourceId = z.string().min(1).max(60)

export const BrowseSourcePreviewInputSchema = z
  .object({
    target: BrowseSourceTargetSchema,
    action: BrowseSourceActionSchema.optional(),
    ids: ItemIds.nonempty(),
    libraryScope: LibraryScopeSchema.optional(),
    catalogScope: CatalogScopeQuerySchema.optional(),
  })
  .strict()

const ReviewedSource = z.object({ id: SourceId, ids: ItemIds })

export const BrowseSourcePreviewSchema = z.object({
  ids: ItemIds,
  titles: z.record(z.string(), z.string()),
  sources: z.array(
    ReviewedSource.extend({
      label: z.string(),
      description: z.string(),
      actionLabel: z.string().optional(),
    }),
  ),
})

export const BrowseSourceQueueInputSchema =
  BrowseSourcePreviewInputSchema.extend({
    submission: z.uuid().optional(),
    sources: z
      .array(ReviewedSource.extend({ ids: ItemIds.nonempty() }))
      .min(1)
      .max(7),
  })

export const BrowseSourceQueueSchema = z.object({
  batchId: z.string(),
  sources: z.array(ReviewedSource.extend({ jobIds: z.array(z.string()) })),
  warnings: z.array(z.string()),
})

export type BrowseSourceTarget = z.infer<typeof BrowseSourceTargetSchema>
export type BrowseSourceAction = z.infer<typeof BrowseSourceActionSchema>
export type BrowseSourcePreviewInput = z.infer<
  typeof BrowseSourcePreviewInputSchema
>
export type BrowseSourcePreview = z.infer<typeof BrowseSourcePreviewSchema>
export type BrowseSourceQueueInput = z.infer<
  typeof BrowseSourceQueueInputSchema
>
export type BrowseSourceQueue = z.infer<typeof BrowseSourceQueueSchema>

/** A worker request may create a few individually validated tasks or a larger bulk insert. */
export function browseSourceQueueChunkSize(
  { target, action }: Pick<BrowseSourcePreviewInput, 'target' | 'action'>,
  sourceId: string,
) {
  const kind = action === 'members' ? target.split('/')[0] : target
  if (
    action === 'sync' ||
    kind === 'artists' ||
    kind === 'mixes' ||
    kind === 'albums/collections' ||
    (kind === 'albums' && sourceId === 'sonovault')
  )
    return 16
  if (kind === 'tracks' && (sourceId === 'lastfm' || sourceId === 'sonovault'))
    return 2_000
  return 500
}
