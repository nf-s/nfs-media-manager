import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import { bodyLimit } from 'hono/body-limit'
import { createMiddleware } from 'hono/factory'
import { CatalogWriteBusySchema } from '@repo/schemas/catalog'
import {
  ConnectLeaveInputSchema,
  ConnectLeftoversInputSchema,
  ConnectLeftoversResultSchema,
  PlaybackCatalogInputSchema,
  PlaybackCatalogResultSchema,
  PlaybackReleaseInputSchema,
  PlaybackReleaseResultSchema,
  PlaybackSyncInputSchema,
  PlaybackSyncResultSchema,
} from '@repo/schemas/playback'
import {
  PlaybackDiagnosticsAppendSchema,
  PlaybackDiagnosticsResultSchema,
} from '@repo/schemas/playback-diagnostics'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  ownerSessionSecurity,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { setPlaybackLogRole } from '@/lib/request-log'
import { generateJsonResponse } from '@/lib/response'
import {
  authMiddleware,
  requireBrowserSession,
  requireOwnerUser,
} from '@/middlewares/auth'
import { observePlaybackCatalog } from '@/services/playback-catalog'
import {
  appendUserPlaybackDiagnostics,
  leaveUserConnectPlayback,
  readUserPlaybackDiagnostics,
  releaseUserPlayback,
  syncUserPlayback,
  takeUserConnectLeftovers,
} from '@/services/playback-session-store'

const browserSession = authMiddleware({ sessionOnly: true })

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

/** A saved session holds the queue and source progress, up to 2 MB. */
const sessionBodyLimit = bodyLimit({
  maxSize: 2 * 1024 * 1024,
  onError: (c) =>
    generateJsonResponse(c, null, 413, 'Playback state exceeds the size limit'),
})

const diagnosticsBodyLimit = bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) =>
    generateJsonResponse(
      c,
      null,
      413,
      'Playback diagnostics exceed the size limit',
    ),
})

const connectLeaveBodyLimit = bodyLimit({
  maxSize: 1024,
  onError: (c) =>
    generateJsonResponse(
      c,
      null,
      413,
      'Spotify Connect request exceeds the size limit',
    ),
})

const app: OpenAPIHono<AppEnv> = createOpenAPIApp()
app.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  await next()
})

app.openapi(
  createRoute({
    method: 'post',
    path: '/diagnostics',
    security: ownerSessionSecurity,
    middleware: [browserSession, sameOrigin, diagnosticsBodyLimit],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: PlaybackDiagnosticsAppendSchema },
        },
      },
    },
    responses: {
      204: { description: 'Playback diagnostics recorded' },
      401: jsonErrorResponse('Owner browser session required'),
      403: jsonErrorResponse('Forbidden'),
      413: jsonErrorResponse('Playback diagnostics exceed the size limit'),
      422: jsonErrorResponse('Invalid playback diagnostics'),
      503: jsonErrorResponse('Playback sessions unavailable'),
    },
  }),
  async (c) => {
    await appendUserPlaybackDiagnostics(
      requireBrowserSession(c).user.id,
      c.req.valid('json'),
    )
    return c.body(null, 204)
  },
  (result, c) => {
    if (!result.success)
      return generateJsonResponse(c, null, 422, 'Invalid playback diagnostics')
  },
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/diagnostics',
    security: [...ownerSessionSecurity, { bearerAuth: [] }],
    middleware: [authMiddleware(), sameOrigin],
    responses: {
      200: {
        description: 'Recent playback diagnostics in receipt order',
        content: {
          'application/json': {
            schema: createResponseSchema(PlaybackDiagnosticsResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Owner session or API key required'),
      403: jsonErrorResponse('Forbidden'),
      429: jsonErrorResponse('API key request limit reached'),
      503: jsonErrorResponse('Playback sessions unavailable'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await readUserPlaybackDiagnostics(requireOwnerUser(c).id),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/catalog',
    security: ownerSessionSecurity,
    middleware: [browserSession, sameOrigin, sessionBodyLimit],
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: PlaybackCatalogInputSchema } },
      },
    },
    responses: {
      200: {
        description: 'Resolve local catalog references for playback',
        content: {
          'application/json': {
            schema: createResponseSchema(PlaybackCatalogResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Owner browser session required'),
      403: jsonErrorResponse('Forbidden'),
      413: jsonErrorResponse('Playback state exceeds the size limit'),
      422: validationErrorResponse,
      503: jsonErrorResponse(
        'Library writes are busy. Retry the request.',
        createResponseSchema(CatalogWriteBusySchema),
      ),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await observePlaybackCatalog(c.req.valid('json')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/session',
    security: ownerSessionSecurity,
    middleware: [browserSession, sameOrigin, sessionBodyLimit],
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: PlaybackSyncInputSchema } },
      },
    },
    responses: {
      200: {
        description:
          "Renew or take the driver lease, save the driver's state and read the account's shared playback session",
        content: {
          'application/json': {
            schema: createResponseSchema(PlaybackSyncResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Owner browser session required'),
      403: jsonErrorResponse('Forbidden'),
      413: jsonErrorResponse('Playback state exceeds the size limit'),
      422: validationErrorResponse,
      503: jsonErrorResponse('Playback sessions unavailable'),
    },
  }),
  async (c) => {
    const result = await syncUserPlayback(
      requireBrowserSession(c).user.id,
      c.req.valid('json'),
    )
    setPlaybackLogRole(result.role)
    return generateJsonResponse(c, result, 200)
  },
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/connect/leave',
    security: ownerSessionSecurity,
    middleware: [browserSession, sameOrigin, connectLeaveBodyLimit],
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: ConnectLeaveInputSchema } },
      },
    },
    responses: {
      204: { description: 'Spotify Connect queue left' },
      401: jsonErrorResponse('Owner browser session required'),
      403: jsonErrorResponse('Forbidden'),
      413: jsonErrorResponse('Spotify Connect request exceeds the size limit'),
      422: validationErrorResponse,
      503: jsonErrorResponse('Playback sessions unavailable'),
    },
  }),
  async (c) => {
    await leaveUserConnectPlayback(
      requireBrowserSession(c).user.id,
      c.req.valid('json'),
    )
    return c.body(null, 204)
  },
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/connect/leftovers',
    security: ownerSessionSecurity,
    middleware: [browserSession, sameOrigin, connectLeaveBodyLimit],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: ConnectLeftoversInputSchema },
        },
      },
    },
    responses: {
      200: {
        description:
          "End the running Spotify Connect queue for a new start and take the tracks this app left in Spotify's queue",
        content: {
          'application/json': {
            schema: createResponseSchema(ConnectLeftoversResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Owner browser session required'),
      403: jsonErrorResponse('Forbidden'),
      413: jsonErrorResponse('Spotify Connect request exceeds the size limit'),
      422: validationErrorResponse,
      503: jsonErrorResponse('Playback sessions unavailable'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await takeUserConnectLeftovers(
        requireBrowserSession(c).user.id,
        c.req.valid('json'),
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/session/release',
    security: ownerSessionSecurity,
    middleware: [browserSession, sameOrigin, sessionBodyLimit],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: PlaybackReleaseInputSchema },
        },
      },
    },
    responses: {
      200: {
        description:
          "Give up the driver lease, saving the client's last state when its revision is current",
        content: {
          'application/json': {
            schema: createResponseSchema(PlaybackReleaseResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Owner browser session required'),
      403: jsonErrorResponse('Forbidden'),
      413: jsonErrorResponse('Playback state exceeds the size limit'),
      422: validationErrorResponse,
      503: jsonErrorResponse('Playback sessions unavailable'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await releaseUserPlayback(
        requireBrowserSession(c).user.id,
        c.req.valid('json'),
      ),
      200,
    ),
)

export default app
