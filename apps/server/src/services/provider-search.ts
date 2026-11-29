import { and, desc, gt, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { ProviderRequestError } from '@repo/media-plugin-sdk'
import { ProviderResponseCaptureSchema } from '@repo/schemas/provider-response'
import {
  ProviderSearchRequestSchema,
  ProviderSearchResponseSchema,
  ProviderSearchResultSchema,
  type PlayableSearchProvider,
  type ProviderSearchKind,
  type ProviderSearchRequest,
  type ProviderSearchResponse,
  type ProviderSearchResult,
  type ProviderSearchStatus,
} from '@repo/schemas/provider-search'
import type { ResourceSearchScope } from '@repo/schemas/resource-search'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { ProviderResponseStorageError } from '@/lib/provider-response-history'
import { HOUR_MS, IN_REQUEST_SLOT_WAIT_MS } from '@/lib/request-policy'
import { foldSearchText, searchTokens } from '@/lib/resource-search-text'
import {
  AlbumReleaseDateSchema,
  LooseImagesSchema,
  SpotifyAlbumSchema,
  SpotifyIdSchema,
  SpotifyPlaylistSchema,
  spotifyArtworkUrl,
  spotifyJson,
} from '@/lib/spotify-api'
import {
  isSpotifyCatalogSearchResponse,
  spotifyCatalogSearchMetadata,
} from '@/lib/spotify-interactive-search'
import { spotifyClientToken } from '@/plugins/builtin/spotify'
import { providerSnapshot } from '@/schemas/db'
import { findSpotifyArtistMembership } from './artist-browse'
import { readMediaProviderWithEvidence } from './interactive-media-provider-response'
import {
  findCatalogAlbumMembership,
  runProviderOperation,
  spotifyCatalogAccess,
} from './manual-add'
import { findSpotifyPlaylistMembership } from './playlist-directory'
import { normalizeSpotifyCatalogTrack } from './provider-search-task-replay'
import { getProviderSafety } from './provider-requests'
import { spotifyAccountToken } from './spotify-oauth'
import { findManualTrackMatches } from './spotify-track-recordings'

/**
 * How long a saved search answers the same text again without a request:
 * the shared freshness default for stored provider data.
 */
export const PROVIDER_SEARCH_CACHE_MS = 4 * HOUR_MS

/** Spotify's largest page per kind since February 2026. */
const SPOTIFY_SEARCH_LIMIT = 10
const SPOTIFY_SEARCH_URL = 'https://api.spotify.com/v1/search'
const kindOrder: readonly ProviderSearchKind[] = [
  'album',
  'track',
  'artist',
  'playlist',
]

/** A provider's result with what is needed to rank it and to find it in the library. */
type Candidate = {
  result: ProviderSearchResult
  /** Its place in the provider's own list for its kind. */
  position: number
  /** The provider IDs that identify it in the library. */
  ids: string[]
}

type ProviderAnswer = {
  status: ProviderSearchStatus
  retryAt: string | null
  cached: boolean
  candidates: Candidate[]
}

const unanswered = (
  status: Exclude<ProviderSearchStatus, 'ok'>,
  retryAt: string | null = null,
): ProviderAnswer => ({ status, retryAt, cached: false, candidates: [] })

// Each field that can be missing or malformed falls back on its own, so one
// odd field leaves out only itself, and an entry without an ID or name only
// that entry.
const SearchSectionSchema = z.object({ items: z.array(z.unknown()) })
const SpotifySearchSchema = z.object({
  albums: SearchSectionSchema.optional().catch(undefined),
  tracks: SearchSectionSchema.optional().catch(undefined),
  artists: SearchSectionSchema.optional().catch(undefined),
  playlists: SearchSectionSchema.optional().catch(undefined),
})
const images = LooseImagesSchema.catch(null)
const SearchAlbumSchema = SpotifyAlbumSchema.pick({
  id: true,
  name: true,
}).extend({
  artists: SpotifyAlbumSchema.shape.artists.catch([]),
  images,
  release_date: AlbumReleaseDateSchema.nullable().optional().catch(null),
  total_tracks: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .optional()
    .catch(null),
})
const SearchArtistSchema = z.object({
  id: SpotifyIdSchema,
  name: z.string().min(1),
  images,
})
const SearchPlaylistSchema = SpotifyPlaylistSchema.pick({
  id: true,
  name: true,
}).extend({
  images,
  items: SpotifyPlaylistSchema.shape.items.catch(undefined),
  tracks: SpotifyPlaylistSchema.shape.tracks.catch(undefined),
})

const spotifyUrl = (kind: ProviderSearchKind, id: string) =>
  `https://open.spotify.com/${kind}/${id}`

function spotifyCandidate(
  kind: ProviderSearchKind,
  item: unknown,
): { result: unknown; ids: string[] } | null {
  if (kind === 'track') {
    const track = normalizeSpotifyCatalogTrack(item)
    if (!track) return null
    return {
      result: {
        kind,
        id: track.spotifyTrackId,
        title: track.title,
        url: track.spotifyUrl,
        artworkUrl: track.artworkUrl,
        artists: track.artists,
        albumId: track.spotifyAlbumId,
        albumName: track.albumName,
      },
      ids: track.linkedFromId
        ? [track.spotifyTrackId, track.linkedFromId]
        : [track.spotifyTrackId],
    }
  }
  if (kind === 'album') {
    const album = SearchAlbumSchema.safeParse(item).data
    if (!album) return null
    return {
      result: {
        kind,
        id: album.id,
        title: album.name,
        url: spotifyUrl(kind, album.id),
        artworkUrl: spotifyArtworkUrl(album.images),
        artists: [...new Set(album.artists.map(({ name }) => name))],
        // Spotify reports year 0000 when it has no release date.
        releaseDate: album.release_date?.startsWith('0000')
          ? null
          : (album.release_date ?? null),
        trackCount: album.total_tracks ?? null,
      },
      ids: [album.id],
    }
  }
  if (kind === 'artist') {
    const artist = SearchArtistSchema.safeParse(item).data
    if (!artist) return null
    return {
      result: {
        kind,
        id: artist.id,
        title: artist.name,
        url: spotifyUrl(kind, artist.id),
        artworkUrl: spotifyArtworkUrl(artist.images),
      },
      ids: [artist.id],
    }
  }
  // Only the fields shown are read: a playlist's owner is never exposed.
  const playlist = SearchPlaylistSchema.safeParse(item).data
  if (!playlist) return null
  return {
    result: {
      kind,
      id: playlist.id,
      title: playlist.name,
      url: spotifyUrl(kind, playlist.id),
      artworkUrl: spotifyArtworkUrl(playlist.images),
      trackCount: (playlist.items ?? playlist.tracks)?.total ?? null,
    },
    ids: [playlist.id],
  }
}

/**
 * Reads a Spotify search answer, live or saved, into results of each kind in
 * Spotify's order. Null and malformed entries are skipped one by one.
 */
export function normalizeSpotifySearch(value: unknown): Candidate[] {
  const sections = SpotifySearchSchema.safeParse(value).data
  const lists = {
    album: sections?.albums?.items ?? [],
    track: sections?.tracks?.items ?? [],
    artist: sections?.artists?.items ?? [],
    playlist: sections?.playlists?.items ?? [],
  }
  return kindOrder.flatMap((kind) => {
    const seen = new Set<string>()
    return lists[kind].flatMap((item, position) => {
      const candidate = spotifyCandidate(kind, item)
      const result = ProviderSearchResultSchema.safeParse(candidate?.result)
      if (!candidate || !result.success || seen.has(result.data.id)) return []
      seen.add(result.data.id)
      return [{ result: result.data, position, ids: candidate.ids }]
    })
  })
}

/**
 * How well a title matches the text, best first: the same, starting with the
 * text, every typed word starting one of its words, every typed word inside
 * it, anything else. Case, accents and punctuation do not count.
 */
function titleRank(title: string, query: string) {
  const text = foldSearchText(query)
  const tokens = searchTokens(query)
  const folded = foldSearchText(title)
  if (!text) return 4
  if (folded === text) return 0
  if (folded.startsWith(text)) return 1
  const words = folded.split(' ')
  if (tokens.every((token) => words.some((word) => word.startsWith(token))))
    return 2
  if (tokens.every((token) => folded.includes(token))) return 3
  return 4
}

function rankCandidates(candidates: Candidate[], query: string) {
  return candidates
    .map((candidate) => ({
      candidate,
      rank: titleRank(candidate.result.title, query),
    }))
    .sort(
      (first, second) =>
        first.rank - second.rank ||
        first.candidate.position - second.candidate.position ||
        kindOrder.indexOf(first.candidate.result.kind) -
          kindOrder.indexOf(second.candidate.result.kind),
    )
    .map(({ candidate }) => candidate.result)
}

/**
 * The newest successful saved answer of this owner to the same search that is
 * younger than the cache lifetime, as Spotify's JSON.
 */
async function savedSpotifySearch(
  metadata: ReturnType<typeof spotifyCatalogSearchMetadata>,
) {
  const cutoff = new Date(Date.now() - PROVIDER_SEARCH_CACHE_MS)
  // `media_item_id is null` and the creation time are a range of
  // provider_snapshot_media_time_idx; the rest filters that range.
  const [row] = await db
    .select({
      payload: providerSnapshot.payload,
      createdAt: providerSnapshot.createdAt,
    })
    .from(providerSnapshot)
    .where(
      and(
        isNull(providerSnapshot.mediaItemId),
        gt(providerSnapshot.createdAt, cutoff),
        isSpotifyCatalogSearchResponse,
        sql`${providerSnapshot.normalizedData}->>'ownerKey' = ${metadata.ownerKey}`,
        sql`${providerSnapshot.normalizedData}->>'searchKey' = ${metadata.searchKey}`,
        sql`${providerSnapshot.payload} #>> '{response,status}' ~ '^2[0-9]{2}$'`,
        sql`${providerSnapshot.payload} #>> '{response,body,state}' = 'captured'`,
      ),
    )
    .orderBy(desc(providerSnapshot.createdAt), desc(providerSnapshot.id))
    .limit(1)
  const response = ProviderResponseCaptureSchema.safeParse(row?.payload).data
    ?.response
  if (
    !row ||
    row.createdAt <= cutoff ||
    !response ||
    response.status === null ||
    response.status < 200 ||
    response.status >= 300 ||
    response.body.state !== 'captured'
  )
    return null
  try {
    const value: unknown = JSON.parse(response.body.text)
    return value
  } catch {
    return null
  }
}

/** When Spotify accepts requests again, for a refusal caused by its limits. */
async function spotifyPause(error: unknown) {
  const cause = error instanceof ServerError ? error.cause : error
  if (
    !(cause instanceof ProviderRequestError) ||
    (cause.code !== 'cooldown' && cause.code !== 'rate-limit')
  )
    return null
  if (cause.retryAt !== null && Number.isFinite(cause.retryAt))
    return { retryAt: new Date(cause.retryAt).toISOString() }
  return { retryAt: (await getProviderSafety('spotify')).cooldownUntil }
}

/** One live search of every kind, saved with no item before it is used. */
async function liveSpotifySearch(
  access: Extract<
    Awaited<ReturnType<typeof spotifyCatalogAccess>>,
    { status: 'ok' }
  >,
  query: string,
  metadata: ReturnType<typeof spotifyCatalogSearchMetadata>,
) {
  return runProviderOperation(
    access.provider,
    async ({ secrets, request }, plugin) => {
      const token = access.account
        ? await spotifyAccountToken(access.account, request)
        : await spotifyClientToken(secrets, request)
      const { result, responses } = await readMediaProviderWithEvidence(
        {
          mediaItemId: null,
          plugin,
          secrets,
          maxSlotWaitMs: IN_REQUEST_SLOT_WAIT_MS,
          normalizedData: metadata,
        },
        (lookup) =>
          spotifyJson(lookup, token, 'search', {
            ...access.params,
            q: query,
            type: kindOrder.join(','),
            limit: String(SPOTIFY_SEARCH_LIMIT),
          }),
      )
      if (
        !responses.some(
          ({ requestUrl, status }) =>
            requestUrl === SPOTIFY_SEARCH_URL &&
            status !== null &&
            status >= 200 &&
            status < 300,
        )
      )
        throw new ProviderResponseStorageError()
      return result
    },
    undefined,
    IN_REQUEST_SLOT_WAIT_MS,
  )
}

/** The library rows of each kind that the Search page already lists. */
async function listedSpotifyItems(
  candidates: Candidate[],
  libraryScope: ResourceSearchScope,
) {
  const ids = (kind: ProviderSearchKind) => [
    ...new Set(
      candidates.flatMap(({ result, ids }) =>
        result.kind === kind ? ids : [],
      ),
    ),
  ]
  const [albums, tracks, artists, playlists] = await Promise.all([
    findCatalogAlbumMembership(ids('album')),
    findManualTrackMatches(ids('track')),
    findSpotifyArtistMembership(ids('artist')),
    findSpotifyPlaylistMembership(ids('playlist')),
  ])
  // An item the catalog knows only ambiguously, or hidden, is left out only
  // when the page lists items outside the library too.
  const listed = (
    match:
      | { inLibrary: boolean; known?: boolean; hidden?: boolean; id?: unknown }
      | undefined,
  ) =>
    match !== undefined &&
    (libraryScope === 'all'
      ? (match.known ?? true)
      : match.inLibrary && !match.hidden && match.id !== null)
  return (candidate: Candidate) => {
    const matches = {
      album: albums,
      track: tracks,
      artist: artists,
      playlist: playlists,
    }[candidate.result.kind]
    return candidate.ids.some((id) => listed(matches.get(id)))
  }
}

async function searchSpotifyCatalog(
  query: string,
  userId: string,
  libraryScope: ResourceSearchScope,
): Promise<ProviderAnswer> {
  const access = await spotifyCatalogAccess(userId)
  if (access.status !== 'ok') return unanswered(access.status)
  const metadata = spotifyCatalogSearchMetadata(
    userId,
    query,
    access.params.market,
  )
  const saved = await savedSpotifySearch(metadata)
  let answer = saved
  if (answer === null) {
    try {
      answer = await liveSpotifySearch(access, query, metadata)
    } catch (error) {
      const pause = await spotifyPause(error)
      if (pause) return unanswered('cooldown', pause.retryAt)
      throw error
    }
  }
  const candidates = normalizeSpotifySearch(answer)
  const listed = await listedSpotifyItems(candidates, libraryScope)
  return {
    status: 'ok',
    retryAt: null,
    cached: saved !== null,
    candidates: candidates.filter((candidate) => !listed(candidate)),
  }
}

const providerSearches: Record<
  PlayableSearchProvider,
  (
    query: string,
    userId: string,
    libraryScope: ResourceSearchScope,
  ) => Promise<ProviderAnswer>
> = { spotify: searchSpotifyCatalog }

/**
 * SEARCH-26: searches a provider's catalog for the text, serving a saved
 * answer to the same search first, and leaves out what the page's library
 * results already list.
 */
export async function searchProviderCatalog(
  input: ProviderSearchRequest,
  userId: string,
): Promise<ProviderSearchResponse> {
  const { provider, q, libraryScope } = ProviderSearchRequestSchema.parse(input)
  const answer = await providerSearches[provider](q, userId, libraryScope)
  return ProviderSearchResponseSchema.parse({
    provider,
    query: q,
    status: answer.status,
    retryAt: answer.retryAt,
    cached: answer.cached,
    results: rankCandidates(answer.candidates, q),
  })
}
