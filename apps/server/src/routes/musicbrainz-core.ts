import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi'
import { MusicBrainzCoreAlbumDataSchema } from '@repo/schemas/musicbrainz-core-album-data'
import {
  SeriesDirectoryDetailSchema,
  SeriesDirectoryPageSchema,
  SeriesDirectoryQuerySchema,
  SeriesAlbumMemberDetailSchema,
  SeriesMemberCountSchema,
  SeriesMembersPageSchema,
  SeriesMembersQuerySchema,
} from '@repo/schemas/musicbrainz-series-directory'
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
  browseMusicBrainzSeries,
  getMusicBrainzSeries,
} from '@/services/musicbrainz-series-directory'
import { readPinnedCoreAlbumDetails } from '@/services/pinned-core-album-details'
import {
  readPinnedSeriesAlbum,
  readPinnedSeriesMemberCount,
  readPinnedSeriesMembers,
} from '@/services/pinned-series-members'

const core: OpenAPIHono<AppEnv> = createOpenAPIApp()
const errors = {
  401: jsonErrorResponse('Unauthorized'),
  422: validationErrorResponse,
}
const rosterErrors = {
  ...errors,
  404: jsonErrorResponse('Series or page unavailable'),
  409: jsonErrorResponse('Snapshot unavailable'),
  503: jsonErrorResponse('Source roster unavailable'),
}
core.openapi(
  createRoute({
    method: 'get',
    path: '/series/{id}/members/count',
    middleware: [authMiddleware()],
    request: { params: z.object({ id: z.uuid() }) },
    responses: {
      ...rosterErrors,
      200: {
        description: 'Count of complete MusicBrainz series membership',
        content: {
          'application/json': {
            schema: createResponseSchema(SeriesMemberCountSchema),
          },
        },
      },
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await readPinnedSeriesMemberCount(c.req.valid('param').id.toLowerCase()),
      200,
    ),
)
core.openapi(
  createRoute({
    method: 'get',
    path: '/series/{id}/members',
    middleware: [authMiddleware()],
    request: {
      params: z.object({ id: z.uuid() }),
      query: SeriesMembersQuerySchema,
    },
    responses: {
      ...rosterErrors,
      200: {
        description: 'Complete MusicBrainz series membership in source order',
        content: {
          'application/json': {
            schema: createResponseSchema(SeriesMembersPageSchema),
          },
        },
      },
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await readPinnedSeriesMembers(
        c.req.valid('param').id.toLowerCase(),
        c.req.valid('query').page,
      ),
      200,
    ),
)
core.openapi(
  createRoute({
    method: 'get',
    path: '/series/{id}/members/{relationId}',
    middleware: [authMiddleware()],
    request: {
      params: z.object({
        id: z.uuid(),
        relationId: z.coerce.number().int().positive(),
      }),
      query: SeriesMembersQuerySchema,
    },
    responses: {
      ...rosterErrors,
      200: {
        description: 'Pinned album and original series relationship',
        content: {
          'application/json': {
            schema: createResponseSchema(SeriesAlbumMemberDetailSchema),
          },
        },
      },
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await readPinnedSeriesAlbum(
        c.req.valid('param').id.toLowerCase(),
        c.req.valid('param').relationId,
        c.req.valid('query').page,
      ),
      200,
    ),
)
core.openapi(
  createRoute({
    method: 'get',
    path: '/series',
    middleware: [authMiddleware()],
    request: { query: SeriesDirectoryQuerySchema },
    responses: {
      ...errors,
      200: {
        description: 'Pinned MusicBrainz series directory',
        content: {
          'application/json': {
            schema: createResponseSchema(SeriesDirectoryPageSchema),
          },
        },
      },
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await browseMusicBrainzSeries(c.req.valid('query')),
      200,
    ),
)
core.openapi(
  createRoute({
    method: 'get',
    path: '/series/{id}',
    middleware: [authMiddleware()],
    request: { params: z.object({ id: z.uuid() }) },
    responses: {
      ...errors,
      404: jsonErrorResponse('Series unavailable'),
      200: {
        description: 'Series with directed relationships',
        content: {
          'application/json': {
            schema: createResponseSchema(SeriesDirectoryDetailSchema),
          },
        },
      },
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await getMusicBrainzSeries(c.req.valid('param').id),
      200,
    ),
)
core.openapi(
  createRoute({
    method: 'get',
    path: '/albums/{groupId}/data',
    middleware: [authMiddleware()],
    request: {
      params: z.object({ groupId: z.uuid() }),
      query: z.object({
        releaseId: z.uuid().optional(),
        revision: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,96}$/)
          .optional(),
        snapshotDate: z.iso.date().optional(),
        page: z.coerce.number().int().min(1).max(10000000).default(1),
      }),
    },
    responses: {
      ...errors,
      404: jsonErrorResponse('Release unavailable'),
      409: jsonErrorResponse('Snapshot unavailable'),
      503: jsonErrorResponse('Page unavailable'),
      200: {
        description:
          'Release-group and edition evidence from the pinned reference',
        content: {
          'application/json': {
            schema: createResponseSchema(MusicBrainzCoreAlbumDataSchema),
          },
        },
      },
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await readPinnedCoreAlbumDetails(
        c.req.valid('param').groupId,
        c.req.valid('query'),
      ),
      200,
    ),
)
export default core
