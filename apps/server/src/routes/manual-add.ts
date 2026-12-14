import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import { PaginationQuerySchema } from '@repo/schemas/common'
import { LibraryChangeSchema } from '@repo/schemas/library-changes'
import {
  SpotifyReleaseChoiceSchema,
  SpotifyReleasePageSchema,
  SpotifyReleaseParamsSchema,
  SpotifyReleaseQuerySchema,
  SpotifyReleaseReviewSchema,
} from '@repo/schemas/spotify-release-review'
import {
  chooseSpotifyRelease,
  listSpotifyReleaseReviews,
  readSpotifyReleaseReview,
} from '@/services/spotify-release-review'
import {
  CatalogMembershipInputSchema,
  CatalogMembershipResultSchema,
  ManualMediaAddInputSchema,
  ManualMediaAddResultSchema,
  ManualMediaSearchInputSchema,
  ManualMediaSearchResultSchema,
} from '@repo/schemas/manual-add'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { ServerError } from '@/lib/error'
import { generateJsonResponse } from '@/lib/response'
import {
  authMiddleware,
  mutationOriginMiddleware,
  requireOwnerUser,
} from '@/middlewares/auth'
import {
  addManualMedia,
  readCatalogMembership,
  searchManualMedia,
} from '@/services/manual-add'

const app: OpenAPIHono<AppEnv> = createOpenAPIApp()
app.use('*', mutationOriginMiddleware())
app.openapi(
  createRoute({
    method: 'get',
    path: '/spotify-releases',
    middleware: [authMiddleware()],
    request: { query: PaginationQuerySchema },
    responses: {
      200: {
        description: 'Unresolved Spotify releases on visible tracks',
        content: {
          'application/json': {
            schema: createResponseSchema(SpotifyReleasePageSchema),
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
      await listSpotifyReleaseReviews(c.req.valid('query')),
      200,
    )
  },
)
app.openapi(
  createRoute({
    method: 'get',
    path: '/spotify-releases/{spotifyAlbumId}',
    middleware: [authMiddleware()],
    request: {
      params: SpotifyReleaseParamsSchema,
      query: SpotifyReleaseQuerySchema,
    },
    responses: {
      200: {
        description: 'Stored Spotify release evidence and affected tracks',
        content: {
          'application/json': {
            schema: createResponseSchema(SpotifyReleaseReviewSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      409: jsonErrorResponse('Matches changed'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    requireOwnerUser(c)
    return generateJsonResponse(
      c,
      await readSpotifyReleaseReview(
        c.req.valid('param').spotifyAlbumId,
        c.req.valid('query').trackId,
      ),
      200,
    )
  },
)
app.openapi(
  createRoute({
    method: 'post',
    path: '/spotify-releases/{spotifyAlbumId}',
    middleware: [authMiddleware()],
    request: {
      params: SpotifyReleaseParamsSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: SpotifyReleaseChoiceSchema } },
      },
    },
    responses: {
      200: {
        description: 'Recorded Spotify release choice',
        content: {
          'application/json': {
            schema: createResponseSchema(LibraryChangeSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      409: jsonErrorResponse('Matches changed or protected'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await chooseSpotifyRelease(
        c.req.valid('param').spotifyAlbumId,
        c.req.valid('json'),
        requireOwnerUser(c).id,
      ),
      200,
    ),
)
app.openapi(
  createRoute({
    method: 'post',
    path: '/membership',
    middleware: [authMiddleware()],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: CatalogMembershipInputSchema },
        },
      },
    },
    responses: {
      200: {
        description: 'Library matches for the supplied Spotify catalog IDs',
        content: {
          'application/json': {
            schema: createResponseSchema(CatalogMembershipResultSchema),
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
      await readCatalogMembership(c.req.valid('json')),
      200,
    )
  },
)
app.openapi(
  createRoute({
    method: 'post',
    path: '/search',
    middleware: [authMiddleware()],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: ManualMediaSearchInputSchema },
        },
      },
    },
    responses: {
      200: {
        description: 'One page of Spotify albums, Spotify tracks or TMDb films',
        content: {
          'application/json': {
            schema: createResponseSchema(ManualMediaSearchResultSchema),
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
      await searchManualMedia(c.req.valid('json'), {
        userId: requireOwnerUser(c).id,
      }),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/add',
    middleware: [authMiddleware()],
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: ManualMediaAddInputSchema } },
      },
    },
    responses: {
      200: {
        description: 'Added item, or the unchanged existing library item',
        content: {
          'application/json': {
            schema: createResponseSchema(ManualMediaAddResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      409: jsonErrorResponse('Ambiguous existing identity'),
      422: validationErrorResponse,
      429: jsonErrorResponse('Spotify is busy'),
      502: jsonErrorResponse('Spotify could not confirm the release'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await addManualMedia(c.req.valid('json'), requireOwnerUser(c).id),
      200,
    ),
)

app.onError((error, c) =>
  error instanceof ServerError
    ? c.json(error.response, error.response.statusCode)
    : generateJsonResponse(
        c,
        null,
        500,
        'Unable to add or search library items',
      ),
)

export default app
