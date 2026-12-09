'use client'

import { useDeferredValue, useState, type ReactNode } from 'react'
import {
  ItemAppearancePageSchema,
  type AppearanceSubject,
  type AppearanceType,
  type ItemAppearance,
  type ItemAppearanceSort,
} from '@repo/schemas/appearances'
import type { LibraryPlaylistLibrary } from '@repo/schemas/library-playlists'
import { seriesCollectionId } from '@repo/schemas/musicbrainz-series-directory'
import type { AlbumCollectionMembership } from '@repo/schemas/musicbrainz-series-directory'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import type { LibraryScopeState } from '@/utils/library-scope'
import {
  MembershipEvidence,
  membershipRows,
  useCollectionMemberships,
} from './media-collection-memberships'
import { SourcePopover } from './metadata-source-control'
import { ReadButton } from './read-button'
import { useConfig } from './providers'
import {
  PlaylistColumnValue,
  PlaylistNameCell,
  playlistColumnsFor,
  playlistNumericColumns,
  type PlaylistColumn,
} from './playlist-table-cells'
import {
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryTableSearch,
  SecondaryTableToolbar,
  SecondaryVirtualRows,
  useTableColumns,
  type TableColumn,
} from './secondary-table'

/**
 * Rows are full Playlists table rows, which cost more to read than a name
 * and two counts; half the Browse page keeps the first rows quick, and the
 * table reads the next page as the reader scrolls.
 */
const PAGE_SIZE = 50

const ENTRIES = {
  one: 'playlist or collection',
  other: 'playlists and collections',
}

const subjectPaths: Record<AppearanceSubject, string> = {
  track: 'tracks',
  album: 'albums',
  artist: 'artists',
  film: 'films',
}

/** The library whose noun counts each row and whose playback its play group uses. */
const subjectLibraries: Record<AppearanceSubject, LibraryPlaylistLibrary> = {
  track: 'tracks',
  album: 'albums',
  artist: 'tracks',
  film: 'films',
}

const typeLabels: Record<AppearanceType, string> = {
  playlist: 'Playlist',
  smart: 'Smart playlist',
  collection: 'Collection',
  series: 'Series',
}

/** The item's own entries in a row: how many of its tracks and albums it holds. */
type ItemColumn = TableColumn & {
  key: 'itemTracks' | 'itemAlbums' | 'listedAs'
  sort: Extract<ItemAppearanceSort, 'trackCount' | 'albumCount'> | null
}

function itemColumns(subject: AppearanceSubject): readonly ItemColumn[] {
  if (subject === 'artist')
    return [
      {
        key: 'itemTracks',
        label: 'Artist tracks',
        width: 100,
        sort: 'trackCount',
      },
      {
        key: 'itemAlbums',
        label: 'Artist albums',
        width: 100,
        sort: 'albumCount',
      },
    ]
  if (subject === 'album')
    return [
      { key: 'itemTracks', label: 'Album tracks', width: 100, sort: 'trackCount' },
      { key: 'itemAlbums', label: 'Album listed', width: 100, sort: 'albumCount' },
    ]
  if (subject === 'track')
    return [{ key: 'listedAs', label: 'Listed as', width: 120, sort: null }]
  return []
}

/** A row's own sort, where the endpoint orders by that column. */
const playlistSorts: Partial<Record<PlaylistColumn['key'], ItemAppearanceSort>> =
  { name: 'name', type: 'type' }

type AppearanceColumn =
  | (PlaylistColumn & { sort: ItemAppearanceSort | null })
  | ItemColumn

function appearanceColumns(
  subject: AppearanceSubject,
): readonly AppearanceColumn[] {
  // Smart playlists hold no entries, so no row has a saved view; the rows
  // have no menu.
  const playlist = playlistColumnsFor(subjectLibraries[subject])
    .filter((column) => column.key !== 'savedView' && column.key !== 'actions')
    .map((column) => ({ ...column, sort: playlistSorts[column.key] ?? null }))
  const source = playlist.findIndex((column) => column.key === 'source')
  return [
    ...playlist.slice(0, source + 1),
    ...itemColumns(subject),
    ...playlist.slice(source + 1),
  ]
}

function listedAs(row: ItemAppearance) {
  const track = (row.itemTrackCount ?? 0) > 0
  const album = (row.itemAlbumCount ?? 0) > 0
  if (track && album) return 'Track and album'
  return album ? 'Album' : 'Track'
}

function ItemValue({
  column,
  row,
  subject,
}: {
  column: ItemColumn['key']
  row: ItemAppearance
  subject: AppearanceSubject
}) {
  if (column === 'listedAs') return listedAs(row)
  const count = column === 'itemTracks' ? row.itemTrackCount : row.itemAlbumCount
  if (!count) return <EmptyValue />
  // An album row either lists the album itself or does not.
  if (column === 'itemAlbums' && subject === 'album') return 'Yes'
  return formatCount(count)
}

/** A collection or series row opens its collection; a playlist opens itself. */
function opensCollection(
  row: ItemAppearance,
  subject: AppearanceSubject,
): { kind: 'collection'; id: string; mediaType: 'album' | 'film' } | undefined {
  const mediaType = subject === 'film' ? 'film' : 'album'
  if (row.entity === 'collection')
    return { kind: 'collection', id: row.id, mediaType }
  if (row.entity === 'musicbrainz-series')
    return {
      kind: 'collection',
      id: seriesCollectionId({ id: row.seriesId ?? row.id, collectionId: null }),
      mediaType,
    }
  return undefined
}

/**
 * A collection or series row's sources: why the album or film is a member,
 * from the same memberships its collection reads.
 */
function MembershipSources({
  row,
  memberships,
}: {
  row: ItemAppearance
  memberships: {
    rows: ReadonlyMap<string, AlbumCollectionMembership>
    pending: boolean
    more: (() => Promise<unknown>) | null
  }
}) {
  const membership =
    memberships.rows.get(row.id) ??
    (row.seriesId ? memberships.rows.get(row.seriesId) : undefined)
  return (
    <SourcePopover name={row.name}>
      {membership ? (
        <MembershipEvidence item={membership} />
      ) : memberships.pending ? (
        <Skeleton height={56} />
      ) : memberships.more ? (
        <ReadButton size="xs" read={memberships.more}>
          More collections
        </ReadButton>
      ) : (
        <p className="ds-help">No stored evidence for this membership.</p>
      )}
    </SourcePopover>
  )
}

export function itemAppearancesKey(subject: AppearanceSubject, id: string) {
  return ['item-appearances', subject, id]
}

/**
 * DETAIL-14: the Appears in tab. Every playlist and collection that holds
 * the item, in the Playlists table, from stored data only.
 */
export function ItemAppearances({
  subject,
  id,
  children,
}: {
  subject: AppearanceSubject
  id: string
  /** Below the table: actions that add to or look up the item's lists. */
  children?: ReactNode
}) {
  const { apiBaseUrl } = useConfig()
  const [search, setSearch] = useState('')
  const q = useDeferredValue(search.trim())
  const [scope, setScope] = useState<LibraryScopeState>({
    scope: 'library',
    sources: [],
    mode: 'any',
  })
  const [sortBy, setSortBy] = useState<ItemAppearanceSort>('name')
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc')
  const library = subjectLibraries[subject]
  const columns = appearanceColumns(subject)
  const table = useTableColumns(`item-appearances-${subject}`, columns)
  const shown = columns.filter((column) => table.visible(column.key))
  const layout = table.layout(shown.map((column) => column.key))
  const filters = { libraryScope: scope.scope, q, sortBy, direction }
  const query = useVirtualTable({
    queryKey: [...itemAppearancesKey(subject, id), filters],
    pageSize: PAGE_SIZE,
    loadPage: (page, size, signal) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/${subjectPaths[subject]}/${encodeURIComponent(id)}/appearances?${new URLSearchParams(
          { ...filters, page: String(page), size: String(size) },
        )}`,
        ItemAppearancePageSchema,
        { signal },
      ),
  })
  const counts = query.firstPage?.scopeCounts
  // Album and film memberships carry their evidence; tracks and artists
  // reach theirs through the album.
  const media = subject === 'album' || subject === 'film' ? subject : null
  const evidence = useCollectionMemberships(
    media ?? 'album',
    id,
    undefined,
    media !== null,
  )
  const memberships = {
    rows: membershipRows(evidence.data?.pages ?? []),
    pending: evidence.isPending,
    more: evidence.hasNextPage ? () => evidence.fetchNextPage() : null,
  }
  function sort(key: ItemAppearanceSort) {
    if (sortBy === key) setDirection(direction === 'asc' ? 'desc' : 'asc')
    else {
      setSortBy(key)
      setDirection(key === 'trackCount' || key === 'albumCount' ? 'desc' : 'asc')
    }
  }
  const sorting = { sortBy, direction, onSort: sort }
  if (counts && counts.library + counts.outside === 0)
    return (
      <>
        <State title="In no playlist or collection" />
        {children}
      </>
    )
  return (
    <>
      <SecondaryTableToolbar
        search={
          <SecondaryTableSearch
            label="Search playlists and collections"
            value={search}
            maxLength={200}
            onChange={setSearch}
          />
        }
        libraryScope={{ value: scope, onChange: setScope, showDiscovery: false }}
        count={
          query.hasTotal ? formatItemCount(query.total, ENTRIES) : undefined
        }
        columns={table.controls}
      />
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={query.retry}>
              Retry
            </ReadButton>
          }
        >
          Could not load playlists and collections.
        </Notice>
      )}
      <SecondaryTableScroll
        ref={query.scroller}
        onScroll={query.onScroll}
        role="region"
        aria-label="Appears in"
        aria-busy={query.isFetching}
      >
        <table
          className="ds-table"
          aria-label="Appears in"
          aria-rowcount={query.hasTotal ? query.total + 1 : undefined}
          {...layout.table}
        >
          {layout.colgroup}
          <TableHeader>
            <TableRow>
              {shown.map((column) => {
                const align =
                  playlistNumericColumns.has(column.key) ||
                  column.key === 'itemTracks' ||
                  column.key === 'itemAlbums'
                    ? 'end'
                    : undefined
                return column.sort ? (
                  <SecondaryTableHead
                    key={column.key}
                    sortKey={column.sort}
                    label={column.label}
                    align={align}
                    sticky={column.key === 'name' ? 0 : undefined}
                    stickyEdge={column.key === 'name'}
                    resizer={table.resizer(column.key)}
                    {...sorting}
                  />
                ) : (
                  <TableHead
                    key={column.key}
                    align={align}
                    resizer={table.resizer(column.key)}
                  >
                    {column.label}
                  </TableHead>
                )
              })}
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.hasTotal && query.total === 0 && (
              <TableState colSpan={table.count}>
                {q
                  ? 'No playlists or collections match.'
                  : scope.scope === 'outside'
                    ? 'In no playlist outside the library.'
                    : 'In no playlist or collection in the library.'}
              </TableState>
            )}
            <SecondaryVirtualRows
              window={query}
              colSpan={table.count}
              renderRow={(row: ItemAppearance, index) => (
                <TableRow
                  key={`${row.entity}:${row.id}`}
                  aria-rowindex={index + 2}
                  style={{ height: query.rowHeight }}
                >
                  {shown.map((column) =>
                    column.key === 'name' ? (
                      <TableCell key={column.key} sticky={0} stickyEdge>
                        <PlaylistNameCell
                          playlist={row}
                          library={library}
                          opens={opensCollection(row, subject)}
                          notes={
                            media &&
                            (row.entity === 'collection' ||
                              row.entity === 'musicbrainz-series') && (
                              <MembershipSources
                                row={row}
                                memberships={memberships}
                              />
                            )
                          }
                        />
                      </TableCell>
                    ) : column.key === 'type' ? (
                      <TableCell key={column.key}>
                        {typeLabels[row.appearanceType]}
                      </TableCell>
                    ) : column.key === 'itemTracks' ||
                      column.key === 'itemAlbums' ||
                      column.key === 'listedAs' ? (
                      <TableCell
                        key={column.key}
                        align={column.key === 'listedAs' ? undefined : 'end'}
                      >
                        <ItemValue column={column.key} row={row} subject={subject} />
                      </TableCell>
                    ) : column.key === 'actions' ||
                      column.key === 'savedView' ? null : (
                      <TableCell
                        key={column.key}
                        align={
                          playlistNumericColumns.has(column.key)
                            ? 'end'
                            : undefined
                        }
                      >
                        <PlaylistColumnValue
                          column={column.key}
                          playlist={row}
                          library={library}
                        />
                      </TableCell>
                    ),
                  )}
                </TableRow>
              )}
            />
          </TableBody>
        </table>
      </SecondaryTableScroll>
      {children}
    </>
  )
}
