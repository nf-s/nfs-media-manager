import { createRoute } from '@hono/zod-openapi'
import {
  SimilarBranchQuerySchema,
  SimilarBranchResultSchema,
  SimilarHopsParamsSchema,
  SimilarHopsResponseSchema,
  SimilarLookupInputSchema,
  SimilarLookupPlanSchema,
  SimilarLookupResultSchema,
  TidalSimilarAddParamsSchema,
  TidalSimilarAddResultSchema,
  TidalSimilarParamsSchema,
  TidalSimilarQuerySchema,
  TidalSimilarSchema,
  TidalTrackMatchAcceptInputSchema,
  TidalTrackMatchInputSchema,
  TidalTrackMatchParamsSchema,
  TidalTrackMatchReviewSchema,
  TidalTrackMatchRunSchema,
  TidalTrackMatchStatusInputSchema,
  TidalTrackMatchStatusSchema,
} from '@repo/schemas/tidal'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  validationErrorResponse,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import {
  authMiddleware,
  mutationOriginMiddleware,
  requireOwnerUser,
} from '@/middlewares/auth'
import {
  acceptTidalTrackMatch,
  getTidalTrackMatch,
  listTidalTrackMatchStatuses,
  matchTidalTracks,
} from '@/services/tidal-track-match'
import { getTidalSimilar, refreshTidalSimilar } from '@/services/tidal-similar'
import { addTidalSimilarToLibrary } from '@/services/tidal-similar-library'
import {
  compactSimilarHops,
  getSimilarBranch,
  getSimilarHops,
  refreshSimilarBranch,
  refreshSimilarHops,
} from '@/services/similar-hops'
import { lookUpSimilarRows, planSimilarLookup } from '@/services/similar-lookup'

const app = createOpenAPIApp()

app.openapi(
  createRoute({
    method: 'post',
    path: '/tracks/match',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: TidalTrackMatchInputSchema },
        },
      },
    },
    responses: {
      200: {
        description:
          'Match each selected track with an ISRC on TIDAL in this request',
        content: {
          'application/json': {
            schema: createResponseSchema(TidalTrackMatchRunSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
      429: jsonErrorResponse('TIDAL is rate limited, busy or halted'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await matchTidalTracks(c.req.valid('json'), requireOwnerUser(c).id),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/tracks/match/status',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: TidalTrackMatchStatusInputSchema },
        },
      },
    },
    responses: {
      200: {
        description: 'Latest TIDAL match job for each requested track',
        content: {
          'application/json': {
            schema: createResponseSchema(TidalTrackMatchStatusSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    requireOwnerUser(c)
    return generateJsonResponse(
      c,
      await listTidalTrackMatchStatuses(c.req.valid('json')),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/tracks/match/{trackId}',
    middleware: [authMiddleware()],
    request: { params: TidalTrackMatchParamsSchema },
    responses: {
      200: {
        description: 'Latest TIDAL match job and the candidates for review',
        content: {
          'application/json': {
            schema: createResponseSchema(TidalTrackMatchReviewSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Library track not found'),
    },
  }),
  async (c) => {
    requireOwnerUser(c)
    return generateJsonResponse(
      c,
      await getTidalTrackMatch(c.req.valid('param').trackId),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/tracks/match/{trackId}/accept',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: {
      params: TidalTrackMatchParamsSchema,
      body: {
        required: true,
        content: {
          'application/json': { schema: TidalTrackMatchAcceptInputSchema },
        },
      },
    },
    responses: {
      200: {
        description: 'The track linked to the chosen TIDAL track',
        content: {
          'application/json': {
            schema: createResponseSchema(TidalTrackMatchReviewSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Track, match or stored candidate was not found'),
      409: jsonErrorResponse('A newer TIDAL match is queued or running'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    const userId = requireOwnerUser(c).id
    return generateJsonResponse(
      c,
      await acceptTidalTrackMatch(
        {
          ...c.req.valid('param'),
          ...c.req.valid('json'),
        },
        userId,
      ),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/similar/tracks/{id}/hops',
    middleware: [authMiddleware()],
    request: {
      params: SimilarHopsParamsSchema.pick({ id: true }),
      query: TidalSimilarQuerySchema,
    },
    responses: {
      200: {
        description:
          "The stored TIDAL and Last.fm lists of the track's first similar tracks (two hops); no provider request",
        content: {
          'application/json': {
            schema: createResponseSchema(SimilarHopsResponseSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Track not found'),
    },
  }),
  async (c) => {
    requireOwnerUser(c)
    return generateJsonResponse(
      c,
      compactSimilarHops(
        await getSimilarHops({
          ...c.req.valid('param'),
          ...c.req.valid('query'),
        }),
      ),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/similar/tracks/{id}/hops/{provider}',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: { params: SimilarHopsParamsSchema },
    responses: {
      200: {
        description:
          "Read, in this request, one provider's lists of the track's first similar tracks that are not stored yet (two hops, links only)",
        content: {
          'application/json': {
            schema: createResponseSchema(SimilarHopsResponseSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Track not found'),
      429: jsonErrorResponse('The provider is rate limited, busy or halted'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      compactSimilarHops(
        await refreshSimilarHops(c.req.valid('param'), requireOwnerUser(c).id),
      ),
      200,
    ),
)

const similarBranchRequest = {
  params: SimilarHopsParamsSchema,
  query: SimilarBranchQuerySchema,
}

const similarBranchResponse = {
  description: 'The saved similar tracks of the recommendation, if read',
  content: {
    'application/json': {
      schema: createResponseSchema(SimilarBranchResultSchema),
    },
  },
}

app.openapi(
  createRoute({
    method: 'get',
    path: '/similar/tracks/{id}/branch/{provider}',
    middleware: [authMiddleware()],
    request: similarBranchRequest,
    responses: {
      200: similarBranchResponse,
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Track or recommendation not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    requireOwnerUser(c)
    return generateJsonResponse(
      c,
      await getSimilarBranch({
        ...c.req.valid('param'),
        ...c.req.valid('query'),
      }),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/similar/tracks/{id}/branch/{provider}',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: similarBranchRequest,
    responses: {
      200: similarBranchResponse,
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Track or recommendation not found'),
      409: jsonErrorResponse(
        'The list is already being read or the read stopped',
      ),
      422: jsonErrorResponse(
        'The query is invalid or the list could not be read',
      ),
      429: jsonErrorResponse('The provider is rate limited, busy or halted'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await refreshSimilarBranch(
        { ...c.req.valid('param'), ...c.req.valid('query') },
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

const similarLookupRequest = {
  params: SimilarHopsParamsSchema.pick({ id: true }),
  body: {
    required: true,
    content: { 'application/json': { schema: SimilarLookupInputSchema } },
  },
}

app.openapi(
  createRoute({
    method: 'post',
    path: '/similar/tracks/{id}/lookup/plan',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: similarLookupRequest,
    responses: {
      200: {
        description:
          'What looking up the chosen Explore rows would spend now; no provider request and no job',
        content: {
          'application/json': {
            schema: createResponseSchema(SimilarLookupPlanSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Track or similar track not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    requireOwnerUser(c)
    return generateJsonResponse(
      c,
      await planSimilarLookup({
        ...c.req.valid('param'),
        ...c.req.valid('json'),
      }),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/similar/tracks/{id}/lookup',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: similarLookupRequest,
    responses: {
      200: {
        description:
          'Queue the Sonovault and Spotify lookups of the chosen Explore rows',
        content: {
          'application/json': {
            schema: createResponseSchema(SimilarLookupResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Track or similar track not found'),
      422: validationErrorResponse,
      429: jsonErrorResponse('The provider is rate limited, busy or halted'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await lookUpSimilarRows(requireOwnerUser(c).id, {
        ...c.req.valid('param'),
        ...c.req.valid('json'),
      }),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/similar/{kind}/{id}',
    middleware: [authMiddleware()],
    request: {
      params: TidalSimilarParamsSchema,
      query: TidalSimilarQuerySchema,
    },
    responses: {
      200: {
        description:
          'Similar albums or tracks from TIDAL and how each can be played',
        content: {
          'application/json': {
            schema: createResponseSchema(TidalSimilarSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Album or track not found'),
    },
  }),
  async (c) => {
    requireOwnerUser(c)
    return generateJsonResponse(
      c,
      await getTidalSimilar({
        ...c.req.valid('param'),
        ...c.req.valid('query'),
      }),
      200,
    )
  },
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/similar/{kind}/{id}',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: { params: TidalSimilarParamsSchema },
    responses: {
      200: {
        description:
          'Match an unmatched item on TIDAL or read its similar items. Larger track lists finish saving in the background.',
        content: {
          'application/json': {
            schema: createResponseSchema(TidalSimilarSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Album or track not found'),
      409: jsonErrorResponse(
        'The album has no UPC, the track no ISRC, or a match is running',
      ),
      429: jsonErrorResponse('TIDAL is rate limited, busy or halted'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await refreshTidalSimilar(c.req.valid('param'), requireOwnerUser(c).id),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/similar/{kind}/{id}/{tidalId}/library',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: { params: TidalSimilarAddParamsSchema },
    responses: {
      200: {
        description: 'Library ID of the stored suggestion',
        content: {
          'application/json': {
            schema: createResponseSchema(TidalSimilarAddResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse(
        'The library item or stored suggestion was not found',
      ),
      409: jsonErrorResponse('The selected item is hidden in the library'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    return generateJsonResponse(
      c,
      await addTidalSimilarToLibrary(
        c.req.valid('param'),
        requireOwnerUser(c).id,
      ),
      200,
    )
  },
)

export default app
