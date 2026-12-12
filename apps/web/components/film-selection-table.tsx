'use client'

import { JobStatusIndicator } from './job-indicator'
import { ResultButton, ResultSection, useResultAction } from './result-feedback'

import { ReadButton } from '@/components/read-button'
import {
  MediaBrowseValue,
  mediaColumnLabel,
  mediaColumnWidth,
} from './media-browse-cells'
import {
  MediaListRow,
  MediaTableTitle,
  mediaPlayGroup,
} from './media-browse-views'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'
import {
  type BrowseField,
  type BrowseFilter,
  filmBrowseFields,
  albumBrowseFields,
  filmIdentificationStatus,
} from '@repo/schemas/browse'
import {
  ProviderFreshnessFilterSchema,
  QueueFilmSelectionSchema,
  type ProviderFreshnessFilter,
} from '@repo/schemas/film-selection'
import type { ListeningPeriod } from '@repo/schemas/listening'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import type { ProviderSummary } from '@repo/schemas/provider'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { Pill } from '@repo/ui/components/ds/pill'
import {
  Status,
  statusLabels,
  type StatusState,
} from '@repo/ui/components/ds/status'
import { Button } from '@repo/ui/components/ui/button'
import { useSelectionBatch } from './job-button-feedback'
import { JobBatchReceipt } from './job-bulk-actions'
import {
  TableCell,
  TableHead,
  TableRow,
  TableSelectionBar,
  TableState,
} from '@repo/ui/components/ui/table'
import { formatAge, formatCount, formatDateTime } from '@repo/ui/lib/format'
import { useConfig } from './providers'
import {
  SecondaryColumnFilter,
  SecondaryHeaderFilter,
  SecondaryTableScroll,
  SecondaryTableHead,
  SecondaryVirtualRows,
  useTableColumns,
} from './secondary-table'
import { FilmProviderSelection } from './film-provider-selection'
import AiSearch from './ai-search'
import { RangeEditor } from './browse-controls'
import { useDetailInspector } from './detail-inspector-context'
import { ListeningControls } from './listening-controls'
import MetadataSelectionToolbar, {
  type MetadataSelectionFilters,
} from './metadata-selection-toolbar'
import { useFilmSelection } from '@/hooks/useFilmSelection'
import { mediaAiSearchTarget } from '@/utils/ai-search'
import { browseFilterHref, browseSearchHref } from '@/utils/browse-items'
import { embeddedBrowseHref } from '@/utils/embedded-browse'
import {
  clearLibraryScope,
  libraryScopeQuery,
  libraryScopeUpdates,
  readLibraryScope,
} from '@/utils/library-scope'
import { useDetailView } from './detail-inspector-context'
import { updateJobSelection } from '@/utils/job-selection'
import { dispatchFilmSelection } from '@/utils/film-selection'
import { fetchApiData } from '@/utils/api'
import { listeningScrobblesField } from '@/utils/listening-filters'
import type { MediaScope } from '@/utils/media-scope'

type Props = {
  providers: ProviderSummary[]
  mediaType?: MediaScope
  /** Controls placed after the search, such as the library. */
  filters?: ReactNode
}

/** Width of the selection column, which the title is pinned after. */
const selectionWidth = 36
/** Room for a provider's freshness: a status with its age or a Needs ID pill. */
export const freshnessColumnWidth = 140
/** A successful scrape older than this reads as stale. */
const staleAfterDays = 180

/** The default width of a Browse field's column in a metadata selection table. */
export function selectionFieldWidth(field: BrowseField) {
  return field.key === 'title'
    ? 260
    : field.type === 'text'
      ? 180
      : field.type === 'date'
        ? 110
        : 90
}

/**
 * One provider's freshness for one item: what is running or failed, else the
 * age of the last successful scrape. Stale and missing values use the status
 * colours so the gaps stand out.
 */
export function FreshnessState({
  provider,
  label,
  lastSuccess,
  attempt,
  jobId,
  error,
  attempted = false,
  needsId = false,
  now = new Date(),
}: {
  provider?: string
  label: string
  lastSuccess: string | null | undefined
  attempt?: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | null
  jobId?: string
  error?: string | null
  /** Tried without a successful scrape and without a known job status. */
  attempted?: boolean
  needsId?: boolean
  now?: Date
}) {
  const successTitle = lastSuccess
    ? `Last successful ${label} scrape: ${formatDateTime(lastSuccess)}`
    : `No successful ${label} scrape`
  const active =
    attempt && attempt !== 'succeeded'
      ? { state: attempt, text: statusLabels[attempt] }
      : null
  const stale =
    lastSuccess !== null &&
    lastSuccess !== undefined &&
    now.getTime() - Date.parse(lastSuccess) > staleAfterDays * 86_400_000
  const status: { state: StatusState; text: ReactNode } | null = active
    ? active
    : lastSuccess
      ? stale
        ? {
            state: 'attention',
            text: (
              <time dateTime={lastSuccess}>{formatAge(lastSuccess, now)}</time>
            ),
          }
        : null
      : attempt === 'succeeded'
        ? { state: 'done', text: 'Done' }
        : { state: 'never', text: attempted ? 'Not scraped' : 'Never' }
  const title = [successTitle, active && error ? error : '']
    .filter(Boolean)
    .join('. ')
  return (
    <span className="ds-cell-id" title={title}>
      {jobId && attempt ? (
        <JobStatusIndicator
          provider={provider}
          job={{ jobId, status: attempt, errorMessage: error }}
          name={`Refresh ${label}`}
        />
      ) : status ? (
        <Status state={status.state}>{status.text}</Status>
      ) : (
        lastSuccess && (
          <time dateTime={lastSuccess} className="ds-muted">
            {formatAge(lastSuccess, now)}
          </time>
        )
      )}
      {(active || (jobId && attempt)) && lastSuccess && (
        <span className="ds-cell-sub">
          {stale ? (
            <Status state="attention">
              <time dateTime={lastSuccess}>{formatAge(lastSuccess, now)}</time>
            </Status>
          ) : (
            <time dateTime={lastSuccess}>{formatAge(lastSuccess, now)}</time>
          )}
        </span>
      )}
      {active?.state === 'failed' && error && (
        <span className="ds-cell-sub ops-danger" title={error}>
          {error}
        </span>
      )}
      {needsId && (
        <Pill tone="attention" title={`Needs ID for ${label}`}>
          Needs ID
        </Pill>
      )}
    </span>
  )
}

const emptyFilters: MetadataSelectionFilters = {
  q: '',
  filters: [],
  ranges: [],
}
const olderFreshnessLabel = (days: number) =>
  `No success or older than ${days} days`
export const providerFreshnessOptions = [
  { value: 'never', label: 'Never attempted' },
  { value: 'failed', label: 'Latest attempt failed' },
  { value: 'unscraped', label: 'No successful scrape' },
  ...[30, 90, 180, 365].map((days) => ({
    value: String(days),
    label: olderFreshnessLabel(days),
  })),
]

export function providerFreshnessValue(filter: ProviderFreshnessFilter) {
  return filter.mode === 'older' ? String(filter.olderThanDays) : filter.mode
}

export function providerFreshnessLabel(filter: ProviderFreshnessFilter) {
  if (filter.mode === 'older') return olderFreshnessLabel(filter.olderThanDays)
  return (
    providerFreshnessOptions.find(({ value }) => value === filter.mode)
      ?.label ?? 'All values'
  )
}

export function updateProviderFreshness(
  filters: ProviderFreshnessFilter[],
  provider: string,
  value: string | readonly string[],
): ProviderFreshnessFilter[] {
  const remaining = filters.filter((filter) => filter.provider !== provider)
  const values = typeof value === 'string' ? [value] : value
  const next = values
    .filter((mode) => mode !== 'all')
    .map((mode) =>
      ProviderFreshnessFilterSchema.parse(
        mode === 'never' || mode === 'failed' || mode === 'unscraped'
          ? { provider, mode }
          : { provider, mode: 'older', olderThanDays: Number(mode) },
      ),
    )
  return [...remaining, ...next]
}

export default function FilmSelectionTable(props: Props) {
  if (!props.providers.length)
    return (
      <State
        size="sm"
        title="No metadata providers are available for this library."
      />
    )
  return <SelectionTable key={props.mediaType} {...props} />
}

function SelectionTable({
  providers,
  mediaType = 'film',
  filters: pageFilters,
}: Props) {
  const plural = mediaType === 'album' ? 'albums' : 'films'
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const router = useRouter()
  const inspector = useDetailInspector()
  const view = useDetailView()
  const libraryScope = readLibraryScope(view.params)
  const scopeQuery = libraryScopeQuery(libraryScope)
  const scopeIdentity = JSON.stringify(scopeQuery)
  const [provider, setProvider] = useState('')
  const [freshness, setFreshness] = useState<ProviderFreshnessFilter[]>([])
  const [legacyImports, setLegacyImports] = useState<string[]>([])
  const legacyImport =
    legacyImports.length === 1 ? (legacyImports[0] ?? 'all') : 'all'
  const [selectedProviders, setSelectedProviders] = useState<string[]>([])
  const [draft, setDraft] = useState('')
  const [browseFilters, setBrowseFilters] = useState(emptyFilters)
  const { q, filters, ranges, listening, limitResults } = browseFilters
  const [listeningSort, setListeningSort] = useState<ListeningPeriod>()
  const [sortBy, setSortBy] = useState('dateAdded')
  const [direction, setDirection] = useState<'asc' | 'desc'>('desc')
  const [selected, setSelected] = useState<string[]>([])
  const [anchor, setAnchor] = useState<string | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [progress, setProgress] = useState(0)
  const all = useRef<HTMLInputElement>(null)
  const params = new URLSearchParams({
    q,
    sortBy,
    direction,
    filters: JSON.stringify(filters),
    ranges: JSON.stringify(ranges),
    freshness: JSON.stringify(freshness),
    legacyImport,
    ...scopeQuery,
  })
  if (sortBy === 'lastScrapedAt') params.set('provider', provider)
  if (limitResults !== undefined)
    params.set('limitResults', String(limitResults))
  if (listening) params.set('listening', JSON.stringify(listening))
  if (listeningSort) params.set('listeningSort', JSON.stringify(listeningSort))
  const queryIdentity = params.toString()
  // The histogram counts the library under the browse filters alone.
  const listeningParams = new URLSearchParams({
    q,
    filters: JSON.stringify(filters),
    ranges: JSON.stringify(ranges),
    ...scopeQuery,
  })
  const queueKey = ['metadata-selection-queue', mediaType]
  const queuePending = useIsMutating({ mutationKey: queueKey }) > 0
  const { fields, facets, films, titleItems, titlesLoading, titlesError } =
    useFilmSelection(queryIdentity, mediaType, draft, queuePending, scopeQuery)
  const baseFields =
    fields.data ??
    (mediaType === 'album' ? albumBrowseFields : filmBrowseFields)
  const available: BrowseField[] =
    mediaType === 'album'
      ? [...baseFields, listeningScrobblesField(listeningSort)]
      : baseFields
  const columns = useTableColumns(`${mediaType}-metadata-selection`, [
    ...available.map((field) => ({
      key: field.key,
      label: mediaColumnLabel(field),
      width: mediaColumnWidth(field),
      fill: field.key === 'title',
      defaultVisible: [
        'title',
        'dateAdded',
        ...(mediaType === 'album' ? ['artist'] : []),
      ].includes(field.key),
      required: field.key === 'title',
    })),
    { key: 'legacyImport', label: 'Legacy import', width: 120 },
    ...providers.map((item) => ({
      key: `provider-${item.id}`,
      label: `${item.displayName} · Last scraped`,
      width: freshnessColumnWidth,
    })),
  ])
  const visible = available.filter((field) => columns.visible(field.key))
  const visibleProviders = providers.filter((item) =>
    columns.visible(`provider-${item.id}`),
  )
  const layout = columns.layout([
    selectionWidth,
    ...visible.map((field) => field.key),
    ...(columns.visible('legacyImport') ? ['legacyImport'] : []),
    ...visibleProviders.map((item) => `provider-${item.id}`),
  ])
  const ids = [...new Set(films.loadedSlots.map(({ item }) => item.id))]
  const allChecked = ids.length > 0 && ids.every((id) => selected.includes(id))
  const partiallyChecked =
    !allChecked && ids.some((id) => selected.includes(id))
  const launchProviders = providers
    .filter(
      (item) =>
        selectedProviders.includes(item.id) &&
        !item.safety?.halted &&
        item.secrets.every((field) => !field.required || field.configured),
    )
    .map((item) => item.id)
  const operations = selected.length * launchProviders.length
  const confirmationKey = JSON.stringify([
    queryIdentity,
    selected,
    launchProviders,
  ])
  const [confirmedKey, setConfirmedKey] = useState('')
  const broadConfirmed = confirmed && confirmedKey === confirmationKey
  const [batchId, setBatchId] = useState('')
  const [submissionCount, setSubmissionCount] = useState(0)
  const queue = useMutation({
    mutationKey: queueKey,
    mutationFn: async () => {
      const batch = crypto.randomUUID()
      setBatchId(batch)
      return dispatchFilmSelection(
        selected,
        (mediaItemIds) =>
          fetchApiData(
            apiBaseUrl,
            `/api/v1/scrape/jobs/${plural}`,
            EnrichmentResultSchema,
            {
              method: 'POST',
              body: JSON.stringify(
                QueueFilmSelectionSchema.parse({
                  providers: launchProviders,
                  mediaItemIds,
                  batchId: batch,
                  freshness: freshness.filter((filter) =>
                    launchProviders.includes(filter.provider),
                  ),
                  confirmBroadRun: operations > 5 && broadConfirmed,
                  ...scopeQuery,
                }),
              ),
            },
          ),
        setProgress,
      )
    },
    onMutate: () => {
      setProgress(0)
      setSubmissionCount(selected.length)
    },
    onSuccess: (result) => {
      setSelected((current) =>
        current.filter((id) => !result.completed.includes(id)),
      )
      setConfirmed(false)
    },
    onSettled: () => {
      void Promise.all([
        client.invalidateQueries({ queryKey: ['jobs'] }),
        client.invalidateQueries({ queryKey: ['job-activity'] }),
        client.invalidateQueries({ queryKey: [`${mediaType}-selection`] }),
      ])
    },
  })
  const batch = useSelectionBatch(apiBaseUrl, batchId, queue.data)
  useEffect(() => {
    if (all.current) all.current.indeterminate = partiallyChecked
  }, [partiallyChecked])
  useEffect(() => {
    setSelected([])
    setAnchor(null)
    setConfirmed(false)
  }, [scopeIdentity])
  function clear() {
    setSelected([])
    setAnchor(null)
    setConfirmed(false)
  }
  function changeSelection(next: string[]) {
    setSelected(next)
    setConfirmed(false)
  }
  function changeFilters(next: MetadataSelectionFilters) {
    if (queue.isPending) return
    setBrowseFilters(next)
    clear()
  }
  function addFilter(filter: BrowseFilter) {
    if (queue.isPending) return
    changeFilters({
      ...browseFilters,
      filters: [
        ...filters.filter(
          (f) => f.field !== filter.field || f.value !== filter.value,
        ),
        filter,
      ],
    })
    setDraft('')
  }
  function applyScope(updates: Record<string, string | null>) {
    if (queue.isPending) return
    const settings = new URLSearchParams(view.params)
    for (const [key, value] of Object.entries(updates)) {
      if (value) settings.set(key, value)
      else settings.delete(key)
    }
    view.replace(settings)
    clear()
  }
  function sort(key: string, nextProvider = '') {
    setSortBy(key)
    setProvider(nextProvider)
    setDirection(
      sortBy === key && provider === nextProvider && direction === 'asc'
        ? 'desc'
        : 'asc',
    )
    clear()
  }
  const now = new Date()
  const noun = mediaType === 'album' ? 'Album' : 'Film'
  const browseHref = embeddedBrowseHref(plural, {}, params)
  const filterHref = (filter: BrowseFilter) =>
    browseFilterHref(browseHref, [...filters, filter])
  return (
    <ResultSection
      as="div"
      className="ops-fill"
      identity={queryIdentity}
      result={films}
    >
      <MetadataSelectionToolbar
        disabled={queue.isPending}
        libraryScope={{
          value: libraryScope,
          onChange: (next) => applyScope(libraryScopeUpdates(next)),
        }}
        fields={available}
        value={browseFilters}
        filterHref={(filter) => browseFilterHref(browseHref, [filter])}
        providerFilters={freshness.map((item) => {
          const value = providerFreshnessValue(item)
          const source = providers.find(({ id }) => id === item.provider)
          const label = providerFreshnessLabel(item)
          return {
            key: `${item.provider}:${value}`,
            label: `${source?.displayName ?? item.provider} · ${label}`,
            remove: () => {
              setFreshness(freshness.filter((filter) => filter !== item))
              clear()
            },
          }
        })}
        otherFiltersActive={legacyImport !== 'all'}
        onChange={changeFilters}
        onClear={() => {
          applyScope(clearLibraryScope)
          setDraft('')
          setFreshness([])
          setLegacyImports([])
          changeFilters(emptyFilters)
        }}
        search={
          <AiSearch
            target={mediaAiSearchTarget(mediaType, available)}
            queryIdentity={queryIdentity}
            autocomplete={{
              itemKind: mediaType,
              options: (facets.data ?? []).filter(
                (option) =>
                  !filters.some(
                    (filter) =>
                      filter.field === option.field &&
                      filter.value === option.value,
                  ),
              ),
              items: titleItems,
              titlesLoading,
              titlesError,
              placeholder: `Search ${plural} or add a filter`,
              value: draft,
              disabled: queue.isPending,
              onFocus: facets.activate,
              onValueChange: setDraft,
              filterHref,
              searchHref: (value) => browseSearchHref(browseHref, { q: value }),
              onAddFilter: addFilter,
              onApplyText: (value) => {
                changeFilters({ ...browseFilters, q: value })
                setDraft('')
              },
              onOpenItem: (id, trigger) => {
                if (inspector) inspector.open({ kind: mediaType, id }, trigger)
                else router.push(`/${plural}/${encodeURIComponent(id)}`)
              },
            }}
            onApply={(plan) => {
              if (queue.isPending) return
              changeFilters({
                q: plan.q,
                filters: plan.filters,
                ranges: plan.ranges,
                listening: plan.listening ?? undefined,
                limitResults: plan.limitResults ?? undefined,
              })
              setProvider('')
              setSortBy(plan.sortBy)
              setDirection(plan.direction)
              setListeningSort(plan.listeningSort ?? undefined)
              setDraft('')
            }}
          />
        }
        filters={pageFilters}
        count={`${films.firstPage ? formatCount(films.firstPage.totalCount) : '…'} ${plural}`}
        columns={columns.controls}
      >
        {mediaType === 'album' && (
          <ListeningControls
            apiBaseUrl={apiBaseUrl}
            library="album"
            params={listeningParams}
            filter={listening}
            sortPeriod={listeningSort}
            total={films.firstPage?.totalCount}
            examples={films.loadedSlots.slice(0, 3).map(({ item }) => (
              <MediaListRow
                key={item.id}
                item={{
                  kind: item.mediaType,
                  id: item.id,
                  title: item.title,
                  artworkUrl: item.artworkUrl,
                }}
                by={null}
                play={mediaPlayGroup(item, 'row')}
              />
            ))}
            onFilterChange={(listening) =>
              changeFilters({ ...browseFilters, listening })
            }
            onSortPeriodChange={(period) => {
              if (queue.isPending) return
              setListeningSort(period)
              if (sortBy === 'listeningScrobbles') clear()
            }}
          />
        )}
      </MetadataSelectionToolbar>
      {(freshness.length > 0 ||
        (films.isError && films.total > 0) ||
        facets.isError) && (
        <div className="ops-notice">
          {freshness.length > 0 && (
            <p className="ds-help">
              Match any selected status per provider, and every filtered
              provider.
            </p>
          )}
          {films.isError && films.total > 0 && (
            <Notice
              tone="danger"
              action={
                <ReadButton size="xs" read={films.retry}>
                  Retry
                </ReadButton>
              }
            >
              Could not load {plural}.
            </Notice>
          )}
          {facets.isError && (
            <Notice
              tone="danger"
              action={
                <ReadButton size="xs" read={() => facets.refetch()}>
                  Retry
                </ReadButton>
              }
            >
              Filter suggestions unavailable.
            </Notice>
          )}
        </div>
      )}
      <SecondaryTableScroll
        ref={films.scroller}
        onScroll={films.onScroll}
        aria-label={`${noun} selection`}
        role="region"
        aria-busy={films.isFetching}
      >
        <table
          className="ds-table"
          aria-label={`${noun}s to scrape`}
          {...layout.table}
        >
          {layout.colgroup}
          <thead>
            <tr>
              <TableHead sticky={0}>
                <input
                  ref={all}
                  type="checkbox"
                  className="ds-check"
                  aria-label={`Select all loaded ${plural}`}
                  checked={allChecked}
                  disabled={queue.isPending || !ids.length}
                  onChange={(event) => {
                    changeSelection(
                      event.target.checked
                        ? [...new Set([...selected, ...ids])]
                        : [],
                    )
                    setAnchor(null)
                  }}
                />
              </TableHead>
              {visible.map((field) => (
                <SecondaryTableHead
                  key={field.key}
                  sortKey={field.key}
                  label={mediaColumnLabel(field)}
                  sortBy={sortBy}
                  direction={direction}
                  onSort={sort}
                  disabled={queue.isPending}
                  align={field.type === 'text' ? undefined : 'end'}
                  sticky={field.key === 'title' ? selectionWidth : undefined}
                  stickyEdge={field.key === 'title'}
                  resizer={columns.resizer(field.key)}
                  filter={
                    field.filterable && field.type !== 'text' ? (
                      <SecondaryHeaderFilter
                        label={`${field.label} range`}
                        disabled={queue.isPending}
                        active={ranges.some(
                          (range) => range.field === field.key,
                        )}
                      >
                        <RangeEditor
                          presentation="panel"
                          fields={[field]}
                          ranges={ranges.filter(
                            (range) => range.field === field.key,
                          )}
                          onChange={(next) => {
                            changeFilters({
                              ...browseFilters,
                              ranges: [
                                ...ranges.filter(
                                  (range) => range.field !== field.key,
                                ),
                                ...next,
                              ],
                            })
                          }}
                        />
                        <ClearSelectionRange
                          field={field.key}
                          active={ranges.some(
                            (range) => range.field === field.key,
                          )}
                          onClear={() =>
                            changeFilters({
                              ...browseFilters,
                              ranges: ranges.filter(
                                (range) => range.field !== field.key,
                              ),
                            })
                          }
                        />
                      </SecondaryHeaderFilter>
                    ) : undefined
                  }
                />
              ))}
              {columns.visible('legacyImport') && (
                <SecondaryTableHead
                  sortKey="legacyImport"
                  label="Legacy import"
                  filter={
                    <SecondaryColumnFilter
                      label="Legacy import"
                      options={[
                        { value: 'yes', label: 'Yes' },
                        { value: 'no', label: 'No' },
                      ]}
                      value={legacyImports}
                      disabled={queue.isPending}
                      onChange={(next) => {
                        setLegacyImports(next)
                        clear()
                      }}
                    />
                  }
                  sortBy={sortBy}
                  direction={direction}
                  onSort={sort}
                  disabled={queue.isPending}
                  resizer={columns.resizer('legacyImport')}
                />
              )}
              {visibleProviders.map((item) => (
                <SecondaryTableHead
                  key={item.id}
                  sortKey={`provider-${item.id}`}
                  label={`${item.displayName} · Last scraped`}
                  filter={
                    <SecondaryColumnFilter
                      label={`${item.displayName} freshness`}
                      disabled={queue.isPending}
                      options={providerFreshnessOptions}
                      value={freshness
                        .filter((filter) => filter.provider === item.id)
                        .map(providerFreshnessValue)}
                      onChange={(next) => {
                        setFreshness(
                          updateProviderFreshness(freshness, item.id, next),
                        )
                        clear()
                      }}
                    />
                  }
                  sortBy={
                    sortBy === 'lastScrapedAt' ? `provider-${provider}` : sortBy
                  }
                  direction={direction}
                  onSort={() => sort('lastScrapedAt', item.id)}
                  disabled={queue.isPending}
                  resizer={columns.resizer(`provider-${item.id}`)}
                />
              ))}
            </tr>
          </thead>
          <tbody>
            {(!films.isError || films.hasTotal) && (
              <SecondaryVirtualRows
                window={films}
                colSpan={columns.count + 1}
                renderRow={(item) => {
                  return (
                    <TableRow
                      key={item.id}
                      selected={selected.includes(item.id)}
                    >
                      <TableCell sticky={0}>
                        <input
                          type="checkbox"
                          className="ds-check"
                          aria-label={`Select ${item.title}`}
                          checked={selected.includes(item.id)}
                          disabled={queue.isPending}
                          onChange={(event) => {
                            changeSelection(
                              updateJobSelection(
                                selected,
                                ids,
                                item.id,
                                anchor,
                                'shiftKey' in event.nativeEvent &&
                                  event.nativeEvent.shiftKey === true,
                                event.target.checked,
                              ),
                            )
                            setAnchor(item.id)
                          }}
                        />
                      </TableCell>
                      {visible.map((field) => (
                        <TableCell
                          key={field.key}
                          title={
                            field.key === 'dateAdded'
                              ? item.dateAddedSource
                              : undefined
                          }
                          align={field.type === 'text' ? undefined : 'end'}
                          sticky={
                            field.key === 'title' ? selectionWidth : undefined
                          }
                          stickyEdge={field.key === 'title'}
                        >
                          {field.key === 'title' ? (
                            <MediaTableTitle
                              item={{
                                kind: item.mediaType,
                                id: item.id,
                                title: item.title,
                                artworkUrl: item.artworkUrl,
                              }}
                              notes={
                                <>
                                  {item.inLibrary === false && (
                                    <span className="ds-muted">
                                      Outside library
                                    </span>
                                  )}
                                  {item.mediaType === 'film' &&
                                    filmIdentificationStatus(
                                      item.providerReferences,
                                    ) === 'Needs ID' && (
                                      <Pill tone="attention">Needs ID</Pill>
                                    )}
                                </>
                              }
                              play={mediaPlayGroup(item, 'row')}
                            />
                          ) : (
                            <MediaBrowseValue
                              item={item}
                              field={field}
                              onFilter={addFilter}
                              filterHref={filterHref}
                            />
                          )}
                        </TableCell>
                      ))}
                      {columns.visible('legacyImport') && (
                        <TableCell>
                          {item.hasLegacyImport ? 'Yes' : 'No'}
                        </TableCell>
                      )}
                      {visibleProviders.map((source) => {
                        const state = item.providerFreshness[source.id]
                        const attempt = state?.lastAttempt
                        return (
                          <TableCell key={`scraped-${source.id}`}>
                            <FreshnessState
                              provider={source.id}
                              label={source.displayName}
                              lastSuccess={state?.lastScrapedAt}
                              attempt={attempt?.status}
                              jobId={attempt?.jobId}
                              error={attempt?.error}
                              needsId={Boolean(
                                state && !state.hasProviderIdentifier,
                              )}
                              now={now}
                            />
                          </TableCell>
                        )
                      })}
                    </TableRow>
                  )
                }}
              />
            )}
            {!films.total && (
              <TableState colSpan={columns.count + 1} error={films.isError}>
                {films.isPending
                  ? `Loading ${plural}...`
                  : films.isError
                    ? `${noun}s unavailable.`
                    : `No matching ${plural}.`}
                {films.isError && (
                  <ReadButton variant="link" size="xs" read={films.retry}>
                    Retry
                  </ReadButton>
                )}
              </TableState>
            )}
          </tbody>
        </table>
      </SecondaryTableScroll>
      {(selected.length > 0 ||
        queue.isPending ||
        queue.isError ||
        queue.data) && (
        <TableSelectionBar className="ops-selectbar">
          <span role="status">
            <b>{formatCount(selected.length)} selected</b>
          </span>
          {(selected.length > 0 || queue.isPending) && (
            <FilmProviderSelection
              providers={providers}
              selected={launchProviders}
              disabled={queue.isPending}
              onChange={(next) => {
                setSelectedProviders(next)
                setConfirmed(false)
              }}
            />
          )}
          <span className="ds-actions ds-toolbar-end">
            {!broadConfirmed ? (
              selected.length > 0 ? (
                <Button
                  variant="primary"
                  type="button"
                  disabled={
                    queue.isPending ||
                    batch?.active ||
                    !selected.length ||
                    !launchProviders.length
                  }
                  onClick={() => {
                    setConfirmed(true)
                    setConfirmedKey(confirmationKey)
                  }}
                >
                  Review {formatCount(operations)} metadata jobs
                </Button>
              ) : null
            ) : (
              <span
                className="ops-review"
                role="region"
                aria-label="Review metadata jobs"
              >
                <span>
                  <b>Queue up to {formatCount(operations)} metadata jobs</b> ·{' '}
                  {formatCount(selected.length)} {plural} ×{' '}
                  {launchProviders.length}{' '}
                  {launchProviders.length === 1 ? 'provider' : 'providers'}.
                  Only selected {plural} are queued. Missing IDs and active jobs
                  are skipped; provider limits and cooldowns apply.
                </span>
                <span className="ds-actions">
                  <Button
                    variant="primary"
                    type="button"
                    disabled={queue.isPending || batch?.active}
                    feedback={
                      queue.isPending
                        ? {
                            phase: 'pending',
                            label: `Submitting ${formatCount(progress)}/${formatCount(submissionCount)}…`,
                          }
                        : undefined
                    }
                    onClick={() => queue.mutate()}
                  >
                    Confirm {formatCount(operations)} metadata jobs
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={queue.isPending}
                    onClick={() => setConfirmed(false)}
                  >
                    Back
                  </Button>
                </span>
              </span>
            )}
            <JobBatchReceipt batch={batch} name="Metadata jobs" />
          </span>
          <details className="ops-rules">
            <summary>Scrape rules</summary>
            <p>
              Dates show successful scrapes, not imports. Failed, running and
              cancelled show the latest actual attempt. Never means no attempt
              or successful scrape; No successful scrape also includes failures.
              Only checked {plural} are queued, at provider limits. Missing IDs
              and active jobs are skipped. Freshness filters are rechecked
              before queueing; no freshness filter allows rescraping.
            </p>
          </details>
        </TableSelectionBar>
      )}
      {(queue.isError || queue.data) && (
        <div className="ops-notice">
          {queue.isError && (
            <Notice tone="danger">Check progress before retrying.</Notice>
          )}
          {queue.data &&
            (queue.data.interrupted ||
              queue.data.skipped > 0 ||
              queue.data.warnings.length > 0 ||
              !queue.data.queued) && (
              <Notice tone={queue.data.interrupted ? 'danger' : undefined}>
                {queue.data.interrupted
                  ? 'Submission unconfirmed. '
                  : !queue.data.queued && !queue.data.skipped
                    ? 'No jobs queued.'
                    : ''}
                {queue.data.skipped > 0 &&
                  `${formatCount(queue.data.skipped)} skipped.`}
                {queue.data.warnings.map((warning) => (
                  <span className="block" key={warning}>
                    {warning}
                  </span>
                ))}
              </Notice>
            )}
        </div>
      )}
    </ResultSection>
  )
}

function ClearSelectionRange({
  field,
  active,
  onClear,
}: {
  field: string
  active: boolean
  onClear: () => void
}) {
  const control = `clear-range-${field}`
  const feedback = useResultAction(control).feedback
  if (!active && !feedback) return null
  return (
    <ResultButton
      control={control}
      size="md"
      type="button"
      variant="ghost"
      disabled={!active}
      aria-label="Clear range"
      onClick={onClear}
    >
      Clear range
    </ResultButton>
  )
}
