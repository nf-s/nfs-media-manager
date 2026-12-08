import {
  ProviderItemNotFoundError,
  ProviderRequestError,
  sanitizeProviderResponseBody,
  type MediaPluginTestContext,
  type MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import { PlaybackIsrcSchema } from '@repo/schemas/playback'
import { z } from 'zod'
import type { PublicProviderCapturePolicy } from '@/lib/provider-response-history'
import { retryAfterTime, unsignedHeaderInteger } from '@/lib/request-policy'
import { SpotifyIdSchema } from '@/lib/spotify-api'

export type SpotifyListingProvider = 'social-fetch' | 'groundsocial'
type Request = MediaPluginTestContext['request']

const SOCIAL_FETCH_ORIGIN = 'https://api.socialfetch.dev'
const GROUNDSOCIAL_ORIGIN = 'https://api.groundsocial.dev'
const SOCIAL_FETCH_PATH = '/v1/spotify/playlist'
const GROUNDSOCIAL_PATH = '/v1/spotify/playlists/'
const GROUNDSOCIAL_TEST_PLAYLIST = '37i9dQZF1DXcBWIGoYBM5M'
const RATE_LIMIT_COOLDOWN_MS = 60_000
const MAX_PLAYLIST_ITEMS = 10_000

const Count = z.number().int().nonnegative()
const PlaylistCount = Count.max(MAX_PLAYLIST_ITEMS)
const Text = z.string().trim().max(2048)
const PlaylistTitle = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .optional()
  .catch(undefined)
const OptionalCatalogId = Text.nullish().transform(
  (value) => SpotifyIdSchema.safeParse(value).data ?? null,
)
const DateAdded = z.iso.datetime({ offset: true }).nullish().catch(null)
const SocialCursor = z.string().regex(/^[A-Za-z0-9_+./=-]{1,9}$/)
const GroundCursor = z.string().regex(/^[A-Za-z0-9_+./=-]{1,512}$/)
const SnapshotId = z.string().regex(/^[A-Za-z0-9_+./=-]{1,512}$/)
const TraceId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const ItemKind = z.enum(['track', 'episode', 'local', 'unavailable'])
type ResourceKind = 'track' | 'episode' | 'playlist' | 'album'

// Keep only public Spotify resource references. Preserve invalid references as
// a safe marker so they still fail identity checks after evidence redaction.
export const SpotifyPublicLink = Text.transform((value) => {
  const match = value.match(
    /^https:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?(track|episode|playlist|album)\/([A-Za-z0-9]{22})\/?(?:[?#].*)?$/,
  )
  return match ? `https://open.spotify.com/${match[1]}/${match[2]}` : 'invalid'
})
const SpotifyUri = Text.transform((value) => {
  if (value.startsWith('spotify:local:')) return 'spotify:local:'
  return /^spotify:(track|episode|playlist|album):[A-Za-z0-9]{22}$/.test(value)
    ? value
    : 'invalid'
})
export const SpotifyPublicArtwork = z
  .url({ protocol: /^https$/, hostname: /(^|\.)(scdn\.co|spotifycdn\.com)$/i })
  .transform((value) => {
    const url = new URL(value)
    return `${url.origin}${url.pathname}`
  })
  .nullish()
  .catch(null)
const Isrc = Text.transform(
  (value) => PlaybackIsrcSchema.safeParse(value.toUpperCase()).data ?? null,
).nullish()

const SocialFetchResponse = z.object({
  data: z.object({
    lookupStatus: z.enum(['found', 'not_found', 'private']),
    playlist: z
      .object({
        platform: z.literal('spotify').optional(),
        playlistId: SpotifyIdSchema,
        title: PlaylistTitle,
        playlistUrl: SpotifyPublicLink.nullish(),
        itemCount: PlaylistCount.nullish(),
        snapshotId: SnapshotId.nullish(),
      })
      .nullable(),
    items: z
      .array(
        z
          .object({
            type: ItemKind,
            id: OptionalCatalogId,
            uri: SpotifyUri.nullish(),
            url: SpotifyPublicLink.nullish(),
            title: Text.nullish(),
            artists: z
              .array(z.object({ displayName: Text }))
              .max(200)
              .nullish(),
            album: z
              .object({
                albumId: OptionalCatalogId,
                title: Text.nullish(),
                coverArtUrl: SpotifyPublicArtwork,
              })
              .nullish(),
            durationMs: Count.nullish(),
            playable: z.boolean().nullish(),
            explicit: z.boolean().optional(),
            playCount: Count.nullish(),
            isLocal: z.boolean().optional(),
            hasRestrictions: z.boolean().optional(),
            position: Count.positive().optional(),
            isrc: Isrc,
            addedAt: DateAdded,
          })
          .nullable(),
      )
      .max(50),
    page: z.object({
      hasMore: z.boolean(),
      nextCursor: SocialCursor.nullable(),
      offset: PlaylistCount.optional(),
    }),
  }),
  meta: z
    .object({
      creditsCharged: Count.optional(),
      requestId: TraceId.optional().catch(undefined),
      stale: z.boolean().optional(),
    })
    .optional(),
})

const GroundsocialResponse = z.object({
  playlist: z.object({
    id: SpotifyIdSchema,
    name: PlaylistTitle,
    uri: SpotifyUri.nullish(),
    external_urls: z.object({ spotify: SpotifyPublicLink.nullish() }).nullish(),
    snapshot_id: SnapshotId.nullish(),
  }),
  tracks: z.object({
    total: PlaylistCount,
    offset: PlaylistCount,
    items: z
      .array(
        z
          .object({
            added_at: DateAdded,
            is_local: z.boolean().optional(),
            track: z
              .object({
                type: ItemKind,
                id: OptionalCatalogId,
                uri: SpotifyUri.nullish(),
                external_urls: z
                  .object({ spotify: SpotifyPublicLink.nullish() })
                  .nullish(),
                name: Text.nullish(),
                artists: z
                  .array(z.object({ name: Text }))
                  .max(200)
                  .nullish(),
                album: z
                  .object({
                    id: OptionalCatalogId,
                    uri: SpotifyUri.nullish(),
                    external_urls: z
                      .object({ spotify: SpotifyPublicLink.nullish() })
                      .nullish(),
                    name: Text.nullish(),
                    images: z
                      .array(z.object({ url: SpotifyPublicArtwork }))
                      .max(20)
                      .nullish(),
                  })
                  .nullish(),
                duration_ms: Count.nullish(),
                is_playable: z.boolean().nullish(),
                is_local: z.boolean().optional(),
                explicit: z.boolean().optional(),
                playcount: Count.nullish(),
                restrictions: z
                  .object({
                    reason: z
                      .enum(['market', 'product', 'explicit'])
                      .optional(),
                  })
                  .nullish(),
                isrc: Isrc,
                external_ids: z.object({ isrc: Isrc }).nullish(),
              })
              .nullable(),
          })
          .nullable(),
      )
      .max(100),
  }),
  next_cursor: GroundCursor.nullable(),
})

const SafeError = z.object({
  error: z.object({
    code: z.enum([
      'access_denied',
      'forbidden',
      'insufficient_credits',
      'internal_error',
      'invalid_api_key',
      'invalid_request',
      'not_found',
      'payment_required',
      'rate_limited',
      'spend_cap_reached',
      'target_not_found',
      'target_private',
      'temporarily_unavailable',
      'unauthorized',
      'upstream_timeout',
      'upstream_unavailable',
    ]),
    retryable: z.boolean().optional(),
    requestId: TraceId.optional().catch(undefined),
    request_id: TraceId.optional().catch(undefined),
  }),
})

const SocialIdentity = z.object({
  data: z.object({
    user: z.object({ id: z.string().min(1) }),
    workspace: z.object({ id: z.string().min(1) }),
  }),
})

export type SpotifyListingEntry = {
  position: number
  spotifyId: string | null
  title: string | null
  artists: string[]
  album: string | null
  spotifyAlbumId: string | null
  artworkUrl: string | null
  durationSec: number | null
  isrc: string | null
  unavailableReason: string | null
  kind?: z.infer<typeof ItemKind>
  nativeId?: string | null
  nativeUri?: string | null
  addedAt?: string | null
}

const providers = {
  'social-fetch': {
    name: 'Social Fetch',
    origin: SOCIAL_FETCH_ORIGIN,
    cursor: SocialCursor,
    schema: SocialFetchResponse,
  },
  groundsocial: {
    name: 'Groundsocial',
    origin: GROUNDSOCIAL_ORIGIN,
    cursor: GroundCursor,
    schema: GroundsocialResponse,
  },
}

export function publicSpotifyProviderUrl(
  provider: SpotifyListingProvider,
  path: string,
) {
  return new URL(path, providers[provider].origin)
}

function invalidPage(provider: SpotifyListingProvider, reason: string) {
  return new ProviderRequestError(
    `${providers[provider].name} ${reason}.`,
    'request-failed',
  )
}

export async function requestPublicSpotifyJson(
  provider: SpotifyListingProvider,
  request: Request,
  secrets: Record<string, string>,
  url: URL,
  playlist = true,
) {
  if (url.origin !== providers[provider].origin || url.username || url.password)
    throw invalidPage(provider, 'requires a verified provider URL')
  const key = secrets.apiKey?.trim()
  if (!key || !/^[\x21-\x7e]{1,8192}$/.test(key))
    throw new ProviderRequestError(
      `${providers[provider].name} API key is missing or invalid.`,
      'access-denied',
    )
  const headers = new Headers({ Accept: 'application/json' })
  if (provider === 'social-fetch') headers.set('x-api-key', key)
  else headers.set('Authorization', `Bearer ${key}`)
  const response = await request(
    url,
    { headers, redirect: 'manual' },
    playlist ? { notFoundOn404: true } : undefined,
  ).catch((error: unknown) => {
    if (
      error instanceof ProviderRequestError &&
      error.diagnostics?.httpStatus === 402
    )
      throw new ProviderRequestError(
        `${providers[provider].name} credits or spending allowance are exhausted.`,
        'access-denied',
        null,
        error.recorded,
        { diagnostics: error.diagnostics },
      )
    throw error
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    if (playlist && response.status === 404)
      throw new ProviderItemNotFoundError('Spotify playlist is unavailable.')
    if (response.status === 402)
      throw new ProviderRequestError(
        `${providers[provider].name} credits or spending allowance are exhausted.`,
        'access-denied',
      )
    if (response.status === 429)
      throw new ProviderRequestError(
        `${providers[provider].name} is rate limited.`,
        'rate-limit',
        retryAfterTime(
          response.headers.get('retry-after'),
          Date.now(),
          RATE_LIMIT_COOLDOWN_MS,
        ),
      )
    throw new ProviderRequestError(
      `${providers[provider].name} request failed (HTTP ${response.status}).`,
      response.status === 401 || response.status === 403
        ? 'access-denied'
        : 'request-failed',
    )
  }
  const raw: unknown = await response.json().catch(() => undefined)
  return { raw, headers: response.headers }
}

type Item = {
  kind: z.infer<typeof ItemKind>
  id?: string | null
  uri?: string | null
  url?: string | null
  title?: string | null
  artists?: string[]
  album?: string | null
  spotifyAlbumId?: string | null
  artworkUrl?: string | null
  durationMs?: number | null
  isrc?: string | null
  playable?: boolean | null
  addedAt?: string | null
}

export function spotifyPublicReferencesMatch(
  kind: ResourceKind,
  id: string,
  uri?: string | null,
  url?: string | null,
) {
  return (
    (uri == null || uri === `spotify:${kind}:${id}`) &&
    (url == null || url === `https://open.spotify.com/${kind}/${id}`)
  )
}

function unavailableReason(item: Item | null) {
  if (!item || item.kind === 'unavailable') return 'Unavailable on Spotify'
  if (item.kind === 'local') return 'Local Spotify file'
  if (item.kind === 'episode') return 'Podcast episode'
  if (!item.id) return 'Spotify track ID unavailable'
  if (!spotifyPublicReferencesMatch('track', item.id, item.uri, item.url))
    return 'Conflicting Spotify track references'
  return item.playable === false ? 'Restricted on Spotify' : null
}

function listingEntry(
  item: Item | null,
  position: number,
): SpotifyListingEntry {
  const kind = item?.kind ?? 'unavailable'
  const referencesVerified =
    !!item?.id &&
    (kind === 'track' || kind === 'episode') &&
    spotifyPublicReferencesMatch(kind, item.id, item.uri, item.url)
  return {
    position,
    kind,
    nativeId: referencesVerified ? (item.id ?? null) : null,
    nativeUri: referencesVerified ? (item.uri ?? null) : null,
    spotifyId:
      kind === 'track' && referencesVerified ? (item.id ?? null) : null,
    title: item?.title || null,
    artists: item?.artists?.filter(Boolean) ?? [],
    album: item?.album || null,
    spotifyAlbumId: item?.spotifyAlbumId ?? null,
    artworkUrl: item?.artworkUrl ?? null,
    durationSec:
      item?.durationMs == null ? null : Math.round(item.durationMs / 1000),
    isrc: item?.isrc ?? null,
    addedAt: item?.addedAt ?? null,
    unavailableReason: unavailableReason(item),
  }
}

function socialCursorMatchesOffset(cursor: string | null, offset: number) {
  return cursor === null || !/^\d+$/.test(cursor) || Number(cursor) === offset
}

function socialPage(raw: unknown, playlistId: string, offset: number) {
  const parsed = SocialFetchResponse.safeParse(raw)
  if (!parsed.success)
    throw invalidPage(
      'social-fetch',
      'returned an invalid Spotify playlist page',
    )
  const { data, meta } = parsed.data
  if (data.lookupStatus !== 'found')
    throw new ProviderItemNotFoundError('Spotify playlist is unavailable.')
  const { playlist, page, items } = data
  if (
    playlist?.playlistId !== playlistId ||
    !spotifyPublicReferencesMatch(
      'playlist',
      playlistId,
      null,
      playlist.playlistUrl,
    )
  )
    throw invalidPage('social-fetch', 'returned a different Spotify playlist')
  if (meta?.stale)
    throw invalidPage('social-fetch', 'returned a stale Spotify playlist page')
  const total = playlist.itemCount
  const end = offset + items.length
  if (
    total == null ||
    (page.offset !== undefined && page.offset !== offset) ||
    page.hasMore !== (page.nextCursor !== null) ||
    !socialCursorMatchesOffset(page.nextCursor, end) ||
    items.some(
      (item, index) =>
        item?.position !== undefined && item.position !== offset + index + 1,
    )
  )
    throw invalidPage(
      'social-fetch',
      'returned an incomplete or inconsistent Spotify playlist page',
    )
  return {
    total,
    ...(playlist.title && { playlistTitle: playlist.title }),
    nextCursor: page.nextCursor,
    revision: playlist.snapshotId || null,
    creditsCharged: meta?.creditsCharged ?? null,
    sourceRequestId: meta?.requestId ?? null,
    entries: items.map((item, index) =>
      listingEntry(
        item && {
          kind:
            item.isLocal || item.uri === 'spotify:local:' ? 'local' : item.type,
          id: item.id,
          uri: item.uri,
          url: item.url,
          title: item.title,
          artists: item.artists?.map(({ displayName }) => displayName),
          album: item.album?.title,
          spotifyAlbumId: item.album?.albumId,
          artworkUrl: item.album?.coverArtUrl,
          durationMs: item.durationMs,
          playable: item.hasRestrictions ? false : item.playable,
          isrc: item.isrc,
          addedAt: item.addedAt,
        },
        offset + index + 1,
      ),
    ),
  }
}

function groundsocialPage(
  raw: unknown,
  playlistId: string,
  offset: number,
  headers: Headers,
) {
  const parsed = GroundsocialResponse.safeParse(raw)
  if (!parsed.success)
    throw invalidPage(
      'groundsocial',
      'returned an invalid Spotify playlist page',
    )
  const { playlist, tracks, next_cursor: nextCursor } = parsed.data
  if (
    playlist.id !== playlistId ||
    !spotifyPublicReferencesMatch(
      'playlist',
      playlistId,
      playlist.uri,
      playlist.external_urls?.spotify,
    )
  )
    throw invalidPage('groundsocial', 'returned a different Spotify playlist')
  if (tracks.offset !== offset)
    throw invalidPage(
      'groundsocial',
      'returned the wrong Spotify playlist offset',
    )
  return {
    total: tracks.total,
    ...(playlist.name && { playlistTitle: playlist.name }),
    nextCursor,
    revision: playlist.snapshot_id || null,
    creditsCharged: unsignedHeaderInteger(headers.get('x-credits-charged')),
    sourceRequestId:
      TraceId.safeParse(headers.get('x-request-id')).data ?? null,
    entries: tracks.items.map((item, index) => {
      const track = item?.track
      const album = track?.album
      const albumId = album?.id
      const local =
        item?.is_local || track?.is_local || track?.uri === 'spotify:local:'
      return listingEntry(
        item
          ? {
              kind: local ? 'local' : (track?.type ?? 'unavailable'),
              id: track?.id,
              uri: track?.uri,
              url: track?.external_urls?.spotify,
              title: track?.name,
              artists: track?.artists?.map(({ name }) => name),
              album: album?.name,
              spotifyAlbumId:
                albumId &&
                spotifyPublicReferencesMatch(
                  'album',
                  albumId,
                  album?.uri,
                  album?.external_urls?.spotify,
                )
                  ? albumId
                  : null,
              artworkUrl: album?.images?.find(({ url }) => url)?.url,
              durationMs: track?.duration_ms,
              playable: track?.restrictions?.reason
                ? false
                : track?.is_playable,
              isrc: track?.isrc ?? track?.external_ids?.isrc,
              addedAt: item?.added_at,
            }
          : null,
        offset + index + 1,
      )
    }),
  }
}

export async function fetchSpotifyListingPage(
  provider: SpotifyListingProvider,
  request: Request,
  secrets: Record<string, string>,
  playlistId: string,
  cursor: string | null,
  offset: number,
) {
  if (!SpotifyIdSchema.safeParse(playlistId).success)
    throw invalidPage(provider, 'requires a verified Spotify playlist ID')
  if (
    !PlaylistCount.safeParse(offset).success ||
    offset === MAX_PLAYLIST_ITEMS ||
    (cursor === null) !== (offset === 0) ||
    (cursor !== null &&
      !providers[provider].cursor.safeParse(cursor).success) ||
    (provider === 'social-fetch' && !socialCursorMatchesOffset(cursor, offset))
  )
    throw invalidPage(provider, 'requires a valid Spotify playlist page cursor')

  const url = publicSpotifyProviderUrl(
    provider,
    provider === 'social-fetch'
      ? SOCIAL_FETCH_PATH
      : `${GROUNDSOCIAL_PATH}${playlistId}`,
  )
  if (provider === 'social-fetch')
    url.searchParams.set('playlistId', playlistId)
  if (cursor !== null)
    url.searchParams.set(
      provider === 'social-fetch' ? 'cursor' : 'after',
      cursor,
    )
  const { raw, headers } = await requestPublicSpotifyJson(
    provider,
    request,
    secrets,
    url,
  )
  const page =
    provider === 'social-fetch'
      ? socialPage(raw, playlistId, offset)
      : groundsocialPage(raw, playlistId, offset, headers)
  const end = offset + page.entries.length
  if (
    end > page.total ||
    (page.nextCursor === null
      ? end !== page.total
      : end >= page.total || end === offset || page.nextCursor === cursor)
  )
    throw invalidPage(
      provider,
      'returned an incomplete or inconsistent Spotify playlist page',
    )
  return page
}

export function spotifyListingCapturePolicy(
  provider: SpotifyListingProvider,
): PublicProviderCapturePolicy {
  const { origin, schema } = providers[provider]
  return (url, init) => {
    if (
      url.origin !== origin ||
      (init?.method ?? 'GET').toUpperCase() !== 'GET' ||
      init?.body ||
      (provider === 'social-fetch'
        ? url.pathname !== SOCIAL_FETCH_PATH ||
          !SpotifyIdSchema.safeParse(url.searchParams.get('playlistId')).success
        : !url.pathname.startsWith(GROUNDSOCIAL_PATH) ||
          !SpotifyIdSchema.safeParse(
            url.pathname.slice(GROUNDSOCIAL_PATH.length),
          ).success)
    )
      return null
    return publicSpotifyResponseCapture(
      (raw) => schema.safeParse(raw).data,
      'invalid_playlist_response',
    )
  }
}

export function publicSpotifyResponseCapture(
  parseResponse: (raw: unknown) => object | undefined,
  invalidResponseCode: string,
): NonNullable<ReturnType<PublicProviderCapturePolicy>> {
  return {
    sanitizeBody(body, contentType, secrets) {
      if (body.state !== 'captured') return body
      let raw: unknown
      try {
        raw = JSON.parse(body.text)
      } catch {
        return { state: 'unavailable', reason: 'unsupported-format' }
      }
      const publicResponse = parseResponse(raw) ??
        SafeError.safeParse(raw).data ?? {
          error: { code: invalidResponseCode },
        }
      return sanitizeProviderResponseBody(
        {
          state: 'captured',
          text: JSON.stringify(publicResponse),
          redacted: true,
        },
        contentType,
        secrets,
      )
    },
  }
}

const rateLimit = {
  maxConcurrent: 4,
  concurrentRequests: true,
  minTimeMs: 250,
  requestTimeoutMs: 30_000,
  retryAfterIsAuthoritative: true,
  rateLimitCooldownMs: RATE_LIMIT_COOLDOWN_MS,
  configurableRequestBudget: true,
}

export const socialFetchPlugin: MediaProviderPlugin = {
  manifest: {
    id: 'social-fetch',
    displayName: providers['social-fetch'].name,
    description: 'Ordered tracks from public Spotify playlists',
    siteUrl: 'https://www.socialfetch.dev',
    mediaTypes: [],
    rateLimit,
    secrets: [{ key: 'apiKey', label: 'API key', required: true }],
  },
  async testConnection({ request, secrets }) {
    const { raw } = await requestPublicSpotifyJson(
      'social-fetch',
      request,
      secrets,
      new URL('/v1/whoami', SOCIAL_FETCH_ORIGIN),
      false,
    )
    if (!SocialIdentity.safeParse(raw).success)
      throw invalidPage(
        'social-fetch',
        'returned an invalid connection response',
      )
  },
}

export const groundsocialPlugin: MediaProviderPlugin = {
  manifest: {
    id: 'groundsocial',
    displayName: providers.groundsocial.name,
    description:
      'Ordered tracks from public Spotify playlists. A connection test uses one credit.',
    siteUrl: 'https://groundsocial.dev',
    mediaTypes: [],
    rateLimit,
    secrets: [{ key: 'apiKey', label: 'API key', required: true }],
  },
  async testConnection({ request, secrets }) {
    await fetchSpotifyListingPage(
      'groundsocial',
      request,
      secrets,
      GROUNDSOCIAL_TEST_PLAYLIST,
      null,
      0,
    )
  },
}
