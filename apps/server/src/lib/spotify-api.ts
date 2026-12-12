import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import {
  AlbumBarcodeSchema,
  spotifyAlbumBarcodeReferences,
} from '@repo/schemas/provider-identification'
import {
  PluginResultSchema,
  ProviderRequestError,
  type MediaPluginTestContext,
} from '@repo/media-plugin-sdk'
import { ServerError } from './error'

export function spotifyAlbumReadError(error: unknown) {
  if (
    error instanceof ServerError &&
    error.cause instanceof ProviderRequestError &&
    ['cooldown', 'rate-limit'].includes(error.cause.code)
  )
    return new ServerError({ statusCode: 429, message: error.message })
  return error
}

export const SPOTIFY_SCOPE = 'user-library-read'
// Web Playback SDK scopes, plus the player Web API state and control scopes.
export const SPOTIFY_PLAYBACK_SCOPES: readonly string[] = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
]
// What the account played lately, on any device. Requested with playback and
// not required for it: a connection made before it was asked for still plays.
export const SPOTIFY_PLAYBACK_HISTORY_SCOPES: readonly string[] = [
  'user-read-recently-played',
]
// Reading the account's playlists; requested with every new connection.
export const SPOTIFY_PLAYLIST_SCOPES: readonly string[] = [
  'playlist-read-private',
  'playlist-read-collaborative',
]
// Adding items to the account's playlists; requested only when asked for.
export const SPOTIFY_PLAYLIST_CHANGE_SCOPES: readonly string[] = [
  'playlist-modify-private',
  'playlist-modify-public',
]
// POST /playlists/{id}/items accepts at most this many URIs per request.
export const SPOTIFY_PLAYLIST_ADD_LIMIT = 100
export const SpotifyIdSchema = z.string().regex(/^[A-Za-z0-9]{22}$/)

/** Album receipts, including the wrapper used by legacy imports. */
export const spotifyAlbumTrackPaths = [
  '$.tracks.items[*] ? (@.id == $track_id)',
  '$.data.tracks.items[*] ? (@.id == $track_id)',
  '$.spotify.tracks.items[*] ? (@.id == $track_id)',
]
export const UpcSchema = AlbumBarcodeSchema
const HttpsUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  })
const ArtistSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
})
export const AlbumReleaseDateSchema = z
  .string()
  .regex(/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/)
  .refine((value) => {
    const day =
      value.length === 4
        ? `${value}-01-01`
        : value.length === 7
          ? `${value}-01`
          : value
    const timestamp = Date.parse(`${day}T00:00:00.000Z`)
    return (
      Number.isFinite(timestamp) &&
      new Date(timestamp).toISOString().slice(0, 10) === day
    )
  }, 'Invalid Spotify release date')
export const SpotifyAlbumTypeSchema = z.enum(['album', 'single', 'compilation'])
export const SpotifyTrackSchema = z.object({
  id: SpotifyIdSchema.nullable(),
  name: z.string().min(1),
  disc_number: z.number().int().positive(),
  track_number: z.number().int().positive(),
  duration_ms: z.number().int().nonnegative(),
  artists: z.array(ArtistSchema),
})
export const SpotifyTracksPageSchema = z.object({
  items: z.array(SpotifyTrackSchema).max(500),
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  next: z.string().nullable(),
})
export const SpotifyAlbumSchema = z.object({
  id: SpotifyIdSchema,
  name: z.string().min(1),
  artists: z.array(ArtistSchema).min(1),
  images: z.array(z.object({ url: HttpsUrlSchema })).default([]),
  release_date: AlbumReleaseDateSchema.optional(),
  album_type: SpotifyAlbumTypeSchema.optional(),
  release_date_precision: z.enum(['year', 'month', 'day']).optional(),
  total_tracks: z.number().int().nonnegative().optional(),
  external_ids: z
    .object({ upc: UpcSchema.optional(), ean: UpcSchema.optional() })
    .optional(),
  genres: z.array(z.string()).optional(),
  popularity: z.number().min(0).max(100).optional(),
  label: z.string().optional(),
  tracks: SpotifyTracksPageSchema.optional(),
})

export const SpotifyAlbumTrackListStartSchema = SpotifyAlbumSchema.extend({
  tracks: SpotifyTracksPageSchema,
}).refine(
  ({ tracks, total_tracks }) =>
    tracks.offset === 0 &&
    tracks.total <= 500 &&
    (total_tracks === undefined || total_tracks === tracks.total) &&
    spotifyAlbumTrackPositionsUnique(tracks.items) &&
    (tracks.total === 0
      ? tracks.items.length === 0 && tracks.next === null
      : spotifyAlbumTrackPageFits(tracks, 0, tracks.total)),
  'Spotify album tracks missing, inconsistent or exceed the 500-track safety limit',
)

export async function completeSpotifyAlbumTracks(
  album: z.infer<typeof SpotifyAlbumSchema>,
  readPage: (offset: number, total: number) => Promise<unknown>,
) {
  const { tracks: initial } = SpotifyAlbumTrackListStartSchema.parse(album)
  const tracks = [...initial.items]
  let next = initial.next
  while (next !== null) {
    if (tracks.length >= initial.total || tracks.length >= 500)
      throw new Error('Invalid Spotify track pagination')
    const page = SpotifyTracksPageSchema.parse(
      await readPage(tracks.length, initial.total),
    )
    if (!spotifyAlbumTrackPageFits(page, tracks.length, initial.total))
      throw new Error(
        'Spotify album changed during pagination; retry explicitly',
      )
    tracks.push(...page.items)
    next = page.next
  }
  if (tracks.length !== initial.total)
    throw new Error('Incomplete Spotify track listing')
  if (!spotifyAlbumTrackPositionsUnique(tracks))
    throw new Error('Duplicate Spotify track positions')
  return { ...album, tracks: { ...initial, items: tracks, next: null } }
}

export function spotifyAlbumTrackPositionsUnique(
  tracks: readonly z.infer<typeof SpotifyTrackSchema>[],
) {
  return (
    new Set(tracks.map((track) => `${track.disc_number}:${track.track_number}`))
      .size === tracks.length
  )
}

export function spotifyAlbumTrackPageFits(
  page: z.infer<typeof SpotifyTracksPageSchema>,
  offset: number,
  total: number,
) {
  return (
    page.offset === offset &&
    page.total === total &&
    page.items.length > 0 &&
    offset + page.items.length <= total &&
    (offset + page.items.length === total) === (page.next === null)
  )
}
export const SpotifySavedPageSchema = z.object({
  items: z
    .array(
      z.object({
        added_at: z.string().datetime({ offset: true }),
        album: SpotifyAlbumSchema,
      }),
    )
    .max(50),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  next: z.string().nullable(),
})
export const LooseImagesSchema = z
  .array(z.object({ url: z.string() }))
  .nullable()
  .optional()
export const SpotifyProfileSchema = z.object({ id: z.string().min(1) })
export const SpotifyPlaylistSchema = z.object({
  id: SpotifyIdSchema,
  name: z.string(),
  description: z.string().nullable().optional(),
  collaborative: z.boolean().optional(),
  public: z.boolean().nullish(),
  snapshot_id: z.string().optional(),
  images: LooseImagesSchema,
  owner: z
    .object({
      id: z.string(),
      display_name: z.string().nullable().optional(),
    })
    .optional(),
  // `tracks` is the name this object had before February 2026.
  items: z.object({ total: z.number().int().nonnegative() }).optional(),
  tracks: z.object({ total: z.number().int().nonnegative() }).optional(),
})
export const SpotifyPlaylistsPageSchema = z.object({
  items: z.array(SpotifyPlaylistSchema.nullable()).max(50),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  next: z.string().nullable(),
})
/** One entry of a playlist or of the saved tracks. */
const SpotifyTrackEntrySchema = z.object({
  added_at: z.string().nullable().optional(),
  is_local: z.boolean().optional(),
  // Playlist entries carry `item`; saved tracks and older responses, `track`.
  item: z.unknown().optional(),
  track: z.unknown().optional(),
})
export const SpotifyTrackEntriesPageSchema = z.object({
  items: z.array(SpotifyTrackEntrySchema).max(100),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  next: z.string().nullable(),
})
const SpotifyEntryKindSchema = z.object({
  type: z.string().optional(),
  id: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
})
export const SpotifyTrackMentionSchema = z.object({
  type: z.literal('track').optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((name) => !name.includes('\0')),
  artists: z.array(ArtistSchema).min(1).max(50),
})

/** A provider track with a name and credits can still be opened without an ID. */
export function spotifyTrackMention(
  entry: z.infer<typeof SpotifyTrackEntrySchema>,
) {
  // Local file names can contain information about the owner or their machine.
  if (entry.is_local) return null
  const parsed = SpotifyTrackMentionSchema.safeParse(entry.item ?? entry.track)
  return parsed.success ? parsed.data : null
}
const SpotifyLibraryTrackSchema = z.object({
  id: SpotifyIdSchema,
  name: z.string().min(1),
  duration_ms: z.number().int().nonnegative(),
  artists: z.array(ArtistSchema).min(1),
  album: z
    .object({
      id: z.string().nullable().optional(),
      name: z.string().nullable().optional(),
      artists: z.array(ArtistSchema).optional(),
      images: LooseImagesSchema,
      release_date: z.string().nullable().optional(),
    })
    .optional(),
  external_ids: z.object({ isrc: z.string().optional() }).optional(),
})
export type SpotifyLibraryTrack = {
  spotifyTrackId: string
  title: string
  artists: string[]
  artistCredits: Array<{ id: string; name: string }>
  artistBilling?: Array<{ id?: string; name: string }>
  albumArtistCredits?: Array<{ id?: string; name: string }>
  durationSec: number | null
  albumName: string | null
  spotifyAlbumId: string | null
  artworkUrl: string | null
  releaseDate: string | null
  isrc: string | null
  addedAt: string | null
}
// GET /me/shows and GET /shows/{id}/episodes return at most 50 per request.
export const SPOTIFY_PODCAST_PAGE_SIZE = 50
const SpotifyShowSchema = z.object({
  id: SpotifyIdSchema,
  name: z.string(),
  description: z.string().nullable().optional(),
  images: LooseImagesSchema,
  total_episodes: z.number().int().nonnegative(),
})
/** A page of the account's saved podcasts; Spotify may return null entries. */
export const SpotifySavedShowsPageSchema = z.object({
  items: z
    .array(
      z
        .object({
          added_at: z.string().nullable().optional(),
          show: SpotifyShowSchema.nullable().optional(),
        })
        .nullable(),
    )
    .max(SPOTIFY_PODCAST_PAGE_SIZE),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  next: z.string().nullable(),
})
const SpotifyEpisodeSchema = z.object({
  id: SpotifyIdSchema,
  name: z.string(),
  description: z.string().nullable().optional(),
  duration_ms: z.number().int().nonnegative(),
  release_date: AlbumReleaseDateSchema,
  release_date_precision: z.enum(['year', 'month', 'day']),
  images: LooseImagesSchema,
})
/** A page of one show's episodes; Spotify may return null entries. */
export const SpotifyEpisodesPageSchema = z.object({
  items: z
    .array(SpotifyEpisodeSchema.nullable())
    .max(SPOTIFY_PODCAST_PAGE_SIZE),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  next: z.string().nullable(),
})
export type SpotifyShow = {
  id: string
  title: string
  description: string | null
  thumbnailUrl: string | null
  itemTotal: number
}
export type SpotifyEpisode = {
  id: string
  title: string
  description: string
  durationSec: number
  publishedAt: Date
  publishedPrecision: 'year' | 'month' | 'day'
  artworkUrl: string | null
}
export const SpotifyTokenSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().refine((value) => value.toLowerCase() === 'bearer'),
  expires_in: z.number().int().positive().max(86400),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
})
type Request = MediaPluginTestContext['request']
export type SpotifyClientCredentials = {
  clientId: string
  clientSecret: string
}
type ReadCatalogItem = (
  url: URL,
  options?: { notFoundOn404?: boolean },
) => Promise<Response>

export type SpotifyRequest = Request & {
  /** Only live requests have access to the server's encrypted app grant. */
  reuseSpotifyClientToken?: (
    credentials: SpotifyClientCredentials,
    request: SpotifyRequest,
  ) => Promise<string>
  /** Installed only by queued jobs. A shared result needs no token exchange. */
  spotifyBatch?: (read: ReadCatalogItem) => ReadCatalogItem
}

export { spotifyAlbumId } from '@repo/schemas/provider-identification'

export function spotifyRedirectUri(value: string): string {
  const url = new URL(value)
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.hostname === 'localhost' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    url.pathname !== '/api/v1/spotify/callback'
  ) {
    throw new Error(
      'Use the exact HTTPS Spotify callback URI (HTTP only on a loopback IP)',
    )
  }
  return url.toString()
}

export function spotifyAuthorization(
  clientId: string,
  redirectUri: string,
  scopes: readonly string[] = [SPOTIFY_SCOPE],
) {
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(64).toString('base64url')
  const url = new URL('https://accounts.spotify.com/authorize')
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: spotifyRedirectUri(redirectUri),
    scope: scopes.join(' '),
    state,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString()
  return { state, verifier, url: url.toString() }
}

export async function spotifyToken(
  request: SpotifyRequest,
  body: URLSearchParams,
  credentials?: SpotifyClientCredentials,
) {
  const response = await request('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(credentials
        ? {
            Authorization: `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64')}`,
          }
        : {}),
    },
    body: body.toString(),
  })
  if (!response.ok)
    throw new Error(`Spotify token request failed (HTTP ${response.status})`)
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error('Spotify returned an invalid token response')
  }
  const parsed = SpotifyTokenSchema.safeParse(payload)
  if (!parsed.success)
    throw new Error('Spotify returned an invalid token response')
  return parsed.data
}

export function spotifyClientGrant(
  credentials: SpotifyClientCredentials,
  request: SpotifyRequest,
) {
  return spotifyToken(
    request,
    new URLSearchParams({ grant_type: 'client_credentials' }),
    credentials,
  )
}

export async function spotifyJson(
  request: SpotifyRequest,
  token: string | (() => Promise<string>),
  path: string,
  params: Record<string, string> = {},
  options?: { notFoundOn404?: boolean },
): Promise<unknown> {
  const url = new URL(`https://api.spotify.com/v1/${path}`)
  url.search = new URLSearchParams(params).toString()
  const read: ReadCatalogItem = async (target, flags) => {
    const bearer = typeof token === 'string' ? token : await token()
    return request(
      target,
      { headers: { Authorization: `Bearer ${bearer}` } },
      flags,
    )
  }
  const get =
    typeof token === 'function' && request.spotifyBatch
      ? request.spotifyBatch(read)
      : read
  const response = await get(url, options)
  if (!response.ok)
    throw new Error(`Spotify request failed (HTTP ${response.status})`)
  return response.json()
}

/** The response to a playlist change: the playlist's new version. */
export const SpotifySnapshotSchema = z.object({
  snapshot_id: z.string().min(1),
})

/** An error status Spotify answered with, kept so callers can tell 4xx from 5xx. */
export class SpotifyResponseError extends Error {
  constructor(readonly status: number) {
    super(`Spotify request failed (HTTP ${status})`)
  }
}

export async function spotifyPostJson(
  request: SpotifyRequest,
  token: string,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const response = await request(`https://api.spotify.com/v1/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new SpotifyResponseError(response.status)
  return response.json()
}

/**
 * The track URIs of an album that a playlist does not hold yet, in album
 * order and without repeats, split into requests Spotify accepts.
 */
export function spotifyTrackAdditions(
  albumTrackIds: readonly string[],
  present: ReadonlySet<string>,
  batchSize = SPOTIFY_PLAYLIST_ADD_LIMIT,
): string[][] {
  const missing = [...new Set(albumTrackIds)].filter((id) => !present.has(id))
  const batches: string[][] = []
  for (let start = 0; start < missing.length; start += batchSize)
    batches.push(
      missing
        .slice(start, start + batchSize)
        .map((id) => `spotify:track:${id}`),
    )
  return batches
}

export function spotifyArtworkUrl(
  images: z.infer<typeof LooseImagesSchema>,
): string | null {
  const url = HttpsUrlSchema.safeParse(images?.[0]?.url)
  return url.success ? url.data : null
}

// PostgreSQL text cannot hold a NUL character.
const withoutNul = (value: string) => value.replaceAll('\u0000', '')

/** A saved podcast as stored; null for an entry without a show. */
export function normalizeSpotifyShow(
  entry: z.infer<typeof SpotifySavedShowsPageSchema>['items'][number],
): SpotifyShow | null {
  const show = entry?.show
  if (!show) return null
  return {
    id: show.id,
    title: withoutNul(show.name).trim() || 'Untitled podcast',
    description: withoutNul(show.description ?? '').trim() || null,
    thumbnailUrl: spotifyArtworkUrl(show.images),
    itemTotal: show.total_episodes,
  }
}

type ReleasePrecision = SpotifyEpisode['publishedPrecision']
const precisionRank: Record<ReleasePrecision, number> = {
  year: 0,
  month: 1,
  day: 2,
}

/**
 * An episode as stored. The release date becomes midnight UTC of its first
 * day, with the precision Spotify reports; a date shorter than that precision
 * keeps its own.
 */
export function normalizeSpotifyEpisode(
  episode: z.infer<typeof SpotifyEpisodeSchema>,
): SpotifyEpisode {
  const date = episode.release_date
  const written: ReleasePrecision =
    date.length === 4 ? 'year' : date.length === 7 ? 'month' : 'day'
  const declared = episode.release_date_precision
  const publishedPrecision =
    precisionRank[declared] <= precisionRank[written] ? declared : written
  const day =
    publishedPrecision === 'year'
      ? `${date.slice(0, 4)}-01-01`
      : publishedPrecision === 'month'
        ? `${date.slice(0, 7)}-01`
        : date
  return {
    id: episode.id,
    title: withoutNul(episode.name).trim() || 'Untitled episode',
    description: withoutNul(episode.description ?? '').trim(),
    durationSec: Math.round(episode.duration_ms / 1000),
    publishedAt: new Date(`${day}T00:00:00.000Z`),
    publishedPrecision,
    artworkUrl: spotifyArtworkUrl(episode.images),
  }
}

/**
 * Reads one playlist or saved-track entry. `skipped` is a local file, an
 * episode or a track Spotify no longer has; `invalid` is a track in a form
 * this application does not recognise.
 */
export function normalizeSpotifyTrackEntry(
  entry: z.infer<typeof SpotifyTrackEntrySchema>,
):
  | { track: SpotifyLibraryTrack }
  | { track: null; reason: 'skipped' | 'invalid' } {
  const value = entry.item ?? entry.track
  const kind = SpotifyEntryKindSchema.safeParse(value)
  if (
    entry.is_local ||
    !kind.success ||
    (kind.data.type !== undefined && kind.data.type !== 'track') ||
    !kind.data.id ||
    !kind.data.name
  )
    return { track: null, reason: 'skipped' }
  const parsed = SpotifyLibraryTrackSchema.safeParse(value)
  if (!parsed.success) return { track: null, reason: 'invalid' }
  const data = parsed.data
  const albumId = SpotifyIdSchema.safeParse(data.album?.id)
  const releaseDate = AlbumReleaseDateSchema.safeParse(data.album?.release_date)
  const addedAt = z
    .string()
    .datetime({ offset: true })
    .safeParse(entry.added_at)
  const artistBilling = spotifyArtistBilling(data.artists)
  const artistCredits = artistBilling.flatMap(({ id, name }) =>
    id ? [{ id, name }] : [],
  )
  return {
    track: {
      spotifyTrackId: data.id,
      title: data.name,
      artists: [...new Set(data.artists.map((artist) => artist.name))],
      artistCredits,
      ...(artistCredits.length ? { artistBilling } : {}),
      ...(data.album?.artists
        ? {
            albumArtistCredits: data.album.artists.map(({ id, name }) => ({
              id: SpotifyIdSchema.safeParse(id).data,
              name,
            })),
          }
        : {}),
      durationSec: Math.round(data.duration_ms / 1000),
      albumName: data.album?.name || null,
      spotifyAlbumId: albumId.success ? albumId.data : null,
      artworkUrl: spotifyArtworkUrl(data.album?.images),
      // Spotify reports year 0000 when it has no release date.
      releaseDate:
        releaseDate.success && !releaseDate.data.startsWith('0000')
          ? releaseDate.data
          : null,
      isrc: data.external_ids?.isrc?.trim().toUpperCase() || null,
      // Spotify reports the Unix epoch for entries older than the field.
      addedAt:
        addedAt.success && Date.parse(addedAt.data) > 0 ? addedAt.data : null,
    },
  }
}

function orderedSpotifyAlbumTracks(
  page: z.infer<typeof SpotifyTracksPageSchema> | undefined,
  totalTracks: number | undefined,
) {
  return page?.offset === 0 &&
    page.next === null &&
    page.items.length === page.total &&
    (totalTracks === undefined || totalTracks === page.total) &&
    spotifyAlbumTrackPositionsUnique(page.items)
    ? [...page.items].sort(
        (a, b) =>
          a.disc_number - b.disc_number || a.track_number - b.track_number,
      )
    : undefined
}

const LegacySpotifyAlbumTracklistSchema = SpotifyAlbumSchema.pick({
  id: true,
  tracks: true,
  total_tracks: true,
})

export function legacySpotifyAlbumTracklist(value: unknown) {
  const data = LegacySpotifyAlbumTracklistSchema.safeParse(value).data
  if (!data) return
  const tracks = orderedSpotifyAlbumTracks(data.tracks, data.total_tracks)
  if (
    !tracks?.length ||
    tracks.some(({ id, name }) => id === null || !name.trim())
  )
    return
  return { id: data.id, ...normalizeSpotifyAlbumTracks(tracks) }
}

function normalizeSpotifyAlbumTracks(
  tracks: readonly z.infer<typeof SpotifyTrackSchema>[],
) {
  return {
    durationSec: Math.round(
      tracks.reduce((sum, track) => sum + track.duration_ms, 0) / 1000,
    ),
    tracks: tracks.map((track, index) => ({
      externalId: track.id ?? undefined,
      title: track.name,
      position: index + 1,
      durationSec: Math.round(track.duration_ms / 1000),
      artists: [...new Set(track.artists.map((artist) => artist.name))],
      ...(track.artists.some(({ id }) => SpotifyIdSchema.safeParse(id).success)
        ? { spotifyArtistBilling: spotifyArtistBilling(track.artists) }
        : {}),
    })),
  }
}

export function normalizeSpotifyAlbum(value: unknown, addedAt?: string) {
  const data = SpotifyAlbumSchema.parse(value)
  const url = `https://open.spotify.com/album/${data.id}`
  const ordered = orderedSpotifyAlbumTracks(data.tracks, data.total_tracks)
  const tracklist = ordered ? normalizeSpotifyAlbumTracks(ordered) : undefined
  return PluginResultSchema.parse({
    payload: data,
    normalized: {
      mediaPatch: {
        title: data.name,
        artworkUrl: data.images[0]?.url,
        releaseDate: data.release_date,
        metadata: {
          spotifyReleaseDatePrecision: data.release_date_precision ?? null,
        },
      },
      albumPatch: {
        spotifyUrl: url,
        ...(addedAt
          ? { dateAdded: z.string().datetime({ offset: true }).parse(addedAt) }
          : {}),
        durationSec: tracklist?.durationSec,
        metadata: {
          browse: {
            ...(data.popularity === undefined
              ? {}
              : { popularitySpotify: data.popularity }),
          },
        },
      },
      references: [
        { referenceType: 'album', externalId: data.id, isPrimary: true },
        ...spotifyAlbumBarcodeReferences(data.external_ids),
      ],
      links: [{ provider: 'spotify', label: 'Spotify', url }],
      credits: data.artists.map((artist, billingOrder) => ({
        name: artist.name,
        role: 'artist',
        billingOrder,
      })),
      tags: (data.genres ?? []).map((name) => ({ name, kind: 'genre' })),
      tracks: tracklist?.tracks ?? [],
    },
  })
}

function spotifyArtistBilling(artists: { id?: string | null; name: string }[]) {
  const billing = new Map<string, { id?: string; name: string }>()
  for (const { id, name } of artists) {
    const externalId = SpotifyIdSchema.safeParse(id).data
    billing.set(JSON.stringify([externalId, name]), { id: externalId, name })
  }
  return [...billing.values()]
}
