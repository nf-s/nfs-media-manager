import { createRoute, z } from '@hono/zod-openapi'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  ownerSessionSecurity,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware } from '@/middlewares/auth'
import {
  SeriesRankMatchIdSchema,
  undoSeriesRankMatch,
} from '@/services/musicbrainz-series-rank-matches'

const app = createOpenAPIApp<AppEnv>()

app.openapi(
  createRoute({
    method: 'post',
    path: '/{matchId}/undo',
    middleware: [authMiddleware({ sessionOnly: true })],
    security: ownerSessionSecurity,
    request: { params: z.object({ matchId: SeriesRankMatchIdSchema }) },
    responses: {
      200: {
        description: 'Series rank match undo result',
        content: {
          'application/json': {
            schema: createResponseSchema(z.object({ undone: z.boolean() })),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      403: jsonErrorResponse('An owner browser session is required'),
      409: jsonErrorResponse('Snapshot unavailable'),
      422: validationErrorResponse,
      503: jsonErrorResponse('Source roster unavailable'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await undoSeriesRankMatch(c.req.valid('param').matchId),
      200,
    ),
)

export default app
