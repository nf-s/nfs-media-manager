import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import {
  OpenPublicSpotifyPlaylistInputSchema,
  OpenPublicSpotifyPlaylistUrlInputSchema,
  PublicSpotifyPlaylistAddressSchema,
  PublicSpotifyPlaylistImportInputSchema,
  PublicSpotifyPlaylistSearchInputSchema,
  PublicSpotifyPlaylistSearchSchema,
} from '@repo/schemas/public-spotify-playlists'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  ownerSessionSecurity,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { authMiddleware, requireOwnerUser } from '@/middlewares/auth'
import {
  openPublicSpotifyPlaylistUrl,
  openPublicSpotifySearchResult,
  submitPublicSpotifySearch,
} from '@/services/public-spotify-playlist-search'
import { queuePublicSpotifyPlaylistImport } from '@/services/spotify-playlists'

const browserSession = authMiddleware({ sessionOnly: true })
const errors = {
  401: jsonErrorResponse('Owner session required'),
  403: jsonErrorResponse('Forbidden'),
  422: validationErrorResponse,
}
const app: OpenAPIHono<AppEnv> = createOpenAPIApp()

app.openapi(
  createRoute({
    method: 'post',
    path: '/search',
    security: ownerSessionSecurity,
    middleware: [browserSession],
    request: {
      body: {
        required: true,
        content: {
          'application/json': {
            schema: PublicSpotifyPlaylistSearchInputSchema,
          },
        },
      },
    },
    responses: {
      ...errors,
      200: {
        description: 'Public Spotify playlist search results',
        content: {
          'application/json': {
            schema: createResponseSchema(PublicSpotifyPlaylistSearchSchema),
          },
        },
      },
      409: jsonErrorResponse('Search already in progress'),
      429: jsonErrorResponse('Provider request limit reached'),
      502: jsonErrorResponse('Provider search failed'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await submitPublicSpotifySearch(
        c.req.valid('json'),
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/open',
    security: ownerSessionSecurity,
    middleware: [browserSession],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: OpenPublicSpotifyPlaylistInputSchema },
        },
      },
    },
    responses: {
      ...errors,
      200: {
        description: 'Canonical public Spotify playlist address',
        content: {
          'application/json': {
            schema: createResponseSchema(PublicSpotifyPlaylistAddressSchema),
          },
        },
      },
      404: jsonErrorResponse('Search result not found'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await openPublicSpotifySearchResult(
        c.req.valid('json'),
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/open-url',
    security: ownerSessionSecurity,
    middleware: [browserSession],
    request: {
      body: {
        required: true,
        content: {
          'application/json': {
            schema: OpenPublicSpotifyPlaylistUrlInputSchema,
          },
        },
      },
    },
    responses: {
      ...errors,
      200: {
        description:
          'Canonical public Spotify playlist address for a pasted URL',
        content: {
          'application/json': {
            schema: createResponseSchema(PublicSpotifyPlaylistAddressSchema),
          },
        },
      },
      404: jsonErrorResponse('Playlist not found'),
      409: jsonErrorResponse(
        'Lookup already in progress or playlist identity conflicts',
      ),
      429: jsonErrorResponse('Provider request limit reached'),
      502: jsonErrorResponse('Provider lookup failed'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await openPublicSpotifyPlaylistUrl(
        c.req.valid('json'),
        requireOwnerUser(c).id,
      ),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/import',
    security: ownerSessionSecurity,
    middleware: [browserSession],
    request: {
      body: {
        required: true,
        content: {
          'application/json': {
            schema: PublicSpotifyPlaylistImportInputSchema,
          },
        },
      },
    },
    responses: {
      ...errors,
      200: {
        description: 'Queued public Spotify playlist import',
        content: {
          'application/json': {
            schema: createResponseSchema(EnrichmentResultSchema),
          },
        },
      },
      404: jsonErrorResponse('Playlist not found'),
      409: jsonErrorResponse('Playlist import unavailable'),
      429: jsonErrorResponse('Provider request limit reached'),
    },
  }),
  async (c) => {
    const { playlistId, refresh, destination } = c.req.valid('json')
    return generateJsonResponse(
      c,
      await queuePublicSpotifyPlaylistImport(
        requireOwnerUser(c).id,
        playlistId,
        refresh === true,
        destination,
      ),
      200,
    )
  },
)

export default app
