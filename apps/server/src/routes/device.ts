import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import { bodyLimit } from 'hono/body-limit'
import { createMiddleware } from 'hono/factory'
import { CreatedApiKeySchema } from '@repo/schemas/api-key'
import {
  DeviceChangesQuerySchema,
  DeviceChangesResponseSchema,
  DeviceFeedStateSchema,
  DeviceSnapshotQuerySchema,
  DeviceSnapshotResponseSchema,
  DeviceStateQuerySchema,
} from '@repo/schemas/device'
import {
  CreatedDevicePairingSchema,
  DevicePairingExchangeSchema,
} from '@repo/schemas/device-auth'
import { ServerError } from '@/lib/error'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  ownerSessionSecurity,
  type AppEnv,
  validationErrorResponse,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import {
  measureRequestPhase,
  requestDeviceFeedRefresh,
} from '@/lib/request-log'
import { authMiddleware, requireOwnerUser } from '@/middlewares/auth'
import {
  readDeviceChanges,
  readDeviceFeedState,
  readDeviceSnapshot,
} from '@/services/device-feed'
import {
  createDevicePairing,
  exchangeDevicePairing,
  takeDevicePairingAttempt,
} from '@/services/device-pairing'

const exchangeRateLimit = createMiddleware(async (c, next) => {
  const attempt = takeDevicePairingAttempt(c.req.raw.headers)
  if (!attempt.allowed) {
    c.header('Retry-After', String(attempt.retryAfter))
    throw new ServerError({
      statusCode: 429,
      message: 'Too many pairing attempts',
    })
  }
  await next()
})

const device: OpenAPIHono<AppEnv> = createOpenAPIApp()

device.openapi(
  createRoute({
    method: 'post',
    path: '/pairings',
    security: ownerSessionSecurity,
    middleware: [authMiddleware({ sessionOnly: true })],
    responses: {
      201: {
        description:
          'One-time device pairing code. It is only returned here and expires after ten minutes.',
        content: {
          'application/json': {
            schema: createResponseSchema(CreatedDevicePairingSchema),
          },
        },
      },
      401: jsonErrorResponse('Owner browser session required'),
      403: jsonErrorResponse('Forbidden'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await createDevicePairing(requireOwnerUser(c).id),
      201,
    ),
)

device.openapi(
  createRoute({
    method: 'post',
    path: '/pairings/exchange',
    security: [],
    middleware: [
      exchangeRateLimit,
      bodyLimit({
        maxSize: 1024,
        onError: (c) =>
          generateJsonResponse(
            c,
            null,
            413,
            'Pairing request exceeds the size limit',
          ),
      }),
    ],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: DevicePairingExchangeSchema },
        },
      },
    },
    responses: {
      201: {
        description:
          'Device API key. The full key is only returned here; the code cannot be used again.',
        content: {
          'application/json': {
            schema: createResponseSchema(CreatedApiKeySchema),
          },
        },
      },
      401: jsonErrorResponse('Pairing code is invalid, used or expired'),
      403: jsonErrorResponse('Forbidden'),
      413: jsonErrorResponse('Pairing request exceeds the size limit'),
      422: validationErrorResponse,
      429: jsonErrorResponse('Too many pairing attempts'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await exchangeDevicePairing(c.req.valid('json')),
      201,
    ),
)

device.openapi(
  createRoute({
    method: 'get',
    path: '/state',
    middleware: [authMiddleware()],
    request: { query: DeviceStateQuerySchema },
    responses: {
      200: {
        description:
          'The device feed: whether it is built, its epoch, the highest sequence and the oldest one tombstones are held from, and with rows=true its count of live rows',
        content: {
          'application/json': {
            schema: createResponseSchema(DeviceFeedStateSchema),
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
      await readDeviceFeedState(c.req.valid('query').rows === 'true'),
      200,
    ),
)

device.openapi(
  createRoute({
    method: 'get',
    path: '/snapshot',
    middleware: [authMiddleware()],
    request: { query: DeviceSnapshotQuerySchema },
    responses: {
      200: {
        description:
          'Live rows of one entity after a sequence, in sequence order, or a reset when the epoch has changed',
        content: {
          'application/json': {
            schema: createResponseSchema(DeviceSnapshotResponseSchema),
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
      await readDeviceSnapshot(c.req.valid('query')),
      200,
    ),
)

device.openapi(
  createRoute({
    method: 'get',
    path: '/changes',
    middleware: [authMiddleware()],
    request: { query: DeviceChangesQuerySchema },
    responses: {
      200: {
        description:
          'Rows and tombstones of every entity after a sequence, in sequence order, or a reset when the epoch has changed or the sequence is older than the tombstones held',
        content: {
          'application/json': {
            schema: createResponseSchema(DeviceChangesResponseSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    const page = await measureRequestPhase('deviceChanges', () =>
      readDeviceChanges(c.req.valid('query')),
    )
    if (!page.reset && page.pending && !page.hasMore) requestDeviceFeedRefresh()
    return generateJsonResponse(c, page, 200)
  },
)

export default device
