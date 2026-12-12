'use client'

import type { BrowseSelectionRequest } from '@repo/schemas/browse-selection'
import { useBrowseSelection } from './useBrowseSelection'

/** Positions belong to the filtered query, independent of its cached pages. */
export function useTableBrowseSelection(
  table: BrowseSelectionRequest['table'],
  params: URLSearchParams,
  window: {
    firstVisibleDataIndex: number
    visibleDataEnd: number
    total: number
    hasTotal: boolean
    slots: readonly { index: number; item?: { id: string } | null }[]
  },
  presentation = 'table',
  /** Browse and Ratings of one library carry their selection to each other. */
  carry?: { page: string; search: URLSearchParams; ready: boolean },
) {
  const query = Object.fromEntries(params)
  return useBrowseSelection({
    identity: JSON.stringify([table, presentation, query]),
    request: { table, query },
    carry,
    rows: window.slots.flatMap(({ index, item }) =>
      item ? [{ index, id: item.id }] : [],
    ),
    visible:
      window.visibleDataEnd > window.firstVisibleDataIndex
        ? [window.firstVisibleDataIndex, window.visibleDataEnd - 1]
        : null,
    total: window.hasTotal ? window.total : undefined,
  })
}
