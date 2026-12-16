// Install OpenAPI support before shared modules construct Zod schemas.
import { createRoute, z } from '@hono/zod-openapi'
import { Scalar } from '@scalar/hono-api-reference'
import { compress } from 'hono/compress'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'
import { SONOS_PLAYBACK_CLIENT_HEADER } from '@repo/schemas/playback'
import { SONOS_PAGE_HEADER, SONOS_REASON_HEADER } from '@repo/schemas/sonos'
import { env } from '@/env'
import { auth } from '@/lib/auth'
import { ServerError } from '@/lib/error'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  ownerSessionSecurity,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import { recordCatalogRequestFailure } from '@/lib/request-log'
import { logger } from '@/middlewares/logger'
import {
  authMiddleware,
  isDevicePairingExchange,
  mutationOriginMiddleware,
} from '@/middlewares/auth'
import albums from '@/routes/albums'
import catalog from '@/routes/catalog'
import spotifyAlbumReference from '@/routes/spotify-album-reference'
import films from '@/routes/films'
import tracks from '@/routes/tracks'
import playlists from '@/routes/playlists'
import soundcharts from '@/routes/soundcharts'
import libraryPlaylists from '@/routes/library-playlists'
import playlistExplore from '@/routes/playlist-explore'
import resourceSearch from '@/routes/resource-search'
import recentSources from '@/routes/recent-sources'
import providerSearch from '@/routes/provider-search'
import { albumCollections, filmCollections } from '@/routes/collections'
import { artists, people } from '@/routes/creators'
import jobs from '@/routes/jobs'
import imports from '@/routes/imports'
import albumImports from '@/routes/album-imports'
import sonos from '@/routes/sonos'
import playback from '@/routes/playback'
import performance from '@/routes/performance'
import spotify from '@/routes/spotify'
import tidal from '@/routes/tidal'
import sonovault from '@/routes/sonovault'
import sonovaultCandidates from '@/routes/sonovault-candidates'
import lastfm from '@/routes/lastfm'
import youtube from '@/routes/youtube'
import subscriptions from '@/routes/subscriptions'
import media from '@/routes/media'
import browseSelection from '@/routes/browse-selection'
import providers from '@/routes/providers'
import browseSources from '@/routes/browse-sources'
import tags from '@/routes/tags'
import libraryChanges from '@/routes/library-changes'
import ratingsExplorer from '@/routes/ratings-explorer'
import {
  albumUnlistedNames,
  trackParts,
  trackVersionChanges,
} from '@/routes/track-versions'
import { trackDuplicates, trackSeparations } from '@/routes/track-duplicates'
import { artistMerges } from '@/routes/artist-merges'
import { albumMerges, albumNames } from '@/routes/album-merges'
import manualAdd from '@/routes/manual-add'
import musicbrainzSeriesMatches from '@/routes/musicbrainz-series-matches'
import findMatch from '@/routes/find-match'
import matchDecisions from '@/routes/match-decisions'
import musicbrainzCore from '@/routes/musicbrainz-core'
import musicbrainzLocal from '@/routes/musicbrainz-local'
import ai from '@/routes/ai'
import user from '@/routes/user'
import device from '@/routes/device'
import mcpOAuthRoutes from '@/routes/mcp-oauth'
import { handleMcpRequest } from '@/routes/mcp'
import { createMcpCatalog } from '@/services/mcp-catalog'

const app = createOpenAPIApp({
  strict: false,
})

// Workers compress responses at the edge; pre-compressing an internal service
// response causes a second compression pass through the Next.js proxy.
if (env.RUNTIME_KIND !== 'cloudflare') app.use(compress())
app.use(logger())
app.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store')
  c.header('CDN-Cache-Control', 'no-store')
  c.header('Cloudflare-CDN-Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  await next()
})
const trustedCors = cors({
  origin: env.TRUSTED_ORIGINS,
  allowHeaders: [
    'Content-Type',
    'Authorization',
    SONOS_PAGE_HEADER,
    SONOS_REASON_HEADER,
    SONOS_PLAYBACK_CLIENT_HEADER,
  ],
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  credentials: true,
  exposeHeaders: ['Content-Type', 'Authorization', 'Retry-After'],
})
// Device clients send a device key, never cookies, so no credentials.
const deviceCors = cors({
  origin: (origin) => origin,
  allowHeaders: ['Authorization', 'Content-Type'],
  allowMethods: ['GET', 'HEAD', 'POST'],
  exposeHeaders: ['Retry-After'],
})
app.use((c, next) => {
  const origin = c.req.header('origin')
  return (c.req.path === '/api/v1/device' ||
    c.req.path.startsWith('/api/v1/device/')) &&
    origin !== undefined &&
    !env.TRUSTED_ORIGINS.includes(origin) &&
    env.DEVICE_ALLOWED_ORIGINS.includes(origin)
    ? deviceCors(c, next)
    : trustedCors(c, next)
})
app.use('*', secureHeaders())

app.route('/', mcpOAuthRoutes)
app.all('/api/mcp', (c) =>
  handleMcpRequest(c.req.raw, getCatalog, (request) => app.fetch(request)),
)

app.use('*', mutationOriginMiddleware())

app.on(['POST', 'GET'], '/api/auth/*', async (c) => {
  if (c.req.raw.headers.has('authorization'))
    throw new ServerError({ statusCode: 401, message: 'Unauthorized' })
  return auth.handler(c.req.raw)
})

const requireOwner = authMiddleware()
app.use('*', (c, next) => {
  // Health probes and the OAuth relays carry no library/account data. The
  // completion endpoints still require the owner session and validate state.
  if (isDevicePairingExchange(c.req.method, c.req.path)) return next()
  if (
    ['GET', 'HEAD'].includes(c.req.method) &&
    [
      '/api/v1/healthcheck',
      '/api/v1/healthcheck/',
      '/api/v1/spotify/callback',
      '/api/v1/spotify/callback/',
      '/api/v1/youtube/callback',
      '/api/v1/youtube/callback/',
      '/api/v1/sonos/callback',
      '/api/v1/sonos/callback/',
    ].includes(c.req.path)
  )
    return next()
  return requireOwner(c, next)
})

const v1ApiBase = app.basePath('/api/v1')

v1ApiBase.route('/albums', albumUnlistedNames)
v1ApiBase.route('/tracks', trackParts)
v1ApiBase.route('/tracks', trackDuplicates)
v1ApiBase.route('/albums', albums)
v1ApiBase.route('/films', films)
v1ApiBase.route('/ratings', ratingsExplorer)
v1ApiBase.route('/tracks', tracks)
v1ApiBase.route('/browse-selection', browseSelection)
v1ApiBase.route('/playlists', playlists)
v1ApiBase.route('/soundcharts', soundcharts)
v1ApiBase.route('/library-playlists', libraryPlaylists)
v1ApiBase.route('/playlist-explore', playlistExplore)
v1ApiBase.route('/collections', filmCollections)
v1ApiBase.route('/album-collections', albumCollections)
v1ApiBase.route('/artists', artists)
v1ApiBase.route('/people', people)
v1ApiBase.route('/search', resourceSearch)
v1ApiBase.route('/search', providerSearch)
v1ApiBase.route('/recent-sources', recentSources)
v1ApiBase.route('/media', media)
v1ApiBase.route('/catalog/spotify-album-reference', spotifyAlbumReference)
v1ApiBase.route('/catalog', catalog)
v1ApiBase.route('/providers', providers)
v1ApiBase.route('/browse-sources', browseSources)
v1ApiBase.route('/scrape/jobs', jobs)
v1ApiBase.route('/imports', imports)
v1ApiBase.route('/album-imports', albumImports)
v1ApiBase.route('/spotify', spotify)
v1ApiBase.route('/tidal', tidal)
v1ApiBase.route('/sonovault', sonovault)
v1ApiBase.route('/sonovault', sonovaultCandidates)
v1ApiBase.route('/lastfm', lastfm)
v1ApiBase.route('/youtube', youtube)
v1ApiBase.route('/sonos', sonos)
v1ApiBase.route('/playback', playback)
v1ApiBase.route('/performance', performance)
v1ApiBase.route('/subscriptions', subscriptions)
v1ApiBase.route('/tags', tags)
v1ApiBase.route('/library-changes/track-versions', trackVersionChanges)
v1ApiBase.route('/library-changes/track-separations', trackSeparations)
v1ApiBase.route('/library-changes/artist-merges', artistMerges)
v1ApiBase.route('/library-changes/album-merges', albumMerges)
v1ApiBase.route('/library-changes/album-names', albumNames)
v1ApiBase.route('/library-changes', libraryChanges)
v1ApiBase.route('/manual-add', manualAdd)
v1ApiBase.route('/find-match', findMatch)
v1ApiBase.route('/match-decisions', matchDecisions)
v1ApiBase.route('/musicbrainz-core', musicbrainzCore)
v1ApiBase.route('/musicbrainz-local', musicbrainzLocal)
v1ApiBase.route('/musicbrainz-series-matches', musicbrainzSeriesMatches)
v1ApiBase.route('/ai', ai)
v1ApiBase.route('/user', user)
v1ApiBase.route('/device', device)

v1ApiBase.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  description: 'API key created from the User page.',
})
v1ApiBase.openAPIRegistry.registerComponent('securitySchemes', 'ownerSession', {
  type: 'apiKey',
  in: 'cookie',
  name:
    env.NODE_ENV === 'production'
      ? '__Secure-better-auth.session_token'
      : 'better-auth.session_token',
  description: 'Owner browser session from signing in.',
})

const apiDescription = {
  openapi: '3.0.0',
  info: {
    version: '0.0.1',
    title: 'NFS Media Manager API',
    description:
      'Send an API key as Authorization: Bearer <key> for library requests. API keys work with authenticated machine requests that omit browser origin headers. API key management, provider credentials and connections, playback tokens and local worker pairing require an owner browser session. Each key allows 10,000 requests per hour. A 429 response from key authentication includes a Retry-After header.',
  },
  servers: [{ url: '/' }],
  security: [...ownerSessionSecurity, { bearerAuth: [] }],
}

// Generate from the mounted routes after runtime-specific handlers are registered.
// Cache only route definitions. Tool results and grants belong to individual requests.
let mcpCatalog: ReturnType<typeof createMcpCatalog> | undefined
function getCatalog(): ReturnType<typeof createMcpCatalog> {
  return (mcpCatalog ??= createMcpCatalog(
    v1ApiBase.getOpenAPIDocument(apiDescription),
    app.routes,
  ))
}

const v1ApiRoutes = v1ApiBase
  .openapi(
    createRoute({
      method: 'get',
      path: '/healthcheck',
      security: [],
      responses: {
        200: {
          description: 'Service healthcheck.',
          content: {
            'application/json': {
              schema: createResponseSchema(
                z.object({
                  message: z.string(),
                }),
              ),
            },
          },
        },
        500: jsonErrorResponse('Healthcheck failed'),
      },
    }),
    (c) => generateJsonResponse(c, { message: 'OK' }, 200),
  )
  .doc('/doc', apiDescription)
  .get(
    '/scalar',
    Scalar(() => ({
      url: '/api/v1/doc',
      cdn: `${new URL(env.APP_URL).origin}/vendor/scalar/1.78.1.js`,
      agent: { disabled: true },
      hideClientButton: true,
      persistAuth: false,
      proxyUrl: '',
      showDeveloperTools: 'never',
      telemetry: false,
      withDefaultFonts: false,
    })),
  )

app.onError(async (err, c) => {
  recordCatalogRequestFailure(err)
  if (err instanceof ServerError) {
    return c.json(err.response, err.response.statusCode)
  }
  if (
    c.req.path === '/api/mcp' ||
    c.req.path.startsWith('/api/mcp/') ||
    c.req.path.startsWith('/.well-known/')
  ) {
    return c.json({ error: 'Service unavailable' }, 500)
  }

  if (err instanceof Error) {
    return generateJsonResponse(
      c,
      env.NODE_ENV === 'production'
        ? null
        : {
            cause: err.cause,
            stack: err.stack,
          },
      500,
      'Internal Server Error',
    )
  }

  return generateJsonResponse(
    c,
    env.NODE_ENV === 'production' ? null : err,
    500,
    'Internal Server Error',
  )
})

app.notFound((c) =>
  generateJsonResponse(
    c,
    null,
    404,
    "Endpoint you're looking for is not found: " + c.req.url,
  ),
)

export default app
