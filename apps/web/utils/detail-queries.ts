import { queryOptions } from '@tanstack/react-query'
import { z } from 'zod'
import { PersonDetailSchema } from '@repo/schemas/creators'
import { AlbumDetailSchema, FilmDetailSchema } from '@repo/schemas/media'
import { TrackDetailSchema } from '@repo/schemas/tracks'
import { fetchApiData } from './api'
import { detailRequestSignal, detailRetry } from './detail-request'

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
    retry: detailRetry,
  })
}

/** An album's or a film's detail; `mediaType` tells them apart. */
export const MediaDetailSchema = z.union([AlbumDetailSchema, FilmDetailSchema])

export function mediaDetailOptions(
  apiBaseUrl: string,
  mediaType: 'album' | 'film',
  id: string,
) {
  const collection = mediaType === 'album' ? 'albums' : 'films'
  return queryOptions({
    queryKey: [mediaType, id],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/${collection}/${encodeURIComponent(id)}`,
        MediaDetailSchema,
        { signal: detailRequestSignal(signal) },
      ),
    retry: detailRetry,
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
    retry: detailRetry,
  })
}
