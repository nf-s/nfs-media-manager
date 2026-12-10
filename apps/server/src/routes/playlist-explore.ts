import { createRoute } from '@hono/zod-openapi'
import {
  PlaylistExploreParamsSchema,
  PlaylistExploreQuerySchema,
  PlaylistExploreSchema,
} from '@repo/schemas/playlist-explore'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import {
  authMiddleware,
  mutationOriginMiddleware,
  requireOwnerUser,
} from '@/middlewares/auth'
import {
  getPlaylistExplore,
  readPlaylistExplore,
} from '@/services/playlist-explore'

const app = createOpenAPIApp()

app.openapi(
  createRoute({
    method: 'get',
    path: '/{kind}/{id}',
    middleware: [authMiddleware()],
    request: {
      params: PlaylistExploreParamsSchema,
      query: PlaylistExploreQuerySchema,
    },
    responses: {
      200: {
        description:
          "The stored TIDAL and Last.fm lists of the playlist's tracks, ranked into suggestions; no provider request",
        content: {
          'application/json': {
            schema: createResponseSchema(PlaylistExploreSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
      422: jsonErrorResponse('The playlist has no tracks to explore'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await getPlaylistExplore(
        c.req.valid('param'),
        c.req.valid('query'),
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/{kind}/{id}/read',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: { params: PlaylistExploreParamsSchema },
    responses: {
      200: {
        description:
          "Queue a read of each provider's lists of the playlist's tracks that are not stored yet",
        content: {
          'application/json': {
            schema: createResponseSchema(PlaylistExploreSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
      409: jsonErrorResponse("The read needs more than Last.fm's budget left"),
      422: jsonErrorResponse('The playlist has no tracks to explore'),
      429: jsonErrorResponse('The provider is rate limited or halted'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await readPlaylistExplore(c.req.valid('param'), requireOwnerUser(c).id),
      200,
    ),
)

export default app
