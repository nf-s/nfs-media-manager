import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import { z } from 'zod'
import {
  SoundchartsIdSchema,
  PlaylistProviderSchema,
  PublicPlaylistLimitSchema,
  PublicPlaylistReadSchema,
  PublicPlaylistSyncSettingsSchema,
  SoundchartsFetchQuerySchema,
  SoundchartsPlacementPageSchema,
  SoundchartsPlacementsQuerySchema,
  SoundchartsPlaylistSchema,
  SoundchartsSnapshotEntriesQuerySchema,
  SoundchartsSnapshotEntriesSchema,
  SoundchartsSnapshotQuerySchema,
} from '@repo/schemas/soundcharts'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware, requireOwnerUser } from '@/middlewares/auth'
import { savePublicPlaylistSyncSettings } from '@/services/public-playlist-source'
import {
  fetchPublicPlaylist,
  fetchPublicPlaylistPlacements,
  readPublicPlaylist,
  readPublicPlaylistEntries,
  readPublicPlaylistPlacements,
} from '@/services/soundcharts'

const track = z.object({ itemId: SoundchartsIdSchema })
const playlist = z.object({ playlistId: SoundchartsIdSchema })
const placements = '/tracks/{itemId}/placements'
const snapshot = '/playlists/{playlistId}/snapshot'
const auth = authMiddleware()
const fetchErrors = {
  401: jsonErrorResponse('Unauthorized'),
  404: jsonErrorResponse('Item not found'),
  422: validationErrorResponse,
  429: jsonErrorResponse('Soundcharts request limit reached'),
}
const app: OpenAPIHono<AppEnv> = createOpenAPIApp()
app.openapi(
  createRoute({
    method: 'get',
    path: placements,
    middleware: [auth],
    request: { params: track, query: SoundchartsPlacementsQuerySchema },
    responses: {
      200: {
        description: 'Cached public playlist placements',
        content: {
          'application/json': {
            schema: createResponseSchema(SoundchartsPlacementPageSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Track not found'),
    },
  }),
  async (c) => {
    return generateJsonResponse(
      c,
      await readPublicPlaylistPlacements(
        c.req.valid('param').itemId,
        c.req.valid('query'),
      ),
      200,
    )
  },
)
app.openapi(
  createRoute({
    method: 'post',
    path: placements,
    middleware: [auth],
    request: {
      params: track,
      query: SoundchartsPlacementsQuerySchema.extend(
        SoundchartsFetchQuerySchema.shape,
      ),
    },
    responses: {
      ...fetchErrors,
      200: {
        description: 'Current public playlist placements and fetch status',
        content: {
          'application/json': {
            schema: createResponseSchema(SoundchartsPlacementPageSchema),
          },
        },
      },
      409: jsonErrorResponse('Track has no recording identifier'),
    },
  }),
  async (c) => {
    const { refresh, ...query } = c.req.valid('query')
    return generateJsonResponse(
      c,
      await fetchPublicPlaylistPlacements(
        c.req.valid('param').itemId,
        query,
        requireOwnerUser(c).id,
        refresh === 'true',
      ),
      200,
    )
  },
)
app.openapi(
  createRoute({
    method: 'get',
    path: snapshot,
    middleware: [auth],
    request: { params: playlist, query: SoundchartsSnapshotQuerySchema },
    responses: {
      200: {
        description: 'Saved public playlist tracks and sync settings',
        content: {
          'application/json': {
            schema: createResponseSchema(SoundchartsPlaylistSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await readPublicPlaylist(
        c.req.valid('param').playlistId,
        c.req.valid('query').seedTrackId,
        c.req.valid('query').offset,
        c.req.valid('query').version,
        requireOwnerUser(c).id,
      ),
      200,
    ),
)
app.openapi(
  createRoute({
    method: 'get',
    path: '/playlists/{playlistId}/snapshot/entries',
    middleware: [auth],
    request: { params: playlist, query: SoundchartsSnapshotEntriesQuerySchema },
    responses: {
      200: {
        description: 'Entries from a saved public playlist version',
        content: {
          'application/json': {
            schema: createResponseSchema(SoundchartsSnapshotEntriesSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist snapshot not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    const { version, offset, ...sort } = c.req.valid('query')
    return generateJsonResponse(
      c,
      await readPublicPlaylistEntries(
        c.req.valid('param').playlistId,
        version,
        offset,
        sort,
      ),
      200,
    )
  },
)
app.openapi(
  createRoute({
    method: 'post',
    path: snapshot,
    middleware: [auth],
    request: {
      params: playlist,
      query: SoundchartsSnapshotQuerySchema.pick({ seedTrackId: true }).extend({
        ...SoundchartsFetchQuerySchema.shape,
        provider: PlaylistProviderSchema.optional(),
        joinJobId: SoundchartsIdSchema.optional(),
        action: PublicPlaylistReadSchema.shape.action
          .or(z.literal('select'))
          .optional(),
        limit: z
          .union([
            z.literal('all'),
            z.coerce.number().pipe(PublicPlaylistLimitSchema),
          ])
          .optional(),
      }),
    },
    responses: {
      ...fetchErrors,
      200: {
        description: 'Saved public playlist tracks and fetch status',
        content: {
          'application/json': {
            schema: createResponseSchema(SoundchartsPlaylistSchema),
          },
        },
      },
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await fetchPublicPlaylist(
        c.req.valid('param').playlistId,
        c.req.valid('query').seedTrackId,
        requireOwnerUser(c).id,
        c.req.valid('query').refresh === 'true',
        c.req.valid('query').provider,
        c.req.valid('query').joinJobId,
        c.req.valid('query').action,
        c.req.valid('query').limit,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'put',
    path: '/playlists/{playlistId}/sync-settings',
    middleware: [auth],
    request: {
      params: playlist,
      body: {
        required: true,
        content: {
          'application/json': { schema: PublicPlaylistSyncSettingsSchema },
        },
      },
    },
    responses: {
      ...fetchErrors,
      409: jsonErrorResponse('Playlist source changed'),
      200: {
        description: 'Saved public playlist read settings',
        content: {
          'application/json': {
            schema: createResponseSchema(PublicPlaylistSyncSettingsSchema),
          },
        },
      },
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await savePublicPlaylistSyncSettings(
        c.req.valid('param').playlistId,
        requireOwnerUser(c).id,
        c.req.valid('json'),
      ),
      200,
    ),
)

export default app
