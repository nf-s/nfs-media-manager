'use client'

import { ResultFeedbackScope } from './result-feedback'
import { ReadButton } from '@/components/read-button'
import { SubmittedJobIndicator, useSubmittedJob } from './job-indicator'
import {
  Fragment,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, Library } from 'lucide-react'
import Link from 'next/link'
import {
  albumBrowseFields,
  filmBrowseFields,
  filmIdentificationStatus,
  getBrowseValues,
  type BrowseField,
  type BrowseFilter,
} from '@repo/schemas/browse'
import {
  AlbumCollectionDetailSchema,
  AlbumCollectionMetadataInputSchema,
  AlbumCollectionQuerySchema,
  AlbumCollectionRosterPageSchema,
  AlbumCollectionScanJobSchema,
  AlbumCollectionScanProvidersSchema,
  AlbumCollectionSortSchema,
  type AlbumCollectionDetail,
  type AlbumCollectionItem,
  type AlbumCollectionSort,
} from '@repo/schemas/album-collections'
import {
  FilmCollectionDetailSchema,
  FilmCollectionQuerySchema,
  FilmCollectionSortSchema,
  type FilmCollectionDetail,
  type FilmCollectionItem,
  type FilmCollectionSort,
  type FilmCollectionQuery,
} from '@repo/schemas/film-collections'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { Section, KeyValues } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { RowValue } from '@repo/ui/components/ds/list-row'
import { EmptyValue, Pill } from '@repo/ui/components/ds/pill'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import {
  formatCount,
  formatDate,
  formatPartialDate,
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
import { providerLabel } from '@/utils/field-provenance'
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
import { DetailArt, useDetailTab } from './detail-frame'
import { PlaylistDetailTabs } from './playlist-detail-tabs'
import { ListeningTrend } from './listening-trend'
import { ProviderSources } from './provider-sources'
import BrowseToolbar, {
  BrowseColumnFilterSection,
  BrowseColumnsSection,
} from './browse-toolbar'
import { useDetailView } from './detail-inspector-context'
import { DetailLink } from './detail-link'
import { useCatalogLibraryAddition, CatalogDiscoveries } from './catalog-detail'
import { LibraryScopePills } from './library-scope-controls'
import { CollectionSeriesMatch } from './collection-series-match'
import {
  CollectionSeriesSections,
  SeriesCollectionDetail,
  useSeries,
} from './collection-series'
import { NestedMediaCards, useNestedMediaView } from './nested-media-view'
import {
  SecondaryColumnFilter,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryVirtualRows,
  useTableColumns,
  type TableColumn,
} from './secondary-table'
import { ServiceAnchor } from './service-icon-links'
import { BrowseFilterPill, BrowseTagBadges } from './browse-controls'
import {
  MediaCard,
  MediaListRow,
  MediaTableTitle,
  mediaPlayGroup,
} from './media-browse-views'
import { albumListMaximum, albumPlays, scrobbleMeter } from './listening-meters'
import { MediaListHead } from './library-playlist-detail'
import {
  MediaBrowseValue,
  MediaCreatorLinks,
  MediaHeadlineRating,
  defaultAlbumColumns,
  defaultFilmColumns,
  isMissingBrowseValue,
  mediaColumnLabel,
  mediaColumnWidth,
  mediaCreatorCredits,
} from './media-browse-cells'
import { usePlayback } from './playback-provider'
import type { RowSelectionState } from '@/utils/row-selection'
import { useDetailListFiltering } from './track-browse-items'
import {
  RowSelectAll,
  RowSelectRow,
  SelectAllMatching,
  SelectionBar,
  rowSelectionWidth,
  useRowSelection,
} from './merge-bar'
import {
  CollectionBatchStatus,
  CollectionMetadataCoverage,
  CollectionMetadataReview,
  collectionPosition,
  refreshCollectionMetadataCoverage,
  useCollectionActivity,
  type CollectionMetadataReceipt,
  type CollectionMetadataRequest,
  type CollectionMetadataStatus,
} from './collection-metadata'
import { CollectionSpotifyLookup } from './collection-spotify-lookup'
import { DetailListFrame } from './detail-list-frame'
import { fitDetailList } from '@/utils/detail-list-space'
import { errorMessage } from './lastfm-sync'

type CollectionDetail = AlbumCollectionDetail | FilmCollectionDetail
type CollectionMetadataReturn = {
  request: CollectionMetadataRequest
  selection: RowSelectionState
  choosing: boolean
}
type CollectionSort = AlbumCollectionSort | FilmCollectionSort
type CollectionView = {
  q?: string
  sortBy: CollectionSort
  direction: 'asc' | 'desc'
  watchedStates?: FilmCollectionQuery['watchedStates']
  spotifyLink?: 'missing'
  metadataStatus?: CollectionMetadataStatus
  metadataProvider?: string
}

/**
 * A column of the members table: the collection's own value (position,
 * source number), or the Albums or Films Browse field it shows. `sort` is
 * the collection's sort for the column, when it has one.
 */
type CollectionColumn = TableColumn & {
  field?: BrowseField
  sort?: CollectionSort
  align?: 'end'
}

/**
 * Albums and Films Browse's default columns (BROWSE-03d) after the stored or
 * series position, with the collection's own Duration and Source before the
 * trailing tags, which take the spare width.
 */
function collectionColumns(
  mediaType: MediaScope,
  roster: boolean,
): CollectionColumn[] {
  const album = mediaType === 'album'
  const fields = album ? albumBrowseFields : filmBrowseFields
  const sorts = album ? AlbumCollectionSortSchema : FilmCollectionSortSchema
  const keys = (album ? defaultAlbumColumns : defaultFilmColumns).flatMap(
    (key) =>
      key === 'dateAdded' && album
        ? [key, 'durationSec']
        : key === 'genre'
          ? ['source', key]
          : [key],
  )
  const browse = keys.flatMap((key): CollectionColumn[] => {
    const field = fields.find((item) => item.key === key)
    if (!field) return []
    const sort = sorts.safeParse(key === 'artist' ? 'artists' : key)
    return [
      {
        key,
        field,
        label: mediaColumnLabel(field),
        width: mediaColumnWidth(field),
        required: key === 'title',
        fill: key === 'genre',
        defaultVisible: key !== 'source',
        sort: sort.success ? sort.data : undefined,
        align: field.type === 'text' ? undefined : 'end',
      },
    ]
  })
  return [
    {
      key: 'position',
      label: roster ? 'Series position' : 'Stored position',
      width: roster ? 80 : 60,
      resizable: false,
      sort: 'position',
      align: 'end',
    },
    ...(roster
      ? [
          {
            key: 'sourceNumber',
            label: 'Source number',
            width: 100,
            resizable: false,
            sort: 'sourceNumber',
            align: 'end',
          } satisfies CollectionColumn,
        ]
      : []),
    ...browse,
  ]
}

/** The Album match column of a series roster: one row control. */
const ALBUM_MATCH_WIDTH = 140

type CollectionTab =
  | 'overview'
  | 'series'
  | 'listening'
  | 'coverage'
  | 'sources'
const collectionTabs: readonly [CollectionTab, ...CollectionTab[]] = [
  'overview',
  'series',
  'listening',
  'coverage',
  'sources',
]
/** A collection without a series has no Series tab; a link to it opens Overview. */
const plainCollectionTabs: readonly [CollectionTab, ...CollectionTab[]] = [
  'overview',
  'listening',
  'coverage',
  'sources',
]
const collectionTabAliases: Readonly<Record<string, CollectionTab>> = {
  albums: 'overview',
  films: 'overview',
}

function DateValue({
  value,
  release,
}: {
  value: string | null
  release?: boolean
}) {
  return value ? (
    <time dateTime={value}>
      {release ? formatPartialDate(value) : formatDate(value)}
    </time>
  ) : (
    <EmptyValue />
  )
}

type CollectionRow = AlbumCollectionItem | FilmCollectionItem

function seriesMemberOf(row: CollectionRow) {
  return 'seriesMember' in row ? row.seriesMember : undefined
}

/**
 * A member's own value for a column, for a member without a Browse item or
 * a Browse value: a series member without a saved album, or a partial date.
 */
function ownValue(row: CollectionRow, key: string): ReactNode {
  switch (key) {
    case 'artist':
      return 'artists' in row && row.artists.length ? (
        row.artists.join(', ')
      ) : (
        <EmptyValue />
      )
    case 'releaseDate':
      return (
        <DateValue
          release
          value={
            ('partialReleaseDate' in row
              ? row.partialReleaseDate
              : undefined) ?? row.releaseDate
          }
        />
      )
    case 'dateAdded':
      return <DateValue value={row.dateAdded} />
    case 'durationSec':
      return 'durationSec' in row && row.durationSec !== null ? (
        albumDuration(row.durationSec)
      ) : (
        <EmptyValue />
      )
    case 'runtimeMinutes':
      return 'runtimeMinutes' in row && row.runtimeMinutes !== null ? (
        formatRuntime(row.runtimeMinutes)
      ) : (
        <EmptyValue />
      )
    case 'watched':
      return 'watched' in row ? row.watched ? 'Yes' : 'No' : <EmptyValue />
    case 'source':
      return row.source ?? <EmptyValue />
    default:
      return <EmptyValue />
  }
}

/** Parts of a byline or meta value, between middle dots. */
function dotted(parts: ReactNode[]) {
  return parts
    .filter((part) => part !== null && part !== undefined && part !== '')
    .map((part, index) => (
      <Fragment key={index}>
        {index ? ' · ' : null}
        {part}
      </Fragment>
    ))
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

/** The detail a member's title and artwork open. */
function memberDestination(
  row: CollectionRow,
  kind: MediaScope,
  seriesId?: string,
) {
  const member = seriesMemberOf(row)
  if (!member || !seriesId) return { kind, id: row.id }
  const { detailView, ...target } = seriesAlbumMemberDestination(
    seriesId,
    member,
    seriesRosterPage(row.position),
  )
  return { ...target, view: detailView }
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
  const playback = usePlayback()
  const album = mediaType === 'album'
  const filtering = useDetailListFiltering(
    album ? '/albums' : '/films',
    addFilter,
  )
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
  const metadataStatus = album ? view.metadataStatus : undefined
  const metadataProvider = metadataStatus ? view.metadataProvider : undefined
  const returnView = detail.params.toString()
  const returnKey = ['collection-metadata-return', path, returnView]
  const [returnDraft] = useState(() =>
    client.getQueryData<CollectionMetadataReturn>(returnKey),
  )
  useEffect(() => {
    if (returnDraft)
      client.removeQueries({
        queryKey: ['collection-metadata-return', path, returnView],
        exact: true,
      })
  }, [client, path, returnDraft, returnView])
  const [choosing, setChoosing] = useState<boolean | undefined>(
    returnDraft?.choosing,
  )
  const [metadataReview, setMetadataReview] = useState<
    CollectionMetadataRequest | undefined
  >(returnDraft?.request)
  const [metadataReceipt, setMetadataReceipt] =
    useState<CollectionMetadataReceipt>()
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
  const plainTabs = useDetailTab<CollectionTab>(
    album ? plainCollectionTabs : ['overview', 'coverage', 'sources'],
    {
      aliases: collectionTabAliases,
    },
  )
  const { tab, setTab, tabHref } =
    !album || (knownRecord && !knownRecord.series) ? plainTabs : seriesTabs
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
      ...(metadataStatus ? [metadataStatus, metadataProvider] : []),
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
      ...(metadataStatus ? { metadataStatus } : {}),
      ...(metadataProvider ? { metadataProvider } : {}),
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
  const roster = missingSpotify || metadataStatus ? undefined : albumSeries
  const showsMetadata = album && record !== undefined && !albumSeries
  const selecting = showsMetadata
    ? (choosing ?? missingSpotify)
    : missingSpotify
  const columns = collectionColumns(mediaType, roster !== undefined)
  // The cold identity read may fill the local cache before it finishes identifying
  // the collection. Do not show that page until we know it is the right reader.
  const rowsReady = !album || roster !== undefined || record !== undefined
  const listFrame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (rowsReady && selecting && tab === 'overview' && listFrame.current)
      return fitDetailList(listFrame.current)
  }, [selecting, rowsReady, tab])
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
  function showMetadataAlbums(
    scope: 'all' | 'outside' | 'library',
    status?: CollectionMetadataStatus,
    provider?: string,
    keepSearch = false,
  ) {
    const params = new URLSearchParams(detail.params)
    params.delete('tab')
    if (!keepSearch) {
      setChoosing(false)
      params.delete('q')
      params.delete('spotifyLink')
      params.delete('discoverySources')
      params.delete('discoverySourceMode')
      params.delete('discoverySourceScope')
    }
    params.set('libraryScope', scope)
    if (status) params.set('metadataStatus', status)
    else params.delete('metadataStatus')
    if (provider) params.set('metadataProvider', provider)
    else params.delete('metadataProvider')
    detail.replace(params)
  }
  const table = useTableColumns(`${mediaType}-collection-items`, columns)
  const shownColumns = columns.filter((column) => table.visible(column.key))
  const layout = table.layout([
    ...(selecting ? [rowSelectionWidth] : []),
    ...shownColumns.map((column) => column.key),
    ...(roster ? [ALBUM_MATCH_WIDTH] : []),
  ])
  // The selection, position and source number pin at the start and the
  // title beside them, as Browse pins its selection and title.
  const pinned = new Map<string, number>()
  let pinnedWidth = selecting ? rowSelectionWidth : 0
  for (const column of shownColumns) {
    if (!['position', 'sourceNumber', 'title'].includes(column.key)) break
    pinned.set(column.key, pinnedWidth)
    pinnedWidth += column.width ?? 0
  }
  const sortOptions = columns.flatMap(({ sort, label }) =>
    sort ? [{ key: sort, label }] : [],
  )
  const query = useVirtualTable({
    queryKey: memberPageKey(catalogParams, roster?.id),
    pageSize: roster ? 50 : undefined,
    presentation: {
      view: presentation,
      mediaType,
      density,
      tagsLine: 'above-compact',
      listHead: true,
    },
    fitDetail: !selecting,
    enabled: tab === 'overview' && rowsReady,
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
  const most =
    album && presentation === 'list'
      ? albumListMaximum<CollectionRow>(firstPage, (row) =>
          albumPlays(row.browseItem),
        )
      : undefined
  const sources = useQuery({
    queryKey: sourcesKey,
    enabled:
      tab !== 'overview' ||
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
    initial: returnDraft?.selection,
    result:
      selecting && q === search.trim()
        ? { ids: loadedIds, total: query.hasTotal ? query.total : undefined }
        : undefined,
  })
  const summary = firstPage?.summary ?? identity.data ?? sources.data
  const activity = useCollectionActivity(path, album && summary !== undefined)
  const counts = activity.activity.data?.counts
  const metadataBusy = Boolean(
    activity.batch?.active || activity.activity.data?.paused,
  )
  function reviewMetadata(provider?: string, explain = false) {
    const fromOverview = tab === 'overview'
    const explicitSelection = fromOverview && selection.count > 0
    setMetadataReview({
      query: AlbumCollectionMetadataInputSchema.shape.query.parse({
        sortBy: AlbumCollectionSortSchema.parse(sortBy),
        direction,
        ...(fromOverview
          ? explicitSelection
            ? filterParams
            : { ...filterParams, libraryScope: 'outside' }
          : { libraryScope: 'outside' }),
      }),
      selection:
        explicitSelection && !selection.matching
          ? { kind: 'explicit', ids: selection.ids }
          : {
              kind: 'matching',
              excludedIds: explicitSelection ? selection.excludeIds : [],
            },
      explicitSelection,
      provider,
      draft:
        explain && provider
          ? {
              providers: [provider],
              limit: '25',
              evidence: { provider, eligibleOnly: false },
            }
          : undefined,
    })
  }
  const sourceTotal = firstPage?.sourceTotal
  const displayedTotal =
    sourceTotal ??
    (summary && (!roster || showSources || showSeries)
      ? collectionCount(summary)
      : undefined)
  const scanPath = `${path}/scan`
  const scanProviders = useQuery({
    queryKey: [...queryKey, 'scan-providers'],
    enabled:
      album && (showSources || tab === 'coverage') && summary !== undefined,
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
    onSuccess: ({ jobId }) => {
      activity.remember({ scanJobId: jobId })
      void client.invalidateQueries({ queryKey: ['jobs'] })
      void client.invalidateQueries({ queryKey: ['job-activity'] })
      void activity.activity.refetch()
    },
  })
  const scanReceipt = useSubmittedJob(
    activity.activity.data?.scanJobId ?? scan.data?.jobId,
  )
  const wasScanning = useRef(false)
  const scanStatus = scanReceipt.job?.status
  const refreshActivity = activity.activity.refetch
  useEffect(() => {
    if (scanReceipt.active) {
      wasScanning.current = true
      return
    }
    if (!wasScanning.current || !scanStatus) return
    wasScanning.current = false
    void refreshActivity()
    if (scanStatus === 'succeeded') {
      void client.invalidateQueries({
        queryKey: [`${mediaType}-collection`, id],
      })
      void client.invalidateQueries({ queryKey: ['album-collections'] })
      void refreshCollectionMetadataCoverage(client, path)
    }
  }, [
    scanReceipt.active,
    scanStatus,
    refreshActivity,
    client,
    mediaType,
    id,
    path,
  ])
  const providers = scanProviders.data?.providers ?? []
  const scanControls = (
    <>
      {tab === 'coverage' &&
        !scanReceipt.jobId &&
        activity.activity.isSuccess && <span>No scan yet</span>}
      <SubmittedJobIndicator receipt={scanReceipt} name="Collection scan" />
      {tab === 'coverage' && scanProviders.isSuccess && !providers.length && (
        <span>
          No verified scan source.{' '}
          <Link href={tabHref('sources')}>Sources</Link>
        </span>
      )}
      {providers.map(({ id, label }) => (
        <Button
          key={id}
          type="button"
          size="sm"
          disabled={scan.isPending || scanReceipt.active}
          onClick={() => scan.mutate(id)}
          feedback={
            scan.isPending && scan.variables === id
              ? { phase: 'pending', label: 'Queueing scan…' }
              : undefined
          }
        >
          {tab === 'coverage' && providers.length === 1
            ? 'Refresh collection'
            : `Scrape collection with ${label}`}
        </Button>
      ))}
      {scan.isError && (
        <Notice tone="danger">
          {errorMessage(scan.error, 'Could not queue collection scan.')}
        </Notice>
      )}
      {scanProviders.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={scanProviders.refetch}>
              Retry
            </ReadButton>
          }
        >
          Could not load collection scan providers.
        </Notice>
      )}
    </>
  )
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
  const grid = presentation === 'grid'
  const compactCards = density === 'compact'

  function memberIdentity(row: CollectionRow) {
    return {
      kind: mediaType,
      title: row.title,
      artworkUrl: row.artworkUrl,
      detail: memberDestination(row, mediaType, roster?.id),
    }
  }

  /** The Browse play group: Play, Add to queue and More for an album; More alone for a film. */
  function playGroup(row: CollectionRow, place: 'tile' | 'row') {
    return row.browseItem ? mediaPlayGroup(row.browseItem, place) : null
  }

  function playing({ browseItem: item }: CollectionRow) {
    return (
      item?.mediaType === 'album' &&
      playback.current?.albumId === item.id &&
      playback.snapshot !== null &&
      !playback.snapshot.paused
    )
  }

  function needsId({ browseItem: item }: CollectionRow) {
    return (
      item?.mediaType === 'film' &&
      filmIdentificationStatus(item.providerReferences) === 'Needs ID'
    )
  }

  function tags({ browseItem: item }: CollectionRow, max: number) {
    return item ? (
      <BrowseTagBadges
        tags={item.tags.map((tag) => tag.name)}
        artistTags={item.mediaType === 'album' ? item.artistTags : undefined}
        onFilter={filtering.onFilter}
        filterHref={filtering.filterHref}
        max={max}
      />
    ) : undefined
  }

  /** The Browse creators, or the member's own artist without a Browse item. */
  function creators(row: CollectionRow) {
    const item = row.browseItem
    if (item && mediaCreatorCredits(item).length)
      return <MediaCreatorLinks item={item} filterHref={filtering.filterHref} />
    return ('artists' in row && row.artists.join(', ')) || null
  }

  /** The series number and position before the creator, as `#n` in a playlist. */
  function positionParts(row: CollectionRow) {
    const member = seriesMemberOf(row)
    return [
      member?.number ? `No. ${member.number}` : null,
      album
        ? collectionPosition(row.position)
        : `#${formatCount(row.position)}`,
    ]
  }

  function year(row: CollectionRow) {
    return (
      row.releaseDate?.slice(0, 4) ??
      ('partialReleaseDate' in row
        ? row.partialReleaseDate?.slice(0, 4)
        : undefined)
    )
  }

  /** The duration or runtime and watched state the collection list shows. */
  function lengthParts(row: CollectionRow, runtime: boolean) {
    if ('durationSec' in row)
      return [row.durationSec === null ? null : albumDuration(row.durationSec)]
    return [
      runtime && row.runtimeMinutes !== null
        ? formatRuntime(row.runtimeMinutes)
        : null,
      row.watched ? 'Watched' : 'Unwatched',
    ]
  }

  function seriesMatch(row: CollectionRow) {
    const member = seriesMemberOf(row)
    return roster && member ? (
      <CollectionSeriesMatch seriesId={roster.id} member={member} />
    ) : null
  }

  /**
   * A Browse value, or the member's own where Browse has none or the member
   * is pinned to a partial release date.
   */
  function cellValue(row: CollectionRow, field: BrowseField) {
    const item = row.browseItem
    const partialDate =
      field.key === 'releaseDate' &&
      'partialReleaseDate' in row &&
      Boolean(row.partialReleaseDate)
    return item &&
      !partialDate &&
      !isMissingBrowseValue(getBrowseValues(item)[field.key]) ? (
      <MediaBrowseValue
        item={item}
        field={field}
        onFilter={filtering.onFilter}
        filterHref={filtering.filterHref}
      />
    ) : (
      ownValue(row, field.key)
    )
  }

  /** The list's trailing values, as Albums and Films Browse lists show them. */
  function listMeta(row: CollectionRow) {
    const fields = album ? albumBrowseFields : filmBrowseFields
    const number = fields.find(
      (field) => field.key === (album ? 'scrobbles' : 'runtimeMinutes'),
    )
    const added = fields.find((field) => field.key === 'dateAdded')
    const item = row.browseItem
    return (
      <>
        <RowValue kind="rating">
          {item && <MediaHeadlineRating item={item} />}
        </RowValue>
        <RowValue
          kind="num"
          meter={scrobbleMeter(albumPlays(item), most, 'album')}
        >
          {number && cellValue(row, number)}
        </RowValue>
        <RowValue kind="date">
          {added && (
            <span title={item?.dateAddedSource ?? undefined}>
              {cellValue(row, added)}
            </span>
          )}
        </RowValue>
      </>
    )
  }

  function metadataRowAction(row: CollectionRow) {
    if (metadataStatus !== 'review' && metadataStatus !== 'failed')
      return undefined
    const providers = metadataProvider
      ? [metadataProvider]
      : 'issueProviders' in row
        ? row.issueProviders
        : undefined
    return (providers?.length ? providers : [undefined]).map((provider) => (
      <Button key={provider ?? 'all'} size="xs" variant="link" asChild>
        <DetailLink
          kind="album"
          id={row.id}
          tab="sources"
          view={{
            ...(provider ? { sourceProvider: provider } : {}),
            sourceMode: metadataStatus === 'review' ? 'match' : 'history',
          }}
        >
          {metadataStatus === 'review' ? 'Review' : 'Failed attempt'}
          {provider &&
            ' ' +
              (provider === 'serply'
                ? 'Rate Your Music'
                : providerLabel(provider))}
        </DetailLink>
      </Button>
    ))
  }

  /** The member as the Albums or Films Browse card or list row. */
  function renderItem(row: CollectionRow, index: number) {
    const item = row.browseItem
    if (grid) {
      const meta = dotted([
        year(row),
        ...(roster ? [] : lengthParts(row, true)),
      ])
      return (
        <MediaCard
          item={memberIdentity(row)}
          index={index}
          playing={playing(row)}
          badge={needsId(row) ? 'Needs ID' : undefined}
          play={playGroup(row, 'tile')}
          titleAction={
            selecting ? (
              <RowSelectRow
                selection={selection}
                id={row.id}
                title={row.title}
              />
            ) : (
              metadataRowAction(row)
            )
          }
          by={dotted([...positionParts(row), creators(row) ?? <EmptyValue />])}
          meta={
            <>
              <span>{meta.length ? meta : <EmptyValue />}</span>
              {seriesMatch(row) ??
                (!compactCards && item && <MediaHeadlineRating item={item} />)}
            </>
          }
          tags={
            compactCards
              ? undefined
              : tags(row, item?.mediaType === 'film' ? 1 : 2)
          }
        />
      )
    }
    const compactRow = query.compactList === true
    return (
      <MediaListRow
        item={memberIdentity(row)}
        index={index}
        playing={playing(row)}
        by={
          <>
            {dotted([
              ...positionParts(row),
              creators(row),
              year(row),
              ...lengthParts(row, compactRow),
            ])}
            {needsId(row) && (
              <>
                {' '}
                <Pill tone="attention">Needs ID</Pill>
              </>
            )}
          </>
        }
        play={playGroup(row, 'row')}
        // A roster's album match takes the tags column on wide rows; compact
        // rows hide tags, so there it stays the trailing action.
        tags={roster ? !compactRow && seriesMatch(row) : tags(row, 3)}
        meta={listMeta(row)}
        action={
          selecting ? (
            <RowSelectRow selection={selection} id={row.id} title={row.title} />
          ) : compactRow && roster ? (
            (seriesMatch(row) ?? undefined)
          ) : (
            metadataRowAction(row)
          )
        }
      />
    )
  }

  /** One table cell: the member's position or number, or its Browse cell. */
  function renderCell(row: CollectionRow, column: CollectionColumn) {
    if (column.key === 'position')
      return album && row.position === 0 ? (
        <EmptyValue />
      ) : (
        formatCount(row.position)
      )
    if (column.key === 'sourceNumber')
      return seriesMemberOf(row)?.number ?? <EmptyValue />
    const { field } = column
    if (!field) return <EmptyValue />
    return field.key === 'title' ? (
      <MediaTableTitle
        item={memberIdentity(row)}
        notes={
          needsId(row) ? (
            <Pill tone="attention">Needs ID</Pill>
          ) : (
            metadataRowAction(row)
          )
        }
        play={playGroup(row, 'row')}
      />
    ) : (
      cellValue(row, field)
    )
  }

  const collectionItems = (
    <ResultFeedbackScope
      identity={JSON.stringify([
        sortBy,
        direction,
        q,
        watchedStates,
        catalogParams,
        missingSpotify,
        metadataStatus,
        metadataProvider,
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
          scopeFilterCount || missingSpotify || metadataStatus ? (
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
              {metadataStatus && (
                <BrowseFilterPill
                  removeLabel="Remove metadata filter"
                  onRemove={() =>
                    showMetadataAlbums(
                      libraryScope.scope,
                      undefined,
                      undefined,
                      true,
                    )
                  }
                >
                  {[
                    metadataStatus === 'have'
                      ? 'With metadata'
                      : metadataStatus === 'missing'
                        ? 'Missing metadata'
                        : metadataStatus === 'failed'
                          ? 'Failed'
                          : 'Needs review',
                    metadataProvider &&
                      (metadataProvider === 'serply'
                        ? 'Rate Your Music'
                        : providerLabel(metadataProvider)),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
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
          options: sortOptions,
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
        filterCount={
          watchedStates.length +
          Number(missingSpotify) +
          Number(Boolean(metadataStatus))
        }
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
                onChange={(values) => {
                  setChoosing(values.length > 0)
                  changeView({ spotifyLink: values[0] })
                }}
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
          showsMetadata ? (
            <span className="ds-actions">
              <Button
                size="xs"
                variant="link"
                aria-pressed={selecting}
                onClick={() => {
                  if (selecting) selection.clear()
                  setChoosing(!selecting)
                }}
              >
                {selecting ? 'Clear selection' : 'Select'}
              </Button>
              {selecting && (
                <SelectAllMatching selection={selection} noun={countNoun} />
              )}
            </span>
          ) : (
            missingSpotify && (
              <SelectAllMatching selection={selection} noun={countNoun} />
            )
          )
        }
        end={
          summary && (
            <BrowseFilterMenu
              show={{
                label:
                  missingSpotify || metadataStatus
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
      <DetailListFrame framed={selecting} frame={listFrame}>
        {presentation === 'table' ? (
          <SecondaryTableScroll
            ref={query.scroller}
            onScroll={query.onScroll}
            className={selecting ? 'dtl-browse-entries' : 'dtl-entries'}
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
                  {selecting && (
                    <TableHead sticky={0}>
                      <RowSelectAll
                        selection={selection}
                        label="Select loaded albums"
                      />
                    </TableHead>
                  )}
                  {shownColumns.map((column) =>
                    column.sort ? (
                      <SecondaryTableHead
                        key={column.key}
                        sortKey={column.sort}
                        label={column.label}
                        sortBy={sortBy}
                        direction={direction}
                        onSort={onSort}
                        filter={
                          column.key === 'watched' ? (
                            <SecondaryColumnFilter {...watchedFilter} />
                          ) : undefined
                        }
                        align={column.align}
                        sticky={pinned.get(column.key)}
                        stickyEdge={column.key === 'title'}
                        resizer={table.resizer(column.key)}
                      />
                    ) : (
                      <TableHead
                        key={column.key}
                        align={column.align}
                        sticky={pinned.get(column.key)}
                        stickyEdge={column.key === 'title'}
                        resizer={table.resizer(column.key)}
                      >
                        {column.label}
                      </TableHead>
                    ),
                  )}
                  {roster && <TableHead>Album match</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {empty && (
                  <TableState
                    colSpan={table.count + Number(selecting) + Number(!!roster)}
                  >
                    {empty}
                  </TableState>
                )}
                <SecondaryVirtualRows
                  window={query}
                  colSpan={table.count + Number(selecting) + Number(!!roster)}
                  renderRow={(row, index) => (
                    <TableRow
                      key={row.id}
                      aria-rowindex={index + 2}
                      data-state={playing(row) ? 'playing' : undefined}
                    >
                      {selecting && (
                        <TableCell sticky={0}>
                          <RowSelectRow
                            selection={selection}
                            id={row.id}
                            title={row.title}
                          />
                        </TableCell>
                      )}
                      {shownColumns.map((column) => (
                        <TableCell
                          key={column.key}
                          align={column.align}
                          sticky={pinned.get(column.key)}
                          stickyEdge={column.key === 'title'}
                          className={
                            column.key === 'position' ? 'ds-muted' : undefined
                          }
                          title={
                            column.key === 'dateAdded'
                              ? (row.browseItem?.dateAddedSource ?? undefined)
                              : undefined
                          }
                        >
                          {renderCell(row, column)}
                        </TableCell>
                      ))}
                      {roster && <TableCell>{seriesMatch(row)}</TableCell>}
                    </TableRow>
                  )}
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
            browseList
            head={
              <MediaListHead
                library={album ? 'albums' : 'films'}
                tags={roster ? 'Album match' : undefined}
                action={
                  selecting ||
                  metadataStatus === 'review' ||
                  metadataStatus === 'failed'
                }
              />
            }
            renderItem={renderItem}
          />
        )}
        {showsMetadata && selecting && (
          <SelectionBar
            selection={selection}
            total={selection.total}
            actions={
              <Button
                size="sm"
                disabled={metadataBusy}
                onClick={() => reviewMetadata()}
              >
                Scrape albums…
              </Button>
            }
          />
        )}
        {albumSeries && missingSpotify && (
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
        kind={summary?.series ? 'Series' : 'Collection'}
        title={summary?.name ?? placeholder?.name ?? 'Collection'}
        facts={[
          summary?.inLibrary === false ? 'Outside library' : null,
          showsMetadata && counts ? (
            <Button
              variant="link"
              size="xs"
              onClick={() => showMetadataAlbums('all')}
            >
              {formatItemCount(counts.all, countNoun)}
            </Button>
          ) : displayedTotal !== undefined ? (
            formatItemCount(
              displayedTotal,
              summary?.series && sourceTotal === undefined
                ? { one: 'saved album', other: 'saved albums' }
                : countNoun,
            )
          ) : null,
          showsMetadata && counts ? (
            <Button
              variant="link"
              size="xs"
              onClick={() => showMetadataAlbums('outside')}
            >
              {formatCount(counts.outside)} outside library
            </Button>
          ) : null,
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
              {showsMetadata && tab !== 'coverage' && (
                <Button size="sm" onClick={() => setTab('coverage')}>
                  <Activity className="ds-i" aria-hidden="true" />
                  Manage scraping
                </Button>
              )}
              <DetailActionsSpacer />
              {showsMetadata && tab !== 'coverage' && (
                <CollectionBatchStatus batch={activity.batch} />
              )}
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
      {metadataReceipt && (
        <Notice action={<CollectionBatchStatus batch={activity.batch} />}>
          {formatCount(metadataReceipt.queued)} queued ·{' '}
          {formatCount(metadataReceipt.skipped)} skipped
          {metadataReceipt.warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </Notice>
      )}
      <PlaylistDetailTabs
        music={album}
        series={Boolean(summary?.series)}
        label="Collection details"
        value={tab}
        onChange={setTab}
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
            aside={
              showsMetadata && !selection.count ? (
                <Button
                  variant="link"
                  size="xs"
                  disabled={metadataBusy}
                  onClick={() => reviewMetadata()}
                >
                  Scrape albums…
                </Button>
              ) : undefined
            }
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
        {album && (
          <TabsContent value="listening">
            <ListeningTrend kind="collection" id={id} />
          </TabsContent>
        )}
        <TabsContent value="coverage">
          {showsMetadata ? (
            <CollectionMetadataCoverage
              path={path}
              scan={scanControls}
              state={activity}
              onReview={reviewMetadata}
              onShow={showMetadataAlbums}
            />
          ) : (
            summary && (
              <Section title="Coverage">
                <KeyValues
                  items={[
                    {
                      label,
                      value: (
                        <Link
                          href={collectionItemsHref(mediaType, summary.name)}
                        >
                          {formatCount(collectionCount(summary))}
                        </Link>
                      ),
                    },
                    {
                      label: 'Sources',
                      value: (
                        <Link href={tabHref('sources')}>
                          {sources.data
                            ? formatCount(sources.data.sources?.length ?? 0)
                            : 'Open sources'}
                        </Link>
                      ),
                    },
                  ]}
                />
              </Section>
            )
          )}
        </TabsContent>
        <TabsContent value="sources">
          {album && scanControls}
          {showsMetadata && (
            <Button variant="link" size="xs" onClick={() => setTab('coverage')}>
              Coverage by provider
            </Button>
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
      </PlaylistDetailTabs>
      {metadataReview && (
        <CollectionMetadataReview
          path={path}
          request={metadataReview}
          onClose={() => setMetadataReview(undefined)}
          onQueued={(receipt) => {
            activity.remember({ batchId: receipt.batchId, paused: false })
            setMetadataReceipt(receipt)
            setMetadataReview(undefined)
          }}
          onNavigate={(request) => {
            client.setQueryData<CollectionMetadataReturn>(returnKey, {
              request,
              choosing: selecting,
              selection: {
                identity: selectionIdentity,
                ids: selection.ids,
                anchor: null,
                matching: selection.matching
                  ? {
                      total:
                        selection.total ??
                        selection.count + selection.excludeIds.length,
                      excluded: selection.excludeIds,
                      outside: [],
                    }
                  : null,
              },
            })
            setMetadataReview(undefined)
          }}
          onShowOutside={() => {
            setMetadataReview(undefined)
            showMetadataAlbums('outside', undefined, undefined, true)
          }}
        />
      )}
    </article>
  )
}
