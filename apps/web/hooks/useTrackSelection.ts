'use client'

import { useBrowseSelection } from './useBrowseSelection'
import type { BrowseInterval } from '@/utils/browse-selection'

/** Locally ordered tables can repeat a recording or show names with no catalog match. */
export function useLocalTrackSelection(
  identity: string,
  tracks: readonly (string | null | undefined)[],
) {
  const ids = [...new Set(tracks.flatMap((id) => (id ? [id] : [])))]
  const indices = new Map(ids.map((id, index) => [id, index]))
  const selection = useBrowseSelection({
    identity: JSON.stringify([identity, ids]),
    request: { table: 'tracks', query: { libraryScope: 'all' } },
    visible: ids.length ? [0, ids.length - 1] : null,
    total: ids.length,
    rows: ids.map((id, index) => ({ id, index })),
    readPositions: async (ranges) =>
      ranges.flatMap(([first, last]) => ids.slice(first, last + 1)),
  })
  return { selection, indices }
}

type TrackWindow<T> = {
  identity: string
  pageSize: number
  readPage: (page: number) => Promise<{ items: readonly T[] }>
  slots: readonly { index: number; item?: T }[]
  firstVisibleDataIndex: number
  visibleDataEnd: number
  total: number
  hasTotal: boolean
}

/** Read only the pages touched by the ranges, in the playlist's displayed order. */
export async function readTrackPositions<T>(
  window: Pick<TrackWindow<T>, 'readPage' | 'pageSize'>,
  getId: (item: T) => string | null,
  ranges: readonly BrowseInterval[],
) {
  const ids: (string | null)[] = []
  let currentPage = 0
  let items: readonly T[] = []
  for (const [first, last] of ranges) {
    for (let index = first; index <= last; index++) {
      const page = Math.floor(index / window.pageSize) + 1
      if (page !== currentPage) {
        items = (await window.readPage(page)).items
        currentPage = page
      }
      const item = items[index % window.pageSize]
      if (!item)
        throw new Error(
          'The playlist changed. Clear the selection and try again.',
        )
      ids.push(getId(item))
    }
  }
  return ids
}

export function usePlaylistTrackSelection<T>(
  window: TrackWindow<T>,
  getId: (item: T) => string | null,
  version: string,
) {
  const rows = window.slots.flatMap(({ index, item }) => {
    const id = item && getId(item)
    return id ? [{ index, id }] : []
  })
  const visible = rows.filter(
    ({ index }) =>
      index >= window.firstVisibleDataIndex && index < window.visibleDataEnd,
  )
  const first = visible[0]
  const last = visible.at(-1)
  return useBrowseSelection({
    identity: JSON.stringify([window.identity, version]),
    request: { table: 'tracks', query: { libraryScope: 'all' } },
    rows,
    visible: first && last ? [first.index, last.index] : null,
    total: window.hasTotal ? window.total : undefined,
    readPositions: (ranges) => readTrackPositions(window, getId, ranges),
    offerMatching: false,
  })
}
