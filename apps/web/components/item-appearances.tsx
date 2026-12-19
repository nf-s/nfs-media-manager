'use client'

import {
  Fragment,
  useCallback,
  useDeferredValue,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import Link from 'next/link'
import { hashKey, useQueryClient } from '@tanstack/react-query'
import { Folder } from 'lucide-react'
import {
  ItemAppearancePageSchema,
  type AppearanceSubject,
  type AppearanceType,
  type ItemAppearance,
  type ItemAppearancePage,
  type ItemAppearanceSort,
} from '@repo/schemas/appearances'
import type { LibraryPlaylistLibrary } from '@repo/schemas/library-playlists'
import type { SoundchartsPlacementPage } from '@repo/schemas/soundcharts'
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
import {
  formatCount,
  formatDate,
  formatDateTime,
  formatItemCount,
} from '@repo/ui/lib/format'
import {
  loadedTableSlots,
  tableHeaderHeight,
  useEvidenceTableRows,
  useTableViewport,
} from '@/hooks/useVirtualTable'
import { useVirtualPages } from '@/hooks/useVirtualBrowse'
import { fetchApiData } from '@/utils/api'
import { itemAppearancesKey } from '@/utils/item-appearances'
import { playlistLibraryViews } from '@/utils/library-playlists'
import type { LibraryScopeState } from '@/utils/library-scope'
import { scopedHref } from '@/utils/media-scope'
import {
  MembershipEvidence,
  membershipRows,
  useCollectionMemberships,
} from './media-collection-memberships'
import { SourcePopover } from './metadata-source-control'
import { PublicPlaylistLookup } from './public-playlist-appearances'
import {
  PlaylistFolderDisclosure,
  playlistHierarchyGroups,
  usePlaylistFolders,
} from './playlist-folders'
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

/**
 * The item's own entries in a row (how many of its tracks and albums it
 * holds) and the stored figures of a public playlist: its subscribers and,
 * for a track, the track's position and the date it was added.
 */
type ItemColumn = TableColumn & {
  key:
    | 'itemTracks'
    | 'itemAlbums'
    | 'listedAs'
    | 'subscribers'
    | 'position'
    | 'enteredAt'
    | 'positionAt'
  sort: ItemAppearanceSort | null
}

const subscriberColumn: ItemColumn = {
  key: 'subscribers',
  label: 'Subscribers',
  width: 110,
  sort: 'subscribers',
}

/** The item columns that hold a number, aligned to the end. */
const itemNumericColumns = new Set<string>([
  'itemTracks',
  'itemAlbums',
  'subscribers',
  'position',
])

/** Sorts whose first click orders from the highest value. */
const descendingSorts = new Set<ItemAppearanceSort>([
  'trackCount',
  'albumCount',
  'playlistTracks',
  'subscribers',
  'enteredAt',
  'positionAt',
])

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
      subscriberColumn,
    ]
  if (subject === 'album')
    return [
      {
        key: 'itemTracks',
        label: 'Album tracks',
        width: 100,
        sort: 'trackCount',
      },
      subscriberColumn,
    ]
  if (subject === 'track')
    return [
      { key: 'listedAs', label: 'Listed as', width: 120, sort: null },
      subscriberColumn,
      { key: 'position', label: 'Position', width: 90, sort: 'position' },
      {
        key: 'enteredAt',
        label: 'Date added',
        width: 120,
        sort: 'enteredAt',
        defaultVisible: false,
      },
      {
        key: 'positionAt',
        label: 'Position date',
        width: 120,
        sort: 'positionAt',
        defaultVisible: false,
      },
    ]
  return []
}

/**
 * A row's own sort, where the endpoint orders by that column. The playlist's
 * tracks sort the column that shows them: the count of a track or artist,
 * whose noun is tracks, and Tracks of an album.
 */
function playlistSort(
  subject: AppearanceSubject,
  key: PlaylistColumn['key'],
): ItemAppearanceSort | null {
  if (key === 'name' || key === 'type') return key
  if (key === tracksColumn(subject)) return 'playlistTracks'
  return null
}

/** The column that shows the playlist's tracks; none for a film. */
function tracksColumn(subject: AppearanceSubject) {
  if (subject === 'film') return null
  return subject === 'album' ? 'tracks' : 'count'
}

type AppearanceColumn =
  | (PlaylistColumn & { sort: ItemAppearanceSort | null })
  | ItemColumn

function appearanceColumns(
  subject: AppearanceSubject,
): readonly AppearanceColumn[] {
  // Smart playlists hold no entries, so no row has a saved view; the rows
  // have no menu.
  const playlist = playlistColumnsFor(subjectLibraries[subject])
    .filter((column) => column.key !== 'savedView')
    .map((column) => ({
      ...column,
      sort: playlistSort(subject, column.key),
      // An album's count is its albums, so its playlists' tracks show in
      // Tracks; an outside playlist's curator shows in Owner.
      ...((column.key === tracksColumn(subject) || column.key === 'owner') && {
        defaultVisible: true,
      }),
    }))
  const source = playlist.findIndex((column) => column.key === 'source')
  return [
    ...playlist.slice(0, source + 1),
    ...itemColumns(subject),
    ...playlist.slice(source + 1),
  ]
}

/** A row that holds none of the track's versions holds its album. */
function listedAs(row: ItemAppearance) {
  return (row.itemTrackCount ?? 0) > 0 ? 'Track' : 'Album'
}

function ItemValue({
  column,
  row,
}: {
  column: ItemColumn['key']
  row: ItemAppearance
}) {
  if (column === 'listedAs') return listedAs(row)
  if (column === 'enteredAt' || column === 'positionAt') {
    const date = column === 'enteredAt' ? row.enteredAt : row.positionAt
    return date ? (
      <time dateTime={date} title={formatDateTime(date)}>
        {formatDate(date)}
      </time>
    ) : (
      <EmptyValue />
    )
  }
  const count =
    column === 'subscribers'
      ? row.subscriberCount
      : column === 'position'
        ? row.position
        : column === 'itemTracks'
          ? row.itemTrackCount
          : row.itemAlbumCount
  // A stored zero is a value; only a count the item has none of is empty.
  if (count === null || (count === 0 && column.startsWith('item')))
    return <EmptyValue />
  return formatCount(count)
}

/** The playlist's tracks as stored, the value the column sorts by; empty when none were stored. */
function PlaylistTrackCount({ row }: { row: ItemAppearance }) {
  if (row.playlistTrackCount === null) return <EmptyValue />
  return formatCount(row.playlistTrackCount)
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
      id: seriesCollectionId({
        id: row.seriesId ?? row.id,
        collectionId: null,
      }),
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

/**
 * DETAIL-14: the Appears in tab. Every playlist and collection that holds
 * the item, in the Playlists table, from stored data only.
 */
export function ItemAppearances({
  subject,
  id,
}: {
  subject: AppearanceSubject
  id: string
}) {
  const { apiBaseUrl } = useConfig()
  const [search, setSearch] = useState('')
  const q = useDeferredValue(search.trim())
  // The artist's headline count covers playlists in both scopes.
  const [scope, setScope] = useState<LibraryScopeState>({
    scope: subject === 'artist' ? 'all' : 'library',
    sources: [],
    mode: 'any',
  })
  // The reader's sort, else most subscribers first once outside rows show,
  // as the public playlist list ordered them, else by name. A film's rows
  // have no subscribers.
  const [chosen, setChosen] = useState<{
    sortBy: ItemAppearanceSort
    direction: 'asc' | 'desc'
  }>()
  const { sortBy, direction } =
    chosen ??
    (scope.scope === 'library' || subject === 'film'
      ? { sortBy: 'name', direction: 'asc' }
      : { sortBy: 'subscribers', direction: 'desc' })
  const library = subjectLibraries[subject]
  const tree = usePlaylistFolders(library)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const client = useQueryClient()
  const scroller = useRef<HTMLDivElement | null>(null)
  const reveal = useRef<string | undefined>(undefined)
  const initialScope = useRef(true)
  const columns = appearanceColumns(subject)
  const table = useTableColumns(`item-appearances-${subject}`, columns)
  const shown = columns.filter((column) => table.visible(column.key))
  const layout = table.layout(shown.map((column) => column.key))
  const filters = { libraryScope: scope.scope, q, sortBy, direction }
  const media = subject === 'album' || subject === 'film' ? subject : null
  const evidenceRows = useEvidenceTableRows(
    media !== null && table.visible('name'),
  )
  const queryKey = [...itemAppearancesKey(subject, id), filters]
  const viewport = useTableViewport(
    hashKey(queryKey),
    evidenceRows.rowHeight,
    tableHeaderHeight,
    undefined,
    true,
  )
  const cachedTotal =
    client.getQueryData<ItemAppearancePage>([...queryKey, 1])?.totalCount ?? 0
  // Render known folder members once in their branch. A member that
  // moved into a folder must not also occupy space in a virtual spacer.
  const playlistRows = loadedTableSlots<ItemAppearancePage>(
    client,
    queryKey,
    PAGE_SIZE,
    cachedTotal,
  ).flatMap(
    ({
      item: row,
      index,
    }): {
      playlistId: string
      origin: 'library' | 'imported'
      row: ItemAppearance
      index: number
    }[] => {
      if (row.entity === 'library-playlist')
        return [{ playlistId: row.id, origin: 'library', row, index }]
      return row.entity === 'playlist' && row.inLibrary
        ? [{ playlistId: row.id, origin: 'imported', row, index }]
        : []
    },
  )
  const { groups, totals } = playlistHierarchyGroups(tree.data, playlistRows)
  const nested = new Set(
    [...groups].flatMap(([parent, entries]) =>
      parent ? entries.map(({ index }) => index) : [],
    ),
  )

  function branchSize(parent: string | null): number {
    let count = 0
    for (const folder of tree.data?.folders ?? []) {
      if (folder.parentId !== parent || !totals.has(folder.id)) continue
      count++
      if (!collapsed.has(folder.id)) {
        count += (groups.get(folder.id)?.length ?? 0) + branchSize(folder.id)
      }
    }
    return count
  }
  const branchRows = branchSize(null)
  const moved = [...nested].sort((a, b) => a - b)
  // Only the table's root rows are virtual. Translate both edges of its
  // viewport back to their original API positions after folding a branch.
  function sourceTop(top: number) {
    let position = top - branchRows * viewport.rowHeight
    if (position < 0) return 0
    for (const index of moved) {
      if (index * viewport.rowHeight > position) break
      position += viewport.rowHeight
    }
    return position
  }
  const start = sourceTop(viewport.scrollTop)
  const end = sourceTop(viewport.scrollTop + viewport.viewportHeight)
  const pages = useVirtualPages<ItemAppearancePage>({
    ...viewport,
    scrollTop: start,
    viewportHeight: Math.max(viewport.rowHeight, end - start),
    queryKey,
    pageSize: PAGE_SIZE,
    loadPage: (page, size, signal) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/${subjectPaths[subject]}/${encodeURIComponent(id)}/appearances?${new URLSearchParams(
          {
            ...filters,
            page: String(page),
            size: String(size),
            ...(page === 1 &&
              reveal.current && { revealPlaylistId: reveal.current }),
          },
        )}`,
        ItemAppearancePageSchema,
        { signal },
      ),
  })
  const query = { ...viewport, ...pages }
  const attachTable = useCallback(
    (element: HTMLDivElement | null) => {
      scroller.current = element
      query.scroller(element)
    },
    [query.scroller],
  )
  const counts = query.firstPage?.scopeCounts
  const totalCount = query.firstPage?.totalCount
  const lookups = query.firstPage?.playlistLookups
  const active = query.firstPage?.activePlaylistLookups
  useLayoutEffect(() => {
    if (!initialScope.current || !counts || query.isFetching) return
    initialScope.current = false
    if ((counts.outside && lookups?.length) || active?.length) showOutside()
  }, [counts, lookups, active, query.isFetching])
  // The provider's offset isn't a row number in a sorted table containing
  // both platforms, library playlists and collections.
  useLayoutEffect(() => {
    const index = query.firstPage?.revealIndex
    const element = scroller.current
    if (!reveal.current || !element || query.isFetching || index === undefined)
      return
    reveal.current = undefined
    if (index === null && !totalCount) return
    const row =
      index == null
        ? 0
        : branchRows + index - moved.filter((i) => i < index).length
    element.scrollTop = Math.max(0, row - 1) * query.rowHeight
    element.scrollIntoView?.({ block: 'nearest' })
  }, [
    query.firstPage,
    query.isFetching,
    query.rowHeight,
    totalCount,
    branchRows,
    moved,
  ])
  // Album and film memberships carry their evidence; tracks and artists
  // reach theirs through the album.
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
    setChosen(
      sortBy === key
        ? { sortBy, direction: direction === 'asc' ? 'desc' : 'asc' }
        : { sortBy: key, direction: descendingSorts.has(key) ? 'desc' : 'asc' },
    )
  }
  // Looking up turns on the outside rows, as the filter would, so the stored
  // ones show at once and the table reads again when the lookup stores new
  // ones; the reader can turn the filter off again.
  function showOutside() {
    setScope((current) =>
      current.scope === 'library' ? { ...current, scope: 'all' } : current,
    )
  }
  function loaded(page: SoundchartsPlacementPage) {
    const first = page.items.find(
      (item) => !q || item.name.toLowerCase().includes(q.toLowerCase()),
    )
    reveal.current = first?.playlistId ?? page.items[0]?.playlistId
    void client.invalidateQueries({ queryKey: itemAppearancesKey(subject, id) })
  }
  const lookup = subject === 'track' && (
    <PublicPlaylistLookup
      key="lookup"
      trackId={id}
      onLookUp={showOutside}
      saved={lookups}
      active={active}
      ready={!!query.firstPage && !query.isFetching}
      onLoaded={loaded}
    />
  )
  const sorting = { sortBy, direction, onSort: sort }
  function renderRow(row: ItemAppearance, depth: number) {
    return (
      <TableRow key={`${row.entity}:${row.id}`} depth={depth}>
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
                    <MembershipSources row={row} memberships={memberships} />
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
            column.key === 'listedAs' ||
            column.key === 'subscribers' ||
            column.key === 'position' ||
            column.key === 'enteredAt' ||
            column.key === 'positionAt' ? (
            <TableCell
              key={column.key}
              align={itemNumericColumns.has(column.key) ? 'end' : undefined}
            >
              <ItemValue column={column.key} row={row} />
            </TableCell>
          ) : column.key === 'savedView' ? null : column.key ===
              tracksColumn(subject) &&
            // An imported playlist's Tracks link to its tracks, as on Playlists.
            !(
              column.key === 'tracks' &&
              row.inLibrary &&
              row.entity === 'playlist'
            ) ? (
            <TableCell key={column.key} align="end">
              <PlaylistTrackCount row={row} />
            </TableCell>
          ) : (
            <TableCell
              key={column.key}
              align={playlistNumericColumns.has(column.key) ? 'end' : undefined}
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
    )
  }
  function branches(parent: string | null, depth: number) {
    return tree.data?.folders
      .filter((folder) => folder.parentId === parent && totals.has(folder.id))
      .map((folder): ReactNode => {
        const expanded = !collapsed.has(folder.id)
        return (
          <Fragment key={folder.id}>
            <TableRow group depth={depth}>
              <TableCell colSpan={table.count}>
                <span className="ds-cell-id">
                  <PlaylistFolderDisclosure
                    name={folder.name}
                    expanded={expanded}
                    onToggle={() =>
                      setCollapsed((current) => {
                        const next = new Set(current)
                        if (next.has(folder.id)) next.delete(folder.id)
                        else next.add(folder.id)
                        return next
                      })
                    }
                  />
                  <Folder className="ds-i" aria-hidden />
                  <Link
                    href={scopedHref(
                      `/playlists?${new URLSearchParams({ folder: folder.id })}`,
                      playlistLibraryViews[library],
                    )}
                    prefetch={false}
                    className="ds-cell-title"
                  >
                    {folder.name}
                  </Link>
                </span>
              </TableCell>
            </TableRow>
            {expanded && branches(folder.id, depth + 1)}
            {expanded &&
              groups
                .get(folder.id)
                ?.map(({ row }) => renderRow(row, depth + 1))}
          </Fragment>
        )
      })
  }
  // The counts follow the search, so only an unsearched list says the item
  // is in nothing.
  // The lookup's key keeps it mounted when its first rows replace the
  // empty state.
  if (!q && counts && counts.library + counts.outside === 0)
    return (
      <>
        {lookup}
        <State title="In no playlist or collection" />
      </>
    )
  return (
    <>
      {lookup}
      <SecondaryTableToolbar
        search={
          <SecondaryTableSearch
            label="Search playlists and collections"
            value={search}
            maxLength={200}
            onChange={setSearch}
          />
        }
        libraryScope={{
          value: scope,
          onChange: (next) => {
            initialScope.current = false
            setScope(next)
          },
          showDiscovery: false,
        }}
        count={
          totalCount === undefined
            ? undefined
            : formatItemCount(totalCount, ENTRIES)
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
      {tree.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => tree.refetch()}>
              Retry
            </ReadButton>
          }
        >
          Could not load playlist folders.
        </Notice>
      )}
      <SecondaryTableScroll
        ref={attachTable}
        onScroll={query.onScroll}
        className="dtl-entries"
        role="region"
        aria-label="Appears in"
        data-inspector-scroll=""
        aria-busy={query.isFetching}
      >
        <table
          className="ds-table"
          data-touch={evidenceRows.dataTouch}
          aria-label="Appears in"
          aria-rowcount={
            totalCount !== undefined && !totals.size
              ? totalCount + 1
              : undefined
          }
          {...layout.table}
        >
          {layout.colgroup}
          <TableHeader>
            <TableRow>
              {shown.map((column) => {
                const align =
                  playlistNumericColumns.has(column.key) ||
                  itemNumericColumns.has(column.key)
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
            {totalCount === 0 && (
              <TableState colSpan={table.count}>
                {q
                  ? 'No playlists or collections match.'
                  : scope.scope === 'outside'
                    ? 'In no playlist outside the library.'
                    : 'In no playlist or collection in the library.'}
              </TableState>
            )}
            {branches(null, 0)}
            <SecondaryVirtualRows
              window={{
                ...query,
                padTop:
                  query.padTop -
                  moved.filter((index) => index < query.start).length *
                    query.rowHeight,
                padBottom:
                  query.padBottom -
                  moved.filter((index) => index >= query.end).length *
                    query.rowHeight,
              }}
              colSpan={table.count}
              renderRow={(row: ItemAppearance, index) =>
                !nested.has(index) && renderRow(row, 0)
              }
            />
          </TableBody>
        </table>
      </SecondaryTableScroll>
    </>
  )
}
