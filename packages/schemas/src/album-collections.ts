import { z } from 'zod'
import { AlbumAdmissionProviderSchema } from './album-admission'
import { MusicBrainzCoreSeriesCreditsSchema } from './album-artist-credits'
import { BrowseCountSchema, BrowsePageSliceSchema } from './browse'
import { BrowseEligibilityQuerySchema } from './catalog'
import { PaginatedDataSchema } from './common'
import {
  CollectionBrowseFiltersSchema,
  CollectionItemSchema,
  CollectionQuerySchema,
  CollectionSummarySchema,
} from './collections'
import { AlbumListItemSchema } from './media'
import {
  SeriesMemberMatchSchema,
  SeriesMemberRosterPageSchema,
  SeriesMembersQuerySchema,
} from './musicbrainz-series-directory'

export const ALBUM_COLLECTION_SCAN_TASK = 'album-collection-scan'
export const AlbumCollectionScanProvidersSchema = z.object({
  providers: z.array(z.object({ id: z.string(), label: z.string() })),
})
export const AlbumCollectionScanJobSchema = z.object({
  jobId: z.string().min(1),
})
export const AlbumCollectionScanInputSchema = z.object({
  provider: z.string().trim().min(1).max(100),
})

export function discogsListId(value: string) {
  const url = URL.canParse(value) ? new URL(value) : undefined
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port
  )
    return undefined
  const pattern =
    url.hostname === 'api.discogs.com'
      ? /^\/lists\/([1-9]\d*)\/?$/
      : /^(?:\/[a-z]{2}(?:-[A-Za-z]{2})?)?\/lists\/(?:[^/]+\/)?([1-9]\d*)\/?$/
  if (
    !['www.discogs.com', 'discogs.com', 'api.discogs.com'].includes(
      url.hostname,
    )
  )
    return undefined
  const id = pattern.exec(url.pathname)?.[1]
  return id && Number.isSafeInteger(Number(id)) ? id : undefined
}

export const ImportDiscogsListInputSchema = z.object({
  url: z
    .string()
    .trim()
    .max(2048)
    .refine(
      (value) => discogsListId(value) !== undefined,
      'Enter a Discogs list URL.',
    ),
})
export const ImportDiscogsListResultSchema =
  AlbumCollectionScanJobSchema.extend({
    collectionId: z.string().min(1),
  })

export const AlbumCollectionSummarySchema = CollectionSummarySchema.extend({
  albumCount: z.number().int().nonnegative(),
})
export type AlbumCollectionSummary = z.infer<
  typeof AlbumCollectionSummarySchema
>

export const AlbumCollectionBrowseSortSchema = z.enum([
  'name',
  'albumCount',
  'createdAt',
])
export type AlbumCollectionBrowseSort = z.infer<
  typeof AlbumCollectionBrowseSortSchema
>

export const AlbumCollectionBrowseQuerySchema = CollectionQuerySchema.extend({
  ...BrowseEligibilityQuerySchema.shape,
  ...CollectionBrowseFiltersSchema.shape,
  includeLibraryMembership: z.enum(['true', 'false']).optional(),
  sortBy: AlbumCollectionBrowseSortSchema.default('name'),
})
export type AlbumCollectionBrowseQuery = z.infer<
  typeof AlbumCollectionBrowseQuerySchema
>

export const AlbumCollectionBrowsePageSchema = BrowsePageSliceSchema(
  AlbumCollectionSummarySchema,
).extend({ totalCount: BrowseCountSchema.shape.totalCount.optional() })
export type AlbumCollectionBrowsePage = z.infer<
  typeof AlbumCollectionBrowsePageSchema
>

export const AlbumCollectionSortSchema = z.enum([
  'position',
  'sourceNumber',
  'title',
  'artists',
  'releaseDate',
  'durationSec',
  'source',
  'dateAdded',
])
export type AlbumCollectionSort = z.infer<typeof AlbumCollectionSortSchema>

export const albumMetadataProviders: string[] =
  AlbumAdmissionProviderSchema.options
const metadataProvider = z
  .string()
  .refine((id) => albumMetadataProviders.includes(id))

export const AlbumCollectionQuerySchema = CollectionQuerySchema.extend({
  sortBy: AlbumCollectionSortSchema.default('position'),
  spotifyLink: z.literal('missing').optional(),
  metadataProvider: metadataProvider.optional(),
  metadataStatus: z.enum(['have', 'missing', 'review', 'failed']).optional(),
})
export type AlbumCollectionQuery = z.infer<typeof AlbumCollectionQuerySchema>

export const AlbumCollectionRosterQuerySchema = AlbumCollectionQuerySchema.omit(
  {
    size: true,
    includeSources: true,
    spotifyLink: true,
  },
).extend(SeriesMembersQuerySchema.shape)
export type AlbumCollectionRosterQuery = z.infer<
  typeof AlbumCollectionRosterQuerySchema
>

export const AlbumCollectionItemSchema = CollectionItemSchema.extend({
  issueProviders: z.array(metadataProvider).optional(),
  artists: z.array(z.string()),
  partialReleaseDate: z
    .string()
    .regex(/^\d{4}(?:-\d{2})?$/)
    .optional(),
  sourceArtistCredits: MusicBrainzCoreSeriesCreditsSchema.optional(),
  seriesMember: SeriesMemberMatchSchema.optional(),
  durationSec: z.number().int().nonnegative().nullable(),
  /**
   * The member as Albums Browse shows it; null for a member without a saved
   * album, such as a series member that matches none.
   */
  browseItem: AlbumListItemSchema.nullable(),
})
export type AlbumCollectionItem = z.infer<typeof AlbumCollectionItemSchema>

export const AlbumCollectionRosterPageSchema =
  SeriesMemberRosterPageSchema.pick({
    page: true,
    pageSize: true,
    total: true,
  }).extend({
    sourceTotal: SeriesMemberRosterPageSchema.shape.total,
    items: z
      .array(
        AlbumCollectionItemSchema.extend({
          seriesMember: SeriesMemberMatchSchema,
        }),
      )
      .max(50),
  })
export type AlbumCollectionRosterPage = z.infer<
  typeof AlbumCollectionRosterPageSchema
>

export const AlbumCollectionDetailSchema = AlbumCollectionSummarySchema.extend({
  items: PaginatedDataSchema(AlbumCollectionItemSchema),
})
export type AlbumCollectionDetail = z.infer<typeof AlbumCollectionDetailSchema>

export const AlbumCollectionSpotifyJobQuerySchema = CollectionQuerySchema.omit({
  page: true,
  size: true,
  direction: true,
  includeSources: true,
})
export type AlbumCollectionSpotifyJobQuery = z.infer<
  typeof AlbumCollectionSpotifyJobQuerySchema
>

const collectionAlbumIds = z.array(z.string().min(1).max(200))

export const QueueAlbumCollectionSpotifyJobsSchema = z.object({
  query: AlbumCollectionSpotifyJobQuerySchema,
  selection: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('explicit'),
      ids: collectionAlbumIds.min(1).max(30000),
    }),
    z.object({
      kind: z.literal('matching'),
      excludedIds: collectionAlbumIds.max(30000),
    }),
  ]),
  expectedCount: z.number().int().min(1).max(30000),
  confirmBroadRun: z.boolean().default(false),
  batchId: z.string().uuid(),
})
export type QueueAlbumCollectionSpotifyJobs = z.infer<
  typeof QueueAlbumCollectionSpotifyJobsSchema
>

export const AlbumCollectionActivitySchema = z.object({
  counts: z
    .object({
      all: z.int().nonnegative(),
      outside: z.int().nonnegative(),
      library: z.int().nonnegative(),
    })
    .optional(),
  scanJobId: z.string().nullable(),
  batchId: z.string().nullable(),
  paused: z.boolean(),
  additions: z
    .array(z.object({ id: z.string(), title: z.string(), jobId: z.string() }))
    .optional(),
})
export type AlbumCollectionActivity = z.infer<
  typeof AlbumCollectionActivitySchema
>
export const AlbumCollectionMetadataInputSchema = z.object({
  query: AlbumCollectionQuerySchema.omit({
    page: true,
    size: true,
    includeSources: true,
  }),
  selection: QueueAlbumCollectionSpotifyJobsSchema.shape.selection,
  providers: z.array(metadataProvider).max(albumMetadataProviders.length),
  limit: z.enum(['25', '100', 'all']),
})
export type AlbumCollectionMetadataInput = z.infer<
  typeof AlbumCollectionMetadataInputSchema
>
const metadataCount = z.number().int().nonnegative()
export const AlbumCollectionMetadataPreviewSchema = z.object({
  total: metadataCount,
  outsideCount: metadataCount,
  providers: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      have: metadataCount,
      missing: metadataCount,
      eligible: metadataCount,
    }),
  ),
  items: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      artists: z.array(z.string()),
      position: metadataCount,
      inLibrary: z.boolean(),
      have: z.array(z.string()),
      eligible: z.array(z.string()),
      queued: z.array(z.string()),
      failed: z.array(z.string()),
      review: z.array(z.string()),
      blocked: z.array(z.object({ provider: z.string(), reason: z.string() })),
    }),
  ),
  jobCount: metadataCount,
  albumCount: metadataCount,
  paidCount: metadataCount,
  token: z.string().length(64),
})
export type AlbumCollectionMetadataPreview = z.infer<
  typeof AlbumCollectionMetadataPreviewSchema
>
export const QueueAlbumCollectionMetadataSchema =
  AlbumCollectionMetadataInputSchema.extend({
    providers: AlbumCollectionMetadataInputSchema.shape.providers.min(1),
    token: AlbumCollectionMetadataPreviewSchema.shape.token,
    batchId: z.string().uuid(),
    confirmBroadRun: z.boolean().default(false),
  })
export type QueueAlbumCollectionMetadata = z.infer<
  typeof QueueAlbumCollectionMetadataSchema
>
export const AlbumCollectionMetadataPauseSchema = z.object({
  batchId: z.string().uuid(),
  paused: z.boolean(),
})
