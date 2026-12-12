import { timedRequestSignal } from './detail-request'
import { clientQueryDefaults } from './query-cache'

export const browsePageSize = 100

/** The same filtered set, ordered by its displayed listening measure. A top-N
 * list belongs to its original sort. Reordering it could select a different set. */
export function mostPlayedBrowseParams(
  params: URLSearchParams,
  field = 'scrobbles',
  total?: number,
) {
  const top = new URLSearchParams(params)
  if (params.has('limitResults')) {
    if (params.get('sortBy') !== field) return undefined
    if (params.get('direction') === 'asc') {
      if (!total) return undefined
      top.set('page', String(total))
      top.set('size', '1')
      return top
    }
  }
  top.set('sortBy', field)
  top.set('direction', 'desc')
  top.set('page', '1')
  top.set('size', '1')
  return top
}

/**
 * BROWSE-08: a Browse rows or count request ends. It answers, fails, or is
 * aborted after this long, so the load error with Retry, or Retry count,
 * shows where skeletons would otherwise stay for ever.
 */
export const BROWSE_REQUEST_TIMEOUT_MS = 20_000

/** The query's signal joined with the Browse time limit, for a rows or count request. */
export function browseRequestSignal(signal?: AbortSignal): AbortSignal {
  return timedRequestSignal(
    signal,
    BROWSE_REQUEST_TIMEOUT_MS,
    'The request timed out.',
  )
}

export function browseWindow({
  total,
  columns,
  rowHeight,
  scrollTop,
  viewportHeight,
  headerHeight = 0,
  pageSize = browsePageSize,
  extraRowHeights,
}: {
  total: number
  columns: number
  rowHeight: number
  scrollTop: number
  viewportHeight: number
  headerHeight?: number
  pageSize?: number
  extraRowHeights?: ReadonlyMap<number, number>
}) {
  const rows = Math.ceil(total / columns)
  const extra = [...(extraRowHeights ?? [])].filter(
    ([index, height]) => index >= 0 && index < rows && height > 0,
  )
  const rowTop = (index: number) =>
    index * rowHeight +
    extra.reduce((sum, [row, height]) => (row < index ? sum + height : sum), 0)
  function rowAt(offset: number) {
    let start = 0
    let end = Math.max(0, rows - 1)
    while (start < end) {
      const middle = Math.ceil((start + end) / 2)
      if (rowTop(middle) <= offset) start = middle
      else end = middle - 1
    }
    return start
  }
  const top = Math.max(0, scrollTop - headerHeight)
  const firstVisible = extra.length
    ? rowAt(top)
    : Math.min(Math.max(0, rows - 1), Math.floor(top / rowHeight))
  const bottom = top + viewportHeight
  const bottomRow = extra.length ? rowAt(bottom) : Math.ceil(bottom / rowHeight)
  const visibleEndRow =
    extra.length && rowTop(bottomRow) < bottom ? bottomRow + 1 : bottomRow
  // The sticky table head covers content while scrolling. Keep the page window
  // above conservative, but report the actual data rows for visible selection.
  const dataTop = Math.max(0, scrollTop)
  const dataBottom = dataTop + Math.max(0, viewportHeight - headerHeight)
  const dataTopRow = extra.length
    ? rowAt(dataTop)
    : Math.floor(dataTop / rowHeight)
  const firstDataRow =
    dataTop >= rowTop(dataTopRow) + rowHeight ? dataTopRow + 1 : dataTopRow
  const dataBottomRow = extra.length
    ? rowAt(dataBottom)
    : Math.ceil(dataBottom / rowHeight)
  const dataEndRow =
    extra.length && rowTop(dataBottomRow) < dataBottom
      ? dataBottomRow + 1
      : dataBottomRow
  const startRow = Math.max(0, firstVisible - 4)
  const endRow = Math.min(
    rows,
    (extra.length
      ? rowAt(top + viewportHeight)
      : firstVisible + Math.ceil(viewportHeight / rowHeight)) + 5,
  )
  const start = startRow * columns
  const end = Math.min(total, endRow * columns)
  const pages: number[] = []
  for (
    let page = Math.floor(start / pageSize) + 1;
    page <= Math.ceil(end / pageSize);
    page++
  ) {
    pages.push(page)
  }
  return {
    start,
    end,
    firstVisibleIndex: firstVisible * columns,
    firstVisibleDataIndex: Math.min(total, firstDataRow * columns),
    visibleDataEnd: Math.min(
      total,
      Math.max(firstDataRow, dataEndRow) * columns,
    ),
    visibleEnd: Math.min(
      total,
      Math.max(firstVisible + 1, visibleEndRow) * columns,
    ),
    pages,
    padTop: rowTop(startRow),
    padBottom: rowTop(rows) - rowTop(endRow),
    height: rowTop(rows),
  }
}

// Each page has its own cancellable query. Retain visited pages so scrolling
// back or returning to a filter can show cached rows immediately.
export function browsePageOptions<T>(
  collection: string,
  identity: string,
  page: number,
  load: (page: number, signal: AbortSignal) => Promise<T>,
) {
  return virtualPageOptions([collection, 'browse', identity], page, load)
}

export function virtualPageOptions<T>(
  queryKey: readonly unknown[],
  page: number,
  load: (page: number, signal: AbortSignal) => Promise<T>,
) {
  return {
    queryKey: [...queryKey, page],
    queryFn: ({ signal }: { signal: AbortSignal }) => load(page, signal),
    ...clientQueryDefaults,
    retry: false,
  }
}
