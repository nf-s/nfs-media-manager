import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import {
  MatchDecisionListQuerySchema,
  MatchDecisionPageSchema,
} from '@repo/schemas/match-decisions'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { ServerError } from '@/lib/error'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware, mutationOriginMiddleware } from '@/middlewares/auth'
import { listMatchDecisions } from '@/services/match-decisions'

const app: OpenAPIHono<AppEnv> = createOpenAPIApp()
app.use('*', mutationOriginMiddleware())
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    middleware: [authMiddleware()],
    request: { query: MatchDecisionListQuerySchema },
    responses: {
      200: {
        description:
          'Recorded manual matching decisions, newest first, with what the matcher saw',
        content: {
          'application/json': {
            schema: createResponseSchema(MatchDecisionPageSchema),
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
      await listMatchDecisions(c.req.valid('query')),
      200,
    ),
)

app.onError((error, c) =>
  error instanceof ServerError
    ? c.json(error.response, error.response.statusCode)
    : generateJsonResponse(c, null, 500, 'Unable to list match decisions'),
)

export default app
