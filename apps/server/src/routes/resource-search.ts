import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import {
  ResourceSearchQuerySchema,
  ResourceSearchResponseSchema,
} from '@repo/schemas/resource-search'
import { db } from '@/lib/db'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  type AppEnv,
  validationErrorResponse,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware } from '@/middlewares/auth'
import { searchResources } from '@/services/resource-search'

/** Mounted at `/search`. */
const app: OpenAPIHono<AppEnv> = createOpenAPIApp().openapi(
  createRoute({
    method: 'get',
    path: '/',
    middleware: [authMiddleware()],
    request: { query: ResourceSearchQuerySchema },
    responses: {
      200: {
        description:
          'Albums, tracks, artists, playlists, collections, films, people, subscriptions, channels, mixes and shows matching the text, grouped by kind',
        content: {
          'application/json': {
            schema: createResponseSchema(ResourceSearchResponseSchema),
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
      await searchResources(db, c.req.valid('query')),
      200,
    ),
)

export default app
