import { createRoute } from '@hono/zod-openapi'
import { MusicBrainzLocalLookupStatusSchema } from '@repo/schemas/musicbrainz-local'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  ownerSessionSecurity,
  type AppEnv,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware } from '@/middlewares/auth'
import { readMusicBrainzLocalLookupStatus } from '@/services/musicbrainz-local/lookup'

const app = createOpenAPIApp<AppEnv>()

app.openapi(
  createRoute({
    method: 'get',
    path: '/status',
    middleware: [authMiddleware({ sessionOnly: true })],
    security: ownerSessionSecurity,
    responses: {
      200: {
        description:
          'Whether recording lookups in the local MusicBrainz database are configured and reachable now',
        content: {
          'application/json': {
            schema: createResponseSchema(MusicBrainzLocalLookupStatusSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
    },
  }),
  async (c) =>
    generateJsonResponse(c, await readMusicBrainzLocalLookupStatus(), 200),
)

export default app
