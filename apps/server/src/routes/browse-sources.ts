import { createRoute } from '@hono/zod-openapi'
import {
  BrowseSourcePreviewInputSchema,
  BrowseSourcePreviewSchema,
  BrowseSourceQueueInputSchema,
  BrowseSourceQueueSchema,
} from '@repo/schemas/browse-sources'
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
  previewBrowseSources,
  queueBrowseSources,
} from '@/services/browse-sources'

const errors = {
  401: jsonErrorResponse('Unauthorized'),
  403: jsonErrorResponse('Forbidden'),
  422: validationErrorResponse,
}

const app = createOpenAPIApp()
  .openapi(
    createRoute({
      method: 'post',
      path: '/preview',
      middleware: [authMiddleware()],
      request: {
        body: {
          required: true,
          content: {
            'application/json': { schema: BrowseSourcePreviewInputSchema },
          },
        },
      },
      responses: {
        200: {
          description: 'Selected records and each source’s eligible IDs',
          content: {
            'application/json': {
              schema: createResponseSchema(BrowseSourcePreviewSchema),
            },
          },
        },
        ...errors,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await previewBrowseSources(c.req.valid('json'), requireOwnerUser(c).id),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/queue',
      middleware: [authMiddleware(), mutationOriginMiddleware()],
      request: {
        body: {
          required: true,
          content: {
            'application/json': { schema: BrowseSourceQueueInputSchema },
          },
        },
      },
      responses: {
        200: {
          description: 'Queued jobs and their targets by source',
          content: {
            'application/json': {
              schema: createResponseSchema(BrowseSourceQueueSchema),
            },
          },
        },
        409: jsonErrorResponse('Source eligibility changed'),
        ...errors,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await queueBrowseSources(c.req.valid('json'), requireOwnerUser(c).id),
        200,
      ),
  )

export default app
