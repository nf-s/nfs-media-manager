import type { QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { LibraryChangeSchema } from '@repo/schemas/library-changes'
import {
  SpotifyReleaseChoiceSchema,
  SpotifyReleaseConflictSchema,
  SpotifyReleasePageSchema,
  SpotifyReleaseQuerySchema,
  SpotifyReleaseReviewSchema,
  type SpotifyReleaseChoice,
} from '@repo/schemas/spotify-release-review'
import { fetchApiData } from './api'
import type { LibraryChangeQuery } from './library-changes'

const path = '/api/v1/manual-add/spotify-releases'
export const spotifyReleaseConflict = {
  status: 409,
  schema: SpotifyReleaseConflictSchema,
}
const ReleaseConflictError = z.object({
  statusCode: z.literal(409),
  data: SpotifyReleaseConflictSchema,
})

export function spotifyConflictAction(error: unknown) {
  return ReleaseConflictError.safeParse(error).data?.data
}

export function conflictingSpotifyRelease(error: unknown) {
  const conflict = spotifyConflictAction(error)
  return conflict?.action === 'review-spotify-release'
    ? conflict.spotifyAlbumId
    : undefined
}

const releasePath = (spotifyAlbumId: string) =>
  `${path}/${encodeURIComponent(spotifyAlbumId)}`
export const spotifyReleasePagesKey = ['spotify-release-pages']
export const spotifyReleaseReviewKey = (
  spotifyAlbumId: string,
  trackId?: string,
) => ['spotify-release-review', spotifyAlbumId, trackId]

export function loadSpotifyReleasePage(
  apiBaseUrl: string,
  page: number,
  size: number,
  signal: AbortSignal,
) {
  return fetchApiData(
    apiBaseUrl,
    `${path}?page=${page}&size=${size}`,
    SpotifyReleasePageSchema,
    { signal },
  )
}

export function loadSpotifyReleaseReview(
  apiBaseUrl: string,
  spotifyAlbumId: string,
  trackId: string | undefined,
  signal: AbortSignal,
) {
  const query = SpotifyReleaseQuerySchema.parse({ trackId })
  const params = new URLSearchParams(
    query.trackId ? { trackId: query.trackId } : {},
  )
  return fetchApiData(
    apiBaseUrl,
    releasePath(spotifyAlbumId) + (params.size ? `?${params}` : ''),
    SpotifyReleaseReviewSchema,
    { signal },
  )
}

export function chooseSpotifyRelease(
  apiBaseUrl: string,
  spotifyAlbumId: string,
  choice: SpotifyReleaseChoice,
) {
  return fetchApiData(
    apiBaseUrl,
    releasePath(spotifyAlbumId),
    LibraryChangeSchema,
    {
      method: 'POST',
      body: JSON.stringify(SpotifyReleaseChoiceSchema.parse(choice)),
    },
  )
}

export const spotifyReleaseChangeQuery = (changeId: string) =>
  ({
    kind: 'album',
    changeId,
    size: 1,
  }) satisfies LibraryChangeQuery

export function spotifyReleaseEvidenceChanged(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    (error.statusCode === 409 || error.statusCode === 404)
  )
}

/** Refresh stored evidence and receipts. Opening a result stays an explicit action. */
export function invalidateSpotifyReleaseReviews(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ['jobs', 'match-review'] }),
    client.invalidateQueries({
      queryKey: ['history'],
      predicate: (query) => query.queryKey[2] === 'musicbrainz-local-ids',
    }),
    ...[
      'spotify-release-pages',
      'spotify-release-review',
      'catalog-membership',
      'library-changes',
      'track',
      'album',
    ].map((key) => client.invalidateQueries({ queryKey: [key] })),
    ...[
      'spotify-album-reference',
      'spotify-search-detail',
      'provider-search',
    ].map((key) =>
      client.invalidateQueries({ queryKey: [key], refetchType: 'none' }),
    ),
  ])
}
