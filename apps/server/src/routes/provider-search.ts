import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import {
  ProviderSearchOpenInputSchema,
  ProviderSearchOpenResultSchema,
  ProviderSearchRequestSchema,
  ProviderSearchResponseSchema,
} from '@repo/schemas/provider-search'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  type AppEnv,
  validationErrorResponse,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import {
  authMiddleware,
  mutationOriginMiddleware,
  requireOwnerUser,
} from '@/middlewares/auth'
import { searchProviderCatalog } from '@/services/provider-search'
import { openProviderSearchResult } from '@/services/provider-search-open'

/** Mounted at `/search`. A live provider read, so a POST with the origin check. */
const app: OpenAPIHono<AppEnv> = createOpenAPIApp().openapi(
  createRoute({
    method: 'post',
    path: '/provider',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: ProviderSearchRequestSchema },
        },
      },
    },
    responses: {
      200: {
        description:
          "Albums, tracks, artists and playlists from the provider's catalog matching the text, best title match first, without the items the library results list; or why the provider could not be asked",
        content: {
          'application/json': {
            schema: createResponseSchema(ProviderSearchResponseSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      403: jsonErrorResponse('Request origin is not allowed'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await searchProviderCatalog(c.req.valid('json'), requireOwnerUser(c).id),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/provider/open',
    middleware: [
      authMiddleware({ sessionOnly: true }),
      mutationOriginMiddleware(),
    ],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: ProviderSearchOpenInputSchema },
        },
      },
    },
    responses: {
      200: {
        description:
          'The catalog artist or album for the retained Spotify result',
        content: {
          'application/json': {
            schema: createResponseSchema(ProviderSearchOpenResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      403: jsonErrorResponse('Request origin is not allowed'),
      404: jsonErrorResponse('The retained result was not found'),
      409: jsonErrorResponse('The retained result has a conflicting identity'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await openProviderSearchResult(
        c.req.valid('json'),
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

export default app
