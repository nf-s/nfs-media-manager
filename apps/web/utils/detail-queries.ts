import { queryOptions, replaceEqualDeep } from '@tanstack/react-query'
import { z } from 'zod'
import { PersonDetailSchema } from '@repo/schemas/creators'
import { AlbumDetailSchema, FilmDetailSchema } from '@repo/schemas/media'
import { TrackDetailSchema } from '@repo/schemas/tracks'
import type { BrowsePageTiming } from '@/hooks/useBrowsePerformance'
import { fetchApiData, type ApiAnswerSource } from './api'
import { detailQuery, detailRequestSignal } from './detail-request'

/**
 * The detail reads that other components also observe under the detail's
 * key. Whichever observer mounts first starts the request with its own
 * function, so every observer spreads these options, adding only its own
 * `enabled`, `staleTime` or polling: the request then ends within
 * `detailRequestSignal`'s time limit wherever it starts.
 */
export function trackDetailOptions(apiBaseUrl: string, id: string) {
  return queryOptions({
    queryKey: ['track', id],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/tracks/${encodeURIComponent(id)}`,
        TrackDetailSchema,
        { signal: detailRequestSignal(signal) },
      ),
    ...detailQuery,
  })
}

/** An album's or a film's detail; `mediaType` tells them apart. */
export const MediaDetailSchema = z.union([AlbumDetailSchema, FilmDetailSchema])
const albumDetailTimings = new WeakMap<object, BrowsePageTiming>()

export function albumDetailTiming(
  detail: z.infer<typeof MediaDetailSchema> | undefined,
) {
  return detail ? albumDetailTimings.get(detail) : undefined
}

function shareAlbumDetail(previous: unknown, fetched: unknown) {
  const shared = replaceEqualDeep(previous, fetched)
  if (
    typeof fetched === 'object' &&
    fetched !== null &&
    typeof shared === 'object' &&
    shared !== null
  ) {
    const timing = albumDetailTimings.get(fetched)
    if (timing) albumDetailTimings.set(shared, timing)
  }
  return shared
}

export function mediaDetailOptions(
  apiBaseUrl: string,
  mediaType: 'album' | 'film',
  id: string,
) {
  const collection = mediaType === 'album' ? 'albums' : 'films'
  return queryOptions({
    queryKey: [mediaType, id],
    queryFn: async ({ signal }) => {
      const requestedAt = mediaType === 'album' ? performance.now() : undefined
      let source: ApiAnswerSource | undefined
      const detail = await fetchApiData(
        apiBaseUrl,
        `/api/v1/${collection}/${encodeURIComponent(id)}`,
        MediaDetailSchema,
        {
          signal: detailRequestSignal(signal),
          onAnswer: (answer) => {
            source = answer
          },
        },
      )
      if (requestedAt !== undefined)
        albumDetailTimings.set(detail, {
          requestedAt,
          readyAt: performance.now(),
          source,
        })
      return detail
    },
    ...detailQuery,
    ...(mediaType === 'album' ? { structuralSharing: shareAlbumDetail } : {}),
  })
}

export function personDetailOptions(apiBaseUrl: string, id: string) {
  return queryOptions({
    queryKey: ['person', id],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/people/${encodeURIComponent(id)}`,
        PersonDetailSchema,
        { signal: detailRequestSignal(signal) },
      ),
    ...detailQuery,
  })
}
