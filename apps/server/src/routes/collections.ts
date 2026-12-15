import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import { z } from 'zod'
import {
  AlbumCollectionBrowsePageSchema,
  AlbumCollectionBrowseQuerySchema,
  AlbumCollectionDetailSchema,
  AlbumCollectionQuerySchema,
  AlbumCollectionActivitySchema,
  AlbumCollectionMetadataInputSchema,
  AlbumCollectionMetadataPreviewSchema,
  AlbumCollectionMetadataPauseSchema,
  QueueAlbumCollectionMetadataSchema,
  AlbumCollectionRosterPageSchema,
  AlbumCollectionRosterQuerySchema,
  AlbumCollectionScanProvidersSchema,
  AlbumCollectionScanJobSchema,
  AlbumCollectionScanInputSchema,
  ImportDiscogsListInputSchema,
  ImportDiscogsListResultSchema,
  QueueAlbumCollectionSpotifyJobsSchema,
} from '@repo/schemas/album-collections'
import { BrowseCountSchema } from '@repo/schemas/browse'
import { CollectionBrowseOptionsSchema } from '@repo/schemas/collections'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import {
  FilmCollectionBrowsePageSchema,
  FilmCollectionBrowseQuerySchema,
  FilmCollectionDetailSchema,
  FilmCollectionQuerySchema,
  FilmCollectionSummarySchema,
} from '@repo/schemas/film-collections'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware, mutationOriginMiddleware } from '@/middlewares/auth'
import {
  albumCollectionScanProviders,
  queueAlbumCollectionScan,
  queueDiscogsListImport,
} from '@/services/album-collection-scan'
import { getAlbumCollectionRoster } from '@/services/album-collection-roster'
import {
  albumCollectionActivity,
  pauseCollectionMetadata,
} from '@/services/album-collection-metadata'
import {
  countAlbumCollections,
  countFilmCollections,
  getAlbumCollection,
  getCollectionBrowseOptions,
  getFilmCollection,
  listAlbumCollectionBrowsePage,
  listFilmCollectionBrowsePage,
  queueAlbumCollectionSpotifyJobs,
  previewAlbumCollectionMetadata,
  queueAlbumCollectionMetadata,
} from '@/services/collections'

function readResponses<T extends z.ZodTypeAny>(description: string, schema: T) {
  return {
    200: {
      description,
      content: { 'application/json': { schema: createResponseSchema(schema) } },
    },
    401: jsonErrorResponse('Unauthorized'),
    422: validationErrorResponse,
  }
}

function collectionRoutes<
  BrowseQuery extends z.ZodObject,
  BrowsePage extends z.ZodTypeAny,
  DetailQuery extends z.ZodObject,
  Detail extends z.ZodTypeAny,
>(
  browseQuery: BrowseQuery,
  browsePage: BrowsePage,
  detailQuery: DetailQuery,
  detail: Detail,
) {
  return {
    browseOptions: createRoute({
      method: 'get',
      path: '/browse-options',
      middleware: [authMiddleware()],
      responses: readResponses(
        'Collection filter choices',
        CollectionBrowseOptionsSchema,
      ),
    }),
    browsePage: createRoute({
      method: 'get',
      path: '/browse-page',
      middleware: [authMiddleware()],
      request: { query: browseQuery },
      responses: readResponses(
        'Collection rows with a continuation indicator',
        browsePage,
      ),
    }),
    browseCount: createRoute({
      method: 'get',
      path: '/browse-count',
      middleware: [authMiddleware()],
      request: { query: browseQuery },
      responses: readResponses(
        'Exact count of stored collections matching the search',
        BrowseCountSchema,
      ),
    }),
    detail: createRoute({
      method: 'get',
      path: '/:id',
      middleware: [authMiddleware()],
      request: {
        params: z.object({ id: z.string().min(1) }),
        query: detailQuery,
      },
      responses: {
        ...readResponses(
          'Collection members, sorted before pagination with stored positions preserved',
          detail,
        ),
        404: jsonErrorResponse('Collection not found'),
      },
    }),
  }
}

const films = collectionRoutes(
  FilmCollectionBrowseQuerySchema,
  FilmCollectionBrowsePageSchema,
  FilmCollectionQuerySchema,
  FilmCollectionDetailSchema,
)
const albums = collectionRoutes(
  AlbumCollectionBrowseQuerySchema,
  AlbumCollectionBrowsePageSchema,
  AlbumCollectionQuerySchema,
  AlbumCollectionDetailSchema,
)

export const filmCollections: OpenAPIHono<AppEnv> = createOpenAPIApp()
  .openapi(
    createRoute({
      method: 'get',
      path: '/',
      middleware: [authMiddleware()],
      request: { query: FilmCollectionBrowseQuerySchema },
      responses: readResponses(
        'One page of stored collections containing library films',
        z.array(FilmCollectionSummarySchema),
      ),
    }),
    async (c) => {
      const query = c.req.valid('query')
      const page = await listFilmCollectionBrowsePage({
        ...query,
        includeSources: query.includeSources ?? 'true',
      })
      return generateJsonResponse(c, page.items, 200)
    },
  )
  .openapi(films.browseOptions, async (c) =>
    generateJsonResponse(c, await getCollectionBrowseOptions('film'), 200),
  )
  .openapi(films.browsePage, async (c) =>
    generateJsonResponse(
      c,
      await listFilmCollectionBrowsePage(c.req.valid('query')),
      200,
    ),
  )
  .openapi(films.browseCount, async (c) =>
    generateJsonResponse(
      c,
      await countFilmCollections(c.req.valid('query')),
      200,
    ),
  )
  .openapi(films.detail, async (c) =>
    generateJsonResponse(
      c,
      await getFilmCollection(c.req.valid('param').id, c.req.valid('query')),
      200,
    ),
  )

export const albumCollections: OpenAPIHono<AppEnv> = createOpenAPIApp()
  .openapi(
    createRoute({
      method: 'get',
      path: '/{id}/activity',
      middleware: [authMiddleware()],
      request: { params: z.object({ id: z.string().min(1).max(200) }) },
      responses: readResponses(
        'Latest collection scan and manual album batch',
        AlbumCollectionActivitySchema,
      ),
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await albumCollectionActivity(c.req.valid('param').id),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/{id}/metadata-preview',
      middleware: [authMiddleware(), mutationOriginMiddleware()],
      request: {
        params: z.object({ id: z.string().min(1).max(200) }),
        body: {
          required: true,
          content: {
            'application/json': { schema: AlbumCollectionMetadataInputSchema },
          },
        },
      },
      responses: {
        ...readResponses(
          'Review missing album metadata',
          AlbumCollectionMetadataPreviewSchema,
        ),
        404: jsonErrorResponse('Collection not found'),
        409: jsonErrorResponse('Collection selection changed'),
        429: jsonErrorResponse('Provider requests paused'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await previewAlbumCollectionMetadata(
          c.req.valid('param').id,
          c.req.valid('json'),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/{id}/metadata-jobs',
      middleware: [authMiddleware(), mutationOriginMiddleware()],
      request: {
        params: z.object({ id: z.string().min(1).max(200) }),
        body: {
          required: true,
          content: {
            'application/json': { schema: QueueAlbumCollectionMetadataSchema },
          },
        },
      },
      responses: {
        ...readResponses(
          'Queue the reviewed outside-library album lookups',
          EnrichmentResultSchema,
        ),
        404: jsonErrorResponse('Collection not found'),
        409: jsonErrorResponse('Collection selection changed'),
        429: jsonErrorResponse('Provider requests paused'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await queueAlbumCollectionMetadata(
          c.req.valid('param').id,
          c.req.valid('json'),
          c.get('user')?.id ?? null,
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/{id}/metadata-pause',
      middleware: [authMiddleware(), mutationOriginMiddleware()],
      request: {
        params: z.object({ id: z.string().min(1).max(200) }),
        body: {
          required: true,
          content: {
            'application/json': { schema: AlbumCollectionMetadataPauseSchema },
          },
        },
      },
      responses: {
        ...readResponses(
          'Pause or resume unstarted jobs in this collection batch',
          AlbumCollectionActivitySchema,
        ),
        404: jsonErrorResponse('Collection not found'),
        409: jsonErrorResponse('Collection selection changed'),
        429: jsonErrorResponse('Provider requests paused'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await pauseCollectionMetadata(
          c.req.valid('param').id,
          c.req.valid('json'),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/{id}/series-members',
      middleware: [authMiddleware()],
      request: {
        params: z.object({ id: z.string().min(1).max(200) }),
        query: AlbumCollectionRosterQuerySchema,
      },
      responses: {
        ...readResponses(
          'Album series members in series order with their linked albums',
          AlbumCollectionRosterPageSchema,
        ),
        404: jsonErrorResponse('MusicBrainz album series collection not found'),
        409: jsonErrorResponse('The series changed while it was read'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getAlbumCollectionRoster(
          c.req.valid('param').id,
          c.req.valid('query'),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/discogs-import',
      middleware: [authMiddleware(), mutationOriginMiddleware()],
      request: {
        body: {
          required: true,
          content: {
            'application/json': { schema: ImportDiscogsListInputSchema },
          },
        },
      },
      responses: readResponses(
        'Import a public Discogs list and match saved albums',
        ImportDiscogsListResultSchema,
      ),
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await queueDiscogsListImport(
          c.req.valid('json').url,
          c.get('user')?.id ?? null,
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/{id}/spotify-jobs',
      middleware: [authMiddleware(), mutationOriginMiddleware()],
      request: {
        params: z.object({ id: z.string().min(1).max(200) }),
        body: {
          required: true,
          content: {
            'application/json': {
              schema: QueueAlbumCollectionSpotifyJobsSchema,
            },
          },
        },
      },
      responses: {
        ...readResponses(
          'Queued lookups for selected collection albums without a confirmed Spotify link',
          EnrichmentResultSchema,
        ),
        404: jsonErrorResponse('Collection not found'),
        409: jsonErrorResponse('Collection selection changed'),
        429: jsonErrorResponse('Spotify is cooling down'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await queueAlbumCollectionSpotifyJobs(
          c.req.valid('param').id,
          c.req.valid('json'),
          c.get('user')?.id ?? null,
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/{id}/scan',
      middleware: [authMiddleware()],
      request: { params: z.object({ id: z.string().min(1).max(200) }) },
      responses: {
        ...readResponses(
          'Providers with a verified collection identity',
          AlbumCollectionScanProvidersSchema,
        ),
        404: jsonErrorResponse('Collection not found'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await albumCollectionScanProviders(c.req.valid('param').id),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/{id}/scan',
      middleware: [authMiddleware(), mutationOriginMiddleware()],
      request: {
        params: z.object({ id: z.string().min(1).max(200) }),
        body: {
          required: true,
          content: {
            'application/json': { schema: AlbumCollectionScanInputSchema },
          },
        },
      },
      responses: {
        ...readResponses(
          'Queued collection scan',
          AlbumCollectionScanJobSchema,
        ),
        404: jsonErrorResponse('Collection not found'),
        409: jsonErrorResponse('Provider is unavailable'),
        429: jsonErrorResponse('Provider is cooling down'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await queueAlbumCollectionScan(
          c.req.valid('param').id,
          c.req.valid('json').provider,
          c.get('user')?.id ?? null,
        ),
        200,
      ),
  )
  .openapi(albums.browseOptions, async (c) =>
    generateJsonResponse(c, await getCollectionBrowseOptions('album'), 200),
  )
  .openapi(albums.browsePage, async (c) =>
    generateJsonResponse(
      c,
      await listAlbumCollectionBrowsePage(c.req.valid('query')),
      200,
    ),
  )
  .openapi(albums.browseCount, async (c) =>
    generateJsonResponse(
      c,
      await countAlbumCollections(c.req.valid('query')),
      200,
    ),
  )
  .openapi(albums.detail, async (c) =>
    generateJsonResponse(
      c,
      await getAlbumCollection(c.req.valid('param').id, c.req.valid('query')),
      200,
    ),
  )
