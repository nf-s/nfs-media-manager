'use client'

import {
  BrowseSourceFilter,
  BrowseSourceFilterPill,
} from './browse-source-filter'

import { useTableBrowseSelection } from '@/hooks/useTableBrowseSelection'
import {
  BrowseSelectAllMatching,
  BrowseSelectRow,
  BrowseSelectVisible,
  BrowseSelectionFooter,
  browseSelectableRow,
} from '@/components/browse-selection'
import { rowSelectionWidth } from '@/components/merge-bar'

import { ResultSection } from './result-feedback'

import { ReadButton } from '@/components/read-button'
import { forgetLibraryAddition } from '@/hooks/use-library-addition'
import Link from 'next/link'
import { useDeferredValue, useId, useRef, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { BrowseCountSchema } from '@repo/schemas/browse'
import {
  PlaylistBrowsePageSchema,
  PlaylistRemovalSchema,
  type PlaylistBrowseSort,
  type PlaylistSummary,
} from '@repo/schemas/tracks'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import {
  PageHead,
  Toolbar,
  ToolbarCount,
  ToolbarEnd,
} from '@repo/ui/components/ds/toolbar'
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
  SecondaryTableSearch,
  SecondaryVirtualRows,
  useTableColumns,
} from './secondary-table'
import { ConfirmAction } from './confirm-action'
import { useCountedVirtualTable } from '@/hooks/useVirtualTable'
import { usePageBrowse } from '@/hooks/useBrowseHost'
import {
  libraryScopeFilterCount,
  libraryScopeQuery,
  libraryScopeUpdates,
  readLibraryScope,
  type LibraryScopeState,
} from '@/utils/library-scope'
import BrowseFilterPanel from './browse-filter-panel'
import {
  LibraryScopeSections,
  LibraryScopeToggle,
} from './library-scope-controls'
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
  PlaylistRowMenu,
  playlistRowKind,
  playlistRowMenuItems,
} from './playlist-directory-cells'
import {
  PlaylistColumnValue,
  PlaylistNameCell,
  playlistColumnsFor,
  playlistNumericColumns,
} from './playlist-table-cells'
import {
  listsImportedPlaylists,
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

type Direction = 'asc' | 'desc'

const PLAYLISTS = { one: 'playlist', other: 'playlists' }
const TRACKS = { one: 'track', other: 'tracks' }
/** Room for the row's menu or remove button. */
const ACTIONS_WIDTH = 44

export default function PlaylistsWorkspace() {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const [sortBy, setSortBy] = useState<PlaylistBrowseSort>('name')
  const [direction, setDirection] = useState<Direction>('asc')
  const [search, setSearch] = useState('')
  const q = useDeferredValue(search.trim())
  const host = usePageBrowse('playlists')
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
  const directory = usePlaylistDirectoryFilters(host, library)
  const importHref = scopedHref(
    '/imports/spotify-playlists',
    view === 'album' ? 'album' : 'track',
  )
  const playlistColumns = playlistColumnsFor(library)
  const filterColumns = playlistColumns.flatMap(({ key, label }) =>
    key === 'actions' ? [] : [{ key, label }],
  )
  const active = filterColumns.filter(({ key }) => directory.summary(key))
  const actions = useLibraryPlaylistActions()
  const newPlaylistId = useId()
  const newPlaylistButton = useRef<HTMLButtonElement>(null)
  const renameAnchor = useRef<HTMLElement | null>(null)
  const [renaming, setRenaming] = useState<PlaylistSummary | null>(null)
  const [outcome, setOutcome] = useState<{
    id: string
    message: string
  } | null>(null)
  const inspector = useDetailInspector()
  const selectedId =
    inspector?.root?.kind === 'playlist' ||
    inspector?.root?.kind === 'library-playlist'
      ? inspector.root.id
      : null
  // A new key, so the PL-50 default columns apply to choices saved before.
  const columns = useTableColumns('playlist-directory', playlistColumns)
  const eligibleOnly = imports && host.params.get('eligibleOnly') === 'true'
  const setEligibleOnly = (checked: boolean) =>
    host.update((params) => {
      if (checked) params.set('eligibleOnly', 'true')
      else params.delete('eligibleOnly')
    })
  const filters = {
    ...(eligibleOnly ? { eligibleOnly: 'true' } : {}),
    q,
    library,
    ...directory.params,
    ...scopeQuery,
  }
  const {
    window: query,
    isCounting,
    countError,
    retryCount,
  } = useCountedVirtualTable({
    performanceScreen: 'playlists',
    queryKey: ['playlists', 'browse', filters, sortBy, direction],
    countKey: ['playlists', 'browse-count', filters],
    loadCount: (signal) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/browse-count?${new URLSearchParams(filters)}`,
        BrowseCountSchema,
        { signal },
      ),
    loadPage: (page, size, signal) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/browse-page?${new URLSearchParams({ ...filters, sortBy, direction, page: String(page), size: String(size) })}`,
        PlaylistBrowsePageSchema,
        { signal },
      ),
  })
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
    if (sortBy === key) setDirection(direction === 'asc' ? 'desc' : 'asc')
    else {
      setSortBy(key)
      setDirection('asc')
    }
  }
  const selection = useTableBrowseSelection(
    `${library}/playlists`,
    new URLSearchParams({ ...filters, sortBy, direction }),
    query,
  )
  const sorting = { sortBy, direction, onSort: sort }
  const shown = playlistColumns.filter((column) => columns.visible(column.key))
  const layout = columns.layout([
    rowSelectionWidth,
    ...shown.map((column) =>
      column.key === 'actions' ? ACTIONS_WIDTH : column.key,
    ),
  ])
  return (
    <ResultSection
      className="sec-page"
      identity={JSON.stringify([filters, sortBy, direction])}
      result={query}
    >
      <PageHead
        title="Playlists"
        actions={
          <>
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
            {imports && (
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
      <PlaylistNamePopover
        id={newPlaylistId}
        mode="create"
        anchor={newPlaylistButton}
        onSubmit={(name) => actions.create(library, name)}
      />
      {renaming && (
        <PlaylistNamePopover
          key={renaming.id}
          mode="rename"
          anchor={renameAnchor}
          initialName={renaming.name}
          showOnMount
          sheet
          onSubmit={(name) => actions.rename({ ...renaming, library }, name)}
          onOpenChange={(open) => {
            if (!open) setRenaming(null)
          }}
        />
      )}
      <div className="sec-notices">
        {query.isError && (
          <Notice
            tone="danger"
            action={
              <ReadButton size="xs" read={query.retry}>
                Retry
              </ReadButton>
            }
          >
            Could not load playlists.
          </Notice>
        )}
        {remove.isError && (
          <Notice tone="danger">
            {errorMessage(remove.error, 'Could not remove the playlist.')}
          </Notice>
        )}
        {outcome && <Notice>{outcome.message}</Notice>}
      </div>
      <PlaylistFilterChips active={active} state={directory}>
        {eligibleOnly && (
          <BrowseSourceFilterPill onRemove={() => setEligibleOnly(false)} />
        )}
      </PlaylistFilterChips>
      <Toolbar>
        <SecondaryTableSearch
          label="Search playlists"
          value={search}
          maxLength={200}
          onChange={setSearch}
        />
        <ToolbarCount>
          {countError ? (
            <ReadButton size="xs" read={retryCount}>
              Retry count
            </ReadButton>
          ) : !isCounting ? (
            formatItemCount(query.total, PLAYLISTS)
          ) : query.isPending ? (
            <Skeleton width={80} height={12} />
          ) : (
            'Counting playlists...'
          )}
        </ToolbarCount>
        <BrowseSelectAllMatching
          selection={selection}
          noun={{ one: 'playlist', other: 'playlists' }}
        />
        <ToolbarEnd>
          <LibraryScopeToggle value={scope} onChange={onScope} />
          <BrowseFilterPanel
            short
            count={
              active.length +
              libraryScopeFilterCount(scope) +
              Number(eligibleOnly)
            }
          >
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
            <LibraryScopeSections value={scope} onChange={onScope} />
          </BrowseFilterPanel>
          {columns.controls}
        </ToolbarEnd>
      </Toolbar>
      <SecondaryTableScroll
        ref={query.scroller}
        onScroll={query.onScroll}
        role="region"
        aria-label="Playlists"
        aria-busy={query.isFetching}
      >
        <table
          className="ds-table"
          aria-label="Playlists"
          aria-rowcount={query.hasTotal ? query.total + 1 : undefined}
          {...layout.table}
        >
          {layout.colgroup}
          <TableHeader>
            <TableRow>
              <TableHead sticky={0}>
                <BrowseSelectVisible selection={selection} />
              </TableHead>
              {shown.map((column) =>
                column.key === 'savedView' ? (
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
                      playlistNumericColumns.has(column.key) ? 'end' : undefined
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
            {query.hasTotal && query.total === 0 && (
              <TableState colSpan={1 + columns.count}>
                {q || active.length || libraryScopeFilterCount(scope) ? (
                  'No playlists match.'
                ) : imports ? (
                  <>
                    No playlists.{' '}
                    <Link href={importHref}>Import playlists</Link>
                  </>
                ) : (
                  'No playlists.'
                )}
              </TableState>
            )}
            <SecondaryVirtualRows
              window={query}
              colSpan={1 + columns.count}
              renderRow={(playlist, index) => {
                const kind = playlistRowKind(playlist)
                return (
                  <TableRow
                    key={playlist.id}
                    aria-rowindex={index + 2}
                    style={{ height: query.rowHeight }}
                    {...browseSelectableRow(selection, index, playlist.id)}
                    selected={
                      playlist.id === selectedId ||
                      selection.has(index, playlist.id)
                    }
                  >
                    <TableCell sticky={0}>
                      <BrowseSelectRow
                        selection={selection}
                        index={index}
                        id={playlist.id}
                        title={playlist.name}
                      />
                    </TableCell>
                    {shown.map((column) =>
                      column.key === 'actions' ? null : column.key ===
                        'name' ? (
                        <TableCell
                          key={column.key}
                          sticky={rowSelectionWidth}
                          stickyEdge
                        >
                          <PlaylistNameCell
                            playlist={playlist}
                            library={library}
                          />
                        </TableCell>
                      ) : (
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
                            playlist={playlist}
                            library={library}
                          />
                        </TableCell>
                      ),
                    )}
                    {columns.visible('actions') && (
                      <TableCell align="end">
                        {kind !== 'imported' && (
                          <PlaylistRowMenu
                            row={playlist}
                            items={playlistRowMenuItems(playlist, library, {
                              rename: (anchor) => {
                                renameAnchor.current = anchor
                                setRenaming(playlist)
                              },
                              remove: () =>
                                void actions.remove({ ...playlist, library }),
                            })}
                          />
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
                            disabled={
                              remove.isPending &&
                              remove.variables.id === playlist.id
                            }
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
                      </TableCell>
                    )}
                  </TableRow>
                )
              }}
            />
          </TableBody>
        </table>
      </SecondaryTableScroll>
      <BrowseSelectionFooter selection={selection} identityLabel="Playlist" />
      <ResultLineSlot place="content" />
    </ResultSection>
  )
}
