'use client'

import { ResultFeedbackScope } from './result-feedback'
import { ReadButton } from '@/components/read-button'
import { DetailLink } from './detail-link'
import { useDeferredValue, useLayoutEffect, useRef } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Library } from 'lucide-react'
import type { BrowseFilter } from '@repo/schemas/browse'
import {
  AlbumCollectionDetailSchema,
  AlbumCollectionQuerySchema,
  AlbumCollectionRosterPageSchema,
  AlbumCollectionScanJobSchema,
  AlbumCollectionScanProvidersSchema,
  type AlbumCollectionDetail,
  type AlbumCollectionItem,
  type AlbumCollectionSort,
} from '@repo/schemas/album-collections'
import {
  FilmCollectionDetailSchema,
  FilmCollectionQuerySchema,
  type FilmCollectionDetail,
  type FilmCollectionItem,
  type FilmCollectionSort,
  type FilmCollectionQuery,
} from '@repo/schemas/film-collections'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import {
  EMPTY_VALUE,
  formatCount,
  formatDate,
  formatItemCount,
  formatRuntime,
  formatTrackLength,
} from '@repo/ui/lib/format'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { useDetailPlaceholder } from '@/hooks/useDetailPlaceholder'
import { useNestedGridDensity } from '@/hooks/useGridDensity'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { findCachedEntry } from '@/utils/detail-placeholder'
import { collectionPlaceholders } from '@/utils/detail-placeholders/collection'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import {
  collectionBrowseHref,
  collectionItemsHref,
} from '@/utils/playlist-links'
import type { MediaScope } from '@/utils/media-scope'
import { defaultBrowseView, parseBrowseView } from '@/utils/media-grid'
import { clientCacheStaleTime, clientQueryDefaults } from '@/utils/query-cache'
import { fetchApiData } from '@/utils/api'
import { parseSeriesCollectionId } from '@repo/schemas/musicbrainz-series-directory'
import {
  seriesAlbumMemberDestination,
  seriesRosterPage,
} from '@/utils/musicbrainz-series'
import { browsePageSize, virtualPageOptions } from '@/utils/virtual-browse'
import {
  libraryScopeFilterCount,
  libraryScopeQuery,
  libraryScopeUpdates,
  readLibraryScope,
  type LibraryScopeState,
} from '@/utils/library-scope'
import { useConfig } from './providers'
import { CreatorDetailState } from './creator-detail-state'
import { DetailMore } from './detail-more'
import { BrowseFilterMenu } from './browse-filter-menu'
import { libraryAddMenuItem } from './item-more'
import { DetailArt, DetailTabs, useDetailTab } from './detail-frame'
import { ProviderSources } from './provider-sources'
import BrowseToolbar, {
  BrowseColumnFilterSection,
  BrowseColumnsSection,
} from './browse-toolbar'
import { useDetailView } from './detail-inspector-context'
import { useCatalogLibraryAddition, CatalogDiscoveries } from './catalog-detail'
import { LibraryScopePills } from './library-scope-controls'
import { MediaThumb } from './media-artwork'
import { CollectionSeriesMatch } from './collection-series-match'
import {
  CollectionSeriesSections,
  SeriesCollectionDetail,
  useSeries,
} from './collection-series'
import {
  NestedMediaCard,
  NestedMediaCards,
  useNestedMediaView,
} from './nested-media-view'
import {
  SecondaryCell,
  SecondaryColumnFilter,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryVirtualRows,
  useTableColumns,
} from './secondary-table'
import { ServiceAnchor } from './service-icon-links'
import { BrowseFilterPill } from './browse-controls'
import {
  RowSelectAll,
  RowSelectRow,
  SelectAllMatching,
  rowSelectionWidth,
  useRowSelection,
} from './merge-bar'
import { CollectionSpotifyLookup } from './collection-spotify-lookup'
import { DetailListFrame } from './detail-list-frame'
import { fitDetailList } from '@/utils/detail-list-space'
import { errorMessage } from './lastfm-sync'

type CollectionDetail = AlbumCollectionDetail | FilmCollectionDetail
type CollectionSort = AlbumCollectionSort | FilmCollectionSort
type CollectionView = {
  q?: string
  sortBy: CollectionSort
  direction: 'asc' | 'desc'
  watchedStates?: FilmCollectionQuery['watchedStates']
  spotifyLink?: 'missing'
}

type CollectionColumn = {
  key: CollectionSort
  label: string
  width: number
  defaultVisible?: boolean
  required?: boolean
  align?: 'end'
  fill?: boolean
}

/** Room for the artwork thumbnail. */
const ARTWORK_WIDTH = 48

const sharedColumns: CollectionColumn[] = [
  { key: 'source', label: 'Source', width: 140, defaultVisible: false },
  { key: 'dateAdded', label: 'Added', width: 100, defaultVisible: false },
]
const filmColumns: CollectionColumn[] = [
  { key: 'position', label: 'Stored position', width: 60, align: 'end' },
  { key: 'title', label: 'Film', width: 210, required: true, fill: true },
  { key: 'releaseDate', label: 'Released', width: 100 },
  { key: 'runtimeMinutes', label: 'Runtime', width: 80, align: 'end' },
  { key: 'watched', label: 'Watched', width: 100 },
  ...sharedColumns,
]
const albumColumns: CollectionColumn[] = [
  { key: 'position', label: 'Stored position', width: 60, align: 'end' },
  { key: 'title', label: 'Album', width: 180, required: true, fill: true },
  { key: 'artists', label: 'Artists', width: 140 },
  { key: 'releaseDate', label: 'Released', width: 100 },
  { key: 'durationSec', label: 'Duration', width: 80, align: 'end' },
  ...sharedColumns,
]

type CollectionTab = 'overview' | 'series' | 'sources'
const collectionTabs: readonly [CollectionTab, ...CollectionTab[]] = [
  'overview',
  'series',
  'sources',
]
/** A collection without a series has no Series tab; a link to it opens Overview. */
const plainCollectionTabs: readonly [CollectionTab, ...CollectionTab[]] = [
  'overview',
  'sources',
]
const collectionTabAliases: Readonly<Record<string, CollectionTab>> = {
  albums: 'overview',
  films: 'overview',
}

function DateValue({
  value,
  partial,
}: {
  value: string | null
  partial?: string
}) {
  if (partial) return <time dateTime={partial}>{partial}</time>
  return value ? <time dateTime={value}>{formatDate(value)}</time> : EMPTY_VALUE
}

function collectionCount(collection: CollectionDetail) {
  return 'albumCount' in collection
    ? collection.albumCount
    : collection.filmCount
}

function albumRosterSeries(
  collection: Pick<CollectionDetail, 'series'> | undefined,
) {
  const series = collection?.series
  return series?.entityType === 'release_group' ||
    series?.entityType === 'release'
    ? series
    : undefined
}

function albumDuration(durationSec: number | null) {
  return formatTrackLength(durationSec === null ? null : durationSec * 1000)
}

function memberDestination(
  row: AlbumCollectionItem | FilmCollectionItem,
  kind: MediaScope,
  seriesId?: string,
) {
  const member = 'seriesMember' in row ? row.seriesMember : undefined
  return member && seriesId
    ? seriesAlbumMemberDestination(
        seriesId,
        member,
        seriesRosterPage(row.position),
      )
    : { kind, id: row.id, detailView: undefined }
}

type CollectionEntriesProps = {
  id: string
  mediaType: MediaScope
  /** Adds a filter to the Browse page behind the inspector, keeping it open. */
  addFilter?: (filter: BrowseFilter) => void
}

export function CollectionEntries(props: CollectionEntriesProps) {
  const seriesId =
    props.mediaType === 'album' ? parseSeriesCollectionId(props.id) : null
  return seriesId ? (
    <SeriesEntries
      id={props.id}
      seriesId={seriesId}
      addFilter={props.addFilter}
    />
  ) : (
    <CollectionContent key={`${props.mediaType}:${props.id}`} {...props} />
  )
}

/**
 * A series addressed by its MBID opens its collection when it has one, as
 * the API resolves such an ID, and otherwise the series alone.
 */
function SeriesEntries({
  id,
  seriesId,
  addFilter,
}: {
  id: string
  seriesId: string
  addFilter?: (filter: BrowseFilter) => void
}) {
  const collectionId = useSeries(seriesId).data?.collectionId
  return collectionId ? (
    <CollectionContent
      key={`album:${collectionId}`}
      id={collectionId}
      mediaType="album"
      addFilter={addFilter}
    />
  ) : (
    <SeriesCollectionDetail key={id} id={id} seriesId={seriesId} />
  )
}

function CollectionContent({
  id,
  mediaType,
  addFilter,
}: CollectionEntriesProps) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const detail = useDetailView()
  const album = mediaType === 'album'
  const requestedScope = readLibraryScope(detail.params)
  const path = `/api/v1/${album ? 'album-collections' : 'collections'}/${encodeURIComponent(id)}`
  const schema = album
    ? AlbumCollectionDetailSchema
    : FilmCollectionDetailSchema
  const queryKey = [`${mediaType}-collection`, id]
  const members = `${mediaType}s`
  const label = album ? 'Albums' : 'Films'
  const countNoun = { one: mediaType, other: members }
  const ratio = album ? undefined : 'poster'
  const querySchema = album
    ? AlbumCollectionQuerySchema
    : FilmCollectionQuerySchema
  const parsed = querySchema.safeParse(Object.fromEntries(detail.params))
  const view: CollectionView = parsed.success
    ? parsed.data
    : querySchema.parse({})
  const { sortBy, direction } = view
  const search = view.q ?? ''
  const q = useDeferredValue(search.trim())
  const watchedStates = view.watchedStates ?? []
  const missingSpotify = album && view.spotifyLink === 'missing'
  const requestedCatalog = libraryScopeQuery(requestedScope)
  const identityKey = [...queryKey, 'identity']
  const sourceParams = album ? {} : requestedCatalog
  const sourcesKey = [...queryKey, 'sources', sourceParams]
  const cachedSources = client.getQueryData<CollectionDetail>(sourcesKey)
  const knownRecord =
    client.getQueryData<CollectionDetail>(identityKey) ?? cachedSources
  const seriesTabs = useDetailTab(collectionTabs, {
    aliases: collectionTabAliases,
  })
  const plainTabs = useDetailTab(plainCollectionTabs, {
    aliases: collectionTabAliases,
  })
  const { tab, setTab } =
    knownRecord && !knownRecord.series ? plainTabs : seriesTabs
  const showSources = tab === 'sources'
  const showSeries = tab === 'series'
  type CatalogParams = ReturnType<typeof libraryScopeQuery>
  function memberPageKey(catalog: CatalogParams, seriesId?: string) {
    return [
      ...queryKey,
      ...(seriesId ? ['series-roster', seriesId] : []),
      sortBy,
      direction,
      q,
      watchedStates,
      catalog,
      ...(missingSpotify ? ['missing'] : []),
    ]
  }
  const placeholderKind = collectionPlaceholders[mediaType]
  const hasRecord =
    client.getQueryData(
      album ? identityKey : [...memberPageKey(requestedCatalog), 1],
    ) !== undefined || cachedSources !== undefined
  const placeholder = useDetailPlaceholder(placeholderKind, id, !hasRecord)
  const cachedEntry = albumRosterSeries(placeholder)
    ? findCachedEntry(client, placeholderKind, id)
    : undefined
  const cachedSeries =
    album &&
    cachedEntry &&
    Date.now() - cachedEntry.dataUpdatedAt < clientCacheStaleTime
      ? albumRosterSeries(cachedEntry.row)
      : undefined
  function filtersFor(catalog: CatalogParams) {
    return {
      ...catalog,
      ...(q ? { q } : {}),
      ...(missingSpotify ? { spotifyLink: 'missing' } : {}),
    }
  }
  function readCollection(
    params: Record<string, string>,
    signal: AbortSignal,
    priority?: RequestPriority,
  ) {
    return fetchApiData(
      apiBaseUrl,
      `${path}?${new URLSearchParams(params)}`,
      schema,
      {
        signal: detailRequestSignal(signal),
        priority,
      },
    )
  }
  async function localPage(
    catalog: CatalogParams,
    page: number,
    size: number,
    signal: AbortSignal,
  ) {
    const result = await readCollection(
      {
        ...filtersFor(catalog),
        page: String(page),
        size: String(size),
        sortBy,
        direction,
        includeSources: 'false',
        ...(watchedStates.length
          ? { watchedStates: JSON.stringify(watchedStates) }
          : {}),
      },
      signal,
    )
    return { ...result.items, summary: result, sourceTotal: undefined }
  }
  const identity = useQuery({
    queryKey: identityKey,
    enabled: album && !showSources,
    queryFn: async ({ signal }) => {
      if (
        (cachedSeries && !missingSpotify) ||
        cachedSources ||
        client.getQueryData(identityKey) !== undefined
      )
        return readCollection({ size: '1', includeSources: 'false' }, signal)
      // A cold open discovers the reader from the first local page. Ordinary
      // collections reuse that exact page once their identity is confirmed.
      const catalog =
        cachedSeries && !detail.params.has('libraryScope')
          ? libraryScopeQuery({ ...requestedScope, scope: 'all' })
          : requestedCatalog
      const page = await client.fetchQuery({
        ...virtualPageOptions(memberPageKey(catalog), 1, (number, pageSignal) =>
          localPage(catalog, number, browsePageSize, pageSignal),
        ),
        ...detailNetwork,
      })
      return page.summary
    },
    ...clientQueryDefaults,
    ...detailNetwork,
    retry: false,
  })
  const record = identity.data ?? cachedSources
  const albumSeries = album
    ? record
      ? albumRosterSeries(record)
      : cachedSeries
    : undefined
  const libraryScope: LibraryScopeState =
    albumSeries && !detail.params.has('libraryScope')
      ? { ...requestedScope, scope: 'all' }
      : requestedScope
  const scopeFilterCount =
    libraryScopeFilterCount(libraryScope) +
    Number(!!albumSeries && libraryScope.scope === 'library')
  const catalogParams = libraryScopeQuery(libraryScope)
  const filterParams = filtersFor(catalogParams)
  const roster = missingSpotify ? undefined : albumSeries
  const dataColumns: CollectionColumn[] = roster
    ? [
        { key: 'position', label: 'Series position', width: 80, align: 'end' },
        {
          key: 'sourceNumber',
          label: 'Source number',
          width: 100,
          align: 'end',
        },
        ...albumColumns.filter((c) => c.key !== 'position'),
      ]
    : album
      ? albumColumns
      : filmColumns
  // The cold identity read may fill the local cache before it finishes identifying
  // the collection. Do not show that page until we know it is the right reader.
  const rowsReady = !album || roster !== undefined || record !== undefined
  const listFrame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (rowsReady && missingSpotify && !showSources && listFrame.current)
      return fitDetailList(listFrame.current)
  }, [missingSpotify, rowsReady, showSources])
  const [savedPresentation, setPresentation] = useNestedMediaView(
    `collection-${members}`,
    defaultBrowseView(mediaType),
  )
  const presentation = parseBrowseView(
    detail.params.get('view'),
    savedPresentation,
  )
  const [density, setDensity] = useNestedGridDensity(
    mediaType,
    detail.params.get('density'),
  )
  function changeView(patch: Partial<CollectionView>) {
    const next = { ...view, ...patch }
    const params = new URLSearchParams(detail.params)
    if (album) {
      if (next.spotifyLink) params.set('spotifyLink', next.spotifyLink)
      else params.delete('spotifyLink')
    }
    for (const [key, value] of Object.entries({
      q: next.q ?? '',
      sortBy: next.sortBy,
      direction: next.direction,
      ...(!album
        ? { watchedStates: JSON.stringify(next.watchedStates ?? []) }
        : {}),
    }))
      params.set(key, value)
    detail.replace(params)
  }
  function changeLibraryScope(scope: LibraryScopeState) {
    const params = new URLSearchParams(detail.params)
    for (const [key, value] of Object.entries(libraryScopeUpdates(scope))) {
      if (value === null) params.delete(key)
      else params.set(key, value)
    }
    if (albumSeries) params.set('libraryScope', scope.scope)
    detail.replace(params)
  }
  const columns = [
    { key: 'artwork', label: 'Artwork', defaultVisible: Boolean(roster) },
    ...dataColumns,
  ]
  const table = useTableColumns(`${mediaType}-collection-items`, columns)
  const shownColumns = dataColumns.filter((column) => table.visible(column.key))
  const layout = table.layout([
    ...(missingSpotify ? [rowSelectionWidth] : []),
    ...(table.visible('artwork') ? [ARTWORK_WIDTH] : []),
    ...shownColumns.map((column) => column.key),
    ...(roster ? [140] : []),
  ])
  const query = useVirtualTable({
    queryKey: memberPageKey(catalogParams, roster?.id),
    rowHeight: 36,
    pageSize: roster ? 50 : undefined,
    presentation: { view: presentation, mediaType, density },
    fitDetail: !missingSpotify,
    enabled: !showSources && !showSeries && rowsReady,
    network: detailNetwork,
    loadPage: async (page, size, signal) => {
      if (roster) {
        const params = new URLSearchParams({
          ...catalogParams,
          libraryScope: libraryScope.scope,
          q,
          page: String(page),
          sortBy,
          direction,
        })
        const result = await fetchApiData(
          apiBaseUrl,
          `${path}/series-members?${params}`,
          AlbumCollectionRosterPageSchema,
          { signal: detailRequestSignal(signal) },
        )
        return {
          items: result.items,
          totalCount: result.total,
          sourceTotal: result.sourceTotal,
          summary: undefined,
        }
      }
      return localPage(catalogParams, page, size, signal)
    },
  })
  const firstPage = rowsReady ? query.firstPage : undefined
  const sources = useQuery({
    queryKey: sourcesKey,
    enabled:
      showSources ||
      showSeries ||
      firstPage !== undefined ||
      query.isError ||
      identity.isError,
    queryFn: ({ signal }) =>
      readCollection(
        { ...sourceParams, size: '1', includeSources: 'true' },
        signal,
        showSources ? undefined : 'low',
      ),
    ...clientQueryDefaults,
    ...detailNetwork,
    retry: false,
  })
  const loadedIds = rowsReady
    ? query.slots.flatMap(({ item }) => (item ? [item.id] : []))
    : []
  const selectionIdentity = JSON.stringify([id, filterParams, search])
  const selection = useRowSelection(loadedIds, {
    identity: selectionIdentity,
    result:
      missingSpotify && q === search.trim()
        ? { ids: loadedIds, total: query.hasTotal ? query.total : undefined }
        : undefined,
  })
  const summary = firstPage?.summary ?? identity.data ?? sources.data
  const sourceTotal = firstPage?.sourceTotal
  const displayedTotal =
    sourceTotal ??
    (summary && (!roster || showSources || showSeries)
      ? collectionCount(summary)
      : undefined)
  const scanPath = `${path}/scan`
  const scanProviders = useQuery({
    queryKey: [...queryKey, 'scan-providers'],
    enabled: album && showSources && summary !== undefined,
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, scanPath, AlbumCollectionScanProvidersSchema, {
        signal,
      }),
    retry: false,
  })
  const scan = useMutation({
    mutationFn: (provider: string) =>
      fetchApiData(apiBaseUrl, scanPath, AlbumCollectionScanJobSchema, {
        method: 'POST',
        body: JSON.stringify({ provider }),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['jobs'] })
      void client.invalidateQueries({ queryKey: ['job-activity'] })
    },
  })
  const providers = scanProviders.data?.providers ?? []
  usePlaceholderCrumb({ title: summary ? '' : (placeholder?.name ?? '') })
  const library = useCatalogLibraryAddition({
    id: summary?.id ?? id,
    kind: 'collection',
    title: summary?.name ?? '',
    inLibrary: summary?.inLibrary ?? true,
  })
  const sourceLinks = sources.data?.sourceLinks ?? []
  const sourceLabels = new Map<string, number>()
  for (const { providerLabel } of sourceLinks)
    sourceLabels.set(providerLabel, (sourceLabels.get(providerLabel) ?? 0) + 1)
  const seenLabels = new Map<string, number>()
  const destinations = sourceLinks.map((link) => {
    const { providerLabel } = link
    const position = (seenLabels.get(providerLabel) ?? 0) + 1
    seenLabels.set(providerLabel, position)
    const label =
      (sourceLabels.get(providerLabel) ?? 0) > 1
        ? `${providerLabel} (${position})`
        : providerLabel
    return { ...link, label }
  })
  function onSort(key: CollectionSort) {
    changeView({
      sortBy: key,
      direction: sortBy === key && direction === 'asc' ? 'desc' : 'asc',
    })
  }
  const watchedFilter = {
    label: 'Watched',
    options: [
      { value: 'unwatched', label: 'Unwatched' },
      { value: 'watched', label: 'Watched' },
    ] satisfies {
      value: (typeof watchedStates)[number]
      label: string
    }[],
    value: watchedStates,
    onChange: (watchedStates: FilmCollectionQuery['watchedStates']) =>
      changeView({ watchedStates }),
  }
  const empty =
    firstPage && query.hasTotal && query.total === 0
      ? q || missingSpotify || watchedStates.length || scopeFilterCount
        ? `No matching ${members}.`
        : `No ${members} in this collection.`
      : undefined
  const collectionItems = (
    <ResultFeedbackScope
      identity={JSON.stringify([
        sortBy,
        direction,
        q,
        watchedStates,
        catalogParams,
        missingSpotify,
      ])}
      result={query}
    >
      {!album && (
        <p className="ds-help">
          Stored positions are preserved, including gaps. Older imports may not
          contain the source's film order.
        </p>
      )}
      <BrowseToolbar
        libraryScope={{ value: libraryScope, onChange: changeLibraryScope }}
        activeFilters={
          scopeFilterCount || missingSpotify ? (
            <>
              <LibraryScopePills
                value={libraryScope}
                onChange={changeLibraryScope}
                defaultScope={albumSeries ? 'all' : 'library'}
              />
              {missingSpotify && (
                <BrowseFilterPill
                  removeLabel="Remove Spotify link filter"
                  onRemove={() => changeView({ spotifyLink: undefined })}
                >
                  No confirmed Spotify link
                </BrowseFilterPill>
              )}
            </>
          ) : undefined
        }
        search={
          <Input
            type="search"
            aria-label={`Search collection ${members}`}
            placeholder={`Search ${members}`}
            value={search}
            maxLength={200}
            onChange={(event) => changeView({ q: event.target.value })}
          />
        }
        sort={{
          key: sortBy,
          direction,
          options: dataColumns,
          onChange: (sortBy) => changeView({ sortBy, direction: 'asc' }),
          onDirectionChange: (direction) => changeView({ direction }),
        }}
        view={presentation}
        onViewChange={(next) => {
          setPresentation(next)
          const params = new URLSearchParams(detail.params)
          params.set('view', next)
          detail.replace(params)
        }}
        density={{
          value: density,
          onChange: (next) => {
            setDensity(next)
            const params = new URLSearchParams(detail.params)
            params.set('density', next)
            detail.replace(params)
          },
        }}
        filterCount={watchedStates.length + Number(missingSpotify)}
        filters={
          <>
            {presentation === 'table' && (
              <BrowseColumnsSection>{table.options}</BrowseColumnsSection>
            )}
            {album ? (
              <BrowseColumnFilterSection<'missing'>
                label="Spotify link"
                options={[
                  { value: 'missing', label: 'No confirmed Spotify link' },
                ]}
                value={missingSpotify ? ['missing'] : []}
                onChange={(values) => changeView({ spotifyLink: values[0] })}
              />
            ) : !album ? (
              <BrowseColumnFilterSection {...watchedFilter} />
            ) : null}
          </>
        }
        count={
          firstPage
            ? formatItemCount(
                query.total,
                countNoun,
                q ||
                  missingSpotify ||
                  watchedStates.length ||
                  (roster && libraryScope.scope !== 'all') ||
                  scopeFilterCount
                  ? displayedTotal
                  : undefined,
              )
            : undefined
        }
        countAction={
          missingSpotify && (
            <SelectAllMatching selection={selection} noun={countNoun} />
          )
        }
        end={
          summary && (
            <BrowseFilterMenu
              show={{
                label: missingSpotify
                  ? 'Show collection in Albums'
                  : album
                    ? 'Show in Albums'
                    : 'Show in Films',
                href: collectionBrowseHref(mediaType, summary.name, {
                  ...catalogParams,
                  q,
                  watchedStates,
                  sortBy,
                  direction,
                  view: presentation,
                }),
              }}
              filter={{
                field: 'collection',
                value: summary.name,
                mode: 'required',
              }}
              addFilter={addFilter}
            />
          )
        }
        compact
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
          Could not load collection {members}.
        </Notice>
      )}
      <DetailListFrame framed={missingSpotify} frame={listFrame}>
        {presentation === 'table' ? (
          <SecondaryTableScroll
            ref={query.scroller}
            onScroll={query.onScroll}
            className={missingSpotify ? 'dtl-browse-entries' : 'dtl-entries'}
            role="region"
            aria-label={`Collection ${members}`}
            data-inspector-scroll=""
            aria-busy={query.isFetching}
          >
            <table
              className="ds-table"
              aria-label={`Collection ${members}`}
              aria-rowcount={query.hasTotal ? query.total + 1 : undefined}
              {...layout.table}
            >
              {layout.colgroup}
              <TableHeader>
                <TableRow>
                  {missingSpotify && (
                    <TableHead>
                      <RowSelectAll
                        selection={selection}
                        label="Select loaded albums"
                      />
                    </TableHead>
                  )}
                  {table.visible('artwork') && (
                    <TableHead>
                      <span className="sr-only">Artwork</span>
                    </TableHead>
                  )}
                  {shownColumns.map((column) => (
                    <SecondaryTableHead
                      key={column.key}
                      sortKey={column.key}
                      label={
                        roster && column.key === 'position'
                          ? 'Series position'
                          : column.label
                      }
                      sortBy={sortBy}
                      direction={direction}
                      onSort={onSort}
                      filter={
                        column.key === 'watched' ? (
                          <SecondaryColumnFilter {...watchedFilter} />
                        ) : undefined
                      }
                      align={column.align}
                      resizer={table.resizer(column.key)}
                    />
                  ))}
                  {roster && <TableHead>Album match</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {empty && (
                  <TableState
                    colSpan={
                      table.count + Number(missingSpotify) + Number(!!roster)
                    }
                  >
                    {empty}
                  </TableState>
                )}
                <SecondaryVirtualRows
                  window={query}
                  colSpan={
                    table.count + Number(missingSpotify) + Number(!!roster)
                  }
                  renderRow={(row, index) => {
                    const destination = memberDestination(
                      row,
                      mediaType,
                      roster?.id,
                    )
                    const member =
                      'seriesMember' in row ? row.seriesMember : undefined
                    return (
                      <TableRow
                        key={row.id}
                        aria-rowindex={index + 2}
                        style={{ height: query.rowHeight }}
                      >
                        {missingSpotify && (
                          <TableCell>
                            <RowSelectRow
                              selection={selection}
                              id={row.id}
                              title={row.title}
                            />
                          </TableCell>
                        )}
                        {table.visible('artwork') && (
                          <TableCell>
                            <MediaThumb kind={mediaType} src={row.artworkUrl} />
                          </TableCell>
                        )}
                        {table.visible('position') && (
                          <TableCell align="end" className="ds-muted">
                            {formatCount(row.position)}
                          </TableCell>
                        )}
                        {roster && table.visible('sourceNumber') && (
                          <TableCell align="end">
                            {member?.number ?? EMPTY_VALUE}
                          </TableCell>
                        )}
                        {table.visible('title') && (
                          <TableCell>
                            <SecondaryCell text={row.title}>
                              <DetailLink
                                className="ds-cell-title"
                                kind={destination.kind}
                                id={destination.id}
                                view={destination.detailView}
                                workspaceLabel={row.title}
                              >
                                {row.title}
                              </DetailLink>
                            </SecondaryCell>
                          </TableCell>
                        )}
                        {'artists' in row && table.visible('artists') && (
                          <TableCell>
                            <SecondaryCell text={row.artists.join(', ')}>
                              {row.artists.join(', ') || EMPTY_VALUE}
                            </SecondaryCell>
                          </TableCell>
                        )}
                        {table.visible('releaseDate') && (
                          <TableCell className="whitespace-nowrap">
                            <DateValue
                              value={row.releaseDate}
                              partial={
                                'partialReleaseDate' in row
                                  ? row.partialReleaseDate
                                  : undefined
                              }
                            />
                          </TableCell>
                        )}
                        {'durationSec' in row &&
                          table.visible('durationSec') && (
                            <TableCell align="end">
                              {albumDuration(row.durationSec)}
                            </TableCell>
                          )}
                        {'runtimeMinutes' in row &&
                          table.visible('runtimeMinutes') && (
                            <TableCell align="end">
                              {formatRuntime(row.runtimeMinutes)}
                            </TableCell>
                          )}
                        {'watched' in row && table.visible('watched') && (
                          <TableCell>{row.watched ? 'Yes' : 'No'}</TableCell>
                        )}
                        {table.visible('source') && (
                          <TableCell>
                            <SecondaryCell text={row.source ?? undefined}>
                              {row.source ?? EMPTY_VALUE}
                            </SecondaryCell>
                          </TableCell>
                        )}
                        {table.visible('dateAdded') && (
                          <TableCell className="whitespace-nowrap">
                            <DateValue value={row.dateAdded} />
                          </TableCell>
                        )}
                        {roster && member && (
                          <TableCell>
                            <CollectionSeriesMatch
                              seriesId={roster.id}
                              member={member}
                            />
                          </TableCell>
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
            className="dtl-browse-entries"
            window={query}
            view={presentation}
            mediaType={mediaType}
            label={`Collection ${members}`}
            empty={empty}
            busy={query.isFetching}
            renderItem={(row) => {
              const member =
                'seriesMember' in row ? row.seriesMember : undefined
              return (
                <NestedMediaCard
                  view={presentation}
                  {...memberDestination(row, mediaType, roster?.id)}
                  title={row.title}
                  artworkUrl={row.artworkUrl}
                  titleAction={
                    missingSpotify && (
                      <RowSelectRow
                        selection={selection}
                        id={row.id}
                        title={row.title}
                      />
                    )
                  }
                  subtitle={(member
                    ? [
                        member.number && `No. ${member.number}`,
                        `Series position ${formatCount(row.position)}`,
                        member.artist,
                        row.releaseDate?.slice(0, 4),
                      ]
                    : [
                        'artists' in row ? row.artists.join(', ') : undefined,
                        `Position ${formatCount(row.position)}`,
                        row.releaseDate?.slice(0, 4),
                      ]
                  )
                    .filter(Boolean)
                    .join(' · ')}
                  metadata={
                    roster && member ? (
                      <CollectionSeriesMatch
                        seriesId={roster.id}
                        member={member}
                      />
                    ) : 'artists' in row ? (
                      row.durationSec === null ? undefined : (
                        albumDuration(row.durationSec)
                      )
                    ) : (
                      [
                        row.runtimeMinutes === null
                          ? undefined
                          : formatRuntime(row.runtimeMinutes),
                        row.watched ? 'Watched' : 'Unwatched',
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    )
                  }
                />
              )
            }}
          />
        )}
        {missingSpotify && (
          <CollectionSpotifyLookup
            key={selectionIdentity}
            path={path}
            query={{ ...catalogParams, ...(q ? { q } : {}) }}
            selection={selection}
          />
        )}
      </DetailListFrame>
    </ResultFeedbackScope>
  )
  const art = (
    <DetailArt
      src={null}
      ratio={ratio}
      fallback={<Library className="ds-i" aria-hidden="true" />}
    />
  )
  const retry = showSources
    ? sources.isError && sources.refetch
    : !rowsReady && identity.isError
      ? identity.refetch
      : query.isError && query.retry
  if (!summary && !firstPage && retry) {
    // The row's name stays, without the tabs or anything that acts.
    return placeholder ? (
      <article className="dtl-detail">
        <CreatorDetailState partial retry={retry} subject="collection" />
        <DetailHeader art={art} kind="Collection" title={placeholder.name} />
      </article>
    ) : (
      <CreatorDetailState retry={retry} subject="collection" />
    )
  }
  return (
    <article className="dtl-detail">
      <DetailHeader
        art={art}
        kind="Collection"
        title={summary?.name ?? placeholder?.name ?? 'Collection'}
        facts={[
          displayedTotal !== undefined
            ? formatItemCount(
                displayedTotal,
                summary?.series && sourceTotal === undefined
                  ? { one: 'saved album', other: 'saved albums' }
                  : countNoun,
              )
            : null,
          summary?.series?.type,
          sources.data?.sources?.map(({ label }) => label).join(', '),
        ]}
        links={
          summary &&
          destinations.length > 0 && (
            <span className="service-links">
              {destinations.map(({ provider, url, label }) => (
                <ServiceAnchor
                  key={`${provider}:${url}`}
                  link={{ provider, label, url }}
                  itemTitle={summary.name}
                />
              ))}
            </span>
          )
        }
        actions={
          summary && (
            <>
              {library.error}
              <DetailActionsSpacer />
              <DetailMore
                crumb={{ title: summary.name }}
                feedback={library.addition?.feedback}
                items={[
                  ...(library.addition
                    ? [libraryAddMenuItem(library.addition)]
                    : []),
                  {
                    label: `Filter ${members}`,
                    href: collectionItemsHref(mediaType, summary.name),
                  },
                ]}
              />
            </>
          )
        }
      />
      <DetailTabs
        label="Collection details"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'overview', label: 'Overview' },
          ...(summary?.series ? [{ value: 'series', label: 'Series' }] : []),
          { value: 'sources', label: 'Sources' },
        ]}
      >
        <TabsContent value="overview">
          {sources.isError && !sources.data && (
            <Notice
              tone="danger"
              action={
                <ReadButton size="xs" read={() => sources.refetch()}>
                  Retry
                </ReadButton>
              }
            >
              Could not load collection sources.
            </Notice>
          )}
          <Section
            title={albumSeries && missingSpotify ? 'Saved albums' : label}
            flush
          >
            {rowsReady ? (
              collectionItems
            ) : (
              <CreatorDetailState
                pending={!identity.isError}
                partial
                retry={identity.refetch}
                subject="collection"
              />
            )}
          </Section>
        </TabsContent>
        {summary?.series && (
          <TabsContent value="series">
            <CollectionSeriesSections seriesId={summary.series.id} />
          </TabsContent>
        )}
        <TabsContent value="sources">
          {providers.map(({ id, label }) => (
            <Button
              key={id}
              type="button"
              size="sm"
              disabled={scan.isPending}
              onClick={() => scan.mutate(id)}
              feedback={
                scan.isPending && scan.variables === id
                  ? { phase: 'pending', label: 'Queueing scan…' }
                  : undefined
              }
            >
              Scrape collection with {label}
            </Button>
          ))}
          {scan.isError && (
            <Notice tone="danger">
              {errorMessage(scan.error, 'Could not queue collection scan.')}
            </Notice>
          )}
          {scan.data && (
            <Notice
              action={
                <DetailLink kind="job" id={scan.data.jobId}>
                  Open job
                </DetailLink>
              }
            >
              Collection scan queued.
            </Notice>
          )}
          {scanProviders.isError && (
            <Notice
              tone="danger"
              action={
                <ReadButton size="xs" read={() => scanProviders.refetch()}>
                  Retry
                </ReadButton>
              }
            >
              Could not load collection scan providers.
            </Notice>
          )}
          {summary && <CatalogDiscoveries id={summary.id} kind="collection" />}
          <ProviderSources
            rows={destinations.map((link) => ({
              id: `${link.provider}:${link.url}`,
              label: link.label,
              links: [
                { provider: link.provider, label: link.name, url: link.url },
              ],
            }))}
            pending={sources.isPending}
            unavailable={
              sources.isError && !sources.data
                ? 'Could not load collection sources.'
                : undefined
            }
            onRetry={
              sources.isError && !sources.data
                ? () => sources.refetch()
                : undefined
            }
          />
        </TabsContent>
      </DetailTabs>
    </article>
  )
}
