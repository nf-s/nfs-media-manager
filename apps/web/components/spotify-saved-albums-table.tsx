'use client'

import Link from 'next/link'
import { useDeferredValue, useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { z } from 'zod'
import { ImportRunSchema, type ImportRun } from '@repo/schemas/imports'
import {
  SpotifySavedAlbumListingSchema,
  SpotifySavedAlbumListQuerySchema,
  SpotifySavedAlbumSelectionSchema,
} from '@repo/schemas/spotify'
import { Notice } from '@repo/ui/components/ds/feedback'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { mutationFeedback } from '@repo/ui/components/ui/button'
import {
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import {
  hasNewlyCompletedImports,
  importRunFeedback,
} from '@/utils/import-cache'
import { updateJobSelection } from '@/utils/job-selection'
import { scopedHref } from '@/utils/media-scope'
import { ConfirmAction } from './confirm-action'
import { DetailLink } from './detail-link'
import {
  FilmProviderSelection,
  useMediaProviders,
} from './film-provider-selection'
import { useImportsWorkspace } from './imports-workspace'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'
import { ReadButton } from './read-button'
import {
  SecondaryCell,
  SecondaryColumnFilter,
  SecondaryTableFrame,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryTableSearch,
  SecondaryTableSelectionBar,
  SecondaryTableToolbar,
  SecondaryVirtualRows,
  useTableColumns,
  type TableColumn,
} from './secondary-table'

export const spotifySavedAlbumsKey = ['spotify', 'saved-albums']
export const spotifySavedAlbumRowsKey = [...spotifySavedAlbumsKey, 'rows']
export const spotifySavedAlbumsPath = '/api/v1/spotify/saved-albums'

const ALBUMS = { one: 'album', other: 'albums' }
const CHECK_WIDTH = 36
const SONOVAULT_PROVIDER_ID = 'sonovault'
type Listing = z.infer<typeof SpotifySavedAlbumListingSchema>
type ListQuery = z.infer<typeof SpotifySavedAlbumListQuerySchema>
type Sort = ListQuery['sort']
type Membership = Exclude<ListQuery['membership'], 'all'>

const columns: (TableColumn & { key: Sort })[] = [
  { key: 'title', label: 'Album', width: 280, fill: true, required: true },
  { key: 'artists', label: 'Artists', width: 200 },
  { key: 'dateAdded', label: 'Saved on Spotify', width: 130 },
  { key: 'inLibrary', label: 'Library', width: 130 },
]
const memberships: { value: Membership; label: string }[] = [
  { value: 'outside', label: 'Outside library' },
  { value: 'library', label: 'In library' },
]

export function SpotifySavedAlbumsTable() {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const { running, status } = useImportsWorkspace()
  const providers = useMediaProviders('album', {
    autoSelect: false,
    firstTaskProviderId: SONOVAULT_PROVIDER_ID,
  })
  const [search, setSearch] = useState('')
  const q = useDeferredValue(search.trim())
  const [membership, setMembership] = useState<Membership[]>([])
  const [sort, setSort] = useState<Sort>('dateAdded')
  const [direction, setDirection] = useState<ListQuery['direction']>('desc')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [anchor, setAnchor] = useState<string | null>(null)
  const selectAll = useRef<HTMLInputElement>(null)
  const table = useTableColumns('spotify-saved-albums', columns)
  const shown = columns.filter((column) => table.visible(column.key))
  const layout = table.layout([
    CHECK_WIDTH,
    ...shown.map((column) => column.key),
  ])
  const scope = membership.length === 1 ? (membership[0] ?? 'all') : 'all'
  const query = useVirtualTable<Listing>({
    queryKey: [...spotifySavedAlbumRowsKey, q, scope, sort, direction],
    pageSize: 50,
    loadPage: (page, size, signal) => {
      const params = new URLSearchParams({
        page: String(page),
        size: String(size),
        q,
        membership: scope,
        sort,
        direction,
      })
      return fetchApiData(
        apiBaseUrl,
        `${spotifySavedAlbumsPath}?${params}`,
        SpotifySavedAlbumListingSchema,
        { signal },
      )
    },
  })
  const loaded = new Map(
    query.loadedSlots.map(({ item }) => [item.spotifyId, item]),
  )
  const selected = selectedIds.filter((id) => !loaded.get(id)?.inLibrary)
  const selectedSet = new Set(selected)
  const selectable = [...loaded.values()]
    .filter((item) => !item.inLibrary)
    .map((item) => item.spotifyId)
  const allChecked =
    selectable.length > 0 && selectable.every((id) => selectedSet.has(id))
  const someChecked = selectable.some((id) => selectedSet.has(id))
  useEffect(() => {
    if (selectAll.current)
      selectAll.current.indeterminate = someChecked && !allChecked
  }, [someChecked, allChecked])
  useEffect(() => {
    if (selected.length !== selectedIds.length) setSelectedIds(selected)
  }, [selected, selectedIds.length])

  const add = useMutation({
    mutationFn: (request: z.input<typeof SpotifySavedAlbumSelectionSchema>) =>
      fetchApiData(
        apiBaseUrl,
        `${spotifySavedAlbumsPath}/import`,
        ImportRunSchema,
        {
          method: 'POST',
          body: JSON.stringify(SpotifySavedAlbumSelectionSchema.parse(request)),
        },
      ),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['imports'] }),
        client.invalidateQueries({ queryKey: spotifySavedAlbumsKey }),
      ])
    },
  })
  const currentRun =
    status.data?.runs.find((run) => run.id === add.data?.id) ?? add.data
  const adding =
    add.isPending ||
    currentRun?.status === 'queued' ||
    currentRun?.status === 'running'
  const submittedIds = add.variables?.spotifyIds
  useEffect(() => {
    if (currentRun?.status !== 'succeeded' || !submittedIds) return
    const submitted = new Set(submittedIds)
    setSelectedIds((ids) =>
      ids.some((id) => submitted.has(id))
        ? ids.filter((id) => !submitted.has(id))
        : ids,
    )
  }, [currentRun?.status, submittedIds])
  const previousRuns = useRef<ImportRun[]>(status.data?.runs ?? [])
  useEffect(() => {
    const runs = status.data?.runs
    if (!runs) return
    if (
      hasNewlyCompletedImports(
        previousRuns.current,
        runs.filter((run) => run.mediaType === 'album'),
      )
    )
      void client.invalidateQueries({ queryKey: spotifySavedAlbumsKey })
    previousRuns.current = runs
  }, [client, status.data])

  const disabled = adding || search.trim() !== q
  const jobs = selected.length * providers.selected.length
  function choose(ids: string[], newAnchor: string | null = null) {
    setSelectedIds(ids)
    setAnchor(newAnchor)
    if (!adding) add.reset()
  }
  function onSort(key: Sort) {
    setDirection(
      sort === key
        ? direction === 'asc'
          ? 'desc'
          : 'asc'
        : key === 'dateAdded'
          ? 'desc'
          : 'asc',
    )
    setSort(key)
    setAnchor(null)
  }
  return (
    <div className="sec-fill sec-review">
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
            Could not load scanned albums.
          </Notice>
        )}
        {add.isError && (
          <Notice tone="danger">
            {errorMessage(
              add.error,
              'Could not start adding the selected albums.',
            )}
          </Notice>
        )}
        {currentRun && (
          <Notice tone={currentRun.status === 'failed' ? 'danger' : undefined}>
            <Link
              href={scopedHref(
                `/imports?runId=${encodeURIComponent(currentRun.id)}`,
                'album',
              )}
            >
              View import progress
            </Link>
            {currentRun.errorMessage && <> · {currentRun.errorMessage}</>}
          </Notice>
        )}
      </div>
      <SecondaryTableToolbar
        search={
          <SecondaryTableSearch
            label="Search saved albums"
            maxLength={500}
            value={search}
            disabled={adding}
            onChange={(value) => {
              setSearch(value)
              choose([])
            }}
          />
        }
        count={
          query.hasTotal ? formatItemCount(query.total, ALBUMS) : undefined
        }
        columns={table.controls}
      />
      <SecondaryTableFrame>
        <SecondaryTableScroll
          ref={query.scroller}
          onScroll={query.onScroll}
          role="region"
          aria-label="Saved albums"
          aria-busy={query.isFetching}
        >
          <table
            className="ds-table"
            aria-label="Saved albums"
            aria-rowcount={query.hasTotal ? query.total + 1 : undefined}
            {...layout.table}
          >
            {layout.colgroup}
            <thead>
              <TableRow>
                <TableHead sticky={0}>
                  <input
                    ref={selectAll}
                    type="checkbox"
                    className="ds-check"
                    aria-label="Select all loaded albums outside the library"
                    checked={allChecked}
                    disabled={disabled || selectable.length === 0}
                    onChange={(event) => {
                      const loadedIds = new Set(selectable)
                      choose(
                        event.target.checked
                          ? [...new Set([...selected, ...selectable])]
                          : selected.filter((id) => !loadedIds.has(id)),
                      )
                    }}
                  />
                </TableHead>
                {shown.map((column) => (
                  <SecondaryTableHead
                    key={column.key}
                    sortKey={column.key}
                    label={column.label}
                    sortBy={sort}
                    direction={direction}
                    onSort={onSort}
                    sticky={column.key === 'title' ? CHECK_WIDTH : undefined}
                    stickyEdge={column.key === 'title'}
                    resizer={table.resizer(column.key)}
                    filter={
                      column.key === 'inLibrary' && (
                        <SecondaryColumnFilter
                          label="Library membership"
                          options={memberships}
                          value={membership}
                          disabled={adding}
                          onChange={(values) => {
                            setMembership(values)
                            choose([])
                          }}
                        />
                      )
                    }
                  />
                ))}
              </TableRow>
            </thead>
            <TableBody>
              {query.hasTotal && query.total === 0 && (
                <TableState colSpan={table.count + 1}>
                  {q || scope !== 'all'
                    ? 'No matching scanned albums.'
                    : 'No scanned albums.'}
                </TableState>
              )}
              <SecondaryVirtualRows
                window={query}
                colSpan={table.count + 1}
                renderRow={(item, index) => {
                  const checked = selectedSet.has(item.spotifyId)
                  const values = {
                    title: (
                      <SecondaryCell text={item.title}>
                        <DetailLink
                          kind="album"
                          id={item.mediaItemId}
                          className="ds-cell-title"
                        >
                          {item.title}
                        </DetailLink>
                      </SecondaryCell>
                    ),
                    artists: (
                      <SecondaryCell>{item.artists.join(', ')}</SecondaryCell>
                    ),
                    dateAdded: (
                      <SecondaryCell text={item.dateAdded}>
                        <time dateTime={item.dateAdded}>
                          {formatDate(item.dateAdded)}
                        </time>
                      </SecondaryCell>
                    ),
                    inLibrary: (
                      <SecondaryCell>
                        {item.inLibrary ? 'In library' : <EmptyValue />}
                      </SecondaryCell>
                    ),
                  }
                  return (
                    <TableRow
                      key={item.spotifyId}
                      selected={checked}
                      aria-rowindex={index + 2}
                    >
                      <TableCell sticky={0}>
                        <input
                          type="checkbox"
                          className="ds-check"
                          aria-label={`Select ${item.title}`}
                          title="Shift-click to select a range of loaded albums"
                          checked={checked}
                          disabled={disabled || item.inLibrary}
                          onChange={(event) =>
                            choose(
                              updateJobSelection(
                                selected,
                                selectable,
                                item.spotifyId,
                                anchor,
                                'shiftKey' in event.nativeEvent &&
                                  event.nativeEvent.shiftKey === true,
                                event.target.checked,
                              ),
                              item.spotifyId,
                            )
                          }
                        />
                      </TableCell>
                      {shown.map((column) => (
                        <TableCell
                          key={column.key}
                          sticky={
                            column.key === 'title' ? CHECK_WIDTH : undefined
                          }
                          stickyEdge={column.key === 'title'}
                        >
                          {values[column.key]}
                        </TableCell>
                      ))}
                    </TableRow>
                  )
                }}
              />
            </TableBody>
          </table>
        </SecondaryTableScroll>
        {(query.total > 0 || currentRun) && (
          <SecondaryTableSelectionBar selectedCount={selected.length}>
            {providers.isError ? (
              <ReadButton size="xs" read={providers.refetch}>
                Retry loading metadata providers
              </ReadButton>
            ) : (
              providers.providers.length > 0 && (
                <FilmProviderSelection
                  providers={providers.providers}
                  selected={providers.selected}
                  onChange={providers.setSelected}
                  disabled={adding}
                />
              )
            )}
            {providers.selected.includes(SONOVAULT_PROVIDER_ID) && (
              <span className="ds-muted">
                Sonovault track lookups use one credit per uncached track and
                run before the album lookup and any selected TIDAL fetch.
              </span>
            )}
            <span className="ds-actions ds-toolbar-end">
              <ConfirmAction
                variant="primary"
                ariaLabel="Add to library"
                confirm={jobs > 5}
                question={`Add ${formatItemCount(selected.length, ALBUMS)} to the library?`}
                details={`Queues up to ${formatCount(jobs)} album metadata jobs.`}
                confirmLabel="Add to library"
                disabled={
                  disabled ||
                  running ||
                  !selected.length ||
                  (providers.isError && !!providers.selected.length)
                }
                onConfirm={() =>
                  add.mutate({
                    spotifyIds: selected,
                    providers: providers.selected,
                    confirmBroadRun: jobs > 5,
                  })
                }
                feedback={
                  currentRun
                    ? importRunFeedback(currentRun)
                    : mutationFeedback(add, {
                        pending: 'Starting import…',
                        success: 'Import started',
                        error: 'Import could not be started',
                      })
                }
              >
                Add to library
              </ConfirmAction>
            </span>
          </SecondaryTableSelectionBar>
        )}
      </SecondaryTableFrame>
    </div>
  )
}
