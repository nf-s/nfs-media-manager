import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import {
  BrowseSelectionIdentitiesRequestSchema,
  BrowseSelectionIdentitiesResultSchema,
  BrowseSelectionMatchRequestSchema,
  BrowseSelectionRequestSchema,
  BrowseSelectionResultSchema,
} from '@repo/schemas/browse-selection'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware } from '@/middlewares/auth'
import {
  listBrowseSelectionIdentities,
  matchBrowseSelection,
  resolveBrowseSelection,
} from '@/services/browse-selection'

const app: OpenAPIHono<AppEnv> = createOpenAPIApp()
  .openapi(
    createRoute({
      method: 'post',
      path: '/resolve',
      middleware: [authMiddleware()],
      request: {
        body: {
          required: true,
          content: {
            'application/json': { schema: BrowseSelectionRequestSchema },
          },
        },
      },
      responses: {
        200: {
          description: 'Selected IDs in Browse order',
          content: {
            'application/json': {
              schema: createResponseSchema(BrowseSelectionResultSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        409: jsonErrorResponse('Browse results changed'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await resolveBrowseSelection(
          c.req.valid('json'),
          c.get('user')?.id ?? null,
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/matching',
      middleware: [authMiddleware()],
      request: {
        body: {
          required: true,
          content: {
            'application/json': { schema: BrowseSelectionMatchRequestSchema },
          },
        },
      },
      responses: {
        200: {
          description: 'Candidate IDs present in the Browse results',
          content: {
            'application/json': {
              schema: createResponseSchema(BrowseSelectionResultSchema),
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
        await matchBrowseSelection(c.req.valid('json')),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/identities',
      middleware: [authMiddleware()],
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: BrowseSelectionIdentitiesRequestSchema,
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Names and IDs of selected rows',
          content: {
            'application/json': {
              schema: createResponseSchema(
                BrowseSelectionIdentitiesResultSchema,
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
        await listBrowseSelectionIdentities(c.req.valid('json')),
        200,
      ),
  )

export default app
