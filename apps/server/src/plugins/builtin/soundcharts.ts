import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  isProviderItemNotFoundError,
  ProviderItemAmbiguousError,
  ProviderItemNotFoundError,
  ProviderRequestError,
  type MediaPluginTestContext,
  type MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import { PlaybackIsrcSchema } from '@repo/schemas/playback'
import {
  defaultSoundchartsPlacementSort,
  type SoundchartsPlacementSort,
  type SoundchartsPlatform,
  type SoundchartsPlaylistMetadata,
} from '@repo/schemas/soundcharts'
import { plainKey, artistNameKey } from '@/lib/lastfm-album-matching'
import type { PublicProviderCapturePolicy } from '@/lib/provider-response-history'
import { retryAfterTime } from '@/lib/request-policy'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import {
  publicSpotifyResponseCapture,
  SpotifyPublicLink,
  spotifyPublicReferencesMatch,
} from './public-spotify'

export const SOUNDCHARTS_PROVIDER = 'soundcharts'
const SOUNDCHARTS_PLACEMENT_LIMIT = 100
const SNAPSHOT_TRACK_LIMIT = 10_000
const PLAYLIST_SEARCH_LIMIT = 20
const PLAYLIST_SEARCH_PATH = '/api/v2/playlist/search/'
const SPOTIFY_PLAYLIST_LOOKUP_PATH = '/api/v2.8/playlist/by-platform/spotify/'
const AUTH_URL = 'https://account.soundcharts.com/oauth/token'
const CATALOGUE_ORIGIN = 'https://customer.api.soundcharts.com'
const TOKEN_EXPIRY_MARGIN_MS = 60_000
const AUTH_TIMEOUT_MS = 10_000
const RATE_LIMIT_COOLDOWN_MS = 5 * 60_000

const TokenSchema = z.object({
  access_token: z
    .string()
    .min(1)
    .max(8192)
    .regex(/^[\w~+/.=-]+$/),
  token_type: z.string().refine((value) => value.toLowerCase() === 'bearer'),
  expires_in: z.number().int().positive().max(86400),
})

let tokenCache: {
  key: string
  expiresAt: number | null
  exchange: Promise<string>
} | null = null

async function exchangeToken(clientId: string, clientSecret: string) {
  const startedAt = Date.now()
  // Token traffic stays outside the catalogue request and evidence pipeline.
  const response = await fetch(AUTH_URL, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
    },
    body: new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
  }).catch(() => {
    throw new ProviderRequestError(
      'Soundcharts OAuth request failed.',
      'request-failed',
    )
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    const status = response.status
    if (status === 401 || status === 403)
      throw new ProviderRequestError(
        'Soundcharts OAuth credentials were refused.',
        'access-denied',
      )
    if (status === 429)
      throw new ProviderRequestError(
        'Soundcharts OAuth is rate limited.',
        'rate-limit',
        retryAfterTime(
          response.headers.get('retry-after'),
          Date.now(),
          RATE_LIMIT_COOLDOWN_MS,
        ),
      )
    throw new ProviderRequestError(
      `Soundcharts OAuth failed (HTTP ${status}).`,
      'request-failed',
    )
  }
  const raw: unknown = await response.json().catch(() => undefined)
  const parsed = TokenSchema.safeParse(raw)
  if (!parsed.success)
    throw new ProviderRequestError(
      'Soundcharts returned an invalid OAuth response.',
      'request-failed',
    )
  return {
    token: parsed.data.access_token,
    expiresAt:
      startedAt +
      parsed.data.expires_in * 1000 -
      Math.min(TOKEN_EXPIRY_MARGIN_MS, parsed.data.expires_in * 500),
  }
}

export async function soundchartsToken(secrets: Record<string, string>) {
  const clientId = secrets.clientId?.trim()
  const clientSecret = secrets.clientSecret?.trim()
  if (!clientId || !clientSecret)
    throw new Error('Soundcharts client credentials are missing.')
  const key = createHash('sha256')
    .update(JSON.stringify([clientId, clientSecret]))
    .digest('hex')
  if (
    tokenCache?.key === key &&
    (tokenCache.expiresAt === null || tokenCache.expiresAt > Date.now())
  )
    return tokenCache.exchange
  const exchange = exchangeToken(clientId, clientSecret).then(
    ({ token, expiresAt }) => {
      if (tokenCache?.exchange === exchange) tokenCache.expiresAt = expiresAt
      return token
    },
    (error: unknown) => {
      if (tokenCache?.exchange === exchange) tokenCache = null
      throw error
    },
  )
  tokenCache = { key, expiresAt: null, exchange }
  return exchange
}

export const soundchartsPlugin: MediaProviderPlugin = {
  manifest: {
    id: SOUNDCHARTS_PROVIDER,
    displayName: 'Soundcharts',
    description:
      'Public playlists containing a recording and their ordered tracks',
    siteUrl: 'https://soundcharts.com',
    mediaTypes: [],
    runsInRequest: true,
    rateLimit: {
      maxConcurrent: 24,
      concurrentRequests: true,
      // The shared gate spaces actual starts, even when responses overlap.
      minTimeMs: 60_000 / 5_000,
      requestTimeoutMs: 30000,
      retryAfterIsAuthoritative: true,
      rateLimitCooldownMs: RATE_LIMIT_COOLDOWN_MS,
      configurableRequestBudget: true,
    },
    secrets: [
      { key: 'clientId', label: 'Client ID', required: true },
      { key: 'clientSecret', label: 'Client secret', required: true },
    ],
  },
  async testConnection({ secrets }) {
    await soundchartsToken(secrets)
  },
}

type Request = MediaPluginTestContext['request']

async function catalogueJson(request: Request, token: string, url: URL) {
  const response = await request(
    url,
    {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    },
    { notFoundOn404: true },
  )
  const raw: unknown = await response.json().catch(() => undefined)
  return raw
}

// Accept an absent optional field and reject structurally malformed data.
const TextSchema = z.string().trim().max(2048)
// Some Soundcharts UUIDs use older version nibbles, but keep the GUID format.
export const SoundchartsProviderIdSchema = z
  .guid()
  .transform((uuid) => uuid.toLowerCase())
const PositivePosition = z.number().int().positive()
const CountSchema = z.number().int().nonnegative()
const DurationSchema = z.number().nonnegative().max(86_400)
const NoErrorsSchema = z.array(z.unknown()).length(0).nullish()
const ProviderDateSchema = z.iso.datetime({ offset: true })
const SongSummarySchema = z.object({
  uuid: TextSchema.nullish().transform(
    (value) => SoundchartsProviderIdSchema.safeParse(value).data ?? null,
  ),
  name: TextSchema.nullish(),
  creditName: TextSchema.nullish(),
  imageUrl: TextSchema.nullish(),
  duration: DurationSchema.nullish(),
})
const SongSchema = z.object({
  object: SongSummarySchema.extend({
    uuid: SoundchartsProviderIdSchema,
    name: TextSchema.min(1),
    isrc: z.object({ value: TextSchema }).nullish(),
    artists: z.array(z.object({ name: TextSchema.min(1) })).nullish(),
  }),
  errors: NoErrorsSchema,
})

type Seed = {
  spotifyId: string | null
  isrc: string | null
  title: string
  artists: string[]
  durationSec: number | null
}

/** A known Spotify ID resolves directly. An ISRC also needs recording metadata. */
export async function fetchSoundchartsRecording(
  request: Request,
  token: string,
  seed: Seed,
) {
  const spotifyId = SpotifyIdSchema.safeParse(seed.spotifyId).data
  const isrc = PlaybackIsrcSchema.safeParse(seed.isrc?.toUpperCase()).data
  if (!spotifyId && !isrc)
    throw new ProviderItemNotFoundError(
      'This track has no Spotify recording ID or ISRC.',
    )
  const lookup = spotifyId
    ? `by-platform/spotify/${spotifyId}`
    : `by-isrc/${isrc}`
  const raw = await catalogueJson(
    request,
    token,
    new URL(`/api/v2.25/song/${lookup}`, CATALOGUE_ORIGIN),
  )
  const parsed = SongSchema.safeParse(raw)
  if (!parsed.success)
    throw new Error('Soundcharts returned an invalid recording response.')
  const song = parsed.data.object
  if (spotifyId) return song.uuid
  const artists = (
    song.artists?.length
      ? song.artists.map((artist) => artist.name)
      : [song.creditName ?? '']
  ).map(artistNameKey)
  if (
    song.isrc?.value.toUpperCase() !== isrc ||
    plainKey(song.name) !== plainKey(seed.title) ||
    !seed.artists.some((artist) => artists.includes(artistNameKey(artist))) ||
    (seed.durationSec !== null &&
      song.duration &&
      Math.abs(seed.durationSec - song.duration) > 3)
  )
    throw new ProviderItemAmbiguousError(
      'Soundcharts could not verify the recording for this ISRC.',
    )
  return song.uuid
}

const PlaylistIdentitySchema = z.object({
  uuid: SoundchartsProviderIdSchema,
  // Soundcharts reports some public playlists with an empty name.
  name: TextSchema,
  identifier: TextSchema.nullish(),
  latestSubscriberCount: CountSchema.nullish().catch(null),
  imageUrl: TextSchema.nullish(),
  url: TextSchema.nullish(),
})

const PlaylistSchema = PlaylistIdentitySchema.extend({
  platform: z.enum(['spotify', 'apple-music']),
  countryCode: TextSchema.nullish(),
  latestTrackCount: CountSchema.nullish(),
  latestCrawlDate: ProviderDateSchema.nullish().catch(null),
  description: z.string().trim().max(10_000).nullish().catch(null),
  genres: z.array(TextSchema.min(1)).max(250).nullish().catch(null),
  type: TextSchema.nullish().catch(null),
  curatorName: TextSchema.nullish(),
  owner: z.object({ name: TextSchema.nullish() }).nullish().catch(null),
})

const PageSchema = z.object({
  offset: CountSchema,
  limit: CountSchema.optional(),
  next: TextSchema.nullish(),
  total: CountSchema,
})

const PlacementSchema = z.object({
  playlist: PlaylistSchema,
  position: CountSchema.nullish(),
  positionDate: ProviderDateSchema.nullish(),
  peakPosition: CountSchema.nullish().catch(null),
  peakPositionDate: ProviderDateSchema.nullish().catch(null),
  entryDate: ProviderDateSchema.nullish().catch(null),
  exitDate: ProviderDateSchema.nullish().catch(null),
})

const PlacementsSchema = z.object({
  related: SongSummarySchema.extend({ uuid: SoundchartsProviderIdSchema }),
  items: z.array(PlacementSchema).max(SOUNDCHARTS_PLACEMENT_LIMIT),
  page: PageSchema,
  errors: NoErrorsSchema,
})

function publicUrl(value: string | null | undefined) {
  const url = value ? URL.parse(value) : null
  return url?.protocol === 'https:' && !url.username && !url.password
    ? url
    : null
}

const SpotifyPlaylistSearchQuery = TextSchema.min(1).max(200)
const SpotifyPlaylistDescriptorSchema = PlaylistIdentitySchema.extend({
  platform: z.literal('spotify'),
  identifier: SpotifyIdSchema,
  name: TextSchema.min(1).max(500),
  imageUrl: TextSchema.nullish().catch(null),
})
const PlaylistSearchPageSchema = z.object({
  items: z.array(z.unknown()).max(PLAYLIST_SEARCH_LIMIT),
  page: PageSchema.extend({
    limit: PositivePosition.max(PLAYLIST_SEARCH_LIMIT).optional(),
  }),
  errors: NoErrorsSchema,
})
const SpotifyPlaylistLookupResponseSchema = z.object({
  object: SpotifyPlaylistDescriptorSchema,
  errors: NoErrorsSchema,
})

type PlaylistRequest = { request: Request; token: string }

function spotifyPlaylistDescriptor(
  playlist: z.infer<typeof SpotifyPlaylistDescriptorSchema>,
) {
  const { identifier, name, imageUrl, latestSubscriberCount, uuid, url } =
    playlist
  const reference = url ? SpotifyPublicLink.parse(url) : null
  if (!spotifyPublicReferencesMatch('playlist', identifier, null, reference))
    return null
  return {
    spotifyPlaylistId: identifier,
    name,
    url: `https://open.spotify.com/playlist/${identifier}`,
    artworkUrl: publicUrl(imageUrl)?.href ?? null,
    subscriberCount: latestSubscriberCount ?? null,
    soundchartsPlaylistId: uuid,
  }
}

function spotifyPlaylistSearchPage(raw: unknown, offset: number) {
  const response = PlaylistSearchPageSchema.safeParse(raw).data
  if (!response) return null
  const { page, items } = response
  const expectedLength = Math.min(
    page.limit ?? PLAYLIST_SEARCH_LIMIT,
    Math.max(0, page.total - offset),
  )
  if (page.offset !== offset || items.length !== expectedLength) return null

  const bySpotifyId = new Map<
    string,
    NonNullable<ReturnType<typeof spotifyPlaylistDescriptor>>
  >()
  for (const item of items) {
    const playlist = SpotifyPlaylistDescriptorSchema.safeParse(item).data
    const descriptor = playlist && spotifyPlaylistDescriptor(playlist)
    if (descriptor && !bySpotifyId.has(descriptor.spotifyPlaylistId))
      bySpotifyId.set(descriptor.spotifyPlaylistId, descriptor)
  }
  // Advance by the raw Soundcharts rows, including other platforms.
  const end = offset + items.length
  return {
    playlists: [...bySpotifyId.values()],
    nextOffset: end < page.total ? end : null,
  }
}

function spotifyPlaylistLookupResult(raw: unknown, spotifyPlaylistId: string) {
  const response = SpotifyPlaylistLookupResponseSchema.safeParse(raw).data
  return response?.object.identifier === spotifyPlaylistId
    ? spotifyPlaylistDescriptor(response.object)
    : null
}

async function playlistCatalogueJson(options: PlaylistRequest, url: URL) {
  try {
    return { raw: await catalogueJson(options.request, options.token, url) }
  } catch (error) {
    if (isProviderItemNotFoundError(error)) return null
    throw error
  }
}

export async function searchSoundchartsSpotifyPlaylists(
  query: string,
  offset: number,
  options: PlaylistRequest,
) {
  const search = SpotifyPlaylistSearchQuery.safeParse(query).data
  if (!search || /^\.{1,2}$/.test(search))
    throw new ProviderRequestError('Enter a playlist name.', 'request-failed')
  const start = CountSchema.parse(offset)
  const url = new URL(
    `${PLAYLIST_SEARCH_PATH}${encodeURIComponent(search)}`,
    CATALOGUE_ORIGIN,
  )
  url.searchParams.set('offset', String(start))
  url.searchParams.set('limit', String(PLAYLIST_SEARCH_LIMIT))
  const response = await playlistCatalogueJson(options, url)
  if (!response) return { playlists: [], nextOffset: null }

  const result = spotifyPlaylistSearchPage(response.raw, start)
  if (!result)
    throw new ProviderRequestError(
      'Soundcharts returned an invalid playlist search page.',
      'request-failed',
    )
  return result
}

export async function lookupSoundchartsSpotifyPlaylist(
  spotifyPlaylistId: string,
  options: PlaylistRequest,
) {
  const id = SpotifyIdSchema.parse(spotifyPlaylistId)
  const url = new URL(`${SPOTIFY_PLAYLIST_LOOKUP_PATH}${id}`, CATALOGUE_ORIGIN)
  const response = await playlistCatalogueJson(options, url)
  if (!response) return null

  const result = spotifyPlaylistLookupResult(response.raw, id)
  if (!result)
    throw new ProviderRequestError(
      'Soundcharts returned an invalid Spotify playlist response.',
      'request-failed',
    )
  return result
}

function isPlaylistCatalogueGet(url: URL, init?: RequestInit) {
  return (
    url.origin === CATALOGUE_ORIGIN &&
    (init?.method ?? 'GET').toUpperCase() === 'GET' &&
    init?.body == null
  )
}

function spotifyPlaylistEvidence({
  spotifyPlaylistId,
  url,
  subscriberCount,
  soundchartsPlaylistId,
}: NonNullable<ReturnType<typeof spotifyPlaylistDescriptor>>) {
  return { spotifyPlaylistId, url, subscriberCount, soundchartsPlaylistId }
}

export const soundchartsSpotifyPlaylistSearchCapturePolicy: PublicProviderCapturePolicy =
  (url, init) => {
    if (
      !isPlaylistCatalogueGet(url, init) ||
      !url.pathname.startsWith(PLAYLIST_SEARCH_PATH)
    )
      return null
    const offset = url.searchParams.get('offset')
    if (offset === null || !/^\d+$/.test(offset)) return null
    return {
      ...publicSpotifyResponseCapture((raw) => {
        const page = spotifyPlaylistSearchPage(raw, Number(offset))
        if (!page) return undefined
        return {
          playlists: page.playlists.map(spotifyPlaylistEvidence),
          nextOffset: page.nextOffset,
        }
      }, 'invalid_playlist_search_response'),
      omitRequestPath: true,
    }
  }

export const soundchartsSpotifyPlaylistLookupCapturePolicy: PublicProviderCapturePolicy =
  (url, init) => {
    if (
      !isPlaylistCatalogueGet(url, init) ||
      !url.pathname.startsWith(SPOTIFY_PLAYLIST_LOOKUP_PATH)
    )
      return null
    const id = SpotifyIdSchema.safeParse(
      url.pathname.slice(SPOTIFY_PLAYLIST_LOOKUP_PATH.length),
    ).data
    if (!id) return null
    return publicSpotifyResponseCapture((raw) => {
      const playlist = spotifyPlaylistLookupResult(raw, id)
      return playlist
        ? { playlist: spotifyPlaylistEvidence(playlist) }
        : undefined
    }, 'invalid_playlist_response')
  }

function playlistIdentity(playlist: z.infer<typeof PlaylistSchema>) {
  const source = publicUrl(playlist.url)
  if (playlist.platform === 'spotify') {
    const fromUrl =
      source?.host === 'open.spotify.com'
        ? /^\/playlist\/([A-Za-z0-9]{22})\/?$/.exec(source.pathname)?.[1]
        : undefined
    const identifier = SpotifyIdSchema.safeParse(playlist.identifier).data
    const id =
      identifier && fromUrl && identifier !== fromUrl
        ? null
        : (identifier ?? fromUrl)
    return {
      platformPlaylistId: id ?? null,
      sourceUrl: id ? `https://open.spotify.com/playlist/${id}` : null,
    }
  }
  const fromUrl =
    source?.host === 'music.apple.com'
      ? /^\/au\/playlist\/(?:[^/]+\/)?(pl\.[A-Za-z0-9.-]+)\/?$/.exec(
          source.pathname,
        )?.[1]
      : undefined
  const identifier = /^pl\.[A-Za-z0-9.-]+$/.test(playlist.identifier ?? '')
    ? playlist.identifier
    : null
  const id =
    identifier && fromUrl && identifier !== fromUrl
      ? null
      : (identifier ?? fromUrl)
  return {
    platformPlaylistId: id ?? null,
    sourceUrl: id ? `https://music.apple.com/au/playlist/${id}` : null,
  }
}

function assertPlaylistScope(
  playlist: z.infer<typeof PlaylistSchema>,
  platform: SoundchartsPlatform,
) {
  if (!playlistInScope(playlist, platform))
    throw new Error(
      'Soundcharts returned a playlist outside the requested platform or storefront.',
    )
}

function playlistInScope(
  playlist: z.infer<typeof PlaylistSchema>,
  platform: SoundchartsPlatform,
) {
  return (
    playlist.platform === platform &&
    (platform !== 'apple-music' ||
      !playlist.countryCode ||
      playlist.countryCode.toUpperCase() === 'AU')
  )
}

function sourceDate(value: string | null | undefined) {
  const date = value ? Date.parse(value) : NaN
  return Number.isFinite(date) ? new Date(date).toISOString() : null
}

function playlistMetadata(playlist: z.infer<typeof PlaylistSchema>) {
  return {
    curator: playlist.curatorName || playlist.owner?.name || null,
    description: playlist.description || null,
    genres: playlist.genres ? [...new Set(playlist.genres)] : null,
    subscriberCount: playlist.latestSubscriberCount ?? null,
    trackCount: playlist.latestTrackCount ?? null,
    playlistType: playlist.type || null,
    countryCode: playlist.countryCode?.toUpperCase() || null,
    lastCrawledAt: sourceDate(playlist.latestCrawlDate),
  }
}

function placementMetadata(placement: z.infer<typeof PlacementSchema>) {
  return {
    peakPosition: placement.peakPosition || null,
    peakPositionAt: sourceDate(placement.peakPositionDate),
    enteredAt: sourceDate(placement.entryDate),
    exitedAt: sourceDate(placement.exitDate),
  }
}

export async function fetchSoundchartsPlacements(
  request: Request,
  token: string,
  recordingId: string,
  platform: SoundchartsPlatform,
  offset: number,
  sort: SoundchartsPlacementSort = defaultSoundchartsPlacementSort,
) {
  const id = SoundchartsProviderIdSchema.parse(recordingId)
  const url = new URL(
    `/api/v2.20/song/${id}/playlist/current/${platform}`,
    CATALOGUE_ORIGIN,
  )
  url.searchParams.set('currentOnly', '1')
  url.searchParams.set(
    'type',
    platform === 'spotify' ? 'curators_listeners' : 'all',
  )
  if (platform === 'apple-music') url.searchParams.set('countryCode', 'AU')
  url.searchParams.set('offset', String(offset))
  url.searchParams.set('limit', String(SOUNDCHARTS_PLACEMENT_LIMIT))
  url.searchParams.set('sortBy', sort.sortBy)
  url.searchParams.set('sortOrder', sort.sortOrder)
  const parsed = PlacementsSchema.safeParse(
    await catalogueJson(request, token, url),
  )
  if (!parsed.success)
    throw new Error(
      'Soundcharts returned an invalid playlist placement response.',
    )
  const { related, items, page } = parsed.data
  const expectedLength = Math.min(
    page.limit ?? SOUNDCHARTS_PLACEMENT_LIMIT,
    Math.max(0, page.total - offset),
  )
  if (
    related.uuid !== id ||
    page.offset !== offset ||
    items.length !== expectedLength ||
    (items.length === 0 && offset < page.total)
  )
    throw new Error(
      'Soundcharts returned an incomplete playlist placement page.',
    )
  const nextOffset = offset + items.length
  return {
    total: page.total,
    nextOffset: nextOffset < page.total ? nextOffset : null,
    placements: items.map((item) => {
      const { playlist, position, positionDate } = item
      assertPlaylistScope(playlist, platform)
      return {
        providerPlaylistId: playlist.uuid,
        ...playlistIdentity(playlist),
        title: playlist.name || 'Untitled playlist',
        artworkUrl: publicUrl(playlist.imageUrl)?.href ?? null,
        territory: platform === 'apple-music' ? 'AU' : null,
        reportedPosition: position || null,
        reportedTrackCount: playlist.latestTrackCount ?? null,
        ...playlistMetadata(playlist),
        ...placementMetadata(item),
        ...(positionDate ? { sourceObservedAt: new Date(positionDate) } : {}),
      }
    }),
  }
}

const TracklistSchema = z.object({
  related: z.object({
    playlist: PlaylistSchema,
    date: ProviderDateSchema.nullish(),
  }),
  items: z
    .array(
      z.object({
        position: PositivePosition.max(SNAPSHOT_TRACK_LIMIT),
        song: SongSummarySchema.nullish(),
        entryDate: ProviderDateSchema.nullish().catch(null),
      }),
    )
    .max(SNAPSHOT_TRACK_LIMIT),
  page: PageSchema.nullish(),
  errors: NoErrorsSchema,
})

function snapshotEntry({
  position,
  song,
  entryDate,
}: z.infer<typeof TracklistSchema>['items'][number]) {
  return {
    position,
    addedAt: sourceDate(entryDate),
    recordingId: song?.uuid ?? null,
    title: song?.name || null,
    artist: song?.creditName || null,
    artworkUrl: publicUrl(song?.imageUrl)?.href ?? null,
    durationSec: song?.duration ? Math.round(song.duration) : null,
  }
}

/** All pages must describe the same snapshot before its tracks can publish. */
export async function fetchSoundchartsSnapshot(
  request: Request,
  token: string,
  playlistId: string,
  platform: SoundchartsPlatform,
  onPage?: (positions: { first: number; last: number }) => Promise<void>,
  {
    start = 0,
    limit,
    stop,
  }: {
    start?: number
    limit?: number | null
    stop?: (
      entries: readonly ReturnType<typeof snapshotEntry>[],
      total: number,
    ) => boolean
  } = {},
) {
  const id = SoundchartsProviderIdSchema.parse(playlistId)
  const url = new URL(
    `/api/v2.20/playlist/${id}/tracks/latest`,
    CATALOGUE_ORIGIN,
  )
  if (start) url.searchParams.set('offset', String(start))
  const ordered: ReturnType<typeof snapshotEntry>[] = []
  let total: number | undefined
  let date: string | null = null
  let metadata: SoundchartsPlaylistMetadata = {}
  for (;;) {
    const parsed = TracklistSchema.safeParse(
      await catalogueJson(request, token, url),
    )
    if (!parsed.success)
      throw new ProviderRequestError(
        'Soundcharts returned an invalid playlist snapshot.',
        'request-failed',
      )
    const { related, items, page } = parsed.data
    assertPlaylistScope(related.playlist, platform)
    const offset = start + ordered.length
    const end = offset + items.length
    const count = page?.total ?? related.playlist.latestTrackCount
    if (count != null && count > SNAPSHOT_TRACK_LIMIT)
      throw new ProviderRequestError(
        'This Soundcharts playlist exceeds the 10,000-track snapshot limit.',
        'request-failed',
      )
    const more = count != null && end < count
    const pageDate = related.date ?? null
    items.sort((left, right) => left.position - right.position)
    if (
      related.playlist.uuid !== id ||
      count == null ||
      (total !== undefined && (count !== total || date !== pageDate)) ||
      (page?.offset ?? 0) !== offset ||
      end > count ||
      Boolean(page?.next) !== more ||
      (more && !items.length) ||
      items.some(({ position }, index) => position !== offset + index + 1)
    )
      throw new ProviderRequestError(
        'Soundcharts returned an incomplete playlist snapshot.',
        'request-failed',
      )
    total = count
    date = pageDate
    if (offset === start) metadata = playlistMetadata(related.playlist)
    const remaining = limit == null ? items.length : limit - ordered.length
    ordered.push(...items.slice(0, remaining).map(snapshotEntry))
    await onPage?.({ first: offset + 1, last: start + ordered.length })
    if (
      start + ordered.length === count ||
      stop?.(ordered, count) ||
      (limit != null && ordered.length >= limit)
    )
      break
    // Construct the next request against our configured authenticated endpoint.
    url.searchParams.set('offset', String(end))
    url.searchParams.set('limit', '100')
  }
  return {
    ...(date ? { sourceObservedAt: new Date(date) } : {}),
    playlistMetadata: metadata,
    total,
    entries: ordered,
  }
}

const PlaylistMetadataResponseSchema = z.object({
  object: PlaylistSchema,
  errors: NoErrorsSchema,
})

export async function fetchSoundchartsPlaylistMetadata(
  request: Request,
  token: string,
  playlistId: string,
  platform: SoundchartsPlatform,
) {
  const id = SoundchartsProviderIdSchema.parse(playlistId)
  const url = new URL(`/api/v2.8/playlist/${id}`, CATALOGUE_ORIGIN)
  const result = PlaylistMetadataResponseSchema.safeParse(
    await catalogueJson(request, token, url),
  )
  if (!result.success || result.data.object.uuid !== id) return null
  const playlist = result.data.object
  return playlistInScope(playlist, platform) ? playlistMetadata(playlist) : null
}

const SavedSnapshotSourceSchema = z.object({
  related: TracklistSchema.shape.related,
})

/** The caller supplies the archived page linked to the catalogue observation. */
export function parseSoundchartsPlaylistEvidence(body: unknown) {
  const trackList = SavedSnapshotSourceSchema.safeParse(body)
  if (trackList.success) {
    const { playlist } = trackList.data.related
    return [
      {
        providerPlaylistId: playlist.uuid,
        platform: playlist.platform,
        metadata: playlistMetadata(playlist),
        placement: null,
      },
    ]
  }
  const page = PlacementsSchema.safeParse(body)
  return (page.data?.items ?? []).map((item) => ({
    providerPlaylistId: item.playlist.uuid,
    platform: item.playlist.platform,
    metadata: playlistMetadata(item.playlist),
    placement: placementMetadata(item),
  }))
}
