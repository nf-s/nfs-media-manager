'use client'

import { PlaylistTrackFrame } from './track-merge-bar'
import type { BrowseSelection } from '@/hooks/useBrowseSelection'
import {
  BrowseSelectRow,
  BrowseSelectVisible,
  browseSelectableRow,
} from './browse-selection'
import { rowSelectionWidth } from './merge-bar'
import { Fragment, type ReactNode } from 'react'
import { Section } from '@repo/ui/components/ds/facts'
import type { BrowseField, BrowseFilter } from '@repo/schemas/browse'
import type { EntryGap } from '@repo/schemas/coverage'
import {
  PlaylistEntrySortSchema,
  trackSourceLabels,
  trackSpotifyMatchLabels,
  type PlaylistAlbum,
  type PlaylistEntry,
  type PlaylistEntrySort,
  type TrackListItem,
} from '@repo/schemas/tracks'
import { Input } from '@repo/ui/components/ui/input'
import { Notice } from '@repo/ui/components/ds/feedback'
import { EmptyValue, Pill, Pills } from '@repo/ui/components/ds/pill'
import {
  TableBody,
  TableGroupActions,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import {
  EMPTY_VALUE,
  formatCount,
  formatDate,
  formatPartialDate,
  formatDateTime,
} from '@repo/ui/lib/format'
import {
  orderedTrackBrowseFields,
  trackColumnWidth,
} from '@/utils/track-browse'
import {
  browseColumnAlign,
  type SimilarBrowseRow,
} from '@/utils/similar-track-browse'
import type { PublicSnapshot } from '@/utils/public-playlist-entries'
import { PublicPlaylistRow } from './public-playlist-detail'
import { playlistAlbumSorts } from '@/utils/playlist-links'
import type { BrowseView } from '@/utils/media-grid'
import { useNestedGridDensity } from '@/hooks/useGridDensity'
import type { PlaybackSource } from '@/utils/playback'
import BrowseToolbar, {
  BrowseColumnFilterSection,
  BrowseColumnsSection,
} from './browse-toolbar'
import { useTrackPlayback } from './detail-play'
import {
  AlbumReferencePlayButton,
  LibraryTrackPlayButton,
} from './play-controls'
import { libraryItemMore, type ItemMorePlaylist } from './item-more'
import { MediaCard, MediaListRow, MediaTableTitle } from './media-browse-views'
import {
  TrackBrowseCard,
  TrackBrowseCell,
  TrackBrowseRow,
  useDetailListFiltering,
  type TrackBrowseFiltering,
} from './track-browse-items'
import { TrackListHead } from './track-browse-views'
import { ScrobbleShare, shareColumn } from './listening-meters'
import {
  SecondaryCell,
  SecondaryColumnFilter,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryVirtualRows,
  useTableColumns,
  type TableColumn,
} from './secondary-table'
import {
  NestedMediaCards,
  groupedWindows,
  type NestedMediaWindow,
} from './nested-media-view'

export type TrackEntryColumn = PlaylistEntrySort | 'externalId'
type EntryKind = PlaylistEntry['kind']
export type IndexedTrackEntry = {
  key: string
  entry: PlaylistEntry
  index: number
  publicRow?: SimilarBrowseRow
  /** The entry's metadata gaps, while the list shows only entries with gaps. */
  gaps?: readonly EntryGap[]
}

/** The gap column and row selection of a list filtered to entries with gaps. */
export type TrackEntryGaps = {
  /** The column heading: Missing or Stale. */
  label: string
  selected: ReadonlySet<string>
  onSelect: (row: IndexedTrackEntry, selected: boolean) => void
}

export function entryTitle(entry: PlaylistEntry) {
  return entry.kind === 'track' ? entry.track.title : entry.album.title
}

function GapPills({ gaps }: { gaps: readonly EntryGap[] }) {
  return (
    <Pills max={2}>
      {gaps.map((gap) => (
        <Pill key={gap.provider} tone="attention">
          {gap.displayName}
        </Pill>
      ))}
    </Pills>
  )
}

/** A column: an entry value, or the Tracks Browse field it shows. */
export type EntryColumn = TableColumn & {
  key: TrackEntryColumn | 'playlist' | 'genre' | 'share'
  /** The Tracks Browse field whose cell the column shows. */
  field?: BrowseField
  /** Whether the playlist's entries can be ordered by it. */
  sortable: boolean
}

/** A Tracks Browse column with its label and width (BROWSE-03d). */
function browseColumn(
  key: EntryColumn['key'],
  fieldKey: string,
  options: Partial<EntryColumn> = {},
): EntryColumn[] {
  const field = orderedTrackBrowseFields.find(({ key }) => key === fieldKey)
  return field
    ? [
        {
          key,
          label: field.label,
          width: trackColumnWidth(field),
          field,
          sortable: key !== 'playlist' && key !== 'genre',
          ...options,
        },
      ]
    : []
}

const entryColumns: EntryColumn[] = [
  { key: 'position', label: 'Position', width: 72, sortable: true },
  ...browseColumn('title', 'title', { required: true }),
  ...browseColumn('artists', 'artist'),
  ...browseColumn('album', 'album'),
  { key: 'kind', label: 'Type', width: 90, sortable: true },
  ...browseColumn('duration', 'durationSec'),
  { key: 'added', label: 'Added to playlist', width: 150, sortable: true },
  ...browseColumn('releaseDate', 'releaseDate', { defaultVisible: false }),
  ...browseColumn('lastListened', 'lastListenedAt', { defaultVisible: false }),
  ...browseColumn('scrobbles', 'scrobbles'),
  { ...shareColumn, sortable: false },
  ...browseColumn('source', 'source', { defaultVisible: false }),
  ...browseColumn('spotifyMatch', 'spotifyMatch', { defaultVisible: false }),
  {
    key: 'externalId',
    label: 'Spotify ID',
    width: 200,
    defaultVisible: false,
    sortable: false,
  },
  ...browseColumn('playlist', 'playlist'),
  // The trailing tag column takes the spare width, as in Tracks Browse.
  ...browseColumn('genre', 'genre', { fill: true }),
]

function isSortColumn(key: string): key is PlaylistEntrySort {
  return PlaylistEntrySortSchema.safeParse(key).success
}

const entryTables = {
  playlist: {
    table: 'Playlist tracks',
    search: 'Search playlist entries',
    key: 'playlist-entries',
    columns: entryColumns.filter(({ key }) => key !== 'externalId'),
  },
  album: {
    table: 'Album tracks',
    search: 'Search album tracks',
    key: 'album-tracks',
    columns: entryColumns.filter(({ key }) => key !== 'kind'),
  },
  'library-playlist': {
    table: 'Tracks',
    search: 'Search tracks',
    key: 'library-playlist-tracks',
    columns: entryColumns.filter(
      ({ key }) =>
        key !== 'kind' &&
        key !== 'source' &&
        key !== 'spotifyMatch' &&
        key !== 'externalId',
    ),
  },
  'playlist-albums': {
    table: 'Playlist albums',
    search: 'Search playlist albums',
    key: 'playlist-albums',
    columns: entryColumns.filter(
      ({ key }) => isSortColumn(key) && playlistAlbumSorts.includes(key),
    ),
  },
}
/** Room for two gap pills and the count of the rest. */
const gapsWidth = 220

export function trackEntryKey(entry: PlaylistEntry) {
  return entry.kind === 'track'
    ? `track:${entry.position}:${entry.track.id}`
    : `album:${entry.position}:${entry.album.id}`
}

export function trackEntryValue(entry: PlaylistEntry, key: TrackEntryColumn) {
  const item = entry.kind === 'track' ? entry.track : entry.album
  const track = entry.kind === 'track' ? entry.track : null
  const album = track?.albumName ?? track?.album?.title
  switch (key) {
    case 'position':
      return entry.position
    case 'title':
      return item.title
    case 'artists':
      return item.artists.join(', ')
    case 'album':
      return album
    case 'duration':
      return track?.durationSec
    case 'added':
      return entry.addedAt ? Date.parse(entry.addedAt) : null
    case 'releaseDate':
      return item.releaseDate
    case 'scrobbles':
      return track?.scrobbles
    case 'lastListened':
      return track?.lastListenedAt
    case 'kind':
      return entry.kind
    case 'source':
      return track?.sources
        .map((source) => trackSourceLabels[source])
        .join(', ')
    case 'spotifyMatch':
      return track ? trackSpotifyMatchLabels[track.spotifyMatch] : null
    case 'externalId':
      return track?.spotifyTrackId
  }
}

export function trackEntryMatches(entry: PlaylistEntry, text: string) {
  return [
    trackEntryValue(entry, 'title'),
    trackEntryValue(entry, 'artists'),
    trackEntryValue(entry, 'album'),
  ].some(
    (value) =>
      typeof value === 'string' && value.toLocaleLowerCase().includes(text),
  )
}

/** A date; `withTime` gives the date and time on hover. */
function DateCell({
  value,
  withTime = false,
}: {
  value?: string | null
  withTime?: boolean
}) {
  return value ? (
    <time dateTime={value} title={withTime ? formatDateTime(value) : undefined}>
      {withTime ? formatDate(value) : formatPartialDate(value)}
    </time>
  ) : (
    EMPTY_VALUE
  )
}

/** A track with the playlist's artwork where it has none of its own. */
function withArtwork(track: TrackListItem, fallback?: string | null) {
  return track.artworkUrl || !fallback
    ? track
    : { ...track, artworkUrl: fallback }
}

/** An album entry as the Albums Browse card, row and title cell name it. */
function albumIdentity(album: PlaylistAlbum): PlaylistAlbum & {
  kind: 'album'
} {
  return { kind: 'album', ...album }
}

/** The play group of a track entry, as Tracks Browse draws it. */
function trackEntryPlay(
  track: TrackListItem,
  entryPlaylist: ItemMorePlaylist,
  place: 'tile' | 'row',
  source?: () => PlaybackSource,
) {
  return (
    <LibraryTrackPlayButton
      track={track}
      place={place}
      source={source}
      more={libraryItemMore('tracks', track, entryPlaylist)}
    />
  )
}

/** The play group of an album entry, where the list plays its albums. */
function albumEntryPlay(
  album: PlaylistAlbum,
  entryPlaylist: ItemMorePlaylist,
  groupedAlbums: boolean,
) {
  return (
    groupedAlbums && (
      <AlbumReferencePlayButton
        id={album.id}
        title={album.title}
        more={libraryItemMore('albums', album, entryPlaylist)}
      />
    )
  )
}

export function trackTitleActions(track: TrackListItem) {
  return (
    track.inLibrary === false && (
      <span className="ds-cell-note">Outside library</span>
    )
  )
}

/**
 * One entry in Grid or List: a track as Tracks Browse draws it, an album
 * entry as Albums Browse does.
 */
function TrackEntryItem({
  entryPlaylist,
  maxScrobbles,
  row,
  view,
  compact,
  compactRow,
  position,
  source,
  fallbackArtworkUrl,
  groupedAlbums,
  filtering,
}: {
  entryPlaylist: ItemMorePlaylist
  maxScrobbles?: number
  row: IndexedTrackEntry
  view: 'grid' | 'list'
  /** Compact cards, which hide the duration. */
  compact: boolean
  /** Compact list rows, which hide the values. */
  compactRow: boolean
  /** The playlist position, shown before the artists. */
  position?: number
  source?: () => PlaybackSource
  fallbackArtworkUrl?: string | null
  groupedAlbums: boolean
  filtering: TrackBrowseFiltering
}) {
  const { entry, index } = row
  if (entry.kind === 'track') {
    const track = withArtwork(entry.track, fallbackArtworkUrl)
    const play = trackEntryPlay(
      track,
      entryPlaylist,
      view === 'grid' ? 'tile' : 'row',
      source,
    )
    return view === 'grid' ? (
      <TrackBrowseCard
        track={track}
        index={index}
        byline={
          entry.pendingState === 'not-sent' ? entry.pendingError : undefined
        }
        compact={compact}
        titleActions={trackTitleActions(track)}
        play={play}
        position={position}
        durationInByline={compact}
        {...filtering}
      />
    ) : (
      <TrackBrowseRow
        byline={
          entry.pendingState === 'not-sent' ? entry.pendingError : undefined
        }
        track={track}
        maxScrobbles={compactRow ? undefined : maxScrobbles}
        index={index}
        titleActions={trackTitleActions(track)}
        play={play}
        position={position}
        durationInByline={compactRow}
        {...filtering}
      />
    )
  }
  const { album } = entry
  const item = albumIdentity({
    ...album,
    artworkUrl: album.artworkUrl ?? fallbackArtworkUrl ?? null,
  })
  const play = albumEntryPlay(album, entryPlaylist, groupedAlbums)
  const year = album.releaseDate?.slice(0, 4)
  const artists = album.artists.join(', ')
  const prefix = position === undefined ? '' : `#${formatCount(position)} · `
  return view === 'grid' ? (
    <MediaCard
      item={item}
      index={index}
      play={play}
      by={artists ? `${prefix}${artists}` : <EmptyValue />}
      meta={<span>{year ?? <EmptyValue />}</span>}
    />
  ) : (
    <MediaListRow
      item={item}
      index={index}
      play={play}
      by={`${prefix}${[artists, year].filter(Boolean).join(' · ')}`}
    />
  )
}

/** One table cell of an entry: the Browse cell of its kind, or an entry value. */
export function TrackEntryCell({
  entryPlaylist,
  maxScrobbles,
  column,
  entry,
  source,
  groupedAlbums,
  fallbackArtworkUrl,
  filtering,
}: {
  entryPlaylist: ItemMorePlaylist
  column: EntryColumn
  maxScrobbles?: number
  entry: PlaylistEntry
  source?: () => PlaybackSource
  groupedAlbums: boolean
  fallbackArtworkUrl?: string | null
  filtering: TrackBrowseFiltering
}) {
  if (entry.kind === 'track' && entry.pendingState === 'not-sent') {
    if (column.key === 'added') return null
    if (column.key === 'artists')
      return (
        <SecondaryCell text={entry.pendingError ?? undefined}>
          {entry.pendingError}
        </SecondaryCell>
      )
  }
  switch (column.key) {
    case 'share':
      return entry.kind === 'track' ? (
        <ScrobbleShare count={entry.track.scrobbles} most={maxScrobbles} />
      ) : (
        <EmptyValue />
      )
    case 'position':
      return formatCount(entry.position)
    case 'added':
      return <DateCell value={entry.addedAt} withTime />
    case 'kind':
      return entry.kind === 'track' ? 'Track' : 'Album'
    case 'externalId': {
      const id = entry.kind === 'track' ? entry.track.spotifyTrackId : null
      return (
        <SecondaryCell text={id ?? undefined}>
          {id ?? EMPTY_VALUE}
        </SecondaryCell>
      )
    }
  }
  if (entry.kind === 'track') {
    const track = withArtwork(entry.track, fallbackArtworkUrl)
    return column.field ? (
      <TrackBrowseCell
        track={track}
        field={column.field}
        play={trackEntryPlay(track, entryPlaylist, 'row', source)}
        {...filtering}
      />
    ) : (
      <EmptyValue />
    )
  }
  const { album } = entry
  switch (column.key) {
    case 'title':
      return (
        <MediaTableTitle
          item={albumIdentity({
            ...album,
            artworkUrl: album.artworkUrl ?? fallbackArtworkUrl ?? null,
          })}
          play={albumEntryPlay(album, entryPlaylist, groupedAlbums)}
        />
      )
    case 'artists': {
      const text = album.artists.join(', ')
      return <SecondaryCell text={text}>{text || <EmptyValue />}</SecondaryCell>
    }
    case 'releaseDate':
      return <DateCell value={album.releaseDate} />
    default:
      return <EmptyValue />
  }
}

/** A table row that shows when the player is on its track. */
function EntryRow({
  entry,
  index,
  selected,
  selection,
  children,
}: {
  entry: PlaylistEntry
  index: number
  selected?: boolean
  selection?: BrowseSelection
  children: ReactNode
}) {
  return entry.kind === 'track' ? (
    <TrackEntryRow
      selection={selection}
      entry={entry}
      index={index}
      selected={selected}
    >
      {children}
    </TrackEntryRow>
  ) : (
    <TableRow aria-rowindex={index + 2} selected={selected}>
      {children}
    </TableRow>
  )
}

function TrackEntryRow({
  entry,
  index,
  selected,
  selection,
  children,
}: {
  entry: Extract<PlaylistEntry, { kind: 'track' }>
  index: number
  selected?: boolean
  selection?: BrowseSelection
  children: ReactNode
}) {
  const playback = useTrackPlayback(entry.track)
  return (
    <TableRow
      aria-rowindex={index + 2}
      selected={selected || selection?.has(index, entry.track.id)}
      {...(selection && browseSelectableRow(selection, index, entry.track.id))}
      data-state={playback.playing ? 'playing' : undefined}
    >
      {children}
    </TableRow>
  )
}

/** Numbers and dates align as in Tracks Browse. */
function columnAlign(column: EntryColumn) {
  if (column.field) return browseColumnAlign(column.field)
  return column.key === 'position' ? 'end' : undefined
}

/** The title pins beside the selection column, as in Tracks Browse. */
function titleSticky(selection: BrowseSelection | undefined) {
  return selection ? rowSelectionWidth : undefined
}

export function TrackEntriesTable({
  snapshot,
  showPosition = true,
  resultGroups,
  maxScrobbles,
  playlistId,
  entryPlaylist,
  scope,
  window,
  view,
  onViewChange,
  sortBy,
  direction,
  onSort,
  search,
  onSearch,
  count,
  pending,
  empty,
  error,
  source,
  fallbackArtworkUrl,
  kindFilter,
  selection,
  gaps,
  addFilter,
}: {
  snapshot?: PublicSnapshot
  showPosition?: boolean
  resultGroups?: Array<{
    start: number
    label: string
    note: string
    action?: ReactNode
  }>
  maxScrobbles?: number
  playlistId: string
  /** Each entry's playlist in its More menu; the imported playlist by default. */
  entryPlaylist?: (row: IndexedTrackEntry) => ItemMorePlaylist
  scope: keyof typeof entryTables
  window: NestedMediaWindow<IndexedTrackEntry> & { padBottom: number }
  view: BrowseView
  /** Absent while the list is fixed to one view; the switch is not shown. */
  onViewChange?: (view: BrowseView) => void
  sortBy: TrackEntryColumn
  direction: 'asc' | 'desc'
  /** Absent for a list kept in playlist order, such as a library playlist. */
  onSort?: (key: TrackEntryColumn, direction: 'asc' | 'desc') => void
  search?: string
  /** Absent for a list with no search. */
  onSearch?: (q: string) => void
  count?: string
  pending?: boolean
  empty: ReactNode
  error?: ReactNode
  source?: (row: IndexedTrackEntry) => PlaybackSource
  fallbackArtworkUrl?: string | null
  kindFilter?: { value: EntryKind[]; onChange: (kinds: EntryKind[]) => void }
  selection?: BrowseSelection
  /** The metadata gap review selects entries, including album-only rows. */
  gaps?: TrackEntryGaps
  /**
   * Adds a track value's filter to Tracks Browse behind the inspector, which
   * stays open; without it, or over another page, the value opens Tracks.
   */
  addFilter?: (filter: BrowseFilter) => void
}) {
  const groupedAlbums = scope === 'playlist-albums'
  const importedPlaylist: ItemMorePlaylist = {
    kind: 'imported',
    id: playlistId,
  }
  const playlistFor = (row: IndexedTrackEntry) =>
    entryPlaylist?.(row) ?? importedPlaylist
  const config = entryTables[scope]
  const available = showPosition
    ? config.columns
    : config.columns.filter(({ key }) => key !== 'position')
  const columns = useTableColumns(config.key, available)
  const visible = available.filter(({ key }) => columns.visible(key))
  const sortable = available.filter((column) => column.sortable)
  const filtering = useDetailListFiltering('/tracks', addFilter)
  // Keep the source and match actions even when there is no library track to open.
  function publicItem(row: IndexedTrackEntry) {
    if (!row.publicRow || !snapshot || !source) return null
    const { detailId, track } = row.publicRow
    const { index } = row
    return (
      <PublicPlaylistRow
        key={row.key}
        id={playlistId}
        snapshot={snapshot}
        row={row.publicRow}
        view={view}
        columns={visible.map(
          (column) =>
            column.field ?? {
              key: column.key,
              label: column.label,
              type: 'text',
              filterable: false,
            },
        )}
        compact={
          view === 'grid' ? density === 'compact' : window.compactList === true
        }
        showArtistWithTitle={window.compactList === true}
        maxScrobbles={maxScrobbles}
        index={index}
        selected={Boolean(
          selection && detailId && selection.has(index, detailId),
        )}
        rowProps={
          selection && detailId
            ? browseSelectableRow(selection, index, detailId)
            : undefined
        }
        select={
          selection && (
            <TableCell sticky={0}>
              {detailId && (
                <BrowseSelectRow
                  selection={selection}
                  index={index}
                  id={detailId}
                  title={track.title}
                />
              )}
            </TableCell>
          )
        }
        sortedValue={null}
        createPlaybackSource={() => source(row)}
        {...filtering}
      />
    )
  }
  const scrollClassName =
    selection && !gaps ? 'dtl-browse-entries' : 'dtl-entries'
  const typeFilter = kindFilter && {
    label: 'Type',
    options: [
      { value: 'track', label: 'Tracks' },
      { value: 'album', label: 'Albums' },
    ] satisfies { value: EntryKind; label: string }[],
    ...kindFilter,
  }
  const columnOptions = view === 'table' ? columns.options : null
  // The window's geometry reads the same stored density (`useVirtualTable`).
  const [density, setDensity] = useNestedGridDensity('album')
  const colSpan = columns.count + (gaps ? 2 : selection ? 1 : 0)
  const groups = resultGroups?.map(({ start, label, note, action }) => ({
    start,
    heading:
      view === 'table' ? (
        <TableRow group>
          <TableCell colSpan={colSpan}>
            <TableGroupActions evidence={`${label} · ${note}`}>
              {action}
            </TableGroupActions>
          </TableCell>
        </TableRow>
      ) : (
        <Section group title={label} note={note} aside={action}>
          {null}
        </Section>
      ),
  }))
  const layout = columns.layout([
    ...(gaps || selection ? [rowSelectionWidth] : []),
    ...visible.map(({ key }) => key),
    ...(gaps ? [gapsWidth] : []),
  ])
  return (
    <>
      <BrowseToolbar
        search={
          onSearch && (
            <Input
              type="search"
              aria-label={config.search}
              placeholder={
                groupedAlbums
                  ? 'Search album titles or artists'
                  : 'Search titles, artists or albums'
              }
              value={search}
              maxLength={200}
              onChange={(event) => onSearch(event.target.value)}
            />
          )
        }
        sort={
          onSort && {
            key: sortBy,
            direction,
            options: showPosition
              ? sortable
              : [{ key: 'position', label: 'Playlist order' }, ...sortable],
            onChange: (key) => {
              if (isSortColumn(key)) onSort(key, 'asc')
            },
            onDirectionChange: (next) => onSort(sortBy, next),
          }
        }
        view={view}
        onViewChange={onViewChange}
        density={{ value: density, onChange: setDensity }}
        filterCount={kindFilter?.value.length}
        filters={
          (typeFilter || columnOptions) && (
            <>
              <BrowseColumnsSection>{columnOptions}</BrowseColumnsSection>
              {typeFilter && <BrowseColumnFilterSection {...typeFilter} />}
            </>
          )
        }
        count={count}
        compact
      />
      {error && <Notice tone="danger">{error}</Notice>}
      {view !== 'table' ? (
        <NestedMediaCards
          groups={groups}
          window={window}
          view={view}
          mediaType="album"
          label={config.table}
          className={scrollClassName}
          busy={pending}
          empty={!error ? empty : undefined}
          browseList
          head={groupedAlbums ? undefined : <TrackListHead />}
          renderItem={(row) =>
            publicItem(row) ?? (
              <TrackEntryItem
                entryPlaylist={playlistFor(row)}
                maxScrobbles={maxScrobbles}
                row={row}
                view={view}
                compact={density === 'compact'}
                compactRow={window.compactList === true}
                position={showPosition ? row.entry.position : undefined}
                source={source ? () => source(row) : undefined}
                fallbackArtworkUrl={fallbackArtworkUrl}
                groupedAlbums={groupedAlbums}
                filtering={filtering}
              />
            )
          }
        />
      ) : (
        <PlaylistTrackFrame selection={gaps ? undefined : selection}>
          <SecondaryTableScroll
            ref={window.scroller}
            onScroll={window.onScroll}
            className={scrollClassName}
            role="region"
            aria-label={config.table}
            aria-busy={pending}
            data-inspector-scroll=""
          >
            <table
              className="ds-table"
              aria-label={config.table}
              aria-rowcount={pending ? undefined : window.total + 1}
              {...layout.table}
            >
              {layout.colgroup}
              <TableHeader>
                <TableRow>
                  {selection && (
                    <TableHead sticky={0}>
                      <BrowseSelectVisible selection={selection} />
                    </TableHead>
                  )}
                  {gaps && !selection && (
                    <TableHead>
                      <span className="sr-only">Select</span>
                    </TableHead>
                  )}
                  {visible.map((column) => {
                    const { key, label } = column
                    return onSort && isSortColumn(key) ? (
                      <SecondaryTableHead
                        key={key}
                        sortKey={key}
                        label={label}
                        sortBy={sortBy}
                        direction={direction}
                        onSort={(key) =>
                          onSort(
                            key,
                            key === sortBy && direction === 'asc'
                              ? 'desc'
                              : 'asc',
                          )
                        }
                        align={columnAlign(column)}
                        sticky={
                          key === 'title' ? titleSticky(selection) : undefined
                        }
                        stickyEdge={key === 'title'}
                        filter={
                          key === 'kind' &&
                          typeFilter && (
                            <SecondaryColumnFilter {...typeFilter} />
                          )
                        }
                        resizer={columns.resizer(key)}
                      />
                    ) : (
                      <TableHead
                        key={key}
                        align={columnAlign(column)}
                        sticky={
                          key === 'title' ? titleSticky(selection) : undefined
                        }
                        stickyEdge={key === 'title'}
                        resizer={columns.resizer(key)}
                      >
                        {label}
                      </TableHead>
                    )
                  })}
                  {gaps && <TableHead>{gaps.label}</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {!window.total && !pending && !error && (
                  <TableState colSpan={colSpan}>{empty}</TableState>
                )}
                {(groups?.length
                  ? groupedWindows(window, groups)
                  : [{ start: 0, heading: null, slice: window }]
                ).map(({ start, heading, slice }) => (
                  <Fragment key={start}>
                    {heading}
                    <SecondaryVirtualRows
                      window={slice}
                      colSpan={colSpan}
                      renderRow={(row, index) =>
                        row ? (
                          (publicItem(row) ?? (
                            <EntryRow
                              key={row.key}
                              entry={row.entry}
                              index={index}
                              selection={selection}
                              selected={gaps?.selected.has(row.key)}
                            >
                              {(selection || gaps) && (
                                <TableCell sticky={selection ? 0 : undefined}>
                                  {selection && row.entry.kind === 'track' ? (
                                    <BrowseSelectRow
                                      selection={selection}
                                      index={index}
                                      id={row.entry.track.id}
                                      title={row.entry.track.title}
                                    />
                                  ) : (
                                    gaps && (
                                      <input
                                        type="checkbox"
                                        className="ds-check"
                                        aria-label={`Select ${entryTitle(row.entry)}`}
                                        checked={gaps.selected.has(row.key)}
                                        onChange={(event) =>
                                          gaps.onSelect(
                                            row,
                                            event.target.checked,
                                          )
                                        }
                                      />
                                    )
                                  )}
                                </TableCell>
                              )}
                              {visible.map((column) => (
                                <TableCell
                                  key={column.key}
                                  align={columnAlign(column)}
                                  sticky={
                                    column.key === 'title'
                                      ? titleSticky(selection)
                                      : undefined
                                  }
                                  stickyEdge={column.key === 'title'}
                                  className={
                                    column.key === 'position'
                                      ? 'ds-muted'
                                      : undefined
                                  }
                                >
                                  <TrackEntryCell
                                    entryPlaylist={playlistFor(row)}
                                    maxScrobbles={maxScrobbles}
                                    column={column}
                                    entry={row.entry}
                                    groupedAlbums={groupedAlbums}
                                    fallbackArtworkUrl={fallbackArtworkUrl}
                                    source={
                                      source ? () => source(row) : undefined
                                    }
                                    filtering={filtering}
                                  />
                                </TableCell>
                              ))}
                              {gaps && (
                                <TableCell>
                                  <GapPills gaps={row.gaps ?? []} />
                                </TableCell>
                              )}
                            </EntryRow>
                          ))
                        ) : (
                          <tr aria-hidden="true">
                            <td
                              colSpan={colSpan}
                              style={{ height: window.rowHeight, padding: 0 }}
                            />
                          </tr>
                        )
                      }
                    />
                  </Fragment>
                ))}
              </TableBody>
            </table>
          </SecondaryTableScroll>
        </PlaylistTrackFrame>
      )}
    </>
  )
}
