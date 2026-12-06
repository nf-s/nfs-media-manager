import { z } from 'zod'
import { DirectionSchema, PaginationQuerySchema } from './common'
import { SourceNavigationLinkSchema } from './tags'
import { CatalogScopeQuerySchema } from './catalog'

const sourceId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/)
  .max(100)
const seriesType = z.string().trim().min(1).max(100)

export const CollectionBrowseFiltersSchema = z.object({
  sources: z
    .string()
    .max(500)
    .refine((value) =>
      value.split(',').every((id) => sourceId.safeParse(id).success),
    )
    .optional(),
  /** Series types, comma separated. A collection matches any of them. */
  seriesType: z
    .string()
    .max(1000)
    .transform((value) => [...new Set(value.split(',').map((t) => t.trim()))])
    .pipe(z.array(seriesType).min(1).max(50))
    .optional(),
})
export type CollectionBrowseFilters = z.infer<
  typeof CollectionBrowseFiltersSchema
>

const collectionSource = z.object({
  id: sourceId,
  label: z.string(),
})

export const CollectionBrowseOptionsSchema = z.object({
  sources: z.array(collectionSource),
  seriesTypes: z.array(seriesType),
})
export type CollectionSource = z.infer<typeof collectionSource>

export const collectionSourcesByMedia: Record<
  'album' | 'film',
  CollectionSource[]
> = {
  album: [
    { id: 'musicbrainz-core', label: 'MusicBrainz Core' },
    { id: 'musicbrainz', label: 'MusicBrainz live' },
    { id: 'discogs', label: 'Discogs' },
  ],
  film: [
    { id: 'tmdb', label: 'TMDb' },
    { id: 'nfo', label: 'NFO' },
  ],
}

export const CollectionSummarySchema = z.object({
  inLibrary: z.boolean().optional(),
  id: z.string(),
  name: z.string(),
  sourceLinks: z.array(SourceNavigationLinkSchema).default([]),
  sources: z.array(collectionSource).optional(),
  series: z
    .object({
      id: z.string(),
      type: seriesType,
      entityType: z.string().optional(),
    })
    .optional(),
  /** Unknown for a series listed without a collection. */
  createdAt: z.string().datetime().nullable(),
  seriesImportState: z.enum(['saved', 'imported']).optional(),
  sourceMemberCount: z.int().nonnegative().optional(),
})

export const CollectionQuerySchema = PaginationQuerySchema.extend({
  ...CatalogScopeQuerySchema.shape,
  q: z.string().trim().max(200).optional(),
  size: PaginationQuerySchema.shape.size.default(100),
  direction: DirectionSchema.default('asc'),
  includeSources: z.enum(['true', 'false']).optional(),
})
export type CollectionQuery = z.infer<typeof CollectionQuerySchema>

export const CollectionItemSchema = z.object({
  id: z.string(),
  position: z.number().int().nonnegative(),
  title: z.string(),
  artworkUrl: z.string().nullable(),
  releaseDate: z.string().datetime().nullable(),
  source: z.string().nullable(),
  dateAdded: z.string().datetime().nullable(),
})
