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
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useDeferredValue, useState } from 'react'
import { queryOptions, useQuery } from '@tanstack/react-query'
import { Filter } from 'lucide-react'
import { BrowseCountSchema } from '@repo/schemas/browse'
import {
  AlbumCollectionBrowsePageSchema,
  type AlbumCollectionBrowseSort,
} from '@repo/schemas/album-collections'
import {
  FilmCollectionBrowsePageSchema,
  type FilmCollectionBrowseSort,
} from '@repo/schemas/film-collections'
import {
  CollectionBrowseFiltersSchema,
  CollectionBrowseOptionsSchema,
  collectionSourcesByMedia,
} from '@repo/schemas/collections'
import { Notice } from '@repo/ui/components/ds/feedback'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { FilterLine, PageHead, Select } from '@repo/ui/components/ds/toolbar'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { Button } from '@repo/ui/components/ui/button'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { useDetailInspector, useDetailView } from './detail-inspector-context'
import { DiscogsListImport } from './discogs-list-import'
import {
  readLibraryScope,
  libraryScopeQuery,
  libraryScopeUpdates,
  type LibraryScopeState,
} from '@/utils/library-scope'
import { DetailLink } from './detail-link'
import { useCountedVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import { useConfig } from './providers'
import {
  SecondaryCell,
  SecondaryColumnFilter,
  SecondaryHeaderFilter,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryTableSearch,
  SecondaryTableToolbar,
  SecondaryVirtualRows,
  useTableColumns,
  type ColumnFilterProps,
} from './secondary-table'
import { ServiceAnchor } from './service-icon-links'
import { BrowseFilterPill } from './browse-controls'
import { BrowseColumnFilterSection } from './browse-toolbar'
import {
  FilterPanelSection,
  useFilterPanelVisible,
} from './browse-filter-panel'
import { collectionItemsHref } from '@/utils/playlist-links'
import { mediaScope, type MediaScope } from '@/utils/media-scope'

type CollectionBrowseSort = FilmCollectionBrowseSort | AlbumCollectionBrowseSort
type SourceFilter = ColumnFilterProps<string>
type SeriesTypeFilter = {
  value: string
  options: string[]
  onChange: (value: string) => void
}

function collectionOptions(
  apiBaseUrl: string,
  mediaType: MediaScope,
  endpoint: string,
) {
  return queryOptions({
    queryKey: [`${mediaType}-collections`, 'browse-options'],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${endpoint}/browse-options`,
        CollectionBrowseOptionsSchema,
        { signal },
      ),
  })
}

function SeriesTypeSelect({ value, options, onChange }: SeriesTypeFilter) {
  const choices =
    value && !options.includes(value) ? [value, ...options] : options
  return (
    <Select
      aria-label="Series type"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">All types</option>
      {choices.map((type) => (
        <option key={type} value={type}>
          {type}
        </option>
      ))}
    </Select>
  )
}

function CollectionFilterSections({
  apiBaseUrl,
  mediaType,
  endpoint,
  source,
  type,
}: {
  apiBaseUrl: string
  mediaType: MediaScope
  endpoint: string
  source: SourceFilter
  type: SeriesTypeFilter
}) {
  const visible = useFilterPanelVisible()
  const options = useQuery({
    ...collectionOptions(apiBaseUrl, mediaType, endpoint),
    enabled: visible,
  })
  return (
    <>
      <BrowseColumnFilterSection
        {...source}
        options={
          options.data?.sources.map(({ id, label }) => ({
            value: id,
            label,
          })) ?? source.options
        }
      />
      {mediaType === 'album' && (
        <FilterPanelSection
          title="Series type"
          icon={<Filter className="ds-i" data-size="sm" aria-hidden />}
        >
          <SeriesTypeSelect
            {...type}
            options={options.data?.seriesTypes ?? []}
          />
        </FilterPanelSection>
      )}
    </>
  )
}

export default function CollectionsWorkspace() {
  const mediaType = mediaScope(useSearchParams().get('mediaType'))
  return <CollectionDirectory key={mediaType} mediaType={mediaType} />
}

function CollectionDirectory({ mediaType }: { mediaType: MediaScope }) {
  const { apiBaseUrl } = useConfig()
  const view = useDetailView()
  const selectedScope = readLibraryScope(view.params)
  const album = mediaType === 'album'
  const scope: LibraryScopeState =
    album &&
    !view.params.has('libraryScope') &&
    !selectedScope.selection &&
    !selectedScope.sources.length
      ? { ...selectedScope, scope: 'all' }
      : selectedScope
  const scopeParams = libraryScopeQuery(scope)
  function updateView(changes: Record<string, string | null | undefined>) {
    const params = new URLSearchParams(window.location.search)
    for (const [key, value] of Object.entries(changes)) {
      if (value) params.set(key, value)
      else params.delete(key)
    }
    view.replace(params)
  }
  function changeScope(next: LibraryScopeState) {
    updateView({
      ...libraryScopeUpdates(next),
      ...(album ? { libraryScope: next.scope } : {}),
    })
  }
  const endpoint = album ? '/api/v1/album-collections' : '/api/v1/collections'
  const collectionLabel = album ? 'Music collections' : 'Film collections'
  const countKey = album ? 'albumCount' : 'filmCount'
  const columns: Array<{
    key: CollectionBrowseSort | 'source' | 'seriesType'
    label: string
    width: number
    required?: boolean
    defaultVisible?: boolean
    fill?: boolean
  }> = [
    {
      key: 'name',
      label: 'Collection',
      width: 320,
      required: true,
      fill: true,
    },
    { key: countKey, label: album ? 'Members' : 'Films', width: 90 },
    { key: 'source', label: 'Source', width: 220, defaultVisible: false },
    { key: 'createdAt', label: 'Added', width: 110, defaultVisible: false },
  ]
  if (album)
    columns.splice(3, 0, {
      key: 'seriesType',
      label: 'Series type',
      width: 160,
    })
  const search = view.params.get('q') ?? ''
  const [importJobId, setImportJobId] = useState<string | null>(null)
  const q = useDeferredValue(search.trim())
  const [sortBy, setSortBy] = useState<CollectionBrowseSort>('name')
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc')
  const directoryKey = `${mediaType}-collections`
  const table = useTableColumns(directoryKey, columns)
  const includeSources = table.visible('source')
  const filters =
    CollectionBrowseFiltersSchema.safeParse(Object.fromEntries(view.params))
      .data ?? {}
  const activeSources = filters.sources?.split(',') ?? []
  const seriesType = album ? filters.seriesType : undefined
  const [typeFilterOpen, setTypeFilterOpen] = useState(false)
  const options = useQuery({
    ...collectionOptions(apiBaseUrl, mediaType, endpoint),
    enabled: includeSources || activeSources.length > 0 || typeFilterOpen,
  })
  const sourceFilter: SourceFilter = {
    label: 'Source',
    options: (options.data?.sources ?? collectionSourcesByMedia[mediaType]).map(
      ({ id, label }) => ({ value: id, label }),
    ),
    value: activeSources,
    onChange: (next) => updateView({ sources: next.sort().join(',') }),
  }
  const typeFilter: SeriesTypeFilter = {
    value: seriesType ?? '',
    options: options.data?.seriesTypes ?? [],
    onChange: (value) => updateView({ seriesType: value }),
  }
  const eligibleOnly = album && view.params.get('eligibleOnly') === 'true'
  const matchParams = {
    ...(eligibleOnly ? { eligibleOnly: 'true' } : {}),
    q,
    ...scopeParams,
    ...(filters.sources ? { sources: filters.sources } : {}),
    ...(seriesType ? { seriesType } : {}),
  }
  const shown = columns.filter((column) => table.visible(column.key))
  const layout = table.layout([
    rowSelectionWidth,
    ...shown.map((column) => column.key),
  ])
  const inspector = useDetailInspector()
  const selectedId =
    inspector?.root?.kind === 'collection' &&
    (inspector.root.mediaType ?? 'film') === mediaType
      ? inspector.root.id
      : null
  const viewportKey = [directoryKey, 'browse', sortBy, direction, matchParams]
  const {
    window: query,
    isCounting,
    countError,
    retryCount,
  } = useCountedVirtualTable({
    deferCount: true,
    performanceScreen: 'collections',
    viewportKey,
    queryKey: [...viewportKey, includeSources],
    countKey: [directoryKey, 'browse-count', matchParams],
    loadCount: (signal) =>
      fetchApiData(
        apiBaseUrl,
        `${endpoint}/browse-count?${new URLSearchParams(matchParams)}`,
        BrowseCountSchema,
        { signal, priority: 'low' },
      ),
    loadPage: (page, size, signal) => {
      const params = new URLSearchParams({
        ...matchParams,
        sortBy,
        direction,
        page: String(page),
        size: String(size),
        includeSources: String(includeSources),
        ...(album && scope.scope === 'all' && !scope.sources.length
          ? { includeLibraryMembership: 'false' }
          : {}),
      })
      return fetchApiData(
        apiBaseUrl,
        `${endpoint}/browse-page?${params}`,
        album
          ? AlbumCollectionBrowsePageSchema
          : FilmCollectionBrowsePageSchema,
        { signal },
      )
    },
  })
  const selection = useTableBrowseSelection(
    album ? 'albums/collections' : 'films/collections',
    new URLSearchParams({ ...matchParams, sortBy, direction }),
    query,
  )
  /** A new sort starts ascending for names and descending for counts and dates. */
  function onSort(key: CollectionBrowseSort) {
    setDirection(
      sortBy === key
        ? direction === 'asc'
          ? 'desc'
          : 'asc'
        : key === 'name'
          ? 'asc'
          : 'desc',
    )
    setSortBy(key)
  }
  return (
    <ResultSection
      identity={JSON.stringify([...viewportKey, includeSources])}
      result={{
        isFetching:
          query.isFetching || (isCounting && !countError && !query.isError),
        isError: query.isError || countError,
      }}
      className="browse-workspace"
      aria-label="Collections"
    >
      <PageHead
        title="Collections"
        actions={
          album && (
            <>
              <Button asChild>
                <Link href="/collections/musicbrainz-series">
                  MusicBrainz series catalogue
                </Link>
              </Button>
              <DiscogsListImport onQueued={setImportJobId} />
            </>
          )
        }
      />
      <SecondaryTableToolbar
        libraryScope={{ value: scope, onChange: changeScope }}
        search={
          <SecondaryTableSearch
            label="Search collections"
            value={search}
            maxLength={200}
            onChange={(value) => updateView({ q: value })}
          />
        }
        filterPanel={{
          count:
            Number(activeSources.length > 0) +
            Number(Boolean(seriesType)) +
            Number(eligibleOnly),
          controls: (
            <>
              {album && (
                <BrowseSourceFilter
                  checked={eligibleOnly}
                  onChange={(checked) =>
                    updateView({ eligibleOnly: checked ? 'true' : null })
                  }
                />
              )}
              <CollectionFilterSections
                apiBaseUrl={apiBaseUrl}
                endpoint={endpoint}
                mediaType={mediaType}
                source={sourceFilter}
                type={typeFilter}
              />
            </>
          ),
        }}
        count={
          countError ? (
            <ReadButton
              type="button"
              variant="link"
              size="xs"
              read={retryCount}
            >
              Retry count
            </ReadButton>
          ) : !isCounting ? (
            formatItemCount(query.total, {
              one: 'collection',
              other: 'collections',
            })
          ) : query.isPending ? (
            'Loading collections...'
          ) : (
            'Counting collections...'
          )
        }
        countAction={
          <BrowseSelectAllMatching
            selection={selection}
            noun={{ one: 'collection', other: 'collections' }}
          />
        }
        columns={table.controls}
      />
      {(activeSources.length > 0 || seriesType || eligibleOnly) && (
        <FilterLine>
          {eligibleOnly && (
            <BrowseSourceFilterPill
              onRemove={() => updateView({ eligibleOnly: null })}
            />
          )}
          {activeSources.map((id) => (
            <BrowseFilterPill
              key={id}
              removeLabel={`Remove ${sourceFilter.options.find(({ value }) => value === id)?.label ?? id} source filter`}
              onRemove={() =>
                sourceFilter.onChange(
                  activeSources.filter((source) => source !== id),
                )
              }
            >
              {sourceFilter.options.find(({ value }) => value === id)?.label ??
                id}
            </BrowseFilterPill>
          ))}
          {seriesType && (
            <BrowseFilterPill
              removeLabel="Remove Series type filter"
              onRemove={() => typeFilter.onChange('')}
            >
              {seriesType}
            </BrowseFilterPill>
          )}
        </FilterLine>
      )}
      {importJobId && (
        <Notice
          action={
            <DetailLink kind="job" id={importJobId}>
              Open job
            </DetailLink>
          }
        >
          Discogs list import queued.
        </Notice>
      )}
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton type="button" size="xs" read={query.retry}>
              Retry
            </ReadButton>
          }
        >
          Could not load collections.
        </Notice>
      )}
      <SecondaryTableScroll
        ref={query.scroller}
        onScroll={query.onScroll}
        role="region"
        aria-label={collectionLabel}
        aria-busy={query.isFetching}
      >
        <table
          className="ds-table"
          aria-label={collectionLabel}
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
                column.key === 'source' || column.key === 'seriesType' ? (
                  <TableHead
                    key={column.key}
                    resizer={table.resizer(column.key)}
                  >
                    <div className="secondary-table-heading">
                      {column.label}
                      {column.key === 'source' ? (
                        <SecondaryColumnFilter {...sourceFilter} />
                      ) : (
                        <SecondaryHeaderFilter
                          label={column.label}
                          active={Boolean(seriesType)}
                          onOpenChange={setTypeFilterOpen}
                        >
                          <SeriesTypeSelect {...typeFilter} />
                        </SecondaryHeaderFilter>
                      )}
                    </div>
                  </TableHead>
                ) : (
                  <SecondaryTableHead
                    key={column.key}
                    sortKey={column.key}
                    label={column.label}
                    sortBy={sortBy}
                    direction={direction}
                    onSort={onSort}
                    align={column.key === countKey ? 'end' : undefined}
                    sticky={
                      column.key === 'name' ? rowSelectionWidth : undefined
                    }
                    stickyEdge={column.key === 'name'}
                    resizer={table.resizer(column.key)}
                  />
                ),
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.hasTotal && !query.total && (
              <TableState colSpan={1 + table.count}>
                {q || filters.sources || seriesType
                  ? 'No matching collections.'
                  : `No stored ${mediaType} collections.`}
              </TableState>
            )}
            <SecondaryVirtualRows
              window={query}
              colSpan={1 + table.count}
              renderRow={(row, index) => (
                <TableRow
                  key={row.id}
                  data-selected={row.id === selectedId || undefined}
                  {...browseSelectableRow(selection, index, row.id)}
                  selected={
                    row.id === selectedId || selection.has(index, row.id)
                  }
                  aria-rowindex={index + 2}
                >
                  <TableCell sticky={0}>
                    <BrowseSelectRow
                      selection={selection}
                      index={index}
                      id={row.id}
                      title={row.name}
                    />
                  </TableCell>
                  {table.visible('name') && (
                    <TableCell sticky={rowSelectionWidth} stickyEdge>
                      <SecondaryCell text={row.name}>
                        {row.series?.entityType &&
                        !['release', 'release_group'].includes(
                          row.series.entityType,
                        ) ? (
                          <Link
                            className="ds-cell-title"
                            href={
                              '/collections/musicbrainz-series/' + row.series.id
                            }
                          >
                            {row.name}
                          </Link>
                        ) : (
                          <DetailLink
                            kind="collection"
                            mediaType={mediaType}
                            id={row.id}
                            className="ds-cell-title"
                          >
                            {row.name}
                          </DetailLink>
                        )}
                        {row.seriesImportState && (
                          <span className="ds-row-by">
                            {row.seriesImportState === 'imported'
                              ? 'Imported'
                              : row.seriesImportState === 'saved'
                                ? 'Saved'
                                : 'Available in Core'}
                          </span>
                        )}
                      </SecondaryCell>
                    </TableCell>
                  )}
                  {table.visible(countKey) && (
                    <TableCell align="end">
                      {row.sourceMemberCount !== undefined ? (
                        formatCount(
                          'albumCount' in row ? row.albumCount : row.filmCount,
                        )
                      ) : (
                        <Link
                          href={collectionItemsHref(mediaType, row.name)}
                          title={`Filter ${mediaType}s by ${row.name}`}
                        >
                          {formatCount(
                            'albumCount' in row
                              ? row.albumCount
                              : row.filmCount,
                          )}
                        </Link>
                      )}
                    </TableCell>
                  )}
                  {includeSources && (
                    <TableCell>
                      {row.sources?.length || row.sourceLinks.length ? (
                        <SecondaryCell
                          text={row.sources
                            ?.map(({ label }) => label)
                            .join(', ')}
                        >
                          <span className="service-links">
                            {row.sourceLinks.map(
                              ({ provider, providerLabel, url }) => (
                                <ServiceAnchor
                                  key={`${provider}:${url}`}
                                  link={{ provider, label: providerLabel, url }}
                                />
                              ),
                            )}
                            <span>
                              {row.sources
                                ?.map(({ label }) => label)
                                .join(', ')}
                            </span>
                          </span>
                        </SecondaryCell>
                      ) : (
                        <EmptyValue />
                      )}
                    </TableCell>
                  )}
                  {album && table.visible('seriesType') && (
                    <TableCell>
                      {row.series ? (
                        <SecondaryCell>
                          <Link
                            href={`/collections/musicbrainz-series/${row.series.id}`}
                          >
                            {row.series.type}
                          </Link>
                        </SecondaryCell>
                      ) : (
                        <EmptyValue />
                      )}
                    </TableCell>
                  )}
                  {table.visible('createdAt') && (
                    <TableCell>
                      <time dateTime={row.createdAt}>
                        {formatDate(row.createdAt)}
                      </time>
                    </TableCell>
                  )}
                </TableRow>
              )}
            />
          </TableBody>
        </table>
      </SecondaryTableScroll>
      <BrowseSelectionFooter
        selection={selection}
        onGoToRow={query.goToRow}
        identityLabel="Collection"
      />
    </ResultSection>
  )
}
