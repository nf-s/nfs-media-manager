'use client'

import {
  hashKey,
  QueryObserver,
  queryOptions,
  skipToken,
  useQueries,
  useQuery,
  useQueryClient,
  type NetworkMode,
} from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { z } from 'zod'
import { BrowseCountSchema, BrowsePageSliceSchema } from '@repo/schemas/browse'
import { AlbumListItemSchema, FilmListItemSchema } from '@repo/schemas/media'
import { fetchApiData, type ApiAnswerSource } from '@/utils/api'
import {
  browsePageSize,
  browseRequestSignal,
  browseWindow,
  mostPlayedBrowseParams,
  virtualPageOptions,
} from '@/utils/virtual-browse'
import { clientQueryDefaults } from '@/utils/query-cache'
import { detailNetwork } from '@/utils/detail-request'
import { isBrowseCounting } from '@/utils/browse-items'
import {
  useBrowsePerformance,
  type BrowsePageTiming,
  type BrowsePerformanceScreen,
} from './useBrowsePerformance'

const DefaultItemSchema = z.union([AlbumListItemSchema, FilmListItemSchema])

type VirtualBrowseOptions = {
  apiBaseUrl: string
  /** Names the library in query keys. */
  collection: string
  /** The API collection when it differs, as for Mixes read from Subscriptions. */
  endpoint?: string
  identity: string
  params: URLSearchParams
  enabled: boolean
  performanceScreen?: BrowsePerformanceScreen
  performanceActive?: boolean
  columns: number
  rowHeight: number
  scrollTop: number
  viewportHeight: number
  headerHeight: number
  extraRowHeights?: ReadonlyMap<number, number>
}

/** The parameters of a Browse count: the page's, less order and paging. */
function browseCountParams(params: URLSearchParams) {
  const countParams = new URLSearchParams(params)
  countParams.delete('page')
  countParams.delete('size')
  // Membership in the top N depends on which items come first.
  if (
    !(
      params.has('ratings') &&
      params.has('limitResults') &&
      params.has('libraryOnly')
    )
  ) {
    for (const key of ['sortBy', 'direction', 'listeningSort'])
      countParams.delete(key)
  }
  countParams.sort()
  return countParams
}

/**
 * BROWSE-08: a Browse rows or count request follows a detail request's network
 * rules. While the browser reports itself offline the request is sent, so it
 * fails or reaches its time limit where it would otherwise wait unsent, and a
 * failed one is requested again when the browser comes back online.
 */
export const browseNetwork = detailNetwork

/** The Browse count request for a page's parameters. */
export function browseCountOptions({
  apiBaseUrl,
  collection,
  endpoint = collection,
  params,
}: Pick<
  VirtualBrowseOptions,
  'apiBaseUrl' | 'collection' | 'endpoint' | 'params'
>) {
  const countParams = browseCountParams(params)
  return queryOptions({
    queryKey: [collection, 'browse-count', countParams.toString()],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/${endpoint}/browse-count?${countParams}`,
        BrowseCountSchema,
        { signal: browseRequestSignal(signal), priority: 'low' },
      ),
    ...clientQueryDefaults,
    retry: false,
    ...browseNetwork,
  })
}

/**
 * One Browse page's request, under the Browse time limit. `query` is the
 * page's parameters with `page` and `size`.
 */
export function requestBrowsePage<Schema extends z.ZodTypeAny>(
  apiBaseUrl: string,
  endpoint: string,
  query: URLSearchParams,
  schema: Schema,
  {
    signal,
    onAnswer,
    priority,
  }: {
    signal: AbortSignal
    onAnswer?: (source: ApiAnswerSource) => void
    priority?: RequestPriority
  },
) {
  return fetchApiData(
    apiBaseUrl,
    `/api/v1/${endpoint}/browse-page?${query}`,
    schema,
    { signal: browseRequestSignal(signal), onAnswer, priority },
  )
}

/** A relative meter must compare the entire matching set, including unloaded pages. */
export function useBrowseScrobbleMaximum<Item extends z.ZodTypeAny>({
  apiBaseUrl,
  collection,
  params,
  ready,
  enabled,
  field,
  itemSchema,
  query,
  read,
}: Pick<
  VirtualBrowseOptions,
  'apiBaseUrl' | 'collection' | 'params' | 'enabled'
> & {
  ready: boolean
  field: string
  itemSchema: Item
  query: {
    firstPage?: { items: z.output<Item>[]; hasMore?: boolean }
    isError: boolean
    visiblePagesSettled: boolean
    total: number
    hasTotal: boolean
  }
  read: (item: z.output<Item>) => number | undefined
}) {
  const first = query.firstPage
  const known =
    enabled &&
    first &&
    (first.hasMore === false ||
      (params.get('sortBy') === field && params.get('direction') === 'desc'))
      ? first.items.reduce(
          (most: number, item) => Math.max(most, read(item) ?? 0),
          0,
        )
      : undefined
  const top = mostPlayedBrowseParams(
    params,
    field,
    query.hasTotal ? query.total : undefined,
  )
  const maximum = useQuery({
    queryKey: [collection, 'max-scrobbles', top?.toString()],
    enabled:
      enabled &&
      ready &&
      Boolean(top) &&
      known === undefined &&
      query.visiblePagesSettled &&
      !query.isError &&
      query.total > 0,
    queryFn: top
      ? async ({ signal }) => {
          const page = await requestBrowsePage(
            apiBaseUrl,
            collection,
            top,
            BrowsePageSliceSchema(itemSchema),
            { signal },
          )
          const item = page.items[0]
          return item ? (read(item) ?? null) : null
        }
      : skipToken,
    ...browseNetwork,
  })
  return enabled ? (known ?? maximum.data ?? undefined) : undefined
}

const RequestErrorSchema = z.object({ message: z.string().min(1) })

/**
 * PL-02: how many items of a Browse view its library's Browse lists at the
 * In library scope, the existing Browse count with the scope forced as the
 * server forces it when it resolves a whole-result selection. At the In
 * library scope that is the view's own count, `total`; at another it is read.
 * At the Outside scope the view shows none and nothing is read. `error` is
 * the failed request's message.
 */
export function useInLibraryBrowseCount({
  enabled,
  total,
  ...options
}: Pick<
  VirtualBrowseOptions,
  'apiBaseUrl' | 'collection' | 'endpoint' | 'params'
> & { enabled: boolean; total: number | undefined }) {
  const params = new URLSearchParams(options.params)
  const scope = params.get('libraryScope') ?? 'library'
  const outside = scope === 'outside'
  const scoped = scope !== 'library' && !outside
  if (params.has('ratings')) params.set('libraryOnly', 'true')
  else params.set('libraryScope', 'library')
  const countOptions = browseCountOptions({ ...options, params })
  const count = useQuery({
    ...countOptions,
    queryFn: enabled && scoped ? countOptions.queryFn : skipToken,
  })
  const failure = RequestErrorSchema.safeParse(count.error)
  return {
    total: outside ? 0 : scoped ? count.data?.totalCount : total,
    outside,
    error:
      scoped && count.isError
        ? failure.success
          ? failure.data.message
          : 'Request failed'
        : null,
  }
}

function useBrowsePages<Item extends z.ZodTypeAny>(
  itemSchema: Item,
  {
    apiBaseUrl,
    collection,
    endpoint = collection,
    identity,
    params,
    enabled,
    performanceScreen,
    performanceActive,
    columns,
    rowHeight,
    scrollTop,
    viewportHeight,
    headerHeight,
    extraRowHeights,
  }: VirtualBrowseOptions,
) {
  const PageSchema = BrowsePageSliceSchema(itemSchema)
  const countIdentity = browseCountParams(params).toString()
  const client = useQueryClient()
  const pageKey = [collection, 'browse', identity]
  const countOptions = browseCountOptions({
    apiBaseUrl,
    collection,
    endpoint,
    params,
  })
  async function loadPage(page: number, size: number, signal: AbortSignal) {
    const query = new URLSearchParams(params)
    query.set('page', String(page))
    query.set('size', String(size))
    const requestedAt = performanceScreen ? performance.now() : undefined
    let source: ApiAnswerSource | undefined
    const result = await requestBrowsePage(
      apiBaseUrl,
      endpoint,
      query,
      PageSchema,
      {
        signal,
        onAnswer: (answeredBy) => {
          source = answeredBy
        },
      },
    )
    return {
      ...result,
      pageTiming:
        requestedAt === undefined
          ? undefined
          : { requestedAt, readyAt: performance.now(), source },
      totalCount:
        page === 1 && !result.hasMore ? result.items.length : undefined,
    }
  }
  const rows = useVirtualPages({
    queryKey: pageKey,
    pageSize: browsePageSize,
    loadPage,
    enabled,
    performanceScreen,
    performanceActive,
    columns,
    rowHeight,
    scrollTop,
    viewportHeight,
    headerHeight,
    extraRowHeights,
    totalCount: client.getQueryData(countOptions.queryKey)?.totalCount,
    prioritizeVisible: true,
    network: browseNetwork,
  })
  const count = useQuery({
    ...countOptions,
    enabled: enabled && rows.visiblePagesSettled,
  })
  const conflict =
    rows.conflictingPage === undefined
      ? undefined
      : JSON.stringify([collection, countIdentity, count.data?.totalCount])
  const lastConflict = useRef<string>(undefined)
  const refetchCount = count.refetch
  useEffect(() => {
    if (
      !enabled ||
      !rows.visiblePagesSettled ||
      !conflict ||
      count.isFetching ||
      lastConflict.current === conflict
    )
      return
    lastConflict.current = conflict
    void refetchCount({ cancelRefetch: false })
  }, [
    enabled,
    rows.visiblePagesSettled,
    conflict,
    count.isFetching,
    refetchCount,
  ])
  return {
    ...rows,
    isCounting: isBrowseCounting({
      hasTotal: rows.hasTotal,
      conflict: conflict !== undefined,
      countSettled: !enabled || count.data !== undefined || count.isError,
    }),
    /** The count without the page's filters, for `12 of 128`. */
    unfilteredTotal: count.data?.unfilteredCount,
    unscored: count.data?.unscored,
    countError:
      !count.isFetching &&
      ((!rows.hasTotal && count.isError) ||
        (conflict !== undefined && lastConflict.current === conflict)),
    retryCount: () => count.refetch({ cancelRefetch: false }),
    resolveTotal: async (index: number) => {
      if (rows.hasTotal && !conflict) return rows.total
      // A playing queue still needs its count if the user leaves Browse.
      const release = new QueryObserver(client, {
        ...countOptions,
        enabled: false,
      }).subscribe(() => undefined)
      try {
        const fresh = await client.fetchQuery(
          conflict ? { ...countOptions, staleTime: 0 } : countOptions,
        )
        if (
          fresh.totalCount <= index ||
          (rows.firstPage?.hasMore &&
            fresh.totalCount <= rows.firstPage.items.length)
        )
          throw new Error('Browse results changed while counting.')
        return fresh.totalCount
      } finally {
        release()
      }
    },
  }
}

export type VirtualPageData = {
  items: readonly unknown[]
  totalCount?: number
  hasMore?: boolean
  pageTiming?: BrowsePageTiming
}

export type VirtualPageOptions<Page extends VirtualPageData> = {
  queryKey: readonly unknown[]
  pageSize: number
  loadPage: (page: number, size: number, signal: AbortSignal) => Promise<Page>
  enabled?: boolean
  performanceScreen?: BrowsePerformanceScreen
  performanceActive?: boolean
  prioritizeVisible?: boolean
  viewportEnabled?: boolean
  totalCount?: number
  refetchInterval?: number | ((page: Page | undefined) => number | false)
  /** The pages' network mode and refetch on reconnect; TanStack Query's defaults when absent. A detail's pages pass `detailNetwork`. */
  network?: { networkMode: NetworkMode; refetchOnReconnect: boolean }
}

/** Keep the first-page count available and observe the current window. */
export function useVirtualPages<Page extends VirtualPageData>({
  queryKey,
  pageSize,
  loadPage,
  enabled = true,
  performanceScreen,
  performanceActive,
  prioritizeVisible = false,
  viewportEnabled = true,
  refetchInterval,
  network,
  extraRowHeights,
  totalCount,
  columns,
  rowHeight,
  scrollTop,
  viewportHeight,
  headerHeight,
}: VirtualPageOptions<Page> &
  Pick<
    VirtualBrowseOptions,
    'columns' | 'rowHeight' | 'scrollTop' | 'viewportHeight' | 'headerHeight'
  > & { extraRowHeights?: ReadonlyMap<number, number> }) {
  const client = useQueryClient()
  function options(page: number, pageEnabled = enabled) {
    return {
      ...virtualPageOptions(queryKey, page, (number, signal) =>
        loadPage(number, pageSize, signal),
      ),
      enabled: pageEnabled,
      refetchInterval:
        typeof refetchInterval === 'function'
          ? (query: { state: { data?: Page } }) =>
              refetchInterval(query.state.data)
          : refetchInterval,
      ...network,
    }
  }
  const firstData = client.getQueryData<Page>([...queryKey, 1])
  // A cached count can end inside a page whose response proves more rows exist.
  const lastPage = Math.max(1, Math.ceil((totalCount ?? 0) / pageSize))
  const lastData =
    lastPage === 1
      ? firstData
      : client.getQueryData<Page>([...queryKey, lastPage])
  const lastEnd = (lastPage - 1) * pageSize + (lastData?.items.length ?? 0)
  const outgrewCount =
    totalCount !== undefined &&
    lastData?.hasMore !== undefined &&
    (lastEnd > totalCount || (lastEnd === totalCount && lastData.hasMore))
  const anchorPage = outgrewCount ? lastPage : 1
  const anchor = outgrewCount ? lastData : firstData
  let loadedEnd = (anchorPage - 1) * pageSize + (anchor?.items.length ?? 0)
  let hasMore = anchor?.hasMore === true
  let total = firstData?.totalCount ?? (outgrewCount ? undefined : totalCount)
  if (total === undefined && anchor?.hasMore === false) total = loadedEnd
  // Follow cached pages from the known boundary. The extra slot gives the
  // viewport a way to request the next page before an exact count arrives.
  if (total === undefined && hasMore) {
    for (let page = anchorPage + 1; ; page++) {
      const data = client.getQueryData<Page>([...queryKey, page])
      if (!data) break
      loadedEnd = (page - 1) * pageSize + data.items.length
      hasMore = data.hasMore === true
      if (!hasMore) {
        if (data.hasMore === false) total = loadedEnd
        break
      }
    }
  }
  const reserved = Math.max(1, Math.ceil(viewportHeight / rowHeight)) * columns
  const extent = firstData ? loadedEnd + Number(hasMore) : reserved
  const window = browseWindow({
    total: total ?? extent,
    columns,
    rowHeight,
    scrollTop,
    viewportHeight,
    headerHeight,
    pageSize,
    extraRowHeights,
  })
  const pageNumbers =
    viewportEnabled && (total !== undefined || hasMore)
      ? window.pages.filter((page) => page !== 1)
      : []
  const visiblePage = Math.floor(window.firstVisibleIndex / pageSize) + 1
  const lastVisiblePage = Math.max(
    visiblePage,
    Math.ceil(window.visibleEnd / pageSize),
  )
  const isVisible = (page: number) =>
    page >= visiblePage && page <= lastVisiblePage
  const needsFirst =
    !prioritizeVisible || totalCount === undefined || isVisible(1)
  const first = useQuery(options(1, enabled && needsFirst))
  // Cached overscan stays renderable. Fetch missing overscan only after the
  // viewport has data, and refresh a cached page when it becomes visible.
  const visibleReady = window.pages.every(
    (page) =>
      !isVisible(page) ||
      client.getQueryData([...queryKey, page]) !== undefined,
  )
  const queries = useQueries({
    queries: pageNumbers.map((page) =>
      options(
        page,
        enabled &&
          (!prioritizeVisible ||
            isVisible(page) ||
            (visibleReady &&
              client.getQueryData([...queryKey, page]) === undefined)),
      ),
    ),
  })
  const pages = new Map([[1, first]])
  pageNumbers.forEach((page, index) => {
    const query = queries[index]
    if (query) pages.set(page, query)
  })
  const conflictingPage = outgrewCount
    ? lastPage
    : total === undefined
      ? undefined
      : pageNumbers.find((page) => {
          const result = pages.get(page)?.data
          if (result?.hasMore === undefined) return false
          const expectedItems = Math.min(
            pageSize,
            total - (page - 1) * pageSize,
          )
          return (
            result.items.length !== expectedItems ||
            result.hasMore !== page * pageSize < total
          )
        })
  const slots: Array<{
    index: number
    item: Page['items'][number] | undefined
  }> = Array.from({ length: window.end - window.start }, (_, offset) => {
    const index = window.start + offset
    const page = pages.get(Math.floor(index / pageSize) + 1)
    const items: Page['items'] | undefined = page?.data?.items
    return { index, item: items?.[index % pageSize] }
  })
  const visible = pages.get(visiblePage)
  const visiblePagesSettled = (
    window.pages.length ? window.pages : [visiblePage]
  ).every((page) => {
    if (!isVisible(page)) return true
    const state = client.getQueryState([...queryKey, page])
    return state?.data !== undefined || state?.status === 'error'
  })
  const visibleSlot = slots[window.firstVisibleIndex - window.start]
  useBrowsePerformance(performanceScreen, {
    active: performanceActive,
    identity: performanceScreen ? hashKey(queryKey) : '',
    enabled,
    page: visiblePage,
    scrollTop,
    pageTiming:
      visibleSlot?.item === undefined ? undefined : visible?.data?.pageTiming,
    outcome:
      visibleSlot?.item !== undefined
        ? 'rows'
        : (needsFirst && first.isError) || visible?.isError
          ? 'error'
          : first.data && first.data.items.length === 0 && total === 0
            ? 'empty'
            : undefined,
  })
  const failures = [...pages.entries()]
    .filter(
      ([page, query]) =>
        query.isError &&
        (!prioritizeVisible || isVisible(page) || (page === 1 && needsFirst)),
    )
    .map(([, query]) => query)
  return {
    ...window,
    slots,
    windowPageItems: window.pages.flatMap((page) => {
      const items: Page['items'] | undefined = pages.get(page)?.data?.items
      return items ? [items] : []
    }),
    total: total ?? loadedEnd,
    firstPage: first.data,
    visiblePagesSettled,
    hasTotal: total !== undefined,
    conflictingPage,
    isPending:
      prioritizeVisible && visible ? visible.isPending : first.isPending,
    isError: failures.length > 0,
    isFetching: [...pages.values()].some((query) => query.isFetching),
    retry: () => Promise.all(failures.map((query) => query.refetch())),
  }
}

/** Album and film results unless another item schema is given. */
export function useVirtualBrowse(
  options: VirtualBrowseOptions,
): ReturnType<typeof useBrowsePages<typeof DefaultItemSchema>>
export function useVirtualBrowse<Item extends z.ZodTypeAny>(
  options: VirtualBrowseOptions & { itemSchema: Item },
): ReturnType<typeof useBrowsePages<Item>>
export function useVirtualBrowse(
  options: VirtualBrowseOptions & { itemSchema?: z.ZodTypeAny },
) {
  return useBrowsePages(options.itemSchema ?? DefaultItemSchema, options)
}
