import {
  ItemAppearancePageSchema,
  ItemAppearanceQuerySchema,
} from '@repo/schemas/appearances'
import { listItemAppearances } from '@/services/item-appearances'
import {
  ArchivableBrowseFacetQuerySchema,
  BrowseCountSchema,
  BrowseFieldSchema,
  BrowsePageSliceSchema,
} from '@repo/schemas/browse'
import {
  listBrowseFields,
  queryBrowseCounts,
  queryListeningHistogram,
} from '@/services/browse'
import { ListeningHistogramSchema } from '@repo/schemas/listening'
import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import { z } from 'zod'
import {
  AlbumBrowseCountQuerySchema,
  AlbumDetailSchema,
  AlbumFilterOptionSchema,
  AlbumListeningHistogramQuerySchema,
  AlbumListItemSchema,
  AlbumPatchSchema,
  AlbumQuerySchema,
} from '@repo/schemas/media'
import { PaginatedDataSchema } from '@repo/schemas/common'
import {
  authMiddleware,
  mutationOriginMiddleware,
  requireOwnerUser,
} from '@/middlewares/auth'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  type AppEnv,
  validationErrorResponse,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import {
  AlbumTagCountItemIdsQuerySchema,
  AlbumTagCountItemsQuerySchema,
  AlbumTagCountItemsSchema,
  AlbumTagCountsQuerySchema,
  TagCountItemIdsSchema,
  TagCountsSchema,
} from '@repo/schemas/tag-counts'
import {
  queryAlbumTagCountItemIds,
  queryAlbumTagCountItems,
  queryAlbumTagCounts,
} from '@/services/browse-tag-counts'
import {
  getAlbumDetail,
  listAlbumBrowsePage,
  listAlbumFilterOptions,
  listAlbums,
  patchAlbum,
} from '@/services/media'
import { ServerError } from '@/lib/error'
import {
  AlbumSelectionPageSchema,
  AlbumSelectionQuerySchema,
} from '@repo/schemas/album-selection'
import { listAlbumSelection } from '@/services/album-selection'
import {
  AlbumListeningQuerySchema,
  AlbumListeningSchema,
  ListeningSeriesSchema,
} from '@repo/schemas/lastfm'
import { getAlbumListening } from '@/services/lastfm-scrobbles'
import { getAlbumListeningSeries } from '@/services/listening-series'
import { AlbumPlaylistsSchema } from '@repo/schemas/tracks'
import { getAlbumPlaylists } from '@/services/album-playlists'
import {
  AlbumCollectionMembershipPageSchema,
  AlbumCollectionMembershipQuerySchema,
} from '@repo/schemas/musicbrainz-series-directory'
import { listAlbumCollectionMemberships } from '@/services/album-collection-memberships'
import {
  CollectionSimilarParamsSchema,
  CollectionSimilarSchema,
} from '@repo/schemas/collection-similar'
import {
  getCollectionSimilar,
  refreshCollectionSimilar,
} from '@/services/collection-similar'
import {
  AlbumMatchDiagnosticsQuerySchema,
  AlbumMatchRejectionHistoryQuerySchema,
  AlbumMatchRejectionInputSchema,
  AlbumMatchRejectionPageSchema,
  AlbumMatchRejectionSchema,
  AlbumMetacriticCandidatesInputSchema,
  AlbumMetacriticCandidatesSchema,
  AlbumMetacriticCorrectionInputSchema,
  AlbumMetacriticCorrectionSchema,
  MatchDiagnosticsPageSchema,
} from '@repo/schemas/match-diagnostics'
import {
  listAlbumMatchRejections,
  rejectAlbumMatch,
} from '@/services/album-match-rejections'
import { listMediaMatchDiagnostics } from '@/services/media-match-diagnostics'
import {
  correctAlbumMetacriticMatch,
  searchAlbumMetacriticCandidates,
} from '@/services/album-metacritic-corrections'

const app: OpenAPIHono<AppEnv> = createOpenAPIApp()
const AlbumMatchRejectionParams = z.object({ id: z.string().min(1).max(500) })

app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/collection-memberships',
    middleware: [authMiddleware()],
    request: {
      params: AlbumMatchRejectionParams,
      query: AlbumCollectionMembershipQuerySchema,
    },
    responses: {
      200: {
        description: 'Album collection memberships and series relationships',
        content: {
          'application/json': {
            schema: createResponseSchema(AlbumCollectionMembershipPageSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listAlbumCollectionMemberships(
        c.req.valid('param').id,
        c.req.valid('query'),
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/similar-lists',
    middleware: [authMiddleware()],
    request: { params: CollectionSimilarParamsSchema },
    responses: {
      200: {
        description:
          'Similar albums by shared lists, as last ranked, with each shared list and score',
        content: {
          'application/json': {
            schema: createResponseSchema(CollectionSimilarSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Album not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    requireOwnerUser(c)
    return generateJsonResponse(
      c,
      await getCollectionSimilar(c.req.valid('param')),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/similar-lists',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: { params: CollectionSimilarParamsSchema },
    responses: {
      200: {
        description:
          "Rank the album's similar albums by shared lists in this request",
        content: {
          'application/json': {
            schema: createResponseSchema(CollectionSimilarSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Album not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await refreshCollectionSimilar(
        c.req.valid('param'),
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/match-diagnostics',
    middleware: [authMiddleware()],
    request: { query: AlbumMatchDiagnosticsQuerySchema },
    responses: {
      200: {
        description: 'Library albums and their stored provider matches',
        content: {
          'application/json': {
            schema: createResponseSchema(MatchDiagnosticsPageSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listMediaMatchDiagnostics('album', c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/:id/match-rejections',
    middleware: [authMiddleware()],
    request: {
      params: AlbumMatchRejectionParams,
      query: AlbumMatchRejectionHistoryQuerySchema,
    },
    responses: {
      200: {
        description: 'Album match rejection history',
        content: {
          'application/json': {
            schema: createResponseSchema(AlbumMatchRejectionPageSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Album not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listAlbumMatchRejections(
        c.req.valid('param').id,
        c.req.valid('query'),
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/:id/match-rejections',
    middleware: [authMiddleware()],
    request: {
      params: AlbumMatchRejectionParams,
      body: {
        required: true,
        content: {
          'application/json': { schema: AlbumMatchRejectionInputSchema },
        },
      },
    },
    responses: {
      200: {
        description: 'Album match rejection recorded',
        content: {
          'application/json': {
            schema: createResponseSchema(AlbumMatchRejectionSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Album not found'),
      409: jsonErrorResponse('Album match changed'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await rejectAlbumMatch(
        c.req.valid('param').id,
        c.req.valid('json'),
        c.get('user')?.id ?? null,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/:id/metacritic-candidates',
    middleware: [authMiddleware()],
    request: {
      params: AlbumMatchRejectionParams,
      body: {
        required: true,
        content: {
          'application/json': { schema: AlbumMetacriticCandidatesInputSchema },
        },
      },
    },
    responses: {
      200: {
        description: 'One indexed page of observed Metacritic album candidates',
        content: {
          'application/json': {
            schema: createResponseSchema(AlbumMetacriticCandidatesSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Album not found'),
      409: jsonErrorResponse('Metacritic match changed'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await searchAlbumMetacriticCandidates(
        c.req.valid('param').id,
        c.req.valid('json'),
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/:id/metacritic-correction',
    middleware: [authMiddleware()],
    request: {
      params: AlbumMatchRejectionParams,
      body: {
        required: true,
        content: {
          'application/json': { schema: AlbumMetacriticCorrectionInputSchema },
        },
      },
    },
    responses: {
      200: {
        description: 'Metacritic album match correction recorded',
        content: {
          'application/json': {
            schema: createResponseSchema(AlbumMetacriticCorrectionSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Album not found'),
      409: jsonErrorResponse('Metacritic match changed'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await correctAlbumMetacriticMatch(
        c.req.valid('param').id,
        c.req.valid('json'),
        c.get('user')?.id ?? null,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/browse-page',
    middleware: [authMiddleware()],
    request: { query: AlbumQuerySchema },
    responses: {
      200: {
        description: 'Browse rows with a continuation indicator',
        content: {
          'application/json': {
            schema: createResponseSchema(
              BrowsePageSliceSchema(AlbumListItemSchema),
            ),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listAlbumBrowsePage(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/browse-count',
    middleware: [authMiddleware()],
    request: { query: AlbumBrowseCountQuerySchema },
    responses: {
      200: {
        description: 'Exact count for the current browse filters',
        content: {
          'application/json': {
            schema: createResponseSchema(BrowseCountSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    const { libraryOnly, ...query } = c.req.valid('query')
    return generateJsonResponse(
      c,
      await queryBrowseCounts('album', query, libraryOnly === 'true'),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/listening-histogram',
    middleware: [authMiddleware()],
    request: { query: AlbumListeningHistogramQuerySchema },
    responses: {
      200: {
        description:
          'Albums per scrobble-count bar in a period, without listening rules',
        content: {
          'application/json': {
            schema: createResponseSchema(ListeningHistogramSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    const query = c.req.valid('query')
    return generateJsonResponse(
      c,
      await queryListeningHistogram('album', query, query.period),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/tag-counts',
    middleware: [authMiddleware()],
    request: { query: AlbumTagCountsQuerySchema },
    responses: {
      200: {
        description:
          'Tags of the albums the query shows, with counts per tag location and coverage',
        content: {
          'application/json': {
            schema: createResponseSchema(TagCountsSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await queryAlbumTagCounts(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/tag-counts/items',
    middleware: [authMiddleware()],
    request: { query: AlbumTagCountItemsQuerySchema },
    responses: {
      200: {
        description:
          'A page of the albums behind one tag count, in the order of the results, with the tags behind it',
        content: {
          'application/json': {
            schema: createResponseSchema(AlbumTagCountItemsSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await queryAlbumTagCountItems(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/tag-counts/item-ids',
    middleware: [authMiddleware()],
    request: { query: AlbumTagCountItemIdsQuerySchema },
    responses: {
      200: {
        description:
          'The IDs of the albums behind one tag count, in the order of the results',
        content: {
          'application/json': {
            schema: createResponseSchema(TagCountItemIdsSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await queryAlbumTagCountItemIds(c.req.valid('query')),
      200,
    ),
)

app
  .openapi(
    createRoute({
      method: 'get',
      path: '/selection',
      middleware: [authMiddleware()],
      request: { query: AlbumSelectionQuerySchema },
      responses: {
        200: {
          description: 'Albums with provider-specific scrape freshness',
          content: {
            'application/json': {
              schema: createResponseSchema(AlbumSelectionPageSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await listAlbumSelection(c.req.valid('query')),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/fields',
      middleware: [authMiddleware()],
      responses: {
        200: {
          description: 'Browse fields',
          content: {
            'application/json': {
              schema: createResponseSchema(z.array(BrowseFieldSchema)),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
      },
    }),
    async (c) => generateJsonResponse(c, await listBrowseFields('album'), 200),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/',
      middleware: [authMiddleware()],
      request: {
        query: AlbumQuerySchema,
      },
      responses: {
        200: {
          description: 'Album list',
          content: {
            'application/json': {
              schema: createResponseSchema(
                PaginatedDataSchema(AlbumListItemSchema),
              ),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        422: validationErrorResponse,
      },
    }),
    async (c) => {
      const query = c.req.valid('query')
      const data = await listAlbums(query)
      return generateJsonResponse(
        c,
        { ...data, page: query.page, size: query.size },
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/facets',
      middleware: [authMiddleware()],
      request: { query: ArchivableBrowseFacetQuerySchema },
      responses: {
        422: validationErrorResponse,
        200: {
          description: 'Album filter options',
          content: {
            'application/json': {
              schema: createResponseSchema(z.array(AlbumFilterOptionSchema)),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
      },
    }),
    async (c) => {
      const data = await listAlbumFilterOptions(c.req.valid('query'))
      return generateJsonResponse(c, data, 200)
    },
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id',
      middleware: [authMiddleware()],
      request: {
        params: z.object({
          id: z.string().min(1),
        }),
      },
      responses: {
        200: {
          description: 'Album detail',
          content: {
            'application/json': {
              schema: createResponseSchema(AlbumDetailSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Album not found'),
      },
    }),
    async (c) => {
      const record = await getAlbumDetail(c.req.valid('param').id)
      if (!record) {
        throw new ServerError({
          statusCode: 404,
          message: 'Album not found',
        })
      }

      return generateJsonResponse(c, record, 200)
    },
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/listening',
      middleware: [authMiddleware()],
      request: {
        params: z.object({ id: z.string().min(1) }),
        query: AlbumListeningQuerySchema,
      },
      responses: {
        200: {
          description:
            'Stored scrobbles linked to the album, by month and track',
          content: {
            'application/json': {
              schema: createResponseSchema(AlbumListeningSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getAlbumListening(
          c.req.valid('param').id,
          c.req.valid('query').track,
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/listening/series',
      middleware: [authMiddleware()],
      request: { params: z.object({ id: z.string().min(1) }) },
      responses: {
        200: {
          description:
            'Stored scrobbles linked to the album, by day for five years and by month',
          content: {
            'application/json': {
              schema: createResponseSchema(ListeningSeriesSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Album not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getAlbumListeningSeries(c.req.valid('param').id),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/appearances',
      middleware: [authMiddleware()],
      request: {
        params: z.object({ id: z.string().min(1).max(500) }),
        query: ItemAppearanceQuerySchema,
      },
      responses: {
        200: {
          description:
            'Playlists and collections holding the album or its tracks, in the library and outside it',
          content: {
            'application/json': {
              schema: createResponseSchema(ItemAppearancePageSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Album not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await listItemAppearances(
          'album',
          c.req.valid('param').id,
          c.req.valid('query'),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/playlists',
      middleware: [authMiddleware()],
      request: { params: z.object({ id: z.string().min(1) }) },
      responses: {
        200: {
          description:
            'Playlists the album is in, and its tracks in the track library',
          content: {
            'application/json': {
              schema: createResponseSchema(AlbumPlaylistsSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getAlbumPlaylists(c.req.valid('param').id),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'patch',
      path: '/:id',
      middleware: [authMiddleware()],
      request: {
        params: z.object({
          id: z.string().min(1),
        }),
        body: {
          required: true,
          content: {
            'application/json': {
              schema: AlbumPatchSchema,
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Album updated',
          content: {
            'application/json': {
              schema: createResponseSchema(AlbumDetailSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Album not found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param')
      await patchAlbum(id, c.req.valid('json'), c.get('user')?.id ?? null)
      const updated = await getAlbumDetail(id)
      if (!updated) {
        throw new ServerError({
          statusCode: 404,
          message: 'Album not found',
        })
      }

      return generateJsonResponse(c, updated, 200, 'Album updated')
    },
  )

export default app
