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
import { authMiddleware, requireOwnerUser } from '@/middlewares/auth'
import {
  SeriesMemberMatchIdSchema,
  undoSeriesMemberMatch,
} from '@/services/musicbrainz-series-members'

const app = createOpenAPIApp<AppEnv>()

app.openapi(
  createRoute({
    method: 'post',
    path: '/{matchId}/undo',
    middleware: [authMiddleware({ sessionOnly: true })],
    security: ownerSessionSecurity,
    request: { params: z.object({ matchId: SeriesMemberMatchIdSchema }) },
    responses: {
      200: {
        description: 'Series album link undo result',
        content: {
          'application/json': {
            schema: createResponseSchema(z.object({ undone: z.boolean() })),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      403: jsonErrorResponse('An owner browser session is required'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await undoSeriesMemberMatch(
        c.req.valid('param').matchId,
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

export default app
