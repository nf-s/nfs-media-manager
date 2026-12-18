'use client'

import { useMemo } from 'react'
import { useBrowseSelection } from './useBrowseSelection'
import type { BrowseInterval } from '@/utils/browse-selection'

type VisibleWindow = { firstVisibleDataIndex: number; visibleDataEnd: number }

function visibleTracks(
  rows: readonly { index: number }[],
  window?: VisibleWindow,
): BrowseInterval | null {
  const visible = window
    ? rows.filter(
        ({ index }) =>
          index >= window.firstVisibleDataIndex &&
          index < window.visibleDataEnd,
      )
    : rows
  const first = visible[0]
  const last = visible.at(-1)
  return first && last ? [first.index, last.index] : null
}

/** Locally ordered tables can repeat a recording or show names with no catalog match. */
export function useLocalTrackSelection(
  identity: string,
  tracks: readonly (string | null | undefined)[],
  window?: VisibleWindow,
) {
  // A window uses playlist positions, including repeats and unavailable rows.
  // As for paged playlists, useBrowseSelection resolves distinct IDs on demand.
  const positional = Boolean(window)
  const { ids, indices, key } = useMemo(() => {
    const ids = positional
      ? tracks.map((id) => id ?? null)
      : [...new Set(tracks.flatMap((id) => (id ? [id] : [])))]
    const indices = new Map<string, number>()
    if (!positional)
      ids.forEach((id, index) => {
        if (id) indices.set(id, index)
      })
    return { ids, indices, key: JSON.stringify([identity, ids]) }
  }, [identity, tracks, positional])
  const start = window?.firstVisibleDataIndex ?? 0
  const rows = ids
    .slice(start, window?.visibleDataEnd)
    .flatMap((id, offset) => (id ? [{ id, index: start + offset }] : []))
  const selection = useBrowseSelection({
    identity: key,
    request: { table: 'tracks', query: { libraryScope: 'all' } },
    visible: visibleTracks(rows),
    total: ids.length,
    rows,
    readPositions: async (ranges) =>
      ranges.flatMap(([first, last]) => ids.slice(first, last + 1)),
  })
  return { selection, indices }
}

type TrackWindow<T> = VisibleWindow & {
  identity: string
  pageSize: number
  readPage: (page: number) => Promise<{ items: readonly T[] }>
  slots: readonly { index: number; item?: T }[]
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
  return useBrowseSelection({
    identity: JSON.stringify([window.identity, version]),
    request: { table: 'tracks', query: { libraryScope: 'all' } },
    rows,
    visible: visibleTracks(rows, window),
    total: window.hasTotal ? window.total : undefined,
    readPositions: (ranges) => readTrackPositions(window, getId, ranges),
    offerMatching: false,
  })
}
