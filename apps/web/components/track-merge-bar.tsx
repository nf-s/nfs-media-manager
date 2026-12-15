'use client'

import { TableRow, TableCell } from '@repo/ui/components/ui/table'
import type { useLocalTrackSelection } from '@/hooks/useTrackSelection'
import { BrowseSelectRow, browseSelectableRow } from './browse-selection'
import {
  useBrowseSelection,
  type BrowseSelection,
} from '@/hooks/useBrowseSelection'
import { BrowseAddToPlaylist } from './browse-add-to-playlist'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { DetailListFrame } from './detail-list-frame'
import { fitDetailList } from '@/utils/detail-list-space'
import { MergeBar, type RowSelection } from './merge-bar'
import { interactiveTrackMergeAdapter } from './track-merge-review'

/**
 * The bar under a table of tracks: the selection with Merge, then the result
 * of the last merge with Undo. A merge is made at once unless something
 * speaks against it; then the review opens first.
 */
export function TrackMergeBar({
  selection,
  total,
  actions,
  records,
}: {
  selection: RowSelection | BrowseSelection
  /** How many tracks the table lists. */
  total?: number
  /** Other actions on the selection, before Merge. */
  actions?: ReactNode
  /** How many selected rows are tracks in the app, when some are not. */
  records?: number
}) {
  return (
    <MergeBar
      selection={selection}
      browse={'resolve' in selection ? { identityLabel: 'Title' } : undefined}
      total={total}
      adapter={interactiveTrackMergeAdapter}
      actions={actions}
      records={records}
    />
  )
}

/** One action bar for Tracks Browse and every table of catalog tracks. */
export function TrackSelectionBar({
  selection,
  records,
  suggestedName,
  allowOutside,
  children,
}: {
  selection: BrowseSelection
  suggestedName?: string
  allowOutside?: boolean
  /**
   * How many selected rows are tracks in the app, when some are not: Add
   * to playlist needs one and Merge two.
   */
  records?: number
  children?: ReactNode
}) {
  return (
    <TrackMergeBar
      selection={selection}
      records={records}
      actions={
        <>
          {children}
          <BrowseAddToPlaylist
            selection={selection}
            library="tracks"
            records={records}
            suggestedName={suggestedName}
            allowOutside={allowOutside}
          />
        </>
      }
    />
  )
}

export type LocalTracks = ReturnType<typeof useLocalTrackSelection>

/** The trailing action slot in compact track lists. */
export function trackListSelection(
  tracks: LocalTracks,
  track: { id: string; title: string },
  highlighted = false,
) {
  const index = tracks.indices.get(track.id)
  if (index === undefined) return { selected: highlighted }
  return {
    selected: highlighted || tracks.selection.has(index, track.id),
    action: (
      <BrowseSelectRow
        selection={tracks.selection}
        id={track.id}
        index={index}
        title={track.title}
      />
    ),
  }
}

/** Keep source-only entries in their original position, with an empty checkbox cell. */
export function SelectableTrackRow({
  tracks,
  id,
  title,
  highlighted,
  playing,
  children,
}: {
  tracks: LocalTracks
  id?: string | null
  title: string
  highlighted?: boolean
  playing?: boolean
  children: ReactNode
}) {
  const { selection, indices } = tracks
  const index = id ? indices.get(id) : undefined
  return (
    <TableRow
      {...(id &&
        index !== undefined &&
        browseSelectableRow(selection, index, id))}
      selected={
        highlighted ||
        (index !== undefined && selection.has(index, id ?? undefined))
      }
      data-state={playing ? 'playing' : undefined}
    >
      <TableCell sticky={0}>
        {id && index !== undefined && (
          <BrowseSelectRow
            selection={selection}
            id={id}
            title={title}
            index={index}
          />
        )}
      </TableCell>
      {children}
    </TableRow>
  )
}

/** Job and match tables manage eligibility and checkboxes themselves. */
export function CheckedTrackActions({
  ids,
  onSelect,
  children,
}: {
  ids: readonly string[]
  onSelect: (ids: string[]) => void
  children?: ReactNode
}) {
  const base = useBrowseSelection({
    identity: 'checked-tracks',
    request: { table: 'tracks', query: { libraryScope: 'all' } },
    visible: null,
  })
  const distinct = [...new Set(ids)]
  const selection: BrowseSelection = {
    ...base,
    count: distinct.length,
    resolve: async () => distinct,
    clear: () => onSelect([]),
    replace: (next) => onSelect([...next]),
    complete(receipt) {
      base.complete(receipt)
      onSelect([])
    },
  }
  return <TrackSelectionBar selection={selection}>{children}</TrackSelectionBar>
}

/** As in embedded Tracks Browse, the table and actions share the available height. */
export function PlaylistTrackFrame({
  selection,
  children,
}: {
  selection?: BrowseSelection
  children: ReactNode
}) {
  const frame = useRef<HTMLDivElement>(null)
  const framed = Boolean(selection)
  useLayoutEffect(() => {
    if (framed && frame.current) return fitDetailList(frame.current)
  }, [framed])
  return (
    <DetailListFrame framed={framed} frame={frame}>
      {children}
      {selection && <TrackSelectionBar selection={selection} />}
    </DetailListFrame>
  )
}
