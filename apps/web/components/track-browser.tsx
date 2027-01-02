'use client'

import { PlaylistFolderFilters } from './playlist-folder-browse'

import {
  BrowseSourceFilter,
  BrowseSourceFilterPill,
} from './browse-source-filter'

import { useTableBrowseSelection } from '@/hooks/useTableBrowseSelection'
import {
  BrowseSelectAllMatching,
  BrowseSelectRow,
  BrowseSelectVisible,
  BrowseSelectChild,
  browseSelectableRow,
} from '@/components/browse-selection'
import { useLocalTrackSelection } from '@/hooks/useTrackSelection'

import { ResultSection } from './result-feedback'
import { useRestoreBrowsePreferences } from './workspace-tab-context'
import { TrackArtistLinks } from './creator-links'
import {
  clearCreatorScope,
  parseCreatorBrowseScope,
  type CreatorBrowseScope,
} from '@/utils/creator-browse'

import ManualMediaAdd from './manual-media-add'
import { DetailInspector } from './detail-inspector'
import { DetailListFrame } from './detail-list-frame'
import { useDetailInspector } from './detail-inspector-context'
import { detailPageHref, sameDetail } from '@/utils/detail-inspector'
import { trackDetailOptions } from '@/utils/detail-queries'
import { fitDetailList } from '@/utils/detail-list-space'

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import Link from 'next/link'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { SIMILAR_SOURCE_PARAM, SavedSimilarBrowseTrack } from './similar-items'
import { Button } from '@repo/ui/components/ui/button'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TablePartSlot,
  TablePartTitle,
  TablePartToggle,
  TableRow,
  TableScroll,
  columnWidth,
} from '@repo/ui/components/ui/table'
import { TrackBrowseByline, TrackBrowseCard } from './track-browse-items'
import {
  TrackListHead,
  TrackListRow,
  TrackTableTitle,
} from './track-browse-views'
import { CatalogItemMore } from './catalog-detail'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { List, ListRow } from '@repo/ui/components/ds/list-row'
import { Skeleton, State } from '@repo/ui/components/ds/feedback'
import {
  BrowseRangesParamSchema,
  canonicalBrowseKey,
  formatTagLevelsParam,
  selectedBrowseProviders,
  type BrowseField,
  type BrowseFilter,
} from '@repo/schemas/browse'
import {
  TrackListItemSchema,
  TrackQuerySchema,
  getTrackBrowseValues,
  type TrackListItem,
} from '@repo/schemas/tracks'
import {
  EXPLORE_TRACKS_LIMIT,
  SimilarHopsSchema,
  TidalSimilarBrowseMetadataSchema,
  TidalSimilarParamsSchema,
  isLastfmSimilarItem,
  similarItemKey,
  type BrowsableTrackItem as SimilarItem,
} from '@repo/schemas/tidal'
import { Layers3, User } from 'lucide-react'
import {
  EXPLORE_PROVIDERS,
  exploreReadAt,
  exploreSimilarEntries,
  readExploreProviders,
  hidesArtists,
  withArtistsHidden,
  type ExploreEvidence,
  type ExploreProvider,
  type TrackSimilarSource,
} from '@/utils/similar-explore'
import { fetchApiData } from '@/utils/api'
import {
  lastfmSimilarKey,
  loadLastfmSimilarBrowse,
  loadTidalSimilarBrowse,
  similarHopsPath,
  similarKey,
  similarTrackBrowseKey,
} from '@/utils/tidal-similar'
import { clientCacheStaleTime } from '@/utils/query-cache'
import { useConfig } from './providers'
import {
  useBrowseScrobbleMaximum,
  useVirtualBrowse,
} from '@/hooks/useVirtualBrowse'
import { useRailSlot } from '@/hooks/useRailSlot'
import {
  useEmbeddedBrowse,
  usePageBrowse,
  type BrowseHost,
} from '@/hooks/useBrowseHost'
import { embeddedScrollClass } from '@/utils/embedded-browse'
import { formatItemCount, formatPartialDate } from '@repo/ui/lib/format'
import {
  orderedTrackBrowseFields,
  similarToParam,
  maximumTrackScrobbles,
  defaultTrackColumns,
  trackColumnWidth,
  parseTrackFilters,
  trackGroupingEnabled,
  withTrackFilter,
} from '@/utils/track-browse'
import {
  browseFilterHref,
  browseSearchHref,
  columnOrderParam,
  hasCustomColumnOrder,
  formatFieldValue,
  gridRowGap,
  initialSortDirection,
  itemGridGeometry,
  nextSortDirection,
  orderColumns,
  parseColumnOrder,
  parseTagLevelsParam,
  sortedValueLabel,
  type BrowseFilterHref,
} from '@/utils/browse-items'
import {
  defaultListeningPeriod,
  type ListeningFilter,
} from '@repo/schemas/listening'
import {
  listeningScrobblesField,
  listeningScrobblesKey,
  parseListeningParams,
} from '@/utils/listening-filters'
import { BrowseFilterPill, RangeEditor } from './browse-controls'
import { FilterPanelSection } from './browse-filter-panel'
import { TagLocationSection } from './tag-location-section'
import { ListeningControls, ListeningFilterPills } from './listening-controls'
import { scrobbleMeter, ScrobbleShare, shareColumn } from './listening-meters'
import {
  TrackBrowseAlbum,
  TrackBrowseTags,
  TrackBrowseValue,
} from './track-browse-cells'
import { useTrackRowMatch } from './track-spotify-match-action'
import {
  TrackBrowseFilterChips,
  TrackBrowseSearch,
} from './track-browse-controls'
import {
  clearLibraryScope,
  libraryScopeFilterCount,
  libraryScopeQuery,
  libraryScopeUpdates,
  readLibraryScope,
  type LibraryScopeState,
} from '@/utils/library-scope'
import BrowseToolbar, { BrowseColumnsSection } from './browse-toolbar'
import { LibraryScopePills } from './library-scope-controls'
import {
  RecordingVersionsPager,
  RecordingVersionsStatus,
  RecordingVersionsToggle,
  useTrackRecordingVersions,
} from './track-recording-versions'
import { LibraryTrackPlayButton } from './play-controls'
import { providerRowActions } from './service-icon-links'
import { spotifyTrackSearchUrl } from '@/utils/track-links'
import { playedSpotifyTrackId } from '@/utils/playback-catalog'
import { rowSelectionWidth } from './merge-bar'
import { TrackSelectionBar } from './track-merge-bar'
import { BrowseTagsResults } from './browse-tags-panel'
import { useBrowseTagPanel } from '@/hooks/useBrowseTagPanel'
import { browseRequestSignal, browseWindow } from '@/utils/virtual-browse'
import { TrackTagCountItemsSchema } from '@repo/schemas/tag-counts'
import { ResultLineSlot } from './result-line'
import {
  SmartPlaylistActions,
  SmartPlaylistName,
  SmartPlaylistsSection,
  useSmartPlaylistBrowse,
} from './smart-playlist-controls'
import { suggestedPlaylistName } from '@/utils/library-playlists'
import { providerLogoUrl } from '@/utils/provider-logos'
import {
  createBrowsePlaybackSource,
  createPendingTrackBrowseSource,
  createSimilarTracksPlaybackSource,
  trackSourceMetadata,
  type TrackBrowsePage,
} from '@/utils/playback-source'
import {
  libraryTrackPlayable,
  type PlayableItem,
  type PlaybackSource,
} from '@/utils/playback'
import {
  filterSimilarBrowseRows,
  similarBrowseListeningCounts,
  similarBrowseRows,
  similarPlaybackTrack,
  browseColumnAlign,
  similarEvidenceField,
  similarLinksField,
  similarMatchField,
  type SimilarBrowseRow,
} from '@/utils/similar-track-browse'
import {
  defaultBrowseView,
  fewestGridColumns,
  gridCardMin,
  parseBrowseView,
  preserveGridScroll,
  type BrowseView,
} from '@/utils/media-grid'
import { useGridDensity, usePhoneWidth } from '@/hooks/useGridDensity'
import { useEvidenceTableRows } from '@/hooks/useVirtualTable'
import { useBrowseViewport } from '@/hooks/useBrowseViewport'
import { useColumnWidths } from '@/hooks/useColumnWidths'
import { DetailLink } from './detail-link'
import {
  ActiveFiltersSection,
  ClearableFilters,
  BrowseItemsCount,
  BrowseItemsHead,
  BrowseItemsStates,
  CardSkeleton,
  ColumnChoices,
  PlacedFilters,
  RowSkeleton,
  VirtualCards,
  VirtualRows,
} from './browse-items'

const collection = 'tracks'
/** --ds-head, --ds-row-media and --ds-row. */
const headerHeight = 28
const listRowHeight = 48
const tableRowHeight = 32
const twoLineRowHeight = 44
const noun = { one: 'track', other: 'tracks' }
const recommendationOrder = {
  key: 'recommendation',
  label: 'Recommendation order',
}

/** The provider whose mark stands before a version's title. */
function versionMark(item: TrackListItem) {
  const provider =
    item.spotifyTrackId !== null
      ? { id: 'spotify', name: 'Spotify' }
      : item.sources.includes('lastfm')
        ? { id: 'lastfm', name: 'Last.fm' }
        : null
  return provider ? (
    <ProviderMark
      name={provider.name}
      src={providerLogoUrl(provider.id)}
      hidden
    />
  ) : (
    <ProviderMark name="Library" hidden />
  )
}

/**
 * More for a track row; outside the library it offers Add to library. Spotify
 * playlists receive the recording the row's Play uses.
 */
function trackBrowseMore(track: TrackListItem) {
  return (
    <CatalogItemMore
      library="tracks"
      kind="track"
      item={track}
      spotifyTrackId={playedSpotifyTrackId(track) ?? null}
    />
  )
}

function trackBrowseActions(
  track: TrackListItem,
  providers: readonly string[],
  phoneRow: boolean,
) {
  const more = trackBrowseMore(track)
  if (!track.links?.length || !providers.length) return { more }
  return providerRowActions(more, phoneRow, {
    providers,
    links: track.links.map((link) =>
      link.provider === 'spotify'
        ? { ...link, url: spotifyTrackSearchUrl(track) }
        : link,
    ),
    itemTitle: track.title,
  })
}

/**
 * The identity cell of a version's part row: the provider mark, the title,
 * Shown on the version the record's row is shown as, then the row actions.
 */
export function TrackVersionTitle({
  track,
  shown,
  providers = [],
}: {
  track: TrackListItem
  shown: boolean
  providers?: readonly string[]
}) {
  const phone = usePhoneWidth()
  const match = useTrackRowMatch(
    { track },
    phone,
    <LibraryTrackPlayButton
      track={track}
      {...trackBrowseActions(track, providers, phone)}
    />,
  )
  return (
    <span className="ds-cell-id">
      <TablePartTitle mark={versionMark(track)}>
        <DetailLink kind="track" id={track.id} title={track.title}>
          {track.title}
        </DetailLink>
        {match.icon}
        {shown && (
          <>
            {' '}
            <span className="ds-cell-sub">Shown</span>
          </>
        )}
      </TablePartTitle>
      {match.play}
    </span>
  )
}

export default function TrackBrowser() {
  const host = usePageBrowse(collection)
  const seed = TidalSimilarParamsSchema.shape.id.safeParse(
    host.params.get(similarToParam),
  ).data
  const eligibleOnly = host.params.get('eligibleOnly') === 'true'
  const { apiBaseUrl } = useConfig()
  const tidal = useQuery({
    queryKey: [...similarTrackBrowseKey('tidal', seed ?? ''), eligibleOnly],
    enabled: seed !== undefined,
    queryFn: ({ signal }) =>
      loadTidalSimilarBrowse(apiBaseUrl, seed ?? '', signal, eligibleOnly),
    staleTime: clientCacheStaleTime,
  })
  const lastfm = useQuery({
    queryKey: [...similarTrackBrowseKey('lastfm', seed ?? ''), eligibleOnly],
    enabled: seed !== undefined,
    queryFn: async ({ signal }) => {
      try {
        return await loadLastfmSimilarBrowse(
          apiBaseUrl,
          seed ?? '',
          signal,
          eligibleOnly,
        )
      } catch (error) {
        // Last.fm's saved-list route requires a library track. A TIDAL
        // catalog track can still have a saved TIDAL list of its own.
        if (
          typeof error === 'object' &&
          error !== null &&
          'statusCode' in error &&
          error.statusCode === 404
        )
          return null
        throw error
      }
    },
    staleTime: clientCacheStaleTime,
  })
  const rows = useMemo(() => {
    if (!seed) return []
    const entries = exploreSimilarEntries(
      tidal.data?.readAt ? tidal.data.items : [],
      lastfm.data?.readAt ? lastfm.data.items : [],
      undefined,
      { id: seed, versionGroupId: tidal.data?.itemVersionGroupId },
    ).filter(({ item }) => similarDetailId(item) !== seed)
    return similarBrowseRows(entries.map(({ item }) => item))
  }, [tidal.data, lastfm.data, seed])
  return (
    <TrackBrowse
      host={host}
      recommendations={
        seed
          ? {
              seedId: seed,
              savedBrowse: { title: tidal.data?.itemTitle },
              rows,
              metadataState: {
                isFetching: tidal.isFetching || lastfm.isFetching,
                isError: tidal.isError || lastfm.isError,
                hasTotal: !tidal.isPending && !lastfm.isPending,
                retry: () =>
                  Promise.all([
                    ...(tidal.isError ? [tidal.refetch()] : []),
                    ...(lastfm.isError ? [lastfm.refetch()] : []),
                  ]),
              },
              count: (visible) =>
                tidal.isSuccess && lastfm.isSuccess
                  ? formatItemCount(visible, noun)
                  : null,
              end: null,
              fields: [],
              renderRow: (options) => (
                <SavedSimilarBrowseTrack
                  options={options}
                  seedId={seed}
                  lastfm={lastfm.data}
                />
              ),
            }
          : undefined
      }
    />
  )
}

/**
 * The Tracks browser inside a detail, held to one creator's tracks. It has
 * every control of the Tracks page; Show in Tracks shows the same result there.
 */
export function EmbeddedTrackBrowser({
  creator,
  artist,
  outsideParent,
  storage,
}: {
  creator: CreatorBrowseScope
  artist?: ArtistPlayback
  outsideParent?: boolean
  /** Names the list's view and column widths in browser storage. */
  storage: string
}) {
  const host = useEmbeddedBrowse(
    collection,
    {
      scope: creator,
      outsideParent,
      storage,
      mediaType: 'album',
      sort: { key: 'title', direction: 'asc' },
    },
    defaultBrowseView('track'),
  )
  return <TrackBrowse host={host} scope={creator} artist={artist} />
}

type ArtistPlayback = { name: string; artworkUrl: string | null }

export type SimilarTrackRowOptions = {
  row: SimilarBrowseRow
  /** Track Explore can open the row as a new seed (SIMILAR-28). */
  exploreFromHere?: () => void
  maxScrobbles?: number
  gridMeter?: ReactNode
  view: BrowseView
  compact: boolean
  columns: readonly BrowseField[]
  select: ReactNode
  rowProps?: ReturnType<typeof browseSelectableRow>
  index: number
  selected: boolean
  sortedValue: string | null
  onFilter: (filter: BrowseFilter, keepOpen?: boolean) => void
  filterHref: BrowseFilterHref
  createPlaybackSource: (selected: PlayableItem) => PlaybackSource
}

type TrackRecommendations = {
  /** The main Tracks Browse filtered to a seed's saved direct lists. */
  savedBrowse?: { title?: string }
  source?: TrackSimilarSource
  seedTitle?: string
  playlistExplore?: { name: string; href: string }
  playlist?: { name: string; href: string; twoLineRows?: boolean }
  seedId: string
  rows: readonly SimilarBrowseRow[]
  activateMetadata?: () => void
  metadataState: {
    isFetching: boolean
    isError: boolean
    hasTotal: boolean
    retry: () => Promise<unknown>
  }
  count: (visible: number) => ReactNode
  end: ReactNode
  /** A line under the count line, such as Explore's depth (SIMILAR-23). */
  line?:
    | ReactNode
    | ((tracks: readonly PlayableItem[], params: URLSearchParams) => ReactNode)
  /**
   * Actions on the selected rows, before Add to playlist. With them every
   * row can be selected, including one with no track in the app
   * (Explore's Match on Spotify, SIMILAR-24).
   */
  selectionActions?: (rows: readonly SimilarBrowseRow[]) => ReactNode
  renderRow: (options: SimilarTrackRowOptions) => ReactNode
  /** Fields only this provider's recommendations have, shown by default. */
  fields: readonly BrowseField[]
  /** Explore's source filters and the seed's artists it can hide. */
  explore?: { artists: readonly string[] }
}

/** The Browse values each recommendation provider adds. */
const recommendationFields: Record<TrackSimilarSource, readonly BrowseField[]> =
  {
    tidal: [],
    lastfm: [similarMatchField],
    explore: [similarEvidenceField, similarLinksField],
  }

/** Room for two evidence pills and the evidence button. */
const exploreEvidenceWidth = 250

/** A display column, never a new sort key or search field. */
const shareField: BrowseField = {
  key: shareColumn.key,
  label: shareColumn.label,
  type: 'number',
  filterable: false,
}

/** The selection ID of a recommendation with no track in the app. */
const SIMILAR_ROW_SELECTION = 'similar-row:'

const similarStorage: Record<TrackSimilarSource, string> = {
  tidal: 'similar-track',
  lastfm: 'similar-track-lastfm',
  explore: 'similar-track-explore',
}

function similarDetailId(item: SimilarItem) {
  return (
    item.track?.id ??
    item.library?.id ??
    (isLastfmSimilarItem(item) ? undefined : item.catalogMediaItemId)
  )
}

type SimilarBrowseList = {
  itemId: string
  readAt: string | null
  items: readonly SimilarItem[]
}

/**
 * A source's stored list with the Browse values of its tracks; for Explore,
 * both stored lists, read from the same stored rows as the list itself.
 */
async function similarBrowseList(
  apiBaseUrl: string,
  source: TrackSimilarSource,
  seedId: string,
  signal: AbortSignal,
): Promise<SimilarBrowseList> {
  const lastfm = () => loadLastfmSimilarBrowse(apiBaseUrl, seedId, signal)
  const tidal = () => loadTidalSimilarBrowse(apiBaseUrl, seedId, signal)
  if (source === 'lastfm') return lastfm()
  if (source === 'tidal') return tidal()
  const [tidalList, lastfmList, hops] = await Promise.all([
    tidal(),
    lastfm(),
    fetchApiData(
      apiBaseUrl,
      `${similarHopsPath(seedId)}?browse=true`,
      SimilarHopsSchema,
      { signal },
    ),
  ])
  return {
    itemId: seedId,
    readAt: exploreReadAt(tidalList.readAt, lastfmList.readAt),
    items: [
      ...tidalList.items,
      ...lastfmList.items,
      ...hops.tidalItems,
      ...hops.lastfmItems,
    ],
  }
}

/** The Tracks browser over the bounded set returned by the recommendation provider. */
export function SimilarTrackBrowser({
  source = 'tidal',
  playlist,
  items,
  explore,
  readAt,
  seedId,
  seedTitle,
  count,
  end,
  line,
  selectionActions,
  children,
}: {
  /** Each provider's list remembers its own layout. */
  source?: TrackSimilarSource
  playlist?: TrackRecommendations['playlist']
  items: readonly SimilarItem[]
  /** Explore's evidence by suggestion key, and the seed's artists. */
  explore?: {
    evidence: ReadonlyMap<string, ExploreEvidence>
    artists: readonly string[]
    playlist?: TrackRecommendations['playlistExplore']
  }
  /** When the list was read; for Explore, both reads (`exploreReadAt`). */
  readAt: string | null
  seedId: string
  seedTitle?: string
  count: TrackRecommendations['count']
  end: ReactNode
  line?: TrackRecommendations['line']
  selectionActions?: TrackRecommendations['selectionActions']
  children: TrackRecommendations['renderRow']
}) {
  const host = useEmbeddedBrowse(
    collection,
    {
      scope: {},
      storage: explore?.playlist
        ? 'playlist-explore'
        : playlist
          ? 'playlist-tracks'
          : similarStorage[source],
      mediaType: 'album',
      sort: playlist
        ? { key: 'dateAdded', direction: 'desc' }
        : { key: recommendationOrder.key, direction: 'asc' },
    },
    defaultBrowseView('track'),
  )
  const { apiBaseUrl } = useConfig()
  const [activeSeed, setActiveSeed] = useState<string | null>(null)
  const customLayout =
    [
      'columns',
      'q',
      'filters',
      'ranges',
      'tagLevels',
      'listening',
      'listeningSort',
    ].some((key) => host.params.has(key)) ||
    host.params.get('sortBy') !== recommendationOrder.key
  const catalogIds = items.map(similarDetailId)
  const needsMetadata =
    Boolean(
      !playlist && !explore?.playlist && readAt && catalogIds.some(Boolean),
    ) &&
    (activeSeed === seedId || customLayout)
  // The first rows use the saved headers. Load optional Browse values when a control or a remembered layout needs them.
  const metadata = useQuery({
    queryKey: [
      ...(source === 'lastfm'
        ? lastfmSimilarKey(seedId)
        : similarKey('track', seedId)),
      'browse',
      source,
      readAt,
      catalogIds,
    ],
    enabled: needsMetadata,
    staleTime: clientCacheStaleTime,
    queryFn: ({ signal }) =>
      similarBrowseList(apiBaseUrl, source, seedId, signal),
  })
  const evidence = explore?.evidence
  const rows = useMemo(() => {
    const placed = (rows: SimilarBrowseRow[]) =>
      evidence
        ? rows.map((row) => ({
            ...row,
            explore: evidence.get(similarItemKey(row.item)),
          }))
        : rows
    const saved = metadata.data
    if (!saved || saved.itemId !== seedId || saved.readAt !== readAt)
      return placed(similarBrowseRows(items))
    const tracks = new Map<string, SimilarItem['track']>(
      saved.items.map((item) => [similarItemKey(item), item.track]),
    )
    // Only supplement the same recording. Membership, matches and provider order belong to the current read.
    return placed(
      similarBrowseRows(
        items.map((item) => {
          const track = tracks.get(similarItemKey(item))
          const id = similarDetailId(item)
          return track?.browseMetadata &&
            track.id === id &&
            (isLastfmSimilarItem(item) || !item.hiddenLibraryMatch)
            ? {
                ...item,
                track: item.track
                  ? {
                      ...item.track,
                      ...TidalSimilarBrowseMetadataSchema.parse(track),
                    }
                  : track,
              }
            : item
        }),
      ),
    )
  }, [items, evidence, metadata.data, seedId, readAt])
  const metadataState = {
    isFetching: metadata.isFetching,
    hasTotal: !customLayout || !needsMetadata || !metadata.isPending,
    isError: needsMetadata && metadata.isError,
    retry: metadata.refetch,
  }
  return (
    <TrackBrowse
      host={host}
      recommendations={{
        playlist,
        playlistExplore: explore?.playlist,
        source,
        seedId,
        seedTitle,
        rows,
        count,
        end,
        line,
        selectionActions,
        renderRow: children,
        activateMetadata: () => setActiveSeed(seedId),
        metadataState,
        fields: recommendationFields[source],
        ...(explore ? { explore: { artists: explore.artists } } : {}),
      }}
    />
  )
}

/**
 * Explore's filters in the Filters drawer (SIMILAR-21): the sources that name
 * a track, at least two of them, and hiding the seed's own artists, which is
 * an Exclude filter on Artist for each.
 */
function ExploreFilterSections({
  artists,
  providers,
  multipleSources,
  filters,
  onProviderChange,
  setParams,
}: {
  artists: readonly string[]
  providers: readonly ExploreProvider[]
  multipleSources: boolean
  filters: BrowseFilter[]
  onProviderChange: (provider: ExploreProvider, on: boolean) => void
  setParams: (updates: Record<string, string | null>) => void
}) {
  const hidden = hidesArtists(filters, artists)
  return (
    <>
      <FilterPanelSection
        title="Sources"
        icon={<Layers3 className="ds-i" data-size="sm" aria-hidden />}
        count={providers.length + Number(multipleSources)}
      >
        <div className="browse-form">
          <div className="browse-check-list">
            {EXPLORE_PROVIDERS.map(({ value, label }) => (
              <label key={value} className="ds-checkrow">
                <input
                  type="checkbox"
                  className="ds-check"
                  checked={providers.includes(value)}
                  onChange={(event) =>
                    onProviderChange(value, event.currentTarget.checked)
                  }
                />
                {label}
              </label>
            ))}
          </div>
          <div className="browse-check-list">
            <label className="ds-checkrow">
              <input
                type="checkbox"
                className="ds-check"
                checked={multipleSources}
                onChange={(event) =>
                  setParams({
                    multipleSources: event.currentTarget.checked
                      ? 'true'
                      : null,
                  })
                }
              />
              At least 2 sources
            </label>
          </div>
        </div>
      </FilterPanelSection>
      {artists.length > 0 && (
        <FilterPanelSection
          title="Artist"
          icon={<User className="ds-i" data-size="sm" aria-hidden />}
          count={Number(hidden)}
        >
          <div className="browse-form">
            <div className="browse-check-list">
              <label className="ds-checkrow">
                <input
                  type="checkbox"
                  className="ds-check"
                  checked={hidden}
                  onChange={(event) => {
                    const next = withArtistsHidden(
                      filters,
                      artists,
                      event.currentTarget.checked,
                    )
                    setParams({
                      filters: next.length ? JSON.stringify(next) : null,
                    })
                  }}
                />
                {`Hide ${artists.join(', ')}`}
              </label>
            </div>
          </div>
        </FilterPanelSection>
      )}
    </>
  )
}

export function TrackBrowse({
  host,
  scope,
  artist,
  recommendations,
}: {
  host: BrowseHost
  /** The creator a list inside a detail is held to. */
  scope?: CreatorBrowseScope
  artist?: ArtistPlayback
  recommendations?: TrackRecommendations
}) {
  const { apiBaseUrl } = useConfig()
  const { embedded } = host
  const savedSimilar = recommendations?.savedBrowse
  // Similar and playlist tracks share the bounded frame of other detail lists.
  const fitResults = embedded
  const searchParams = host.params
  const libraryScopeParams = recommendations
    ? new URLSearchParams(savedSimilar ? searchParams : undefined)
    : searchParams
  if (recommendations)
    libraryScopeParams.set(
      'libraryScope',
      searchParams.get('libraryScope') ?? 'all',
    )
  const libraryScope = readLibraryScope(libraryScopeParams, 'track')
  const eligibleOnly = searchParams.get('eligibleOnly') === 'true'
  const catalogParams = {
    ...libraryScopeQuery(libraryScope),
    ...(eligibleOnly ? { eligibleOnly: 'true' } : {}),
  }
  const restoreBrowsePreferences = useRestoreBrowsePreferences()
  const [adding, setAdding] = useState(false)
  const [ready, setReady] = useState(embedded)
  const [scroll, setScroll] = useState({ identity: '', top: 0 })
  const { scroller, viewport } = useBrowseViewport()
  const [gridLayout, setGridLayout] = useState<{
    identity: string
    columns: number
    rowHeight: number
  } | null>(null)
  const detailList = useRef<HTMLDivElement>(null)
  const inspector = useDetailInspector()
  const pageRail = useRailSlot()
  // Inside a detail the active filters sit in a row above the results.
  const railSlot = embedded ? null : pageRail
  const view = parseBrowseView(
    searchParams.get('view'),
    defaultBrowseView('track'),
  )
  const density = useGridDensity(searchParams.get('density'))
  const phone = usePhoneWidth()
  const filterParam = searchParams.get('filters')
  const filters = useMemo(() => parseTrackFilters(filterParam), [filterParam])
  const providers = selectedBrowseProviders(filters)
  const creator =
    recommendations && !savedSimilar
      ? undefined
      : (scope ?? parseCreatorBrowseScope(searchParams, 'track'))
  const rangesResult = BrowseRangesParamSchema.safeParse(
    searchParams.get('ranges'),
  )
  const ranges = rangesResult.success ? rangesResult.data : []
  const limitResult = TrackQuerySchema.shape.limitResults.safeParse(
    searchParams.get('limitResults') || undefined,
  )
  const limitResults = limitResult.success ? limitResult.data : undefined
  const multipleMatches = Boolean(
    recommendations && searchParams.get('multipleMatches') === 'true',
  )
  const explore = recommendations?.explore
  const playlistTable = Boolean(recommendations?.playlist && view === 'table')
  const resetScrollOnQuery =
    !recommendations || Boolean(savedSimilar) || playlistTable
  const exploreProviders = explore ? readExploreProviders(searchParams) : []
  const multipleSources = Boolean(
    explore && searchParams.get('multipleSources') === 'true',
  )
  const tagLevels = parseTagLevelsParam(searchParams.get('tagLevels'))
  const tagLevelsParam = formatTagLevelsParam(tagLevels)
  const q = searchParams.get('q') ?? ''
  const requestedSort = canonicalBrowseKey(
    searchParams.get('sortBy') ??
      (savedSimilar ? recommendationOrder.key : 'dateAdded'),
  )
  const groupRecordings =
    !recommendations &&
    trackGroupingEnabled(requestedSort, searchParams.get('groupRecordings'))
  // One drawer at a time: the playlist drawer covers the track drawer.
  const selectedId =
    !embedded && inspector?.root?.kind === 'track' ? inspector.root.id : null
  const { listening, listeningSort } = parseListeningParams(searchParams)
  const trackFields = [
    ...orderedTrackBrowseFields.map((field) =>
      recommendations?.playlist && field.key === 'dateAdded'
        ? { ...field, label: 'Added to playlist' }
        : field,
    ),
    listeningScrobblesField(listeningSort),
  ]
  // Explore's evidence follows the artist, where its rows are compared.
  const afterArtist = explore
    ? trackFields.findIndex(({ key }) => key === 'artist') + 1
    : trackFields.length
  const fields = [
    ...trackFields.slice(0, afterArtist),
    ...(recommendations?.fields ?? []),
    ...trackFields.slice(afterArtist),
  ]
  const sortOptions = recommendations
    ? [
        recommendations.playlist
          ? { ...recommendationOrder, label: 'Playlist order' }
          : recommendationOrder,
        ...fields,
      ]
    : fields
  const sortBy =
    recommendations && !sortOptions.some(({ key }) => key === requestedSort)
      ? recommendationOrder.key
      : !recommendations && requestedSort === recommendationOrder.key
        ? 'dateAdded'
        : requestedSort
  const sortField = fields.find((field) => field.key === sortBy)
  const requestedDirection = searchParams.get('direction')
  const direction =
    requestedDirection === 'asc' || requestedDirection === 'desc'
      ? requestedDirection
      : recommendations
        ? sortBy === recommendationOrder.key
          ? 'asc'
          : initialSortDirection(sortField)
        : 'desc'
  const smart = useSmartPlaylistBrowse({
    library: savedSimilar ? null : 'tracks',
    host,
    order: { sortBy, direction },
    fields,
    suggestedName: suggestedPlaylistName(filters, q),
  })
  const playlistColumns = recommendations?.playlist
    ? [
        'title',
        'artist',
        'album',
        'playlist',
        'genre',
        'durationSec',
        'dateAdded',
        'scrobbles',
      ]
    : null
  const columnKeys = [
    ...new Set([
      'title',
      ...(searchParams.get('columns')?.split(',').map(canonicalBrowseKey) ?? [
        ...(playlistColumns ?? defaultTrackColumns),
        shareField.key,
        ...(recommendations?.fields.map(({ key }) => key) ?? []),
      ]),
    ]),
  ]
  const columnOrder = parseColumnOrder(searchParams.get('columnOrder'))
  const tableFields = fields.flatMap((field) =>
    field.key === 'scrobbles' ? [field, shareField] : [field],
  )
  const orderedFields = orderColumns(
    tableFields,
    columnOrder ?? playlistColumns,
    'title',
  )
  const columns = orderedFields.filter((field) =>
    columnKeys.includes(field.key),
  )
  const tableRows = useEvidenceTableRows(
    Boolean(explore) &&
      !recommendations?.playlistExplore &&
      columnKeys.includes(similarEvidenceField.key),
  )
  const widths = useColumnWidths<BrowseField>(
    host.storage,
    (field) =>
      recommendations?.playlist && field.key === 'dateAdded'
        ? 150
        : field.key === shareField.key
          ? shareColumn.width
          : field.key === similarEvidenceField.key
            ? exploreEvidenceWidth
            : trackColumnWidth(field),
    // Leave room for the title, disclosure and playback controls on grouped rows.
    groupRecordings ? { title: 180 } : undefined,
  )
  const selectionColumnWidth = columnWidth(rowSelectionWidth)
  const fieldWidths = columns.map((field) => {
    const width = columnWidth(widths.widthFor(field))
    // Keep part of the horizontally scrolling columns visible beside the pinned selection and title.
    return groupRecordings && field.key === 'title'
      ? `min(${width}, max(0px, ${viewport.width}px - ${selectionColumnWidth} - 2 * var(--ds-8)))`
      : width
  })
  const tableWidths = [selectionColumnWidth, ...fieldWidths]
  const requestedListeningPeriod =
    sortBy === listeningScrobblesKey ||
    columnKeys.includes(listeningScrobblesKey)
      ? (listeningSort ?? defaultListeningPeriod)
      : undefined
  const queryKey = JSON.stringify({
    ...(recommendations
      ? { similarTo: recommendations.seedId, multipleMatches }
      : {}),
    limitResults,
    ...(explore ? { exploreProviders, multipleSources } : {}),
    ...catalogParams,
    q,
    filters,
    ranges,
    sortBy,
    direction,
    listening,
    listeningSort: requestedListeningPeriod,
    ...(groupRecordings ? { groupRecordings } : {}),
    ...(tagLevelsParam ? { tagLevels: tagLevelsParam } : {}),
    ...creator,
  })
  const scrollIdentity = `${collection}:${queryKey}:${view}`
  const mobile = viewport.width <= 700
  // A compact card is too narrow for tags or a value beside the year.
  const compactCards = density === 'compact'
  const grid = itemGridGeometry({
    width: viewport.width,
    min: gridCardMin('track', density),
    // Inside a detail, compact keeps three columns, as album lists do.
    minColumns: recommendations ? fewestGridColumns(density) : undefined,
    tags: !compactCards,
  })
  const rowHeight =
    view === 'grid'
      ? grid.rowHeight
      : view === 'list'
        ? listRowHeight
        : tableRows.rowHeight
  const previousScrollTop = scroll.identity === scrollIdentity ? scroll.top : 0
  const scrollTop =
    view === 'grid' && gridLayout?.identity === scrollIdentity
      ? preserveGridScroll(previousScrollTop, gridLayout, grid)
      : previousScrollTop

  function setParams(updates: Record<string, string | null>, close = false) {
    host.update((params) => {
      if (
        Object.hasOwn(updates, 'sortBy') &&
        canonicalBrowseKey(updates.sortBy ?? 'dateAdded') !== sortBy
      )
        params.delete('groupRecordings')
      for (const [key, value] of Object.entries(updates)) {
        if (value === null || value === '') params.delete(key)
        else params.set(key, value)
      }
    }, close)
  }
  function addFilter(filter: BrowseFilter, keepOpen = false) {
    if (filter.field === similarToParam && !embedded) {
      setParams({ [similarToParam]: filter.value }, true)
      return
    }
    const next = withTrackFilter(filters, filter)
    setParams({ filters: JSON.stringify(next) }, !keepOpen)
  }
  const browseHref =
    recommendations?.playlistExplore?.href ??
    (embedded && recommendations
      ? detailPageHref(
          { kind: 'track', id: recommendations.seedId },
          new URLSearchParams([...searchParams, ['tab', 'similar']]),
        )
      : (host.browseHref ?? `/${collection}?${searchParams}`))
  function filterHref(filter: BrowseFilter) {
    if (filter.field === similarToParam && !embedded)
      return browseSearchHref(browseHref, { [similarToParam]: filter.value })
    return browseFilterHref(browseHref, withTrackFilter(filters, filter))
  }
  function artistFilterHref(value: string) {
    return filterHref({ field: 'artist', value })
  }
  function clearFilters() {
    setParams({
      eligibleOnly: null,
      ...clearLibraryScope,
      q: null,
      filters: null,
      ranges: null,
      limitResults: null,
      ...(savedSimilar ? { [similarToParam]: null } : {}),
      ...(recommendations
        ? {
            multipleMatches: null,
            similarSources: null,
            multipleSources: null,
            tagLevels: null,
          }
        : {}),
      listening: null,
      ...(scope ? {} : clearCreatorScope),
    })
  }
  function changeLibraryScope(next: LibraryScopeState) {
    setParams(
      recommendations && !savedSimilar
        ? {
            ...clearLibraryScope,
            libraryScope: next.scope === 'all' ? null : next.scope,
          }
        : libraryScopeUpdates(
            next,
            Boolean(savedSimilar) || host.outsideParent,
          ),
    )
  }
  function changeExploreProvider(provider: ExploreProvider, on: boolean) {
    const next = EXPLORE_PROVIDERS.map(({ value }) => value).filter((value) =>
      value === provider ? on : exploreProviders.includes(value),
    )
    setParams({ similarSources: next.join(',') || null })
  }
  function changeListening(next: ListeningFilter | undefined) {
    setParams({ listening: next ? JSON.stringify(next) : null })
  }
  function openDetail(id: string, trigger?: HTMLElement) {
    inspector?.open({ kind: 'track', id }, trigger)
  }
  function sort(key: string) {
    setParams({
      sortBy: key,
      direction:
        recommendations && key === recommendationOrder.key && key !== sortBy
          ? 'asc'
          : nextSortDirection(fields, key, { sortBy, direction }),
    })
  }

  useEffect(() => {
    // The saved Browse state belongs to the Tracks page.
    if (embedded) return
    restoreBrowsePreferences(collection, `/${collection}`)
    setReady(true)
  }, [embedded, restoreBrowsePreferences])
  useEffect(() => {
    if (fitResults && detailList.current)
      return fitDetailList(detailList.current)
  }, [fitResults])
  useEffect(() => {
    if (resetScrollOnQuery) scroller.current?.scrollTo({ top: 0 })
  }, [scrollIdentity, scroller, resetScrollOnQuery])
  useLayoutEffect(() => {
    if (
      recommendations ||
      (gridLayout?.identity === scrollIdentity &&
        gridLayout.columns === grid.columns &&
        gridLayout.rowHeight === grid.rowHeight)
    )
      return
    setGridLayout({
      identity: scrollIdentity,
      columns: grid.columns,
      rowHeight: grid.rowHeight,
    })
    if (view === 'grid' && gridLayout?.identity === scrollIdentity) {
      scroller.current?.scrollTo({ top: scrollTop })
      setScroll({
        identity: scrollIdentity,
        top: scroller.current?.scrollTop ?? scrollTop,
      })
    }
  }, [
    gridLayout,
    grid.columns,
    grid.rowHeight,
    recommendations,
    scrollIdentity,
    scroller,
    scrollTop,
    view,
  ])
  useEffect(() => {
    // Ticked table rows are selected too; the open track's row is marked.
    if (selectedId)
      scroller.current
        ?.querySelector('tr[data-open], [aria-selected="true"]:not(tr)')
        ?.scrollIntoView({ block: 'nearest' })
  }, [selectedId, scroller])

  const params = new URLSearchParams({
    ...catalogParams,
    q,
    filters: JSON.stringify(filters),
    ranges: JSON.stringify(ranges),
    sortBy,
    direction,
    ...creator,
  })
  if (groupRecordings) params.set('groupRecordings', 'true')
  if (limitResults && !recommendations)
    params.set('limitResults', String(limitResults))
  if (tagLevelsParam) params.set('tagLevels', tagLevelsParam)
  if (listening) params.set('listening', JSON.stringify(listening))
  if (requestedListeningPeriod)
    params.set('listeningSort', JSON.stringify(requestedListeningPeriod))
  const versions = useTrackRecordingVersions(apiBaseUrl, queryKey, params)
  const expanded = versions.expanded
  const gridRow = expanded ? Math.floor(expanded.index / grid.columns) : -1
  const versionsHeight =
    versions.rowCount * (view === 'table' ? tableRowHeight : listRowHeight)
  const extraRowHeights = expanded
    ? new Map([
        [
          view === 'grid' ? gridRow : expanded.index,
          versionsHeight + (view === 'grid' ? gridRowGap : 0),
        ],
      ])
    : undefined
  const queryClient = useQueryClient()
  const query = useVirtualBrowse({
    performanceScreen: embedded ? undefined : 'tracks',
    apiBaseUrl,
    collection,
    identity: queryKey,
    params,
    enabled: ready && !recommendations,
    columns: view === 'grid' ? grid.columns : 1,
    rowHeight,
    scrollTop,
    viewportHeight: viewport.height,
    extraRowHeights,
    headerHeight:
      view === 'table' || (view === 'list' && !mobile) ? headerHeight : 0,
    itemSchema: TrackListItemSchema,
  })
  const similarParams = recommendations
    ? new URLSearchParams(searchParams)
    : undefined
  if (similarParams) {
    similarParams.set('sortBy', sortBy)
    similarParams.set('direction', direction)
    if (requestedListeningPeriod)
      similarParams.set(
        'listeningSort',
        JSON.stringify(requestedListeningPeriod),
      )
  }
  const similarRows = recommendations?.rows
  const similarQuery = similarParams?.toString()
  const similarSlots = useMemo(
    () =>
      similarRows && similarQuery !== undefined
        ? filterSimilarBrowseRows(
            similarRows,
            new URLSearchParams(similarQuery),
          ).map((row, index) => ({ row, index }))
        : undefined,
    [similarRows, similarQuery],
  )
  const similarPlayback = useMemo(
    () =>
      similarSlots?.map(({ row }) =>
        libraryTrackPlayable(similarPlaybackTrack(row)),
      ),
    [similarSlots],
  )
  const trackPlaybackHref = browseSearchHref(
    `${host.pageHref ?? '/tracks'}?${searchParams.size ? searchParams : params}`,
    {},
  )
  const seedId =
    !recommendations?.playlist && !recommendations?.playlistExplore
      ? recommendations?.seedId
      : undefined
  const seedTrack = seedId
    ? (queryClient.getQueryData(
        trackDetailOptions(apiBaseUrl, seedId).queryKey,
      ) ??
      queryClient
        .getQueriesData<TrackBrowsePage>({
          queryKey: ['tracks', 'title-suggestions'],
        })
        .flatMap(([, page]) => page?.items ?? [])
        .find((track) => track.id === seedId))
    : undefined
  const similarPlaybackOrigin = seedId
    ? {
        name:
          recommendations?.source === 'explore' ? 'Explore' : 'Similar tracks',
        href: savedSimilar
          ? trackPlaybackHref
          : browseSearchHref(
              detailPageHref({ kind: 'track', id: seedId }, searchParams),
              {
                tab: 'similar',
                [SIMILAR_SOURCE_PARAM]: recommendations?.source ?? 'tidal',
              },
            ),
        metadata: trackSourceMetadata(
          seedTrack,
          recommendations?.seedTitle ?? savedSimilar?.title,
        ),
      }
    : recommendations?.playlistExplore
  // An incomplete page only identifies the maximum if the most played
  // track comes first. Do not make the visible rows wait for that read.
  const showCardMeter =
    view === 'grid' &&
    !compactCards &&
    (sortBy === 'scrobbles' || sortBy === listeningScrobblesKey)
  const showShare =
    (view === 'table' && columnKeys.includes(shareField.key)) ||
    (view === 'list' && !mobile) ||
    showCardMeter
  // The List and Share column always show lifetime counts. A sorted card
  // can instead show only the plays in the selected period.
  const scaleKey =
    showCardMeter && sortBy === listeningScrobblesKey
      ? listeningScrobblesKey
      : 'scrobbles'
  const browseMaximum = useBrowseScrobbleMaximum({
    apiBaseUrl,
    collection,
    params,
    ready,
    enabled: showShare && !recommendations,
    field: scaleKey,
    itemSchema: TrackListItemSchema,
    query,
    read: (track) => track[scaleKey],
  })
  const maxScrobbles =
    showShare && similarSlots
      ? maximumTrackScrobbles(similarSlots, ({ row }) => row.track[scaleKey])
      : browseMaximum
  const versionMaximum =
    !mobile && versions.page === 1 && !versions.nextPage
      ? maximumTrackScrobbles(versions.items, (track) => track.scrobbles)
      : undefined
  // Stored playlist pages form one ordered list. Only mount the table rows
  // near the viewport, keeping absolute positions for selection and playback.
  const playlistWindow =
    playlistTable && similarSlots
      ? browseWindow({
          total: similarSlots.length,
          columns: 1,
          rowHeight: recommendations?.playlist?.twoLineRows
            ? twoLineRowHeight
            : rowHeight,
          headerHeight,
          viewportHeight: viewport.height,
          scrollTop,
        })
      : undefined
  const { slots } = query
  const { padTop, padBottom } = playlistWindow ?? query
  const total = similarSlots?.length ?? query.total
  const hasTotal = Boolean(similarSlots) || query.hasTotal
  const expandedSlot = slots.find(
    ({ index }) => index === expanded?.index,
  )?.item
  const expandedVisible =
    expandedSlot?.id === expanded?.id && Boolean(expandedSlot?.recordingGroup)
  const collapseVersions = versions.collapse
  useEffect(() => {
    if (expandedSlot && !expandedVisible) collapseVersions()
  }, [collapseVersions, expandedSlot, expandedVisible])
  // The loaded table rows in order, with open release versions under their track.
  const rangeSelection = useTableBrowseSelection('tracks', params, query, view)
  const selectsEveryRow = Boolean(recommendations?.selectionActions)
  const selectionId = useCallback(
    (row: SimilarBrowseRow) =>
      row.detailId ??
      (selectsEveryRow
        ? `${SIMILAR_ROW_SELECTION}${similarItemKey(row.item)}`
        : undefined),
    [selectsEveryRow],
  )
  const similarIds = useMemo(
    () => similarSlots?.map(({ row }) => selectionId(row)) ?? [],
    [similarSlots, selectionId],
  )
  const similarSelection = useLocalTrackSelection(
    scrollIdentity,
    similarIds,
    playlistWindow,
  )
  const selection = recommendations
    ? similarSelection.selection
    : rangeSelection
  // Rows with no track in the app are selected for their own actions only.
  const trackSelection = selectsEveryRow
    ? {
        ...selection,
        resolve: async () =>
          (await selection.resolve()).filter(
            (id) => !id.startsWith(SIMILAR_ROW_SELECTION),
          ),
      }
    : selection
  const selectedSimilarRows =
    recommendations?.selectionActions && selection.count > 0
      ? (similarSlots ?? []).flatMap(({ row }) => {
          const id = selectionId(row)
          const position = id ? similarSelection.indices.get(id) : undefined
          return id && position !== undefined && selection.has(position, id)
            ? [row]
            : []
        })
      : []
  // The tags of the results shown, beside them (TAGP-02), on the page only.
  const tagPanelShown = !embedded && !recommendations
  const tagPanel = useBrowseTagPanel({
    library: 'tracks',
    searchParams,
    params,
    setParams,
    filters,
    changeFilters: (next) =>
      setParams({ filters: next.length ? JSON.stringify(next) : null }),
    replaceFilters: (filter) =>
      setParams({
        filters: JSON.stringify([filter]),
        q: null,
        ranges: null,
        listening: null,
      }),
    select: rangeSelection.replace,
    grouped: groupRecordings,
    ready: ready && tagPanelShown,
    scrollIdentity: view,
  })
  const gridPanelAfter = Math.min(query.end, (gridRow + 1) * grid.columns) - 1
  const gridRowTemplate = expandedVisible
    ? `repeat(${gridRow - query.start / grid.columns + 1}, ${grid.cardHeight}px) ${versionsHeight}px`
    : undefined

  function gridSortValue(track: TrackListItem) {
    return sortBy === 'releaseDate'
      ? null
      : sortedValueLabel(sortField, getTrackBrowseValues(track)[sortBy])
  }

  function gridMeter(track: TrackListItem) {
    return showCardMeter ? scrobbleMeter(track[scaleKey], maxScrobbles) : null
  }

  function renderSimilarRow({
    row,
    index,
  }: {
    row: SimilarBrowseRow
    index: number
  }) {
    if (!recommendations || !similarPlayback) return null
    const { item, track } = row
    const selectId = selectionId(row)
    const position = selectId
      ? playlistWindow
        ? index
        : similarSelection.indices.get(selectId)
      : undefined
    const selected = position !== undefined && selection.has(position, selectId)
    return (
      <Fragment key={similarItemKey(item)}>
        {recommendations.renderRow({
          row,
          maxScrobbles,
          gridMeter: gridMeter(track),
          view,
          compact: compactCards,
          columns,
          select:
            view === 'table' ? (
              <TableCell sticky={0}>
                {selectId && position !== undefined && (
                  <BrowseSelectRow
                    index={position}
                    selection={selection}
                    id={selectId}
                    title={track.title}
                  />
                )}
              </TableCell>
            ) : null,
          selected,
          rowProps:
            selectId && position !== undefined
              ? browseSelectableRow(selection, position, selectId)
              : undefined,
          index,
          sortedValue: gridSortValue(track),
          onFilter: addFilter,
          filterHref,
          createPlaybackSource(selected) {
            const playlist = recommendations.playlist
            if (playlist && similarPlayback.length > EXPLORE_TRACKS_LIMIT) {
              return {
                label: playlist.name,
                href: playlist.href,
                detail: formatItemCount(similarPlayback.length, noun),
                itemId: recommendations.seedId,
                length: similarPlayback.length,
                startIndex: index,
                kind: 'list',
                descriptor: {
                  type: 'playlist',
                  id: recommendations.seedId,
                  params: '',
                },
                async load(i) {
                  const item = i === index ? selected : similarPlayback[i]
                  return item ? [item] : []
                },
              }
            }
            const tracks = [...similarPlayback]
            tracks[index] = selected
            return createSimilarTracksPlaybackSource(
              recommendations.seedId,
              tracks,
              index,
              playlist
                ? {
                    name: playlist.name,
                    href: playlist.href,
                    metadata: { detail: formatItemCount(tracks.length, noun) },
                  }
                : similarPlaybackOrigin,
            )
          },
        })}
      </Fragment>
    )
  }
  useEffect(() => {
    // Arrow keys step through the page's own list, not one inside a detail.
    if (embedded) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      if (
        !selectedId ||
        !sameDetail(inspector?.active, inspector?.root) ||
        (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return
      // Arrow keys keep their usual meaning inside forms and the detail body.
      if (
        target &&
        target !== document.body &&
        !target.closest('.browse-scroll, .detail-topbar') &&
        !target.matches('.media-inspector')
      )
        return
      const visibleIds = slots.flatMap(({ item }) => [
        item?.id,
        ...(expanded && expanded.id === item?.id
          ? versions.items
              .filter((version) => version.id !== expanded.id)
              .map((version) => version.id)
          : []),
      ])
      const current = visibleIds.indexOf(selectedId)
      const next = visibleIds[current + (event.key === 'ArrowDown' ? 1 : -1)]
      if (current < 0 || !next) return
      event.preventDefault()
      inspector?.replace({ kind: 'track', id: next })
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  function playPair(
    item: TrackListItem,
    index: number,
    place: 'tile' | 'row' = 'row',
  ) {
    const artistId = artist && scope?.creatorId
    const href = artistId
      ? browseSearchHref(
          detailPageHref({ kind: 'artist', id: artistId }, searchParams),
          { tab: 'tracks' },
        )
      : (host.browseHref ?? trackPlaybackHref)
    const sourceOptions = {
      apiBaseUrl,
      params,
      href,
      label: 'Tracks',
      metadata:
        artist && artistId
          ? {
              itemId: artistId,
              title: artist.name,
              inLibrary: !host.outsideParent,
              detail: 'Tracks',
              artworkUrl: artist.artworkUrl,
            }
          : undefined,
      startIndex: index,
      initialItem: item,
    }
    return (
      <LibraryTrackPlayButton
        track={item}
        place={place}
        {...trackBrowseActions(item, providers, phone && place === 'row')}
        source={() =>
          query.hasTotal && query.conflictingPage === undefined
            ? createBrowsePlaybackSource({
                ...sourceOptions,
                collection: 'tracks',
                total,
              })
            : createPendingTrackBrowseSource(
                {
                  ...sourceOptions,
                  getCachedPage: (page) =>
                    queryClient.getQueryData<TrackBrowsePage>([
                      collection,
                      'browse',
                      queryKey,
                      page,
                    ]),
                },
                () => query.resolveTotal(index),
              )
        }
      />
    )
  }

  function titleActions(item: TrackListItem, index: number | undefined) {
    return (
      item.recordingGroup &&
      index !== undefined && (
        <RecordingVersionsToggle
          track={item}
          index={index}
          versions={versions}
        />
      )
    )
  }

  /** The chevron that opens a grouped row's versions, or its space. */
  function versionsPartToggle(item: TrackListItem, index: number) {
    const group = item.recordingGroup
    if (!group) return <TablePartSlot />
    const open = expanded?.id === item.id
    const label = `${open ? 'Hide' : 'Show'} ${group.versionCount} release versions for ${item.title}`
    return (
      <TablePartToggle
        open={open}
        feedback={
          open && expanded?.control === 'toggle' ? versions.feedback : undefined
        }
        label={label}
        title={label}
        onOpenChange={() => versions.toggle(item.id, index)}
      />
    )
  }

  function renderValue(
    item: TrackListItem,
    field: BrowseField,
    index: number,
    part: boolean,
  ) {
    if (field.key === 'title' && part)
      return (
        <TrackVersionTitle
          track={item}
          shown={item.id === expanded?.id}
          providers={providers}
        />
      )
    if (field.key === 'title')
      return (
        <TrackTableTitle
          track={item}
          disclosure={groupRecordings && versionsPartToggle(item, index)}
          match={{ track: item }}
          play={playPair(item, index)}
        />
      )
    return (
      <TrackBrowseValue
        track={item}
        field={field}
        onFilter={addFilter}
        filterHref={filterHref}
      />
    )
  }

  function renderTrackTableRow(
    item: TrackListItem,
    index: number,
    rowIndex: number,
    part = false,
  ) {
    const open = item.id === selectedId && (!part || expanded?.id !== item.id)
    const child = part && item.id !== expanded?.id
    const picked = child
      ? selection.hasChild(item.id)
      : selection.has(index, item.id)
    return (
      <TableRow
        key={item.id}
        data-item-index={part ? undefined : index}
        data-open={open ? '' : undefined}
        {...(!child && browseSelectableRow(selection, index, item.id))}
        selected={open || picked}
        aria-rowindex={rowIndex}
        part={part}
      >
        <TableCell sticky={0}>
          {child ? (
            <BrowseSelectChild
              selection={selection}
              id={item.id}
              title={item.title}
            />
          ) : (
            <BrowseSelectRow
              selection={selection}
              index={index}
              id={item.id}
              title={item.title}
            />
          )}
        </TableCell>
        {columns.map((field) => (
          <TableCell
            key={field.key}
            align={browseColumnAlign(field)}
            sticky={field.key === 'title' ? rowSelectionWidth : undefined}
            stickyEdge={field.key === 'title'}
            title={
              field.key === shareField.key
                ? undefined
                : field.key === 'releaseDate'
                  ? formatPartialDate(item.releaseDate)
                  : formatFieldValue(
                      field,
                      getTrackBrowseValues(item)[field.key],
                    )
            }
          >
            {field.key === shareField.key ? (
              <ScrobbleShare count={item.scrobbles} most={maxScrobbles} />
            ) : (
              renderValue(item, field, index, part)
            )}
          </TableCell>
        ))}
      </TableRow>
    )
  }

  function renderTrackListRow(item: TrackListItem, index?: number) {
    const child = index === undefined
    return (
      <TrackListRow
        key={item.id}
        maxScrobbles={child ? versionMaximum : maxScrobbles}
        index={index}
        selected={
          item.id === selectedId && (!child || expanded?.id !== item.id)
        }
        track={item}
        titleActions={titleActions(item, index)}
        match={{ track: item }}
        by={
          child ? (
            item.album ||
            item.albumName ||
            item.spotifyAlbumId ||
            item.spotifyTrackId ? (
              <TrackBrowseAlbum track={item} filterHref={filterHref} />
            ) : (
              'Release unknown'
            )
          ) : (
            <TrackBrowseByline track={item} filterHref={filterHref} />
          )
        }
        play={
          child ? (
            <LibraryTrackPlayButton
              track={item}
              {...trackBrowseActions(item, providers, phone)}
            />
          ) : (
            playPair(item, index)
          )
        }
        tags={
          <TrackBrowseTags
            track={item}
            onFilter={addFilter}
            filterHref={filterHref}
          />
        }
      />
    )
  }

  function renderVersionList(inGrid = false) {
    function renderControls(content: ReactNode) {
      return <ListRow thumb={<span />} title={content} />
    }
    return (
      <List
        role="group"
        aria-label="Release versions"
        compact={mobile}
        style={inGrid ? { gridColumn: '1 / -1' } : undefined}
      >
        {versions.items.length
          ? versions.items.map((item) => renderTrackListRow(item))
          : renderControls(<RecordingVersionsStatus versions={versions} />)}
        {versions.needsPager &&
          renderControls(<RecordingVersionsPager versions={versions} />)}
      </List>
    )
  }

  // The creator a list inside a detail is held to is not a filter.
  const creatorFilter = scope ? undefined : creator
  const activeFilterCount =
    Number(eligibleOnly) +
    Number(Boolean(savedSimilar)) +
    Number(Boolean(q)) +
    Number(Boolean(creatorFilter)) +
    Number(limitResults !== undefined) +
    Number(multipleMatches) +
    exploreProviders.length +
    Number(multipleSources) +
    filters.length +
    ranges.length +
    (listening?.rules.length ?? 0)
  const boundedLibraryFilter =
    recommendations && libraryScope.scope === 'library' ? 1 : 0
  const filterCount =
    activeFilterCount +
    libraryScopeFilterCount(libraryScope) +
    boundedLibraryFilter
  const filterPills =
    filterCount > 0 ? (
      <>
        {recommendations && savedSimilar && (
          <BrowseFilterPill
            removeLabel="Remove Similar to filter"
            title={savedSimilar.title ? 'Open saved similar tracks' : undefined}
            onRemove={() => setParams({ [similarToParam]: null })}
            onActivate={
              savedSimilar.title
                ? () =>
                    inspector?.open({
                      kind: 'track',
                      id: recommendations.seedId,
                      view: new URLSearchParams({
                        tab: 'similar',
                        similarSource: 'explore',
                        similarDepth: 'direct',
                      }).toString(),
                    })
                : undefined
            }
          >
            {savedSimilar.title
              ? `Similar to ${savedSimilar.title}`
              : 'Similar to track'}
          </BrowseFilterPill>
        )}
        {eligibleOnly && (
          <BrowseSourceFilterPill
            onRemove={() => setParams({ eligibleOnly: null })}
          />
        )}
        <LibraryScopePills
          value={libraryScope}
          onChange={changeLibraryScope}
          defaultScope={recommendations ? 'all' : undefined}
        />
        {multipleMatches && (
          <BrowseFilterPill
            removeLabel="Remove “Multiple matches” filter"
            onRemove={() => setParams({ multipleMatches: null })}
          >
            Multiple matches
          </BrowseFilterPill>
        )}
        {EXPLORE_PROVIDERS.filter(({ value }) =>
          exploreProviders.includes(value),
        ).map(({ value, label }) => (
          <BrowseFilterPill
            key={value}
            removeLabel={`Remove ${label} filter`}
            onRemove={() => changeExploreProvider(value, false)}
          >
            {label}
          </BrowseFilterPill>
        ))}
        {multipleSources && (
          <BrowseFilterPill
            removeLabel="Remove At least 2 sources filter"
            onRemove={() => setParams({ multipleSources: null })}
          >
            At least 2 sources
          </BrowseFilterPill>
        )}
        <TrackBrowseFilterChips
          q={q}
          creator={creatorFilter}
          filters={filters}
          ranges={ranges}
          fields={fields}
          limitResults={limitResults}
          setParams={setParams}
          filterHref={(filter) => browseFilterHref(browseHref, [filter])}
        />
        <ListeningFilterPills
          library="track"
          filter={listening}
          onChange={changeListening}
        />
      </>
    ) : null
  const state = recommendations?.metadataState ?? query
  const similarEntries = (
    playlistWindow
      ? similarSlots?.slice(playlistWindow.start, playlistWindow.end)
      : similarSlots
  )?.map(renderSimilarRow)

  return (
    <ResultSection
      identity={queryKey}
      result={state}
      onFocusCapture={
        recommendations?.activateMetadata &&
        ((event) => {
          if (event.target.closest('.ds-toolbar'))
            recommendations.activateMetadata?.()
        })
      }
      className={embedded ? undefined : 'media-browser'}
      aria-label={
        recommendations?.playlist
          ? 'Playlist tracks'
          : embedded && recommendations
            ? 'Similar tracks'
            : collection
      }
    >
      <div className={embedded ? undefined : 'browse-main'}>
        {!embedded && <h1 className="sr-only">Tracks · Browse</h1>}
        <BrowseToolbar
          libraryScope={{
            kind: 'track',
            value: libraryScope,
            onChange: changeLibraryScope,
            showDiscovery: !recommendations || Boolean(savedSimilar),
          }}
          addActions={
            !embedded && (
              <Button type="button" onClick={() => setAdding(true)}>
                Add track
              </Button>
            )
          }
          search={
            <TrackBrowseSearch
              catalogParams={catalogParams}
              fields={fields}
              filters={filters}
              creator={creator}
              queryIdentity={queryKey}
              onOpenItem={openDetail}
              onAddFilter={addFilter}
              filterHref={filterHref}
              searchHref={(value) => browseSearchHref(browseHref, { q: value })}
              setParams={setParams}
              ready={ready}
              tagLevels={tagLevels}
              smart={smart}
              recommendations={recommendations?.rows}
              recommendationParams={similarParams}
              similarTo={
                embedded
                  ? undefined
                  : {
                      currentId: savedSimilar
                        ? recommendations?.seedId
                        : undefined,
                    }
              }
            />
          }
          sort={{
            key: sortBy,
            direction,
            options: sortOptions,
            onChange: sort,
            onDirectionChange: (direction) => setParams({ direction }),
          }}
          filterCount={activeFilterCount + boundedLibraryFilter}
          viewOptions={
            !recommendations && (
              <label className="ds-checkrow">
                <input
                  type="checkbox"
                  className="ds-check"
                  checked={groupRecordings}
                  onChange={(event) =>
                    setParams({
                      groupRecordings: String(event.currentTarget.checked),
                    })
                  }
                />
                Group recordings
              </label>
            )
          }
          filters={
            <>
              {!embedded && (
                <BrowseSourceFilter
                  checked={eligibleOnly}
                  onChange={(value) =>
                    setParams({ eligibleOnly: value ? 'true' : null })
                  }
                />
              )}
              {recommendations && (
                <label className="ds-checkrow">
                  <input
                    type="checkbox"
                    className="ds-check"
                    checked={multipleMatches}
                    onChange={(event) =>
                      setParams({
                        multipleMatches: event.currentTarget.checked
                          ? 'true'
                          : null,
                      })
                    }
                  />
                  Multiple matches
                </label>
              )}
              {explore && (
                <ExploreFilterSections
                  artists={explore.artists}
                  providers={exploreProviders}
                  multipleSources={multipleSources}
                  filters={filters}
                  onProviderChange={changeExploreProvider}
                  setParams={setParams}
                />
              )}
              {smart && (
                <PlaylistFolderFilters
                  library={smart.library}
                  filters={filters}
                  onChange={(next) =>
                    setParams({
                      filters: next.length ? JSON.stringify(next) : null,
                    })
                  }
                />
              )}
              {smart && <SmartPlaylistsSection smart={smart} />}
              {view === 'table' && (
                <BrowseColumnsSection>
                  <ColumnChoices
                    fields={orderedFields}
                    selected={columnKeys}
                    required="title"
                    onChange={(keys) => setParams({ columns: keys.join(',') })}
                    onOrderChange={(keys) =>
                      setParams({
                        columnOrder: columnOrderParam(keys, tableFields),
                      })
                    }
                    onResetOrder={
                      hasCustomColumnOrder(orderedFields, tableFields, 'title')
                        ? () => setParams({ columnOrder: null })
                        : undefined
                    }
                  />
                </BrowseColumnsSection>
              )}
              {filterPills && (
                <ActiveFiltersSection
                  count={activeFilterCount + boundedLibraryFilter}
                  onClear={clearFilters}
                >
                  {filterPills}
                </ActiveFiltersSection>
              )}
              <TagLocationSection
                library="track"
                value={tagLevels}
                onChange={(next) =>
                  setParams({ tagLevels: formatTagLevelsParam(next) })
                }
              />
              <RangeEditor
                presentation="panel"
                fields={fields.filter((field) => field.filterable)}
                ranges={ranges}
                onChange={(ranges) =>
                  setParams({
                    ranges: ranges.length ? JSON.stringify(ranges) : null,
                  })
                }
              />
              <ListeningControls
                apiBaseUrl={apiBaseUrl}
                library="track"
                params={params}
                filter={listening}
                sortPeriod={listeningSort}
                total={hasTotal ? total : undefined}
                examples={(
                  similarSlots?.flatMap(({ row }) =>
                    row.detailId ? [row.track] : [],
                  ) ?? slots.flatMap(({ item }) => (item ? [item] : []))
                )
                  .slice(0, 3)
                  .map((item) => (
                    <TrackListRow
                      key={item.id}
                      track={item}
                      by={<TrackArtistLinks track={item} />}
                      tags={null}
                      play={
                        <LibraryTrackPlayButton
                          track={item}
                          {...trackBrowseActions(item, providers, phone)}
                        />
                      }
                    />
                  ))}
                onFilterChange={changeListening}
                onSortPeriodChange={(period) =>
                  setParams({ listeningSort: JSON.stringify(period) })
                }
                getLocalCounts={
                  recommendations &&
                  ((period) => {
                    const histogramParams = new URLSearchParams(searchParams)
                    for (const key of [
                      'listening',
                      'listeningSort',
                      'sortBy',
                      'direction',
                      'limitResults',
                    ])
                      histogramParams.delete(key)
                    return similarBrowseListeningCounts(
                      filterSimilarBrowseRows(
                        recommendations.rows,
                        histogramParams,
                      ),
                      period,
                    )
                  })
                }
              />
            </>
          }
          view={view}
          onViewChange={(next) => setParams({ view: next })}
          density={{
            value: density,
            onChange: (next) => setParams({ density: next }),
          }}
          count={
            recommendations ? (
              recommendations.count(total)
            ) : (
              <BrowseItemsCount
                query={query}
                total={total}
                unfiltered={embedded ? undefined : query.unfilteredTotal}
                noun={noun}
              />
            )
          }
          countAction={
            !recommendations &&
            view === 'table' && (
              <BrowseSelectAllMatching selection={selection} noun={noun} />
            )
          }
          end={
            recommendations
              ? recommendations.end
              : host.browseHref && (
                  <Button variant="link" asChild>
                    <Link href={host.browseHref}>Show in Tracks</Link>
                  </Button>
                )
          }
          compact={embedded}
          activeFilters={
            filterPills && (
              <ClearableFilters onClear={clearFilters}>
                {filterPills}
              </ClearableFilters>
            )
          }
          tagsPanel={
            tagPanelShown
              ? {
                  open: tagPanel.state.open,
                  onToggle: tagPanel.toggle,
                  onOpenSheet: tagPanel.openSheet,
                }
              : undefined
          }
        />
        {typeof recommendations?.line === 'function'
          ? recommendations.line(
              state.hasTotal
                ? (similarPlayback ?? []).filter((item) => item !== null)
                : [],
              searchParams,
            )
          : recommendations?.line}
        {(filterPills || smart?.open) && !embedded && (
          <PlacedFilters
            railSlot={railSlot}
            onClear={clearFilters}
            view={
              smart
                ? (place) => <SmartPlaylistName smart={smart} place={place} />
                : undefined
            }
            actions={
              smart
                ? (place) => (
                    <SmartPlaylistActions smart={smart} place={place} />
                  )
                : undefined
            }
          >
            {filterPills}
          </PlacedFilters>
        )}
        <BrowseItemsStates
          query={state}
          total={total}
          noun="tracks"
          filtered={
            filterCount > 0 &&
            (!savedSimilar ||
              eligibleOnly ||
              Boolean(recommendations?.rows.length))
          }
          onClear={clearFilters}
          empty={savedSimilar && <State title="No saved similar tracks" />}
        />
        <DetailListFrame framed={fitResults} frame={detailList}>
          <BrowseTagsResults
            panel={tagPanelShown ? tagPanel : undefined}
            itemLabel="Track"
            loadItems={(query, signal) =>
              fetchApiData(
                apiBaseUrl,
                `/api/v1/tracks/tag-counts/items?${query}`,
                TrackTagCountItemsSchema,
                { signal: browseRequestSignal(signal) },
              )
            }
            renderItem={(item: TrackListItem) => (
              <TrackTableTitle
                track={item}
                titleActions={
                  <span className="ds-cell-sub">
                    <TrackArtistLinks
                      track={item}
                      fallbackHref={artistFilterHref}
                    />
                  </span>
                }
                play={null}
              />
            )}
          >
            <TableScroll
              className={`browse-scroll bi-scroll${fitResults ? ` ${embeddedScrollClass}` : ''}`}
              data-view={view}
              data-inspector-scroll={
                fitResults || (recommendations && view === 'table')
                  ? ''
                  : undefined
              }
              ref={scroller}
              role="region"
              aria-label={`${recommendations?.playlist ? 'Playlist tracks' : embedded && recommendations ? 'Similar tracks' : collection} ${view}`}
              onScroll={
                recommendations && !playlistWindow
                  ? undefined
                  : (event) =>
                      setScroll({
                        identity: scrollIdentity,
                        top: event.currentTarget.scrollTop,
                      })
              }
            >
              {view === 'grid' && similarEntries ? (
                <VirtualCards
                  density={density}
                  height={
                    Math.ceil(similarEntries.length / grid.columns) *
                    grid.rowHeight
                  }
                  padTop={0}
                  columns={grid.columns}
                  cardHeight={grid.cardHeight}
                >
                  {similarEntries}
                </VirtualCards>
              ) : view === 'grid' ? (
                <VirtualCards
                  density={density}
                  height={query.height}
                  padTop={padTop}
                  columns={grid.columns}
                  cardHeight={grid.cardHeight}
                  rowTemplate={gridRowTemplate}
                >
                  {slots.map(({ item, index }) => (
                    <Fragment key={item?.id ?? `slot-${index}`}>
                      {item ? (
                        <TrackBrowseCard
                          track={item}
                          index={index}
                          selected={item.id === selectedId}
                          compact={compactCards}
                          titleActions={titleActions(item, index)}
                          play={playPair(item, index, 'tile')}
                          sortedValue={gridSortValue(item)}
                          meter={gridMeter(item)}
                          onFilter={addFilter}
                          filterHref={filterHref}
                        />
                      ) : (
                        <CardSkeleton />
                      )}
                      {expandedVisible &&
                        index === gridPanelAfter &&
                        renderVersionList(true)}
                    </Fragment>
                  ))}
                </VirtualCards>
              ) : view === 'list' && similarEntries ? (
                <VirtualRows
                  height={similarEntries.length * listRowHeight}
                  padTop={0}
                  compact={mobile}
                  head={
                    <TrackListHead
                      tags={explore ? similarEvidenceField.label : undefined}
                    />
                  }
                >
                  {similarEntries}
                </VirtualRows>
              ) : view === 'list' ? (
                <VirtualRows
                  height={query.height}
                  padTop={padTop}
                  compact={mobile}
                  head={<TrackListHead />}
                >
                  {slots.map(({ item, index }) =>
                    item ? (
                      <Fragment key={item.id}>
                        {renderTrackListRow(item, index)}
                        {expanded?.id === item.id && renderVersionList()}
                      </Fragment>
                    ) : (
                      <RowSkeleton key={`slot-${index}`} />
                    ),
                  )}
                </VirtualRows>
              ) : (
                <table
                  className="ds-table"
                  data-touch={tableRows.dataTouch}
                  data-layout="fixed"
                  data-rows={
                    recommendations?.playlist?.twoLineRows ? 'two' : undefined
                  }
                  aria-label="Tracks"
                  aria-rowcount={
                    hasTotal
                      ? total + 1 + (expanded ? versions.rowCount : 0)
                      : undefined
                  }
                  style={{ width: `calc(${tableWidths.join(' + ')})` }}
                >
                  <colgroup>
                    <col style={{ width: selectionColumnWidth }} />
                    {columns.map((field, index) => (
                      <col
                        key={field.key}
                        style={{ width: fieldWidths[index] }}
                      />
                    ))}
                  </colgroup>
                  <TableHeader>
                    <TableRow>
                      <TableHead sticky={0}>
                        <BrowseSelectVisible selection={selection} />
                      </TableHead>
                      {columns.map((field) =>
                        field.key === shareField.key ? (
                          <TableHead
                            key={field.key}
                            resizer={widths.resizer(field)}
                          >
                            {field.label}
                          </TableHead>
                        ) : (
                          <BrowseItemsHead
                            key={field.key}
                            field={field}
                            identity={field.key === 'title'}
                            sticky={rowSelectionWidth}
                            sortBy={sortBy}
                            direction={direction}
                            onSort={sort}
                            resizer={widths.resizer(field)}
                          />
                        ),
                      )}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(!similarSlots || playlistWindow) && padTop > 0 && (
                      <tr className="bi-spacer" aria-hidden="true">
                        <td
                          colSpan={tableWidths.length}
                          style={{ height: padTop }}
                        />
                      </tr>
                    )}
                    {similarEntries}
                    {!similarEntries &&
                      slots.map(({ item, index }) => {
                        if (!item)
                          return (
                            <TableRow
                              key={`slot-${index}`}
                              aria-hidden="true"
                              data-placeholder=""
                            >
                              <TableCell />
                              {columns.map((field) => (
                                <TableCell key={field.key}>
                                  <Skeleton height={10} width="70%" />
                                </TableCell>
                              ))}
                            </TableRow>
                          )
                        const rowIndex =
                          index +
                          2 +
                          (expanded && index > expanded.index
                            ? versions.rowCount
                            : 0)
                        return (
                          <Fragment key={item.id}>
                            {renderTrackTableRow(item, index, rowIndex)}
                            {expanded?.id === item.id &&
                              (versions.items.length ? (
                                versions.items.map((version, offset) =>
                                  renderTrackTableRow(
                                    version,
                                    index,
                                    rowIndex + offset + 1,
                                    true,
                                  ),
                                )
                              ) : (
                                <TableRow child aria-rowindex={rowIndex + 1}>
                                  <TableCell
                                    colSpan={tableWidths.length}
                                    className="ds-muted"
                                  >
                                    <RecordingVersionsStatus
                                      versions={versions}
                                    />
                                  </TableCell>
                                </TableRow>
                              ))}
                            {expanded?.id === item.id &&
                              versions.needsPager && (
                                <TableRow
                                  child
                                  aria-rowindex={rowIndex + versions.rowCount}
                                >
                                  <TableCell colSpan={tableWidths.length}>
                                    <RecordingVersionsPager
                                      versions={versions}
                                    />
                                  </TableCell>
                                </TableRow>
                              )}
                          </Fragment>
                        )
                      })}
                    {(!similarSlots || playlistWindow) && padBottom > 0 && (
                      <tr className="bi-spacer" aria-hidden="true">
                        <td
                          colSpan={tableWidths.length}
                          style={{ height: padBottom }}
                        />
                      </tr>
                    )}
                  </TableBody>
                </table>
              )}
            </TableScroll>
          </BrowseTagsResults>
          {!embedded && (
            <ResultLineSlot
              place="content"
              hidden={
                (view === 'table' || tagPanelShown) && selection.count > 0
              }
            />
          )}
          {/* Select these in the tags panel selects in any layout. */}
          {(view === 'table' ||
            (tagPanelShown && (selection.count > 0 || selection.receipt))) && (
            <TrackSelectionBar
              selection={trackSelection}
              allowOutside={!embedded && !recommendations}
              suggestedName={suggestedPlaylistName(filters, q)}
              records={
                selectsEveryRow
                  ? new Set(
                      selectedSimilarRows.flatMap(({ detailId }) =>
                        detailId ? [detailId] : [],
                      ),
                    ).size
                  : undefined
              }
            >
              {recommendations?.selectionActions?.(selectedSimilarRows)}
            </TrackSelectionBar>
          )}
        </DetailListFrame>
      </div>
      {adding && (
        <ManualMediaAdd
          mediaType="track"
          onClose={() => setAdding(false)}
          onAdded={(id) => {
            setAdding(false)
            openDetail(id)
          }}
        />
      )}
      {!embedded && (
        <DetailInspector
          track={{ onFilter: addFilter, filterHref }}
          playlist={{ addFilter: (filter) => addFilter(filter, true) }}
          libraryPlaylist={{
            library: 'tracks',
            addFilter: (filter) => addFilter(filter, true),
          }}
        />
      )}
    </ResultSection>
  )
}
