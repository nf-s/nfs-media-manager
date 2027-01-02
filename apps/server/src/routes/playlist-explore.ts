import { createRoute } from '@hono/zod-openapi'
import {
  PlaylistAlbumsQuerySchema,
  PlaylistAlbumsSchema,
} from '@repo/schemas/playlist-albums'
import {
  PlaylistListsQuerySchema,
  PlaylistListsPageSchema,
} from '@repo/schemas/playlist-lists'
import { getPlaylistAlbums } from '@/services/playlist-albums'
import { getPlaylistLists } from '@/services/playlist-lists'
import {
  PlaylistExploreParamsSchema,
  PlaylistExploreQuerySchema,
  PlaylistExploreReadQuerySchema,
  PlaylistExploreSchema,
  PlaylistMatchQuoteSchema,
  PlaylistMatchJobsSchema,
} from '@repo/schemas/playlist-explore'
import {
  PlaylistOverlapPageSchema,
  PlaylistOverlapJobSchema,
  PlaylistOverlapReadSchema,
  PlaylistOverlapQuerySchema,
} from '@repo/schemas/playlist-overlap'
import {
  getPlaylistOverlap,
  readPlaylistOverlap,
} from '@/services/playlist-overlap'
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
import {
  matchPlaylistExplore,
  quotePlaylistExplore,
} from '@/services/playlist-explore-match'

const app = createOpenAPIApp()

app.openapi(
  createRoute({
    method: 'get',
    path: '/{kind}/{id}/albums',
    middleware: [authMiddleware()],
    request: {
      params: PlaylistExploreParamsSchema,
      query: PlaylistAlbumsQuerySchema,
    },
    responses: {
      200: {
        description:
          'Similar albums from shared collections or saved TIDAL lists',
        content: {
          'application/json': {
            schema: createResponseSchema(PlaylistAlbumsSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
      422: jsonErrorResponse('Unsupported playlist'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await getPlaylistAlbums(
        c.req.valid('param'),
        c.req.valid('query').source,
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/{kind}/{id}/lists',
    middleware: [authMiddleware()],
    request: {
      params: PlaylistExploreParamsSchema,
      query: PlaylistListsQuerySchema,
    },
    responses: {
      200: {
        description:
          'Collections ranked by shared albums, or the albums shared with one collection',
        content: {
          'application/json': {
            schema: createResponseSchema(PlaylistListsPageSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
      422: jsonErrorResponse('Unsupported playlist'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await getPlaylistLists(
        c.req.valid('param'),
        c.req.valid('query'),
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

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
    request: {
      params: PlaylistExploreParamsSchema,
      query: PlaylistExploreReadQuerySchema,
    },
    responses: {
      200: {
        description:
          'Queue a read of the unstored lists for the selected provider, or both providers when omitted',
        content: {
          'application/json': {
            schema: createResponseSchema(PlaylistExploreSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
      409: jsonErrorResponse("The read needs more than Last.fm's budget left"),
      422: jsonErrorResponse(
        'Unsupported playlist or invalid provider selection',
      ),
      429: jsonErrorResponse('The provider is rate limited or halted'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await readPlaylistExplore(
        c.req.valid('param'),
        requireOwnerUser(c).id,
        c.req.valid('query').provider,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/{kind}/{id}/lookup/plan',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: { params: PlaylistExploreParamsSchema },
    responses: {
      200: {
        description:
          'The exact cost of matching eligible suggestions in ranks 1–100. No jobs or provider requests.',
        content: {
          'application/json': {
            schema: createResponseSchema(PlaylistMatchQuoteSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
      409: jsonErrorResponse('A read is in progress'),
      422: jsonErrorResponse('Unsupported playlist'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await quotePlaylistExplore(c.req.valid('param'), requireOwnerUser(c).id),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/{kind}/{id}/lookup',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: {
      params: PlaylistExploreParamsSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: PlaylistMatchQuoteSchema } },
      },
    },
    responses: {
      200: {
        description: 'Lookup jobs admitted for the confirmed quote',
        content: {
          'application/json': {
            schema: createResponseSchema(PlaylistMatchJobsSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
      409: jsonErrorResponse('Check the cost again'),
      422: jsonErrorResponse('Unsupported playlist'),
      429: jsonErrorResponse('Provider requests are paused'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await matchPlaylistExplore(
        c.req.valid('param'),
        requireOwnerUser(c).id,
        c.req.valid('json'),
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/{kind}/{id}/playlists',
    middleware: [authMiddleware()],
    request: {
      params: PlaylistExploreParamsSchema,
      query: PlaylistOverlapQuerySchema,
    },
    responses: {
      200: {
        description:
          'Saved public Spotify playlists ranked by distinct shared tracks',
        content: {
          'application/json': {
            schema: createResponseSchema(PlaylistOverlapPageSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
      422: jsonErrorResponse('Unsupported playlist'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await getPlaylistOverlap(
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
    path: '/{kind}/{id}/playlists/read',
    middleware: [authMiddleware(), mutationOriginMiddleware()],
    request: {
      params: PlaylistExploreParamsSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: PlaylistOverlapReadSchema } },
      },
    },
    responses: {
      200: {
        description:
          'Find missing Spotify placements or explicitly refresh saved results',
        content: {
          'application/json': {
            schema: createResponseSchema(PlaylistOverlapJobSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Playlist not found'),
      409: jsonErrorResponse('No tracks to read'),
      422: jsonErrorResponse('Unsupported playlist or provider unavailable'),
      429: jsonErrorResponse('Provider requests paused'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await readPlaylistOverlap(
        c.req.valid('param'),
        requireOwnerUser(c).id,
        c.req.valid('json').confirmation,
        c.req.valid('json').refresh,
      ),
      200,
    ),
)

export default app
