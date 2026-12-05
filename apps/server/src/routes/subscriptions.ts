import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import { createMiddleware } from 'hono/factory'
import type { Context } from 'hono'
import { z } from 'zod'
import {
  BrowseCountSchema,
  BrowseFieldSchema,
  BrowsePageSliceSchema,
} from '@repo/schemas/browse'
import {
  MatchDiagnosticsPageSchema,
  MatchDiagnosticsQuerySchema,
} from '@repo/schemas/match-diagnostics'
import {
  RefreshMixMetadataParamsSchema,
  RefreshMixMetadataResultSchema,
  SubscriptionFacetQuerySchema,
  SubscriptionFilterOptionSchema,
  SubscriptionItemPageSchema,
  SubscriptionItemParamsSchema,
  SubscriptionItemPatchSchema,
  SubscriptionItemQuerySchema,
  SubscriptionItemSchema,
  SubscriptionLibraryQuerySchema,
  SubscriptionSourceBrowsePageSchema,
  SubscriptionSourceBrowseQuerySchema,
  SubscriptionSourceDetailSchema,
  SubscriptionSourceListSchema,
  SubscriptionSourceParamsSchema,
  SubscriptionSourceQuerySchema,
  SubscriptionSyncInputSchema,
  SubscriptionSyncParamsSchema,
  SubscriptionSyncSettingsSchema,
  SubscriptionSyncStatusSchema,
  subscriptionBrowseFieldsFor,
} from '@repo/schemas/subscriptions'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware } from '@/middlewares/auth'
import { refreshMixMetadata } from '@/services/refresh-mix-metadata'
import {
  subscriptionBrowseCounts,
  getSubscriptionItem,
  getSubscriptionSource,
  listSubscriptionBrowsePage,
  listSubscriptionFacets,
  listSubscriptionItems,
  listSubscriptionMatchDiagnostics,
  listSubscriptionSources,
  listSubscriptionSourceBrowsePage,
  setSubscriptionItemWatched,
} from '@/services/subscription-library'
import {
  getSubscriptionSyncStatus,
  queueSubscriptionSync,
  setSubscriptionSyncSchedule,
} from '@/services/subscription-sync'

function userId(c: Context<AppEnv>) {
  const user = c.get('user')
  if (!user) throw new ServerError({ statusCode: 401, message: 'Unauthorized' })
  return user.id
}

const sameOrigin = createMiddleware<AppEnv>(async (c, next) => {
  const origin = c.req.header('origin')
  if (
    (origin && !env.TRUSTED_ORIGINS.includes(origin)) ||
    c.req.header('sec-fetch-site') === 'cross-site'
  ) {
    throw new ServerError({
      statusCode: 403,
      message: 'Request origin is not allowed',
    })
  }
  await next()
})

const json = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: { 'application/json': { schema: createResponseSchema(schema) } },
})

const statusResponse = (description: string) =>
  json(description, SubscriptionSyncStatusSchema)

const app: OpenAPIHono<AppEnv> = createOpenAPIApp()

app.openapi(
  createRoute({
    method: 'get',
    path: '/match-diagnostics',
    middleware: [authMiddleware()],
    request: { query: MatchDiagnosticsQuerySchema },
    responses: {
      200: json(
        'Stored video, episode and source identities',
        MatchDiagnosticsPageSchema,
      ),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listSubscriptionMatchDiagnostics(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/browse-page',
    middleware: [authMiddleware()],
    request: { query: SubscriptionItemQuerySchema },
    responses: {
      200: json(
        'Browse rows with a continuation indicator',
        BrowsePageSliceSchema(SubscriptionItemSchema),
      ),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listSubscriptionBrowsePage(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/browse-count',
    middleware: [authMiddleware()],
    request: { query: SubscriptionItemQuerySchema },
    responses: {
      200: json(
        'Exact count for the current browse filters',
        BrowseCountSchema,
      ),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await subscriptionBrowseCounts(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/fields',
    middleware: [authMiddleware()],
    request: { query: SubscriptionLibraryQuerySchema },
    responses: {
      200: json('Browse fields of the library', z.array(BrowseFieldSchema)),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  (c) =>
    generateJsonResponse(
      c,
      subscriptionBrowseFieldsFor(c.req.valid('query').library),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    middleware: [authMiddleware()],
    request: { query: SubscriptionItemQuerySchema },
    responses: {
      200: json(
        'Stored videos and podcast episodes from subscribed sources, or stored station mixes; no provider requests',
        SubscriptionItemPageSchema,
      ),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listSubscriptionItems(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/facets',
    middleware: [authMiddleware()],
    request: { query: SubscriptionFacetQuerySchema },
    responses: {
      200: json(
        'Title, channel or show, type or station, artist and tag filters with whole-library counts',
        z.array(SubscriptionFilterOptionSchema),
      ),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listSubscriptionFacets(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/sources',
    middleware: [authMiddleware()],
    request: { query: SubscriptionSourceQuerySchema },
    responses: {
      200: json(
        'Subscribed channels and podcasts, or station shows, with their stored item counts',
        SubscriptionSourceListSchema,
      ),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listSubscriptionSources(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/sources/browse-page',
    middleware: [authMiddleware()],
    request: { query: SubscriptionSourceBrowseQuerySchema },
    responses: {
      200: json(
        'A sorted page of channels, podcasts or shows',
        SubscriptionSourceBrowsePageSchema,
      ),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listSubscriptionSourceBrowsePage(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/sources/:id',
    middleware: [authMiddleware()],
    request: {
      params: SubscriptionSourceParamsSchema,
      query: SubscriptionItemQuerySchema,
    },
    responses: {
      200: json(
        'Subscribed channel, podcast or station show and its stored items',
        SubscriptionSourceDetailSchema,
      ),
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Channel not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await getSubscriptionSource(
        c.req.valid('param').id,
        c.req.valid('query'),
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/sync/:provider',
    middleware: [authMiddleware()],
    request: { params: SubscriptionSyncParamsSchema },
    responses: {
      200: statusResponse(
        'Account connection and stored sync status; no provider requests',
      ),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await getSubscriptionSyncStatus(c.req.valid('param').provider, userId(c)),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/sync/:provider',
    middleware: [authMiddleware(), sameOrigin],
    request: {
      params: SubscriptionSyncParamsSchema,
      body: {
        required: true,
        content: {
          'application/json': { schema: SubscriptionSyncInputSchema },
        },
      },
    },
    responses: {
      200: statusResponse('Queue a sync job, or resume an unfinished run'),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
      429: jsonErrorResponse('The provider is cooling down or halted'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await queueSubscriptionSync(c.req.valid('param').provider, userId(c)),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'put',
    path: '/sync/:provider/settings',
    middleware: [authMiddleware(), sameOrigin],
    request: {
      params: SubscriptionSyncParamsSchema,
      body: {
        required: true,
        content: {
          'application/json': { schema: SubscriptionSyncSettingsSchema },
        },
      },
    },
    responses: {
      200: statusResponse('Set how often a sync is queued automatically'),
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await setSubscriptionSyncSchedule(
        c.req.valid('param').provider,
        userId(c),
        c.req.valid('json').schedule,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/:id/refresh-metadata',
    middleware: [authMiddleware({ sessionOnly: true }), sameOrigin],
    request: { params: RefreshMixMetadataParamsSchema },
    responses: {
      200: json(
        'Refresh one saved mix from its station',
        RefreshMixMetadataResultSchema,
      ),
      401: jsonErrorResponse('Unauthorized'),
      403: jsonErrorResponse(
        'Owner browser session or trusted origin required',
      ),
      404: jsonErrorResponse('Saved mix not found'),
      409: jsonErrorResponse('The mix changed during the refresh'),
      422: validationErrorResponse,
      429: jsonErrorResponse('The station is cooling down or halted'),
      502: jsonErrorResponse('The station did not return verified metadata'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await refreshMixMetadata(c.req.valid('param').id),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/:id',
    middleware: [authMiddleware()],
    request: { params: SubscriptionItemParamsSchema },
    responses: {
      200: json(
        'One stored video, episode or mix; a mix carries its library artists',
        SubscriptionItemSchema,
      ),
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Item not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    const item = await getSubscriptionItem(c.req.valid('param').id)
    if (!item)
      throw new ServerError({ statusCode: 404, message: 'Item not found' })
    return generateJsonResponse(c, item, 200)
  },
)

app.openapi(
  createRoute({
    method: 'patch',
    path: '/:id',
    middleware: [authMiddleware(), sameOrigin],
    request: {
      params: SubscriptionItemParamsSchema,
      body: {
        required: true,
        content: {
          'application/json': { schema: SubscriptionItemPatchSchema },
        },
      },
    },
    responses: {
      200: json(
        'Set or clear the watched (or listened) date of a stored video, episode or mix',
        SubscriptionItemSchema,
      ),
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Item not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await setSubscriptionItemWatched(
        c.req.valid('param').id,
        c.req.valid('json'),
      ),
      200,
    ),
)

app.onError((error, c) =>
  error instanceof ServerError
    ? c.json(error.response, error.response.statusCode)
    : generateJsonResponse(c, null, 500, 'Subscriptions operation failed'),
)

export default app
