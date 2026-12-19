'use client'

import {
  useQuery,
  useQueryClient,
  hashKey,
  type QueryClient,
} from '@tanstack/react-query'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type UIEvent,
} from 'react'
import {
  mediaGridGeometry,
  preserveGridScroll,
  type BrowseView,
  type GridDensity,
} from '@/utils/media-grid'
import { touchMediaQuery } from '@repo/ui/lib/focus'
import { subscriptionGridGeometry } from '@/utils/subscriptions'
import {
  browsePageSize,
  browseRequestSignal,
  browseWindow,
  virtualPageOptions,
} from '@/utils/virtual-browse'
import { clientQueryDefaults } from '@/utils/query-cache'
import { fitDetailList } from '@/utils/detail-list-space'
import { useNestedGridDensity, usePhoneWidth } from './useGridDensity'
import {
  browseNetwork,
  useVirtualPages,
  type VirtualPageData,
  type VirtualPageOptions,
} from './useVirtualBrowse'

/** The one table's row and header heights (--ds-row, --ds-head). */
export const tableRowHeight = 32
export const tableHeaderHeight = 28

function subscribeTouchTable(notify: () => void) {
  if (typeof window.matchMedia !== 'function') return () => {}
  const media = window.matchMedia(touchMediaQuery)
  media.addEventListener('change', notify)
  return () => media.removeEventListener('change', notify)
}

/** Match the table's --ds-h-touch rows to the virtual window, including in landscape. */
export function useEvidenceTableRows(hasEvidence: boolean) {
  const touch = useSyncExternalStore(
    subscribeTouchTable,
    () =>
      hasEvidence &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia(touchMediaQuery).matches,
    () => false,
  )
  return {
    dataTouch: touch ? '' : undefined,
    rowHeight: touch ? 40 : tableRowHeight,
  }
}

/** A list row with 40px artwork (--ds-row-media). */
export const listRowHeight = 48
/** Browse's list rows are compact on phones and at this width and below. */
export const compactListWidth = 700

/**
 * Which grid cards have a tags line: at every size, only above the compact
 * size, as Browse cards (BROWSE-10), or never.
 */
export type CardTagsLine = 'always' | 'above-compact' | 'never'

/**
 * The height above the first row: the table's header, or a List's column
 * labels where it shows them and its rows are not compact, as Tracks Browse
 * counts them.
 */
export function viewHeaderHeight({
  view,
  tableHeader,
  listHead = false,
  compactList,
}: {
  view: BrowseView
  tableHeader: number
  listHead?: boolean
  compactList: boolean
}) {
  if (view === 'table') return tableHeader
  return view === 'list' && listHead && !compactList ? tableHeaderHeight : 0
}

type TableGeometry = {
  rowHeight?: number
  headerHeight?: number
  extraRowHeights?: ReadonlyMap<number, number>
  presentation?: {
    view: BrowseView
    mediaType: 'album' | 'film' | 'subscription'
    /** Grid card size; the stored nested-grid density when absent. */
    density?: GridDensity
    /**
     * The cards' tags line; `always` by default, as nested cards keep their
     * actions on that line at every size.
     */
    tagsLine?: CardTagsLine
    /**
     * The List shows Browse's column labels above its rows, except where its
     * rows are compact (`compactList`), as in Tracks Browse.
     */
    listHead?: boolean
  }
}

type VirtualTableOptions<Page extends VirtualPageData> = Omit<
  VirtualPageOptions<Page>,
  'pageSize'
> &
  TableGeometry & {
    pageSize?: number
    viewportKey?: readonly unknown[]
    fitDetail?: boolean
  }

export function useTableViewport(
  identity: string,
  tableRows: number,
  tableHeader: number,
  presentation: TableGeometry['presentation'],
  fitDetail = false,
) {
  const [element, scroller] = useState<HTMLDivElement | null>(null)
  const [viewport, setViewport] = useState({ height: 420, width: 480 })
  const [position, setPosition] = useState({ identity, top: 0 })
  const view = presentation?.view ?? 'table'
  const [storedDensity] = useNestedGridDensity(
    presentation?.mediaType ?? 'album',
  )
  const density = presentation?.density ?? storedDensity
  const tagsLine = presentation?.tagsLine ?? 'always'
  const phone = usePhoneWidth()
  const compactList = phone || viewport.width <= compactListWidth
  const grid =
    presentation?.view === 'grid'
      ? presentation.mediaType === 'subscription'
        ? subscriptionGridGeometry(viewport.width, density)
        : mediaGridGeometry({
            width: viewport.width,
            mediaType: presentation.mediaType,
            density,
            tagsBelowArtwork:
              tagsLine === 'always' ||
              (tagsLine === 'above-compact' && density !== 'compact'),
          })
      : undefined
  const columns = grid?.columns ?? 1
  const gap = grid?.gap ?? 0
  const rowHeight =
    grid?.rowHeight ?? (view === 'list' ? listRowHeight : tableRows)
  const headerHeight = viewHeaderHeight({
    view,
    tableHeader,
    listHead: presentation?.listHead,
    compactList,
  })
  const previousLayout = useRef({ columns, rowHeight, headerHeight })
  const prior = previousLayout.current
  const resized =
    prior.columns !== columns ||
    prior.rowHeight !== rowHeight ||
    prior.headerHeight !== headerHeight
  const scrollTop =
    position.identity !== identity || position.top === 0
      ? 0
      : resized
        ? preserveGridScroll(position.top - prior.headerHeight, prior, {
            columns,
            rowHeight,
          }) + headerHeight
        : position.top
  useLayoutEffect(() => {
    if (!element) return
    function measure() {
      const height = element?.clientHeight
      const width = element?.clientWidth
      if (height && width) {
        setViewport((previous) =>
          previous.height === height && previous.width === width
            ? previous
            : { height, width },
        )
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  useLayoutEffect(() => {
    if (fitDetail && element) return fitDetailList(element)
  }, [element, fitDetail])
  useLayoutEffect(() => {
    previousLayout.current = { columns, rowHeight, headerHeight }
    if (element?.isConnected && element.scrollTop !== scrollTop) {
      element.scrollTo({ top: scrollTop })
      setPosition({ identity, top: element.scrollTop })
    } else if (position.identity !== identity || resized) {
      setPosition({ identity, top: scrollTop })
    }
  }, [
    columns,
    element,
    headerHeight,
    identity,
    position.identity,
    resized,
    rowHeight,
    scrollTop,
  ])

  return {
    scroller,
    density,
    viewportHeight: viewport.height,
    /** Whether a Browse List here has compact rows (BROWSE-13). */
    compactList,
    scrollTop,
    columns,
    gap,
    rowHeight,
    headerHeight,
    onScroll: (event: UIEvent<HTMLDivElement>) => {
      const top = event.currentTarget.scrollTop
      setPosition((previous) =>
        previous.identity === identity && previous.top === top
          ? previous
          : { identity, top },
      )
    },
  }
}

export function loadedTableSlots<Page extends VirtualPageData>(
  client: QueryClient,
  queryKey: readonly unknown[],
  pageSize: number,
  total: number,
) {
  const identity = hashKey(queryKey)
  const loaded: { index: number; item: Page['items'][number] }[] = []
  for (const [key, data] of client.getQueriesData<Page>({ queryKey })) {
    const page = key.at(-1)
    if (
      typeof page !== 'number' ||
      hashKey(key.slice(0, -1)) !== identity ||
      !data
    )
      continue
    data.items.forEach((item, offset) => {
      const index = (page - 1) * pageSize + offset
      if (index < total) loaded.push({ index, item })
    })
  }
  return loaded.sort((a, b) => a.index - b.index)
}

/** Server-paged table backed by the same independent page queries as Browse. */
export function useVirtualTable<Page extends VirtualPageData>({
  rowHeight = tableRowHeight,
  headerHeight = tableHeaderHeight,
  pageSize = browsePageSize,
  extraRowHeights,
  presentation,
  viewportKey,
  fitDetail,
  ...request
}: VirtualTableOptions<Page>) {
  const client = useQueryClient()
  const identity = hashKey(request.queryKey)
  const viewport = useTableViewport(
    viewportKey ? hashKey(viewportKey) : identity,
    rowHeight,
    headerHeight,
    presentation,
    fitDetail,
  )
  const window = useVirtualPages({
    ...request,
    ...viewport,
    pageSize,
    extraRowHeights:
      !presentation || presentation.view === 'table'
        ? extraRowHeights
        : undefined,
  })
  return {
    ...viewport,
    ...window,
    /** Use the table's validated loader and cache for selections spanning unloaded pages. */
    async readPage(page: number) {
      return client.fetchQuery(
        virtualPageOptions(request.queryKey, page, (number, signal) =>
          request.loadPage(number, pageSize, signal),
        ),
      )
    },
    pageSize,
    identity,
    get loadedSlots() {
      return loadedTableSlots<Page>(
        client,
        request.queryKey,
        pageSize,
        window.total,
      )
    },
  }
}

/**
 * A counted table's count and page loaders under the Browse time limit. A
 * first page that is the whole result carries its total.
 */
export function countedTableLoaders<
  Page extends VirtualPageData & { hasMore: boolean },
>(
  loadCount: (signal: AbortSignal) => Promise<{ totalCount: number }>,
  loadPage: (page: number, size: number, signal: AbortSignal) => Promise<Page>,
) {
  return {
    count: (signal: AbortSignal) => loadCount(browseRequestSignal(signal)),
    page: async (page: number, size: number, signal: AbortSignal) => {
      const result = await loadPage(page, size, browseRequestSignal(signal))
      return {
        ...result,
        totalCount:
          page === 1 && !result.hasMore
            ? result.items.length
            : result.totalCount,
      }
    },
  }
}

/**
 * Keep page rows available while the independently cached matching count
 * loads. The rows and count requests carry the Browse time limit and network
 * rules (BROWSE-08).
 */
export function useCountedVirtualTable<
  Page extends VirtualPageData & { hasMore: boolean },
>({
  countKey,
  loadCount,
  loadPage,
  deferCount,
  ...options
}: Omit<VirtualTableOptions<Page>, 'totalCount'> & {
  countKey: readonly unknown[]
  loadCount: (signal: AbortSignal) => Promise<{ totalCount: number }>
  /** Start the exact count after page one, when more results exist. */
  deferCount?: boolean
}) {
  const loaders = countedTableLoaders(loadCount, loadPage)
  const client = useQueryClient()
  const firstPage = deferCount
    ? client.getQueryData<Page>([...options.queryKey, 1])
    : undefined
  const inlineCount = firstPage?.totalCount
  const count = useQuery({
    queryKey: countKey,
    queryFn: ({ signal }) => loaders.count(signal),
    enabled:
      options.enabled !== false &&
      (!deferCount ||
        (firstPage?.hasMore === true && firstPage.totalCount === undefined)),
    ...clientQueryDefaults,
    retry: false,
    ...browseNetwork,
  })
  const window = useVirtualTable({
    // A polled table's pages keep TanStack Query's default mode, so its
    // polls pause while the browser reports itself offline.
    network: options.refetchInterval === undefined ? browseNetwork : undefined,
    ...options,
    totalCount: inlineCount === undefined ? count.data?.totalCount : undefined,
    loadPage: loaders.page,
  })
  const conflict =
    window.conflictingPage === undefined
      ? undefined
      : hashKey([...countKey, inlineCount ?? count.data?.totalCount])
  const lastConflict = useRef<string>(undefined)
  const refetchCount = count.refetch
  const retryCount = useCallback(
    () =>
      inlineCount !== undefined
        ? client.refetchQueries(
            { queryKey: [...options.queryKey, 1], exact: true },
            { cancelRefetch: false },
          )
        : refetchCount({ cancelRefetch: false }),
    [client, options.queryKey, inlineCount, refetchCount],
  )
  useEffect(() => {
    if (
      options.enabled === false ||
      !conflict ||
      count.isFetching ||
      lastConflict.current === conflict
    )
      return
    lastConflict.current = conflict
    void retryCount()
  }, [options.enabled, conflict, count.isFetching, retryCount])
  return {
    window,
    isCounting: !window.hasTotal || conflict !== undefined,
    countError:
      !count.isFetching &&
      ((!window.hasTotal && count.isError) ||
        (conflict !== undefined && lastConflict.current === conflict)),
    retryCount,
  }
}

/** Render just the visible rows of a complete, already filtered local dataset. */
export function useVirtualRows<Item>({
  rows,
  identity,
  rowHeight = tableRowHeight,
  headerHeight = tableHeaderHeight,
  extraRowHeights,
  presentation,
}: TableGeometry & { rows: readonly Item[]; identity: string }) {
  const viewport = useTableViewport(
    identity,
    rowHeight,
    headerHeight,
    presentation,
  )
  const total = rows.length
  const window = browseWindow({
    ...viewport,
    total,
    extraRowHeights:
      !presentation || presentation.view === 'table'
        ? extraRowHeights
        : undefined,
  })
  return {
    ...viewport,
    ...window,
    total,
    slots: rows
      .slice(window.start, window.end)
      .map((item, offset) => ({ index: window.start + offset, item })),
  }
}
