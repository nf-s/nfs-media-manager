import {
  RatingsAgreementPageSchema,
  RatingsCalculationSchema,
  RatingsComparePageSchema,
  type RatingsCompareRequest,
} from '@repo/schemas/ratings-charts'
import type {
  RatingsRankingRow,
  RatingsSourcesRequest,
} from '@repo/schemas/ratings-explorer'
import type { QueryClient } from '@tanstack/react-query'
import { clientCacheStaleTime } from './query-cache'
import { fetchApiData } from './api'

export type ChartView = 'agreement' | 'compare'
export type ChartAxes = Pick<RatingsCompareRequest, 'x' | 'y'>
export function ratingChartsKey(
  view: ChartView,
  request: RatingsSourcesRequest,
  axes: ChartAxes,
) {
  return [
    request.library + 's',
    'ratings-explorer',
    view,
    view === 'agreement' ? request : { ...request, ...axes },
  ]
}
export function fetchAgreement(
  url: string,
  request: RatingsSourcesRequest,
  signal: AbortSignal,
) {
  return fetchApiData(
    url,
    '/api/v1/ratings/agreement',
    RatingsAgreementPageSchema,
    {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    },
  )
}
export function fetchCompare(
  url: string,
  request: RatingsCompareRequest,
  signal: AbortSignal,
) {
  return fetchApiData(
    url,
    '/api/v1/ratings/compare',
    RatingsComparePageSchema,
    {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    },
  )
}

export function fetchChartCalculation(
  client: QueryClient,
  browseIdentity: string,
  url: string,
  request: RatingsSourcesRequest,
  id: string,
  signal: AbortSignal,
) {
  const pages = client.getQueriesData<{
    items: { ratings?: RatingsRankingRow }[]
  }>({
    queryKey: [request.library + 's', 'browse', browseIdentity],
    predicate: (query) => !query.isStaleByTime(clientCacheStaleTime),
  })
  for (const [, page] of pages) {
    const row = page?.items.find((item) => item.ratings?.id === id)?.ratings
    if (row) return Promise.resolve(row)
  }
  return fetchApiData(
    url,
    '/api/v1/ratings/calculation',
    RatingsCalculationSchema,
    {
      method: 'POST',
      body: JSON.stringify({ ...request, id }),
      signal,
    },
  )
}
