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
import { useRef, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { BrowseCountSchema } from '@repo/schemas/browse'
import {
  PlaylistBrowsePageSchema,
  PlaylistBrowseSortSchema,
  PlaylistRemovalSchema,
  type PlaylistBrowseSort,
  type PlaylistSummary,
} from '@repo/schemas/tracks'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { PageHead } from '@repo/ui/components/ds/toolbar'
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
/** Room for the row's menu or remove button. */
const ACTIONS_WIDTH = 44
// Keep the page's single trigger and its client-side portal linked across hydration.
const newPlaylistId = 'playlists-create'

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
  const directory = usePlaylistDirectoryFilters(host, library)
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
  const collections = library === 'albums' || library === 'films'
  const sortOptions = playlistColumns.flatMap((column) =>
    column.sortable ? [{ key: column.key, label: column.label }] : [],
  )
  const requested = PlaylistBrowseSortSchema.safeParse(
    host.params.get('sortBy'),
  ).data
  const sortBy =
    sortOptions.find((option) => option.key === requested)?.key ?? 'name'
  const filterColumns = playlistColumns.flatMap(({ key, label }) =>
    key === 'actions' ? [] : [{ key, label }],
  )
  const active = filterColumns.filter(({ key }) => directory.summary(key))
  const actions = useLibraryPlaylistActions()
  const newPlaylistButton = useRef<HTMLButtonElement>(null)
  const renameAnchor = useRef<HTMLElement | null>(null)
  const [renaming, setRenaming] = useState<PlaylistSummary | null>(null)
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
  const filters = {
    ...(collections ? { includeCollections: 'true' } : {}),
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
    presentation: { view: presentation, mediaType: 'album', density },
    queryKey: [
      'playlists',
      'browse',
      filters,
      sortBy,
      direction,
      ...(collections ? [columns.visible('source')] : []),
    ],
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
        `/api/v1/playlists/browse-page?${new URLSearchParams({ ...filters, ...(collections && columns.visible('source') ? { includeSources: 'true' } : {}), sortBy, direction, page: String(page), size: String(size) })}`,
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
    directory.update({
      sortBy: key,
      direction: sortBy === key && direction === 'asc' ? 'desc' : 'asc',
    })
  }
  const selection = useTableBrowseSelection(
    `${library}/playlists`,
    new URLSearchParams({ ...filters, sortBy, direction }),
    query,
    presentation,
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
    ...shown.map((column) =>
      column.key === 'actions' ? ACTIONS_WIDTH : column.key,
    ),
  ])
  function managementItems(playlist: PlaylistSummary) {
    return playlistRowMenuItems(playlist, library, {
      rename: (anchor) => {
        renameAnchor.current = anchor
        setRenaming(playlist)
      },
      remove: () =>
        void actions.remove({
          ...playlist,
          library,
          type: playlist.type === 'smart' ? 'smart' : 'playlist',
        }),
    })
  }
  function phoneMenu(playlist: PlaylistSummary) {
    return phonePlayback && playlist.origin === 'library' ? (
      <RowMoreMenu title={playlist.name} items={managementItems(playlist)} />
    ) : undefined
  }
  function rowActions(playlist: PlaylistSummary) {
    return (
      <>
        {playlist.origin === 'library' && !phonePlayback && (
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
  return (
    <ResultSection
      className="browse-workspace"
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
          onSubmit={(name) =>
            actions.rename(
              { id: renaming.id, name: renaming.name, library },
              name,
            )
          }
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
              ...(collections ? { includeCollections: 'true' } : {}),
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
          countError ? (
            <ReadButton size="xs" read={retryCount}>
              Retry count
            </ReadButton>
          ) : !isCounting ? (
            formatItemCount(query.total, PLAYLISTS)
          ) : (
            <Skeleton width={80} height={12} />
          )
        }
        countAction={
          presentation === 'table' && (
            <BrowseSelectAllMatching selection={selection} noun={PLAYLISTS} />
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
                        column.key === 'actions' ? (
                          <TableCell key={column.key} align="end">
                            {rowActions(playlist)}
                          </TableCell>
                        ) : column.key === 'name' ? (
                          <TableCell
                            key={column.key}
                            sticky={rowSelectionWidth}
                            stickyEdge
                          >
                            <PlaylistNameCell
                              playlist={playlist}
                              library={library}
                              more={phoneMenu(playlist)}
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
                    </TableRow>
                  )
                }}
              />
            </TableBody>
          </table>
        </SecondaryTableScroll>
      ) : (
        <NestedMediaCards
          window={query}
          view={presentation}
          mediaType="album"
          label="Playlists"
          busy={query.isFetching}
          empty={
            q || active.length || libraryScopeFilterCount(scope)
              ? 'No playlists match.'
              : 'No playlists.'
          }
          renderItem={(playlist) => {
            const target = playlistDestination(playlist, library)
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
                subtitle={[
                  playlistTypeLabel(playlist),
                  playlist.collection?.series?.type,
                  playlist.inLibrary === false ? 'Outside library' : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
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
          }}
        />
      )}
      {presentation === 'table' && (
        <BrowseSelectionFooter selection={selection} identityLabel="Playlist" />
      )}
      <ResultLineSlot place="content" />
    </ResultSection>
  )
}
