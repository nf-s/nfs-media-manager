'use client'

import {
  BrowseSourceFilter,
  BrowseSourceFilterPill,
} from './browse-source-filter'

import { useDialogDrafts } from '@/hooks/use-background-dialog'
import { useBrowseSelection } from '@/hooks/useBrowseSelection'
import {
  BrowseSelectAllMatching,
  BrowseSelectRow,
  BrowseSelectVisible,
  BrowseSelectionFooter,
  browseSelectableRow,
} from '@/components/browse-selection'
import { BrowseSelectionCheckbox } from './browse-selection-checkbox'
import { rowSelectionWidth } from '@/components/merge-bar'

import { ResultSection } from './result-feedback'

import { ReadButton } from '@/components/read-button'
import { forgetLibraryAddition } from '@/hooks/use-library-addition'
import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FolderPlus,
  Library,
  ListMusic,
  Plus,
  Trash2,
} from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BrowseCountSchema } from '@repo/schemas/browse'
import type { BrowseSelectionTable } from '@repo/schemas/browse-selection'
import {
  PlaylistBrowseQuerySchema,
  PlaylistBrowseSortSchema,
  PlaylistRemovalSchema,
  type PlaylistBrowseSort,
  type PlaylistSummary,
} from '@repo/schemas/tracks'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { FilterLine, PageHead } from '@repo/ui/components/ds/toolbar'
import { formatItemCount } from '@repo/ui/lib/format'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { useConfig } from './providers'
import {
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryVirtualRows,
  useTableColumns,
} from './secondary-table'
import { ConfirmAction } from './confirm-action'
import { useCountedVirtualTable } from '@/hooks/useVirtualTable'
import { browseCountOptions } from '@/hooks/useVirtualBrowse'
import { usePageBrowse } from '@/hooks/useBrowseHost'
import {
  libraryScopeFilterCount,
  libraryScopeQuery,
  libraryScopeUpdates,
  readLibraryScope,
  type LibraryScopeState,
} from '@/utils/library-scope'
import BrowseToolbar, { BrowseColumnsSection } from './browse-toolbar'
import { BrowseFilterChips, BrowseFilterPill } from './browse-controls'
import {
  PlaylistDirectorySearch,
  playlistDestination,
  playlistFolderDirectoryHref,
  playlistSearchFields,
} from './playlist-directory-search'
import { parseBrowseView } from '@/utils/media-grid'
import { useNestedGridDensity, usePhoneWidth } from '@/hooks/useGridDensity'
import { RowMoreMenu } from './action-menu'
import {
  NestedMediaCards,
  NestedMediaCard,
  useNestedMediaView,
} from './nested-media-view'
import { DiscogsListImport } from './discogs-list-import'
import { SubmittedJobIndicator, useSubmittedJob } from './job-indicator'
import { useLibraryPlaylistActions } from './library-playlist-actions'
import { PlaylistNamePopover } from './playlist-name-popover'
import {
  usePlaylistDirectoryFilters,
  PlaylistFilterChips,
  PlaylistFilterSection,
  PlaylistHeaderFilter,
} from './playlist-directory-filters'
import { ResultLineSlot } from './result-line'
import {
  directoryPlaylistTarget,
  playlistFolderPath,
  playlistParent,
  usePlaylistFolders,
} from './playlist-folders'
import {
  DirectoryFolderHeading,
  PlaylistDirectoryFolderDialog,
  directoryFolderPath,
  type DirectoryFolderDialog,
} from './playlist-directory-management'
import {
  playlistDirectoryPage,
  usePlaylistDirectoryWindow,
  type PlaylistDirectoryScope,
} from './playlist-directory-window'
import {
  PlaylistRowMenu,
  playlistTypeLabel,
  playlistRowMenuItems,
} from './playlist-directory-cells'
import {
  PlaylistColumnValue,
  PlaylistNameCell,
  PlaylistRowPlayback,
  playlistColumnsFor,
  playlistNumericColumns,
} from './playlist-table-cells'
import {
  listsImportedPlaylists,
  playableLibrary,
  smartPlaylistHref,
  playlistLibraryForView,
} from '@/utils/library-playlists'
import { errorMessage } from './lastfm-sync'
import { useDetailInspector } from './detail-inspector-context'
import { fetchApiData } from '@/utils/api'
import { useLibraryView } from './media-scope'
import { scopedHref } from '@/utils/media-scope'
import {
  formatPlaylistDuration,
  invalidatePlaylists,
} from '@/utils/playlist-sync'

export { formatPlaylistDuration, invalidatePlaylists }

const PLAYLISTS = { one: 'playlist', other: 'playlists' }
const TRACKS = { one: 'track', other: 'tracks' }
// Keep the page's single trigger and its client-side portal linked across hydration.
const newPlaylistId = 'playlists-create'

function folderIndent(depth: number) {
  return {
    paddingInlineStart: `calc(${Math.min(depth, 8)} * var(--playlist-folder-step))`,
  }
}

export default function PlaylistsWorkspace() {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const host = usePageBrowse('playlists')
  const direction = host.params.get('direction') === 'desc' ? 'desc' : 'asc'
  const q = host.params.get('q')?.trim().slice(0, 200) ?? ''
  const [importJobId, setImportJobId] = useState<string | null>(null)
  const receipt = useSubmittedJob(importJobId)
  const scope = readLibraryScope(host.params)
  const scopeQuery = libraryScopeQuery(scope)
  const onScope = (next: LibraryScopeState) =>
    host.update((params) => {
      Object.entries(libraryScopeUpdates(next)).forEach(([key, value]) => {
        if (value) params.set(key, value)
        else params.delete(key)
      })
    })
  const view = useLibraryView()
  // The page lists the playlists of the library it is scoped to.
  const library = playlistLibraryForView(view) ?? 'tracks'
  const imports = listsImportedPlaylists(library)
  const supportsCollections = library === 'albums' || library === 'films'
  const selectedTypes = PlaylistBrowseQuerySchema.shape.types.safeParse(
    host.params.get('types') ?? undefined,
  ).data
  const collectionOnly = Boolean(
    selectedTypes?.length &&
    selectedTypes.every((type) => type === 'collection' || type === 'series'),
  )
  const collections =
    supportsCollections &&
    (host.params.get('directory') === 'collections' || collectionOnly)
  const directory = usePlaylistDirectoryFilters(host, library, collections)
  const folderQuery = usePlaylistFolders(library, !collections)
  const tree = folderQuery.data
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [located, setLocated] = useState<string | null>(null)
  const folderDialogs = useDialogDrafts<{
    dialog: DirectoryFolderDialog
    library: typeof library
  }>()
  function openFolderDialog(dialog: DirectoryFolderDialog) {
    folderDialogs.open({ dialog, library })
  }
  const names = useDialogDrafts<
    {
      anchor: { current: HTMLElement }
      library: typeof library
    } & (
      | { mode: 'create'; folderId: string }
      | { mode: 'rename'; playlist: PlaylistSummary }
    )
  >()
  const focusedFolder =
    tree?.folders.find((folder) => folder.id === located)?.id ?? null
  const folderLocation = host.params.get('folder')
  const folderLocationHandled = useRef<string | null>(null)
  const directoryScroller = useRef<HTMLDivElement | null>(null)
  const [reveal, setReveal] = useState<string | null>(null)
  const importHref = scopedHref(
    '/imports/spotify-playlists',
    view === 'album' ? 'album' : 'track',
  )
  const playlistColumns = playlistColumnsFor(library, true)
  const [savedView, setView] = useNestedMediaView(
    `playlists-${library}`,
    'table',
  )
  const presentation = parseBrowseView(host.params.get('view'), savedView)
  const phone = usePhoneWidth()
  // The directory uses inline row controls even below a card's metadata.
  const phonePlayback = phone && playableLibrary(library)
  const [density, setDensity] = useNestedGridDensity(
    'album',
    host.params.get('density'),
  )
  const collectionTypes =
    library === 'albums' ? ['collection', 'series'] : ['collection']
  const collectionHref = scopedHref(
    library === 'albums'
      ? '/playlists?directory=collections&libraryScope=all'
      : '/playlists?directory=collections',
    view,
  )
  const label = collections ? 'Collections & series' : 'Playlists'
  const sortOptions = playlistColumns.flatMap((column) =>
    column.sortable ? [{ key: column.key, label: column.label }] : [],
  )
  const requested = PlaylistBrowseSortSchema.safeParse(
    host.params.get('sortBy'),
  ).data
  const sortBy =
    sortOptions.find((option) => option.key === requested)?.key ?? 'name'
  const filterColumns = playlistColumns.map(({ key, label }) => ({
    key,
    label,
  }))
  const active = filterColumns.filter(({ key }) => directory.summary(key))
  const actions = useLibraryPlaylistActions()
  const newPlaylistButton = useRef<HTMLButtonElement>(null)
  const [outcome, setOutcome] = useState<{
    id: string
    message: string
  } | null>(null)
  const inspector = useDetailInspector()
  const selectedId =
    inspector?.root?.kind === 'collection' ||
    inspector?.root?.kind === 'playlist' ||
    inspector?.root?.kind === 'library-playlist'
      ? inspector.root.id
      : null
  // A new key, so the PL-50 default columns apply to choices saved before.
  const columns = useTableColumns(
    `playlist-directory-${library}`,
    playlistColumns,
    { reorder: true },
  )
  const eligibleOnly = imports && host.params.get('eligibleOnly') === 'true'
  const setEligibleOnly = (checked: boolean) =>
    host.update((params) => {
      if (checked) params.set('eligibleOnly', 'true')
      else params.delete('eligibleOnly')
    })
  const collectionTypeFilters = directory.filters.types?.filter(
    (type) => type === 'collection' || type === 'series',
  )
  const filters: Record<string, string> = {
    ...(eligibleOnly ? { eligibleOnly: 'true' } : {}),
    ...(q && !collections ? { playlistFolderLibrary: library } : {}),
    q,
    library,
    ...directory.params,
    ...scopeQuery,
    ...(collections
      ? {
          includeCollections: 'true',
          types: JSON.stringify(
            collectionTypeFilters?.length
              ? collectionTypeFilters
              : collectionTypes,
          ),
        }
      : {}),
  }
  const filtered = Boolean(
    q ||
    active.length ||
    eligibleOnly ||
    directory.filters.filters?.length ||
    libraryScopeFilterCount(scope),
  )
  const hierarchy = !collections && !filtered && Boolean(tree?.folders.length)
  useEffect(() => {
    if (!folderLocation) {
      folderLocationHandled.current = null
      return
    }
    if (!hierarchy || folderLocationHandled.current === folderLocation) return
    const path = directoryFolderPath(tree, folderLocation)
    if (!path.length) return
    folderLocationHandled.current = folderLocation
    setLocated(folderLocation)
    setExpanded(
      (previous) => new Set([...previous, ...path.map((folder) => folder.id)]),
    )
    setReveal(folderLocation)
  }, [folderLocation, hierarchy, tree])
  useEffect(() => {
    if (!reveal || !hierarchy) return
    const frame = requestAnimationFrame(() => {
      const heading = directoryScroller.current?.querySelector(
        `[data-directory-folder="${CSS.escape(reveal)}"]`,
      )
      heading?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      setReveal(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [reveal, hierarchy])
  const request: PlaylistDirectoryScope = {
    apiBaseUrl,
    filters,
    sortBy,
    direction,
  }
  const countOptions = browseCountOptions({
    apiBaseUrl,
    collection: 'playlists',
    params: new URLSearchParams(filters),
  })
  const count = useQuery({ ...countOptions, enabled: hierarchy })
  const {
    window: query,
    isCounting,
    countError,
    retryCount,
  } = useCountedVirtualTable({
    enabled: !hierarchy,
    performanceScreen: 'playlists',
    presentation: { view: presentation, mediaType: 'album', density },
    queryKey: [
      'playlists',
      'browse',
      filters,
      sortBy,
      direction,
      ...(collections ? [columns.visible('source')] : []),
    ],
    countKey: countOptions.queryKey,
    loadCount: (signal) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/browse-count?${new URLSearchParams(filters)}`,
        BrowseCountSchema,
        { signal },
      ),
    loadPage: (page, size, signal) =>
      playlistDirectoryPage(
        request,
        page,
        size,
        signal,
        collections && columns.visible('source')
          ? { includeSources: 'true' }
          : undefined,
      ),
  })
  const attachVirtualScroller = query.scroller
  const attachScroller = useCallback(
    (element: HTMLDivElement | null) => {
      directoryScroller.current = element
      attachVirtualScroller(element)
    },
    [attachVirtualScroller],
  )
  const folderWindow = usePlaylistDirectoryWindow(
    hierarchy ? tree : undefined,
    expanded,
    count.data?.totalCount,
    request,
    presentation,
    query,
  )
  const remove = useMutation({
    mutationFn: (playlist: PlaylistSummary) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/${encodeURIComponent(playlist.id)}`,
        PlaylistRemovalSchema,
        { method: 'DELETE' },
      ),
    onMutate: () => setOutcome(null),
    onSuccess: async (result, playlist) => {
      forgetLibraryAddition(client, {
        kind: 'playlist',
        catalogId: playlist.id,
      })
      setOutcome({
        id: playlist.id,
        message: `Removed ${playlist.name} and ${formatItemCount(result.removedTracks, TRACKS)}.`,
      })
      await invalidatePlaylists(client)
    },
  })
  function sort(key: PlaylistBrowseSort) {
    directory.update({
      sortBy: key,
      direction: sortBy === key && direction === 'asc' ? 'desc' : 'asc',
    })
  }
  const selectionParams = { ...filters, sortBy, direction }
  const selectionTable: BrowseSelectionTable = `${library}/playlists`
  const hierarchicalRows = folderWindow.groups.flatMap((group) =>
    group.kind === 'items'
      ? group.slots.flatMap(({ item }) =>
          item?.directoryPosition === undefined
            ? []
            : [{ index: item.directoryPosition, id: item.id }],
        )
      : [],
  )
  const selection = useBrowseSelection({
    identity: JSON.stringify([selectionTable, presentation, selectionParams]),
    request: { table: selectionTable, query: selectionParams },
    rows: hierarchy
      ? hierarchicalRows
      : query.slots.flatMap(({ index, item }) =>
          item ? [{ index, id: item.id }] : [],
        ),
    visible:
      !hierarchy && query.visibleDataEnd > query.firstVisibleDataIndex
        ? [query.firstVisibleDataIndex, query.visibleDataEnd - 1]
        : null,
    total: hierarchy
      ? count.data?.totalCount
      : query.hasTotal
        ? query.total
        : undefined,
  })
  const checkedVisible = folderWindow.visible.filter(({ index, id }) =>
    selection.has(index, id),
  )
  const sorting = { sortBy, direction, onSort: sort } satisfies {
    sortBy: PlaylistBrowseSort
    direction: 'asc' | 'desc'
    onSort: typeof sort
  }
  const shown = columns.order(
    playlistColumns.filter((column) => columns.visible(column.key)),
  )
  const layout = columns.layout([
    rowSelectionWidth,
    ...shown.map((column) => column.key),
  ])
  function toggleFolder(id: string) {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function locateFolder(id: string) {
    setLocated(id)
    setExpanded(
      (previous) =>
        new Set([
          ...previous,
          ...directoryFolderPath(tree, id).map((folder) => folder.id),
        ]),
    )
  }
  function playlistFolderId(playlist: PlaylistSummary) {
    const target = directoryPlaylistTarget(playlist)
    if (!target || target.origin === 'folder') return null
    return playlistParent(tree, target.origin, playlist.id)
  }
  function playlistFolderLink(playlist: PlaylistSummary) {
    if (!filtered || collections) return
    const id = playlistFolderId(playlist)
    if (!id) return
    const path = playlistFolderPath(tree, id)
    return (
      <Link
        className="ds-cell-sub ds-truncate"
        title={path}
        href={playlistFolderDirectoryHref(view, id, host.params)}
        prefetch={false}
      >
        {path}
      </Link>
    )
  }
  function managementItems(playlist: PlaylistSummary) {
    const target = directoryPlaylistTarget(playlist)
    const existing =
      playlist.origin === 'library'
        ? playlistRowMenuItems(playlist, library, {
            rename: (anchor) => {
              names.open({
                mode: 'rename',
                anchor: { current: anchor },
                playlist,
                library,
              })
            },
            remove: () =>
              void actions.remove({
                ...playlist,
                library,
                type: playlist.type === 'smart' ? 'smart' : 'playlist',
              }),
          })
        : []
    return target
      ? [
          {
            label: 'Move to folder…',
            onSelect: () =>
              openFolderDialog({
                action: 'move',
                target,
                parentId: playlistFolderId(playlist),
              }),
          },
          ...existing,
        ]
      : existing
  }
  function phoneMenu(playlist: PlaylistSummary) {
    const items = managementItems(playlist)
    return phonePlayback && items.length ? (
      <RowMoreMenu title={playlist.name} items={items} />
    ) : undefined
  }
  function rowActions(playlist: PlaylistSummary) {
    return (
      <>
        {!phonePlayback && playlist.origin !== 'collection' && (
          <PlaylistRowMenu row={playlist} items={managementItems(playlist)} />
        )}
        {playlist.source && outcome?.id !== playlist.id && (
          <ConfirmAction
            variant="ghost"
            size="xs"
            icon
            confirmVariant="danger"
            ariaLabel={`Remove ${playlist.name}`}
            title={`Remove ${playlist.name}`}
            question={`Remove ${playlist.name}?`}
            details="Its tracks that are in no other playlist are removed too. Albums stay in the library."
            confirmLabel="Remove"
            disabled={remove.isPending && remove.variables.id === playlist.id}
            feedback={
              remove.variables?.id === playlist.id
                ? mutationFeedback(remove, {
                    pending: 'Removing…',
                    success: 'Removed',
                    error: 'Removal failed · retry',
                  })
                : undefined
            }
            onConfirm={() => remove.mutate(playlist)}
          >
            <Trash2 className="ds-i" aria-hidden="true" />
          </ConfirmAction>
        )}
      </>
    )
  }
  function renderCard(playlist: PlaylistSummary) {
    if (presentation === 'table') return null
    const target = playlistDestination(playlist, library)
    const folder = playlistFolderLink(playlist)
    return (
      <NestedMediaCard
        kind={target.kind}
        {...(playlist.type === 'smart'
          ? {
              href: smartPlaylistHref(
                library,
                playlist.id,
                playlist.view ?? {},
              ),
            }
          : { id: playlist.id })}
        mediaType={target.mediaType ?? 'album'}
        view={presentation}
        title={playlist.name}
        artworkUrl={playlist.artworkUrl}
        subtitle={
          <>
            {[
              playlistTypeLabel(playlist),
              playlist.collection?.series?.type,
              playlist.inLibrary === false ? 'Outside library' : null,
            ]
              .filter(Boolean)
              .join(' · ')}
            {folder && <> · {folder}</>}
          </>
        }
        metadata={
          <PlaylistColumnValue
            column="count"
            playlist={playlist}
            library={library}
          />
        }
        actions={
          <>
            <PlaylistRowPlayback
              playlist={playlist}
              library={library}
              more={phoneMenu(playlist)}
            />
            {rowActions(playlist)}
          </>
        }
      />
    )
  }
  function renderTableRow(playlist: PlaylistSummary, index: number, depth = 0) {
    const position = hierarchy ? playlist.directoryPosition : index
    return (
      <TableRow
        key={playlist.id}
        aria-rowindex={hierarchy ? undefined : index + 2}
        style={{ height: query.rowHeight }}
        {...(position === undefined
          ? {}
          : browseSelectableRow(selection, position, playlist.id))}
        selected={
          playlist.id === selectedId ||
          (position !== undefined && selection.has(position, playlist.id))
        }
      >
        <TableCell sticky={0}>
          {position !== undefined && (
            <BrowseSelectRow
              selection={selection}
              index={position}
              id={playlist.id}
              title={playlist.name}
            />
          )}
        </TableCell>
        {shown.map((column) =>
          column.key === 'name' ? (
            <TableCell key={column.key} sticky={rowSelectionWidth} stickyEdge>
              <div style={folderIndent(depth)}>
                <PlaylistNameCell
                  playlist={playlist}
                  library={library}
                  more={phoneMenu(playlist)}
                  actions={rowActions(playlist)}
                  notes={playlistFolderLink(playlist)}
                />
              </div>
            </TableCell>
          ) : (
            <TableCell
              key={column.key}
              align={playlistNumericColumns.has(column.key) ? 'end' : undefined}
            >
              <PlaylistColumnValue
                column={column.key}
                playlist={playlist}
                library={library}
              />
            </TableCell>
          ),
        )}
      </TableRow>
    )
  }
  function renderFolder(
    folder: NonNullable<typeof tree>['folders'][number],
    near: boolean,
    playlistCount?: number,
  ) {
    return (
      <DirectoryFolderHeading
        folder={folder}
        expanded={expanded.has(folder.id)}
        selected={focusedFolder === folder.id}
        showCount={near}
        playlistCount={playlistCount}
        onToggle={() => toggleFolder(folder.id)}
        onLocate={() => locateFolder(folder.id)}
        onNewPlaylist={(anchor) => {
          names.open({
            mode: 'create',
            anchor: { current: anchor },
            folderId: folder.id,
            library,
          })
        }}
        onDialog={openFolderDialog}
      />
    )
  }
  function emptyFolder(folderId: string) {
    const folder = tree?.folders.find(({ id }) => id === folderId)
    if (!folder) return null
    return (
      <div className="playlist-folder-empty">
        <span className="ds-muted">No playlists in this folder.</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => openFolderDialog({ action: 'fill', folder })}
        >
          Move playlists here
        </Button>
      </div>
    )
  }
  const empty = filtered
    ? collections
      ? 'No collections or series match.'
      : 'No playlists match.'
    : collections
      ? 'No collections or series.'
      : 'No playlists.'
  const folderErrors = folderWindow.groups.flatMap((group) =>
    group.kind === 'items' ? group.retry : [],
  )
  const hierarchyBusy = folderWindow.groups.some(
    (group) => group.kind === 'items' && group.busy,
  )
  const hasGroup = folderWindow.groups.some((group) => group.kind === 'folder')
  const anyExpanded = tree?.folders.some((folder) => expanded.has(folder.id))
  const total = hierarchy ? count.data?.totalCount : query.total
  const knownCount = hierarchy ? count.data !== undefined : !isCounting
  const failedCount = hierarchy ? count.isError : countError
  return (
    <ResultSection
      className="browse-workspace"
      identity={JSON.stringify([filters, sortBy, direction])}
      result={
        hierarchy
          ? { isFetching: hierarchyBusy, isError: folderErrors.length > 0 }
          : query
      }
    >
      <PageHead
        title={label}
        actions={
          <>
            {!collections && (
              <Button
                type="button"
                onClick={() =>
                  openFolderDialog({
                    action: 'create',
                    parentId: focusedFolder,
                  })
                }
              >
                <FolderPlus className="ds-i" data-size="sm" aria-hidden />
                New folder
              </Button>
            )}
            {!collections && (
              <Button
                ref={newPlaylistButton}
                type="button"
                popoverTarget={newPlaylistId}
                aria-haspopup="dialog"
                aria-controls={newPlaylistId}
              >
                <Plus className="ds-i" data-size="sm" aria-hidden />
                New playlist
              </Button>
            )}
            {library === 'albums' && (
              <span className="ds-actions">
                <DiscogsListImport
                  onQueued={setImportJobId}
                  disabled={receipt.active}
                />
                <SubmittedJobIndicator
                  receipt={receipt}
                  name="Discogs list import"
                />
              </span>
            )}
            {imports && !collections && (
              <>
                <Button asChild>
                  <Link href={scopedHref('/playlists/search', view)}>
                    Find public playlists
                  </Link>
                </Button>
                <Button asChild>
                  <Link href={importHref}>Import playlists</Link>
                </Button>
              </>
            )}
          </>
        }
      />
      {!collections && (
        <PlaylistNamePopover
          id={newPlaylistId}
          mode="create"
          anchor={newPlaylistButton}
          folderDestination={{ library, initialFolderId: focusedFolder }}
          onSubmit={(name, id) => actions.create(library, name, id)}
        />
      )}
      {names.drafts.map(({ key, value }) => (
        <PlaylistNamePopover
          key={key}
          mode={value.mode}
          anchor={value.anchor}
          showOnMount
          sheet
          initialName={
            value.mode === 'rename' ? value.playlist.name : undefined
          }
          folderDestination={
            value.mode === 'create'
              ? { library: value.library, initialFolderId: value.folderId }
              : undefined
          }
          onSubmit={async (name, id) => {
            if (value.mode === 'rename') {
              await actions.rename(
                {
                  id: value.playlist.id,
                  name: value.playlist.name,
                  library: value.library,
                },
                name,
              )
            } else {
              await actions.create(value.library, name, id)
              if (id && names.latest(key) && value.library === library)
                locateFolder(id)
            }
          }}
          onOpenChange={(open) => {
            if (!open) names.close(key)
          }}
        />
      ))}
      {folderDialogs.drafts.map(
        ({ key, value: { dialog: folderDialog, library: source } }) => (
          <PlaylistDirectoryFolderDialog
            key={key}
            dialog={folderDialog}
            library={source}
            tree={source === library ? tree : undefined}
            scope={request}
            onClose={() => folderDialogs.close(key)}
            onSuccess={(id) => {
              folderDialogs.close(key)
              if (folderDialog.action === 'move-selection')
                selection.complete(null)
              if (!folderDialogs.latest(key) || source !== library) {
                if (id) setExpanded((previous) => new Set([...previous, id]))
                return
              }
              if (id) {
                locateFolder(id)
                setReveal(id)
              } else setLocated(null)
            }}
          />
        ),
      )}
      <div className="sec-notices">
        {((!hierarchy && query.isError) || folderErrors.length > 0) && (
          <Notice
            tone="danger"
            action={
              <ReadButton
                size="xs"
                read={() =>
                  hierarchy
                    ? Promise.all(folderErrors.map((retry) => retry()))
                    : query.retry()
                }
              >
                Retry
              </ReadButton>
            }
          >
            {collections
              ? 'Could not load collections and series.'
              : 'Could not load playlists.'}
          </Notice>
        )}
        {!collections && folderQuery.isError && (
          <Notice
            tone="danger"
            action={
              <ReadButton size="xs" read={() => folderQuery.refetch()}>
                Retry
              </ReadButton>
            }
          >
            Could not load folders.
          </Notice>
        )}
        {remove.isError && (
          <Notice tone="danger">
            {errorMessage(remove.error, 'Could not remove the playlist.')}
          </Notice>
        )}
        {outcome && <Notice>{outcome.message}</Notice>}
      </div>
      {(hasGroup || supportsCollections) && (
        <FilterLine>
          {hasGroup && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() =>
                setExpanded(
                  anyExpanded
                    ? new Set()
                    : new Set(tree?.folders.map(({ id }) => id)),
                )
              }
            >
              {anyExpanded ? (
                <ChevronDown className="ds-i" aria-hidden="true" />
              ) : (
                <ChevronRight className="ds-i" aria-hidden="true" />
              )}
              {anyExpanded ? 'Collapse all' : 'Expand all'}
            </Button>
          )}
          {supportsCollections && (
            <Button asChild variant="ghost" size="xs">
              <Link
                href={
                  collections ? scopedHref('/playlists', view) : collectionHref
                }
              >
                {collections ? (
                  <ListMusic className="ds-i" aria-hidden="true" />
                ) : (
                  <Library className="ds-i" aria-hidden="true" />
                )}
                {collections ? 'Back to playlists' : 'Collections & series'}
              </Link>
            </Button>
          )}
        </FilterLine>
      )}
      {active.length > 0 ||
      eligibleOnly ||
      q ||
      directory.filters.filters?.length ? (
        <PlaylistFilterChips active={active} state={directory}>
          {q && (
            <BrowseFilterPill
              removeLabel="Remove search"
              onRemove={() => directory.update({ q: undefined })}
            >
              Search · {q}
            </BrowseFilterPill>
          )}
          {eligibleOnly && (
            <BrowseSourceFilterPill onRemove={() => setEligibleOnly(false)} />
          )}
          <BrowseFilterChips
            fields={playlistSearchFields}
            filters={directory.filters.filters ?? []}
            onChange={(next) =>
              directory.update({
                filters: next.length ? JSON.stringify(next) : undefined,
              })
            }
          />
        </PlaylistFilterChips>
      ) : null}
      <BrowseToolbar
        search={
          <PlaylistDirectorySearch
            library={library}
            directory={directory}
            identity={JSON.stringify([filters, sortBy, direction])}
            params={{
              ...scopeQuery,
              ...(collections
                ? { includeCollections: 'true', types: filters.types }
                : {}),
            }}
          />
        }
        sort={{
          key: sortBy,
          direction,
          options: sortOptions,
          onChange: sort,
          onDirectionChange: (next) => directory.update({ direction: next }),
        }}
        view={presentation}
        onViewChange={(next) => {
          setView(next)
          directory.update({ view: next })
        }}
        density={{
          value: density,
          onChange: (next) => {
            setDensity(next)
            directory.update({ density: next })
          },
        }}
        libraryScope={{ value: scope, onChange: onScope }}
        count={
          failedCount ? (
            <ReadButton
              size="xs"
              read={hierarchy ? () => count.refetch() : retryCount}
            >
              Retry count
            </ReadButton>
          ) : knownCount && total !== undefined ? (
            formatItemCount(
              total,
              collections ? { one: 'result', other: 'results' } : PLAYLISTS,
            )
          ) : (
            <Skeleton width={80} height={12} />
          )
        }
        countAction={
          presentation === 'table' && (
            <BrowseSelectAllMatching
              selection={selection}
              noun={collections ? undefined : PLAYLISTS}
            />
          )
        }
        end={presentation === 'table' && columns.controls}
        filterCount={
          active.length +
          Number(eligibleOnly) +
          (directory.filters.filters?.length ?? 0) +
          Number(Boolean(q))
        }
        filters={
          <>
            {imports && (
              <BrowseSourceFilter
                checked={eligibleOnly}
                onChange={setEligibleOnly}
              />
            )}
            <PlaylistFilterSection
              columns={filterColumns}
              state={directory}
              imports={imports}
            />
            {presentation === 'table' && (
              <BrowseColumnsSection>{columns.options}</BrowseColumnsSection>
            )}
          </>
        }
      />
      {presentation === 'table' ? (
        <SecondaryTableScroll
          ref={attachScroller}
          onScroll={query.onScroll}
          role="region"
          aria-label={label}
          aria-busy={hierarchy ? hierarchyBusy : query.isFetching}
        >
          <table
            className="ds-table playlist-folder-table"
            aria-label={label}
            aria-rowcount={
              !hierarchy && query.hasTotal ? query.total + 1 : undefined
            }
            {...layout.table}
          >
            {layout.colgroup}
            <TableHeader>
              <TableRow>
                <TableHead sticky={0}>
                  {hierarchy ? (
                    <BrowseSelectionCheckbox
                      aria-label="Select visible rows"
                      checked={
                        checkedVisible.length > 0 &&
                        checkedVisible.length === folderWindow.visible.length
                      }
                      mixed={
                        checkedVisible.length > 0 &&
                        checkedVisible.length !== folderWindow.visible.length
                      }
                      disabled={!folderWindow.visible.length}
                      onChange={(event) => {
                        for (const { index, id } of folderWindow.visible) {
                          if (selection.has(index, id) !== event.target.checked)
                            selection.toggle(index, id, false)
                        }
                      }}
                    />
                  ) : (
                    <BrowseSelectVisible selection={selection} />
                  )}
                </TableHead>
                {shown.map((column) =>
                  column.key === 'savedView' || column.key === 'seriesType' ? (
                    <TableHead
                      key={column.key}
                      resizer={columns.resizer(column.key)}
                    >
                      <div className="secondary-table-heading">
                        <span>{column.label}</span>
                        <PlaylistHeaderFilter
                          column={{ key: column.key, label: column.label }}
                          state={directory}
                          imports={imports}
                        />
                      </div>
                    </TableHead>
                  ) : !column.sortable ? (
                    <TableHead key={column.key}>
                      <span className="sr-only">{column.label}</span>
                    </TableHead>
                  ) : (
                    <SecondaryTableHead
                      key={column.key}
                      sortKey={column.key}
                      label={column.label}
                      align={
                        playlistNumericColumns.has(column.key)
                          ? 'end'
                          : undefined
                      }
                      sticky={
                        column.key === 'name' ? rowSelectionWidth : undefined
                      }
                      stickyEdge={column.key === 'name'}
                      resizer={columns.resizer(column.key)}
                      filter={
                        <PlaylistHeaderFilter
                          column={column}
                          state={directory}
                          imports={imports}
                        />
                      }
                      {...sorting}
                    />
                  ),
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {!hierarchy && query.hasTotal && query.total === 0 && (
                <TableState colSpan={1 + columns.count}>
                  {!filtered && imports && !collections ? (
                    <>
                      No playlists.{' '}
                      <Link href={importHref}>Import playlists</Link>
                    </>
                  ) : (
                    empty
                  )}
                </TableState>
              )}
              {hierarchy ? (
                folderWindow.groups.map((group) => {
                  if (group.kind === 'folder') {
                    const { folder } = group
                    return (
                      <TableRow
                        key={`folder-${folder.id}`}
                        className="playlist-folder-row"
                      >
                        {shown.map((column) =>
                          column.key === 'name' ? (
                            <TableCell
                              key={column.key}
                              colSpan={2}
                              sticky={0}
                              stickyEdge
                            >
                              <div style={folderIndent(group.depth)}>
                                {renderFolder(folder, group.near)}
                              </div>
                            </TableCell>
                          ) : (
                            <TableCell key={column.key}>
                              {column.key === 'type' && 'Folder'}
                              {column.key === 'savedView' &&
                                formatItemCount(group.playlistCount, PLAYLISTS)}
                            </TableCell>
                          ),
                        )}
                      </TableRow>
                    )
                  }
                  if (group.emptyFolder && group.parentId)
                    return (
                      <TableRow key={`contents-${group.parentId}`}>
                        <TableCell sticky={0} />
                        <TableCell colSpan={columns.count}>
                          <div style={folderIndent(group.depth)}>
                            {emptyFolder(group.parentId)}
                          </div>
                        </TableCell>
                      </TableRow>
                    )
                  return (
                    <SecondaryVirtualRows
                      key={`contents-${group.parentId ?? 'root'}`}
                      window={{ ...group, rowHeight: query.rowHeight }}
                      colSpan={1 + columns.count}
                      renderRow={(playlist, index) =>
                        renderTableRow(playlist, index, group.depth)
                      }
                    />
                  )
                })
              ) : (
                <SecondaryVirtualRows
                  window={query}
                  colSpan={1 + columns.count}
                  renderRow={(playlist, index) =>
                    renderTableRow(playlist, index)
                  }
                />
              )}
            </TableBody>
          </table>
        </SecondaryTableScroll>
      ) : hierarchy ? (
        <div
          ref={attachScroller}
          onScroll={query.onScroll}
          className="browse-scroller playlist-folder-gallery"
          role="region"
          aria-label={label}
          aria-busy={hierarchyBusy}
          tabIndex={0}
          data-inspector-scroll=""
        >
          {folderWindow.groups.map((group) => {
            if (group.kind === 'folder')
              return (
                <div
                  key={`folder-${group.folder.id}`}
                  className="playlist-folder-row"
                  style={folderIndent(group.depth)}
                >
                  {renderFolder(group.folder, group.near, group.playlistCount)}
                </div>
              )
            return (
              <div
                key={`contents-${group.parentId ?? 'root'}`}
                className="playlist-folder-group"
                style={folderIndent(group.depth)}
              >
                {group.emptyFolder && group.parentId ? (
                  emptyFolder(group.parentId)
                ) : (
                  <NestedMediaCards
                    inline
                    window={{
                      ...query,
                      ...group,
                      height: group.window.height,
                      hasTotal: group.known !== undefined,
                    }}
                    view={presentation}
                    mediaType="album"
                    label={label}
                    renderItem={renderCard}
                  />
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <NestedMediaCards
          window={query}
          view={presentation}
          mediaType="album"
          label={label}
          busy={query.isFetching}
          empty={empty}
          renderItem={renderCard}
        />
      )}
      {presentation === 'table' && (
        <BrowseSelectionFooter
          selection={selection}
          identityLabel={collections ? 'Collection' : 'Playlist'}
          actions={
            !collections && (
              <Button
                type="button"
                onClick={() =>
                  openFolderDialog({
                    action: 'move-selection',
                    count: selection.count,
                    resolve: selection.resolve,
                  })
                }
              >
                Move to folder
              </Button>
            )
          }
        />
      )}
      <ResultLineSlot place="content" />
    </ResultSection>
  )
}
