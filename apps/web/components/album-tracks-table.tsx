'use client'

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { BrowseField } from '@repo/schemas/browse'
import type { AlbumDetail } from '@repo/schemas/media'
import type { PlaylistEntry } from '@repo/schemas/tracks'
import type { AlbumUnlistedName } from '@repo/schemas/track-versions'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableSortButton,
  TableState,
} from '@repo/ui/components/ui/table'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount } from '@repo/ui/lib/format'
import { tableHeaderHeight, tableRowHeight } from '@/hooks/useVirtualTable'
import { observeDetailListSpace } from '@/utils/detail-list-space'
import { phoneMediaQuery } from '@/utils/media-grid'
import { sortTableRows } from '@/utils/secondary-table'
import {
  orderedTrackBrowseFields,
  trackColumnWidth,
} from '@/utils/track-browse'
import { browseColumnAlign } from '@/utils/similar-track-browse'
import {
  albumTrackView,
  createAlbumPlaybackSource,
} from '@/utils/playback-source'
import type { PlaybackSource } from '@/utils/playback'
import {
  albumUnlistedNamesKey,
  loadAlbumUnlistedNames,
} from '@/utils/track-versions'
import { useDetailView } from './detail-inspector-context'
import { useTableWidths, type TableColumn } from './secondary-table'
import { DetailLink } from './detail-link'
import { useTrackPlayback } from './detail-play'
import { LibraryTrackPlayButton } from './play-controls'
import { libraryItemMore } from './item-more'
import { BrowseSelectVisible } from './browse-selection'
import { rowSelectionWidth } from './merge-bar'
import { TrackSelectionBar, SelectableTrackRow } from './track-merge-bar'
import { useLocalTrackSelection } from '@/hooks/useTrackSelection'
import { useConfig } from './providers'
import { trackEntryValue, type TrackEntryColumn } from './track-entries-table'
import {
  TrackBrowseCell,
  useDetailListFiltering,
  type TrackBrowseFiltering,
} from './track-browse-items'
import type { LocalTracks } from './track-merge-bar'
import type { TrackTableCover } from './track-browse-views'
import { ScrobbleShare, shareColumn } from './listening-meters'

type TrackEntry = Extract<PlaylistEntry, { kind: 'track' }>

/** A column: a Tracks Browse field's cell, or a fact of the album's list. */
type Column = TableColumn & {
  key: TrackEntryColumn | 'share'
  /** The Tracks Browse field whose cell the column shows. */
  field?: BrowseField
  /** The sort button's name, where the label alone does not say it. */
  sortLabel?: string
}

/** A Tracks Browse column with its label and width (BROWSE-03d). */
function browseColumn(
  key: TrackEntryColumn,
  fieldKey: string,
  options: Partial<Column> = {},
): Column[] {
  const field = orderedTrackBrowseFields.find(({ key }) => key === fieldKey)
  return field
    ? [
        {
          key,
          label: field.label,
          width: trackColumnWidth(field),
          field,
          ...options,
        },
      ]
    : []
}

function subscribeTitleWidth(onChange: () => void) {
  window.addEventListener('resize', onChange)
  return () => window.removeEventListener('resize', onChange)
}

/** Apply the table's phone cap (--ds-col-max: 66vw) before removing the cover. */
function albumTitleWidth() {
  return window.matchMedia(phoneMediaQuery).matches
    ? Math.min(248, Math.round(window.innerWidth * 0.66))
    : 280
}

/**
 * The track number, then the Tracks Browse columns: Title, Artists on a
 * compilation, Duration and Scrobbles. Another column joins this list.
 */
function albumTrackColumns(compilation: boolean, titleWidth: number): Column[] {
  return [
    {
      key: 'position',
      label: '#',
      width: positionWidth,
      resizable: false,
      sortLabel: 'Track number',
    },
    ...browseColumn('title', 'title', { fill: true, width: titleWidth }),
    ...(compilation ? browseColumn('artists', 'artist') : []),
    ...browseColumn('duration', 'durationSec', { width: 84 }),
    ...browseColumn('scrobbles', 'scrobbles', { width: 96 }),
    shareColumn,
  ]
}

/** The track number keeps its width so that the title can pin beside it. */
const positionWidth = 56

/**
 * The selection pins at the start, then the track number, then the title,
 * as Tracks Browse pins its title.
 */
function columnSticky(column: Column) {
  if (column.key === 'position') return rowSelectionWidth
  return column.key === 'title' ? rowSelectionWidth + positionWidth : undefined
}

/** Numbers align as in Tracks Browse; the track number ends too. */
function columnAlign(column: Column) {
  if (column.key === 'share') return undefined
  return column.field ? browseColumnAlign(column.field) : 'end'
}

/** A long album shows at least this many tracks before Show all. */
export const ALBUM_TRACK_LIMIT = 20

export function albumTrackPreviewLimit(height: number) {
  const rows = Math.floor((height - tableHeaderHeight) / tableRowHeight)
  return Math.max(ALBUM_TRACK_LIMIT, rows)
}

/**
 * An album's track list counts as a compilation when its tracks credit
 * different artists, or an artist the album does not credit.
 */
export function albumIsCompilation(album: AlbumDetail) {
  const credited = new Set(
    album.credits
      .filter((credit) => credit.role === 'artist')
      .map((credit) => credit.name),
  )
  const lists = new Set(
    album.tracks.map(({ track }) => track.artists.join('\u0000')),
  )
  return (
    lists.size > 1 ||
    (credited.size > 0 &&
      album.tracks.some(({ track }) =>
        track.artists.some((name) => !credited.has(name)),
      ))
  )
}

function AlbumTrackRow({
  entry,
  cover,
  most,
  columns,
  source,
  tracks,
  filtering,
}: {
  entry: TrackEntry
  cover?: TrackTableCover
  most: number
  columns: readonly Column[]
  source: () => PlaybackSource
  tracks: LocalTracks
  filtering: TrackBrowseFiltering
}) {
  const { track } = entry
  const playback = useTrackPlayback(track)
  return (
    <SelectableTrackRow
      tracks={tracks}
      id={track.id}
      title={track.title}
      playing={playback.playing}
    >
      {columns.map((column) => (
        <TableCell
          key={column.key}
          align={columnAlign(column)}
          sticky={columnSticky(column)}
          stickyEdge={column.key === 'title'}
          className={column.key === 'position' ? 'ds-muted' : undefined}
        >
          {column.field ? (
            <TrackBrowseCell
              track={track}
              cover={cover}
              field={column.field}
              play={
                <LibraryTrackPlayButton
                  track={track}
                  source={source}
                  more={libraryItemMore('tracks', track)}
                />
              }
              {...filtering}
            />
          ) : column.key === 'share' ? (
            <ScrobbleShare count={track.scrobbles} most={most} />
          ) : column.key === 'position' ? (
            entry.position
          ) : (
            <EmptyValue />
          )}
        </TableCell>
      ))}
    </SelectableTrackRow>
  )
}

/**
 * A name scrobbled under the album whose track is not on its track list.
 * Selecting it selects the track that owns it.
 */
function UnlistedNameRow({
  name,
  most,
  columns,
  tracks,
}: {
  name: AlbumUnlistedName
  most: number
  columns: readonly Column[]
  tracks: LocalTracks
}) {
  const title = `${name.trackName} by ${name.artistName}`
  return (
    <SelectableTrackRow tracks={tracks} id={name.trackId} title={title}>
      {columns.map((column) => (
        <TableCell
          key={column.key}
          align={columnAlign(column)}
          sticky={columnSticky(column)}
          stickyEdge={column.key === 'title'}
        >
          {column.key === 'title' ? (
            <span className="ds-cell-id">
              <DetailLink
                className="ds-cell-title"
                kind="track"
                id={name.trackId}
                title={title}
              >
                {name.trackName}
              </DetailLink>
            </span>
          ) : column.key === 'artists' ? (
            name.artistName
          ) : column.key === 'scrobbles' ? (
            formatCount(name.scrobbles)
          ) : column.key === 'share' ? (
            <ScrobbleShare count={name.scrobbles} most={most} />
          ) : column.key === 'duration' ? (
            <EmptyValue />
          ) : null}
        </TableCell>
      ))}
    </SelectableTrackRow>
  )
}

/**
 * An album's tracks in its Overview: the track number, then the Tracks Browse
 * cells of the title with its play group, duration and scrobbles, plus
 * Artists on a compilation. Sorting stays in the detail URL so a playback
 * source returns to the same order. Once the whole list shows, the names
 * scrobbled under the album that are not on its track list follow under a
 * group row. Rows act on their catalog tracks.
 */
export default function AlbumTracksTable({ album }: { album: AlbumDetail }) {
  const { apiBaseUrl } = useConfig()
  const detail = useDetailView()
  const [expanded, setExpanded] = useState(false)
  const view = albumTrackView(detail.params.get('albumTrackView'), album.id)
  const filtering = useDetailListFiltering('/tracks')
  const hasCover = ({ track }: Pick<TrackEntry, 'track'>) =>
    Boolean(track.artworkUrl && track.artworkUrl !== album.artworkUrl)
  const anyCover = album.tracks.some(hasCover)
  const titleWidth = useSyncExternalStore(
    subscribeTitleWidth,
    albumTitleWidth,
    () => 280,
  )
  const columns = albumTrackColumns(
    albumIsCompilation(album),
    anyCover ? titleWidth : titleWidth - 32,
  )
  const widths = useTableWidths('album-overview-tracks', columns)
  const layout = widths.layout([
    rowSelectionWidth,
    ...columns.map((column) => column.key),
  ])
  const ordered = useMemo(
    () =>
      sortTableRows<TrackEntry, TrackEntryColumn>(
        album.tracks.map(({ position, track }) => ({
          kind: 'track',
          position,
          track,
          addedAt: track.dateAdded,
        })),
        { key: view.sortBy, direction: view.direction },
        trackEntryValue,
      ),
    [album.tracks, view.sortBy, view.direction],
  )
  const [previewLimit, setPreviewLimit] = useState(ALBUM_TRACK_LIMIT)
  const longAlbum = ordered.length > ALBUM_TRACK_LIMIT
  const measurePreview = useCallback(
    (table: HTMLTableElement | null) => {
      if (!table || !longAlbum) return
      return observeDetailListSpace(table, (height) => {
        setPreviewLimit(albumTrackPreviewLimit(height))
      })
    },
    [longAlbum],
  )
  const shown = expanded ? ordered : ordered.slice(0, previewLimit)
  const unlisted = useQuery({
    queryKey: albumUnlistedNamesKey(album.id),
    queryFn: ({ signal }) =>
      loadAlbumUnlistedNames(apiBaseUrl, album.id, signal),
  })
  const loose =
    shown.length === ordered.length ? (unlisted.data?.names ?? []) : []
  const most = ordered.reduce(
    (maximum, { track }) => Math.max(maximum, track.scrobbles),
    0,
  )
  const mostUnlisted = loose.reduce(
    (maximum, name) => Math.max(maximum, name.scrobbles),
    0,
  )
  const tracks = useLocalTrackSelection(
    JSON.stringify([album.id, view.sortBy, view.direction]),
    [
      ...shown.map(({ track }) => track.id),
      ...loose.map((name) => name.trackId),
    ],
  )
  const colSpan = columns.length + 1

  function viewParams(next: Partial<typeof view>) {
    const params = new URLSearchParams(detail.params)
    params.set('albumTrackView', JSON.stringify({ ...view, q: '', ...next }))
    return params
  }
  function sort(key: TrackEntryColumn) {
    detail.replace(
      viewParams({
        sortBy: key,
        direction:
          view.sortBy === key && view.direction === 'asc' ? 'desc' : 'asc',
      }),
    )
  }
  return (
    <>
      <Table ref={measurePreview} aria-label="Album tracks" {...layout.table}>
        {layout.colgroup}
        <TableHeader>
          <TableRow>
            <TableHead sticky={0}>
              <BrowseSelectVisible selection={tracks.selection} />
            </TableHead>
            {columns.map((column) => {
              const key = column.key
              const active = view.sortBy === key
              return (
                <TableHead
                  key={column.key}
                  align={columnAlign(column)}
                  sticky={columnSticky(column)}
                  stickyEdge={column.key === 'title'}
                  aria-sort={
                    active
                      ? view.direction === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : undefined
                  }
                  resizer={widths.resizer(column.key)}
                >
                  {key === 'share' ? (
                    column.label
                  ) : (
                    <TableSortButton
                      direction={active ? view.direction : undefined}
                      aria-label={column.sortLabel}
                      onClick={() => sort(key)}
                    >
                      {column.label}
                    </TableSortButton>
                  )}
                </TableHead>
              )
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {ordered.length === 0 && (
            <TableState colSpan={colSpan}>No imported tracks.</TableState>
          )}
          {shown.map((entry) => (
            <AlbumTrackRow
              key={`${entry.position}:${entry.track.id}`}
              entry={entry}
              cover={hasCover(entry) ? undefined : anyCover ? 'slot' : 'none'}
              most={most}
              columns={columns}
              tracks={tracks}
              filtering={filtering}
              source={() =>
                createAlbumPlaybackSource(
                  album,
                  detail.href(viewParams({})),
                  ordered.slice(ordered.indexOf(entry)),
                )
              }
            />
          ))}
          {loose.length > 0 && (
            <TableRow group>
              <TableCell colSpan={colSpan}>
                Scrobbled under this album, not on its track list
              </TableCell>
            </TableRow>
          )}
          {loose.map((name) => (
            <UnlistedNameRow
              key={JSON.stringify([name.artistKey, name.trackKey])}
              name={name}
              most={mostUnlisted}
              columns={columns}
              tracks={tracks}
            />
          ))}
        </TableBody>
      </Table>
      <TrackSelectionBar selection={tracks.selection} />
      {ordered.length > previewLimit && (
        <div>
          <Button
            variant="link"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded
              ? 'Show fewer'
              : `Show all ${formatCount(ordered.length)}`}
          </Button>
        </div>
      )}
    </>
  )
}
