import { createRoute, z } from '@hono/zod-openapi'
import { readJsonQuery } from '@repo/schemas/common'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  validationErrorResponse,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware } from '@/middlewares/auth'
import {
  RecentSourceListSchema,
  resolveRecentSources,
} from '@/services/recent-sources'

const app = createOpenAPIApp().openapi(
  createRoute({
    method: 'get',
    path: '/resolve',
    middleware: [authMiddleware()],
    request: {
      query: z.object({
        sources: z.preprocess(readJsonQuery, RecentSourceListSchema),
      }),
    },
    responses: {
      200: {
        description: 'Existing sources in the requested order',
        content: {
          'application/json': {
            schema: createResponseSchema(
              z.object({ sources: RecentSourceListSchema }),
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
      await resolveRecentSources(c.req.valid('query').sources),
      200,
    ),
)

export default app
