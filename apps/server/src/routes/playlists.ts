import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import { BrowseCountSchema } from '@repo/schemas/browse'
import {
  CoverageEntriesQuerySchema,
  CoverageEntriesSchema,
  CoverageQuerySchema,
  CoverageSchema,
} from '@repo/schemas/coverage'
import { ListeningSeriesSchema } from '@repo/schemas/lastfm'
import {
  PendingAdditionInputSchema,
  PendingAdditionResultSchema,
  PendingAdditionsSchema,
  PendingAdditionUndoSchema,
  PlaylistDuplicateSettingsSchema,
} from '@repo/schemas/playlist-sync'
import {
  PlaylistAlbumAdditionsQuerySchema,
  PlaylistAlbumAdditionsSchema,
  PlaylistBrowsePageSchema,
  PlaylistBrowseQuerySchema,
  PlaylistDetailQuerySchema,
  PlaylistDetailSchema,
  PlaylistListeningQuerySchema,
  PlaylistAlbumCheckSchema,
  PlaylistRemovalSchema,
  PlaylistSummarySchema,
  PlaylistSyncSettingsSchema,
  UpdatePlaylistPresentationSchema,
} from '@repo/schemas/tracks'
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
import { authMiddleware, requireOwnerUser } from '@/middlewares/auth'
import {
  countPlaylists,
  listPlaylistBrowsePage,
  listPlaylists,
  updatePlaylistPresentation,
} from '@/services/playlist-directory'
import {
  getPlaylistDetail,
  removeImportedPlaylist,
  updatePlaylistSyncSchedule,
} from '@/services/tracks'
import { listSpotifyPlaylistAdditions } from '@/services/spotify-playlist-additions'
import { getPlaylistListeningSeries } from '@/services/listening-series'
import {
  addPendingAdditions,
  cancelPendingAddition,
  checkPendingAddition,
  listPendingAdditions,
  undoPendingAddition,
  updatePlaylistDuplicatePolicy,
} from '@/services/spotify-playlist-pending-additions'
import {
  getPlaylistArtistCoverage,
  getPlaylistCoverage,
  getPlaylistCoverageEntries,
} from '@/services/metadata-coverage'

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

const PlaylistParamsSchema = z.object({ id: z.string().min(1) })

const app: OpenAPIHono<AppEnv> = createOpenAPIApp()
  .openapi(
    createRoute({
      method: 'get',
      path: '/',
      middleware: [authMiddleware()],
      request: { query: PlaylistBrowseQuerySchema },
      responses: {
        200: {
          description:
            'One page of playlists with stored counts and sync state',
          content: {
            'application/json': {
              schema: createResponseSchema(z.array(PlaylistSummarySchema)),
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
        await listPlaylists(c.req.valid('query'), userId(c)),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'put',
      path: '/:id/duplicate-policy',
      middleware: [authMiddleware(), sameOrigin],
      request: {
        params: PlaylistParamsSchema,
        body: {
          required: true,
          content: {
            'application/json': { schema: PlaylistDuplicateSettingsSchema },
          },
        },
      },
      responses: {
        200: {
          description:
            'Set what adding to an imported Spotify playlist does with tracks it already holds; returns the playlist',
          content: {
            'application/json': {
              schema: createResponseSchema(PlaylistSummarySchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        403: jsonErrorResponse('Request origin is not allowed'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) => {
      requireOwnerUser(c)
      return generateJsonResponse(
        c,
        await updatePlaylistDuplicatePolicy(
          c.req.valid('param').id,
          c.req.valid('json').duplicatePolicy,
        ),
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/browse-page',
      middleware: [authMiddleware()],
      request: { query: PlaylistBrowseQuerySchema },
      responses: {
        200: {
          description:
            'Playlist rows with stored counts, sync state and a continuation indicator',
          content: {
            'application/json': {
              schema: createResponseSchema(PlaylistBrowsePageSchema),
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
        await listPlaylistBrowsePage(c.req.valid('query'), userId(c)),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/browse-count',
      middleware: [authMiddleware()],
      request: { query: PlaylistBrowseQuerySchema },
      responses: {
        200: {
          description:
            'Exact count of stored playlists matching the current filters',
          content: {
            'application/json': {
              schema: createResponseSchema(BrowseCountSchema),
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
        await countPlaylists(c.req.valid('query'), userId(c)),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/additions',
      middleware: [authMiddleware()],
      request: { query: PlaylistAlbumAdditionsQuerySchema },
      responses: {
        200: {
          description:
            'The latest job adding the album to each playlist; no Spotify requests',
          content: {
            'application/json': {
              schema: createResponseSchema(PlaylistAlbumAdditionsSchema),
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
        await listSpotifyPlaylistAdditions(c.req.valid('query').albumId),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id',
      middleware: [authMiddleware()],
      request: {
        params: PlaylistParamsSchema,
        query: PlaylistDetailQuerySchema,
      },
      responses: {
        200: {
          description:
            'One playlist with its effective presentation, saved override and a page of entries. Use groupBy=album for one row per library album.',
          content: {
            'application/json': {
              schema: createResponseSchema(PlaylistDetailSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getPlaylistDetail(
          c.req.valid('param').id,
          c.req.valid('query'),
          userId(c),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/listening/series',
      middleware: [authMiddleware()],
      request: {
        params: PlaylistParamsSchema,
        query: PlaylistListeningQuerySchema,
      },
      responses: {
        200: {
          description:
            'Stored scrobbles linked to the playlist entries, by day for five years and by month',
          content: {
            'application/json': {
              schema: createResponseSchema(ListeningSeriesSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getPlaylistListeningSeries(
          c.req.valid('param').id,
          undefined,
          userId(c),
          c.req.valid('query').origin,
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/coverage',
      middleware: [authMiddleware()],
      request: { params: PlaylistParamsSchema, query: CoverageQuerySchema },
      responses: {
        200: {
          description:
            'Library albums with stored metadata from any source and per-provider missing data and scrape freshness',
          content: {
            'application/json': {
              schema: createResponseSchema(CoverageSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getPlaylistCoverage(
          c.req.valid('param').id,
          c.req.valid('query'),
          userId(c),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/coverage/artists',
      middleware: [authMiddleware()],
      request: { params: PlaylistParamsSchema, query: CoverageQuerySchema },
      responses: {
        200: {
          description:
            'Per artist provider, how many of the artists credited in the playlist have a current, stale or no profile',
          content: {
            'application/json': {
              schema: createResponseSchema(CoverageSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getPlaylistArtistCoverage(
          c.req.valid('param').id,
          c.req.valid('query'),
          userId(c),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/coverage/entries',
      middleware: [authMiddleware()],
      request: {
        params: PlaylistParamsSchema,
        query: CoverageEntriesQuerySchema,
      },
      responses: {
        200: {
          description:
            'Playlist entries whose library albums have stale or missing provider metadata. Use groupBy=album to list the affected albums.',
          content: {
            'application/json': {
              schema: createResponseSchema(CoverageEntriesSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getPlaylistCoverageEntries(
          c.req.valid('param').id,
          c.req.valid('query'),
          userId(c),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'put',
      path: '/:id/presentation',
      middleware: [authMiddleware(), sameOrigin],
      request: {
        params: PlaylistParamsSchema,
        body: {
          required: true,
          content: {
            'application/json': { schema: UpdatePlaylistPresentationSchema },
          },
        },
      },
      responses: {
        200: {
          description: 'Saved playlist type and effective presentation',
          content: {
            'application/json': {
              schema: createResponseSchema(PlaylistSummarySchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        403: jsonErrorResponse('Request origin is not allowed'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await updatePlaylistPresentation(
          c.req.valid('param').id,
          c.req.valid('json').presentation,
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'put',
      path: '/:id/sync-schedule',
      middleware: [authMiddleware(), sameOrigin],
      request: {
        params: PlaylistParamsSchema,
        body: {
          required: true,
          content: {
            'application/json': { schema: PlaylistSyncSettingsSchema },
          },
        },
      },
      responses: {
        200: {
          description:
            'Set how often an imported playlist is imported again; returns the playlist',
          content: {
            'application/json': {
              schema: createResponseSchema(PlaylistSummarySchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        403: jsonErrorResponse('Request origin is not allowed'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await updatePlaylistSyncSchedule(
          c.req.valid('param').id,
          c.req.valid('json').schedule,
          userId(c),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/additions/check',
      middleware: [authMiddleware()],
      request: {
        params: PlaylistParamsSchema,
        query: PlaylistAlbumAdditionsQuerySchema,
      },
      responses: {
        200: {
          description:
            'How many of the album’s tracks the stored copy of the playlist holds; no Spotify requests',
          content: {
            'application/json': {
              schema: createResponseSchema(PlaylistAlbumCheckSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Playlist or album not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await checkPendingAddition(
          c.req.valid('param').id,
          c.req.valid('query'),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/:id/additions',
      middleware: [authMiddleware(), sameOrigin],
      request: {
        params: PlaylistParamsSchema,
        body: {
          required: true,
          content: {
            'application/json': { schema: PendingAdditionInputSchema },
          },
        },
      },
      responses: {
        200: {
          description:
            'Store tracks or an album for the next sync, or return the duplicate check',
          content: {
            'application/json': {
              schema: createResponseSchema(PendingAdditionResultSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        403: jsonErrorResponse('Request origin is not allowed'),
        404: jsonErrorResponse('Playlist, track or album not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await addPendingAdditions(
          requireOwnerUser(c).id,
          c.req.valid('param').id,
          c.req.valid('json'),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/pending-additions',
      middleware: [authMiddleware()],
      request: { params: PlaylistParamsSchema },
      responses: {
        200: {
          description: 'Waiting additions and entries the sync could not send',
          content: {
            'application/json': {
              schema: createResponseSchema(PendingAdditionsSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        422: validationErrorResponse,
      },
    }),
    async (c) => {
      requireOwnerUser(c)
      return generateJsonResponse(
        c,
        await listPendingAdditions(c.req.valid('param').id),
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'delete',
      path: '/:id/pending-additions/batches/:batchId',
      middleware: [authMiddleware(), sameOrigin],
      request: {
        params: PlaylistParamsSchema.extend({
          batchId: z.string().min(1).max(200),
        }),
      },
      responses: {
        200: {
          description: 'Undo a batch of unsent additions',
          content: {
            'application/json': {
              schema: createResponseSchema(PendingAdditionUndoSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        403: jsonErrorResponse('Request origin is not allowed'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) => {
      requireOwnerUser(c)
      const { id, batchId } = c.req.valid('param')
      return generateJsonResponse(
        c,
        await undoPendingAddition(id, batchId),
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'delete',
      path: '/:id/pending-additions/:additionId',
      middleware: [authMiddleware(), sameOrigin],
      request: {
        params: PlaylistParamsSchema.extend({
          additionId: z.string().min(1).max(200),
        }),
      },
      responses: {
        200: {
          description: 'Remove one unsent addition',
          content: {
            'application/json': {
              schema: createResponseSchema(PendingAdditionUndoSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        403: jsonErrorResponse('Request origin is not allowed'),
        404: jsonErrorResponse('Playlist not found'),
        422: validationErrorResponse,
      },
    }),
    async (c) => {
      requireOwnerUser(c)
      const { id, additionId } = c.req.valid('param')
      return generateJsonResponse(
        c,
        await cancelPendingAddition(id, additionId),
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'delete',
      path: '/:id',
      middleware: [authMiddleware()],
      request: { params: PlaylistParamsSchema },
      responses: {
        200: {
          description:
            'Remove an imported playlist and the tracks in no other playlist',
          content: {
            'application/json': {
              schema: createResponseSchema(PlaylistRemovalSchema),
            },
          },
        },
        401: jsonErrorResponse('Unauthorized'),
        404: jsonErrorResponse('Imported playlist not found'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await removeImportedPlaylist(c.req.valid('param').id),
        200,
      ),
  )

export default app
