'use client'

import { invalidatePublicPlaylistRows } from '@/utils/library-playlists'
import { ReadButton } from '@/components/read-button'
import { useRouter } from 'next/navigation'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { formatBrowseValue } from '@repo/schemas/browse'
import {
  LastfmSimilarSchema,
  TidalSimilarAddResultSchema,
  TidalSimilarSchema,
  isLastfmSimilarItem,
  similarItemKey,
  tidalSuggestionTitle,
  type LastfmSimilar,
  type LastfmSimilarItem,
  type LastfmSpotifySource,
  type SimilarItem,
  type SimilarProvider,
  type TidalSimilar,
  type TidalSimilarItem,
  type TidalSimilarJob,
  type TidalSimilarKind,
  type TidalSimilarSource,
} from '@repo/schemas/tidal'
import type { TrackDetail } from '@repo/schemas/tracks'
import {
  AlbumSimilarSourceSchema,
  CollectionSimilarSchema,
  type AlbumSimilarSource,
  type CollectionSimilar,
  type CollectionSimilarItem,
} from '@repo/schemas/collection-similar'
import { Card, CardGrid, CardTitle } from '@repo/ui/components/ds/card'
import { KeyValues } from '@repo/ui/components/ds/facts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import {
  existingLibraryAddition,
  saveLibraryAddition,
  useLibraryAddition,
  type LibraryAddition,
} from '@/hooks/use-library-addition'
import { List, RowTitle } from '@repo/ui/components/ds/list-row'
import { EmptyValue, Pill, PillLabel, Pills } from '@repo/ui/components/ds/pill'
import { BrowseActions, PlayPair } from '@repo/ui/components/ds/play'
import { Segmented } from '@repo/ui/components/ds/segmented'
import {
  playbackItemFeedbackKey,
  usePlaybackPair,
} from './playback-button-feedback'
import {
  SuggestionLink,
  SuggestionRow,
  SuggestionRowSkeleton,
  suggestionPlaceLabels,
} from '@repo/ui/components/ds/suggestion'
import { FilterLine, ToolbarCount } from '@repo/ui/components/ds/toolbar'
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@repo/ui/components/ui/table'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { gridCardMin, type BrowseView } from '@/utils/media-grid'
import { useNestedGridDensity } from '@/hooks/useGridDensity'
import { fetchApiData } from '@/utils/api'
import { detailPageHref } from '@/utils/detail-inspector'
import { pageItems, property } from '@/utils/detail-placeholder'
import { trackDetailOptions } from '@/utils/detail-queries'
import { LASTFM_SYNC_POLL_MS } from '@/utils/lastfm-sync'
import { invalidateManualMediaAddition } from '@/utils/manual-media-add'
import { clientCacheStaleTime } from '@/utils/query-cache'
import { libraryTrackPlayable, type PlayableItem } from '@/utils/playback'
import { trackAlbumReference } from '@/utils/track-album-notices'
import { spotifyTrackSearchUrl, trackServiceLinks } from '@/utils/track-links'
import { providerLabel } from '@/utils/field-provenance'
import { TrackCard, TrackListRow, TrackTableTitle } from './track-browse-views'
import { BrowseViewSwitch } from './browse-controls'
import {
  SimilarTrackBrowser,
  type SimilarTrackRowOptions,
} from './track-browser'
import { rowSelectionWidth } from './merge-bar'
import { DestinationDialog } from './browse-add-to-playlist'
import { useReportResult } from './result-line'
import { TrackSpotifyMatchAction } from './track-spotify-match-action'
import type { SpotifySearchSuggestion } from './spotify-track-search'
import { useNestedMediaView } from './nested-media-view'
import { TrackArtistLinks } from './creator-links'
import { serviceLinks } from './service-icon-links'
import { RowMoreMenu, type DetailMenuItem } from './action-menu'
import { SpotifyAlbumReferenceLink } from './spotify-album-reference-link'
import { CatalogItemMore } from './catalog-detail'
import { SourcePopover } from './metadata-source-control'
import { DetailLink } from './detail-link'
import { errorMessage } from './lastfm-sync'
import { MediaArt, MediaThumb } from './media-artwork'
import {
  AlbumReferencePlayButton,
  LibraryTrackPlayButton,
  playFromView,
  unavailableReason,
} from './play-controls'
import { ItemMore } from './item-more'
import {
  usePlaybackControls,
  usePlaybackForPlayButton,
} from './playback-provider'
import { useAnnounceLibraryAddition, useConfig } from './providers'
import {
  TidalTrackMatchReviewDialog,
  useTidalTrackMatch,
  type TidalReviewTrack,
} from './tidal-track-match'
import {
  TrackBrowseAlbum,
  TrackBrowseTags,
  TrackBrowseValue,
} from './track-browse-cells'

import {
  lastfmSimilarKey,
  lastfmSimilarPath,
  similarKey,
  similarPath,
} from '@/utils/tidal-similar'
import {
  collectionSimilarKey,
  collectionSimilarPath,
} from '@/utils/collection-similar'
import {
  hasUnresolvedSimilarMatches,
  occurrenceSpotifyId,
  readSimilarMatchOrigin,
  similarGenres,
  similarEvidenceField,
  similarLinksField,
  similarMatchField,
  similarMatchOriginView,
  similarPlaybackTrack,
} from '@/utils/similar-track-browse'
import {
  TrackSimilarSourceSchema,
  exploreEvidenceByKey,
  exploreReadAt,
  exploreSimilarEntries,
  type ExploreEvidence,
  type TrackSimilarSource,
} from '@/utils/similar-explore'
import { SimilarTrackMatchReviewAction } from './similar-track-match-review'
import { browseStateKeys } from '@/utils/embedded-browse'
import { useDetailInspector, useDetailView } from './detail-inspector-context'

const plural = { album: 'albums', track: 'tracks' }
const libraryMatchLabels = {
  'tidal-id': 'TIDAL ID',
  isrc: 'ISRC',
  upc: 'UPC',
  'spotify-id': 'Spotify ID',
  'musicbrainz-core': 'MusicBrainz Core',
  'lastfm-scrobble': 'scrobbled name',
  'track-name': 'artist and title',
}
const TIDAL_TRACKS = { one: 'TIDAL track', other: 'TIDAL tracks' }

export function isActiveSimilarJob(job: TidalSimilarJob | null | undefined) {
  return job?.status === 'queued' || job?.status === 'running'
}

function anyActive(similar: TidalSimilar | undefined) {
  return Boolean(
    similar &&
    (isActiveSimilarJob(similar.matchJob) ||
      isActiveSimilarJob(similar.job) ||
      isActiveSimilarJob(similar.lookupJob)),
  )
}

function similarShadowRecordings(similar?: TidalSimilar) {
  const recordings = new Map<string, string | null>()
  for (const { code, spotify, track } of similar?.items ?? []) {
    if (track && !track.inLibrary && !track.spotifyTrackId)
      recordings.set(
        track.id,
        code && spotify ? `${code}/${spotify.spotifyId}` : null,
      )
  }
  return recordings
}

/** Refreshes cached rows and details when a lookup changes their playable recording. */
export function invalidateChangedSimilarPlayback(
  client: QueryClient,
  previous: TidalSimilar | undefined,
  latest: TidalSimilar,
) {
  if (latest.kind !== 'track') return
  const before = similarShadowRecordings(previous)
  const after = similarShadowRecordings(latest)
  const changed = new Set(
    [...before.keys(), ...after.keys()].filter(
      (id) => before.get(id) !== after.get(id),
    ),
  )
  if (!changed.size) return
  function staleRow(row: unknown) {
    const id = property(row, 'id')
    if (typeof id !== 'string' || !changed.has(id)) return false
    if (previous) return true
    const recording = property(row, 'playbackSpotifyTrackId')
    const isrc = property(property(row, 'playbackMatch'), 'isrc')
    return after.get(id) !== (recording ? `${isrc}/${recording}` : null)
  }
  return client.invalidateQueries({
    predicate: ({ queryKey: [resource, view, ...rest], state }) =>
      (resource === 'track' &&
        rest.length === 0 &&
        typeof view === 'string' &&
        changed.has(view) &&
        staleRow(state.data)) ||
      (resource === 'tracks' &&
        view === 'browse' &&
        pageItems(state.data).some(staleRow)),
  })
}

/** The item's similar albums or tracks, polled while a job is at work. */
export function useTidalSimilar(
  kind: TidalSimilarKind,
  id: string,
  refreshing = false,
  enabled = true,
) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: similarKey(kind, id),
    enabled,
    queryFn: async ({ client, queryKey, signal }) => {
      const similar = await fetchApiData(
        apiBaseUrl,
        similarPath(kind, id),
        TidalSimilarSchema,
        { signal },
      )
      if (!signal.aborted)
        void invalidateChangedSimilarPlayback(
          client,
          client.getQueryData<TidalSimilar>(queryKey),
          similar,
        )
      return similar
    },
    // A lookup elsewhere may have supplied the ISRC or a TIDAL track ID.
    staleTime: (query) =>
      kind === 'track' && query.state.data?.matched === false
        ? 0
        : clientCacheStaleTime,
    refetchInterval: (query) =>
      refreshing || anyActive(query.state.data) ? LASTFM_SYNC_POLL_MS : false,
  })
}

/**
 * The track's stored Last.fm similar tracks, mapped to library tracks and
 * Spotify, polled while its read or the lookup the read queued is at work.
 */
export function useLastfmSimilar(id: string, enabled = true) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: lastfmSimilarKey(id),
    enabled,
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, lastfmSimilarPath(id), LastfmSimilarSchema, {
        signal,
      }),
    staleTime: clientCacheStaleTime,
    refetchInterval: (query) =>
      isActiveSimilarJob(query.state.data?.job) ||
      isActiveSimilarJob(query.state.data?.lookupJob)
        ? LASTFM_SYNC_POLL_MS
        : false,
  })
}

/** Reads the track's similar tracks from Last.fm in the request. */
export function useRefreshLastfmSimilar(id: string) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  return useMutation({
    retry: false,
    mutationFn: () =>
      fetchApiData(apiBaseUrl, lastfmSimilarPath(id), LastfmSimilarSchema, {
        method: 'POST',
      }),
    onSuccess: async (similar) => {
      const queryKey = lastfmSimilarKey(id)
      await client.cancelQueries({ queryKey, exact: true })
      client.setQueryData(queryKey, similar)
    },
  })
}

/** The album's stored similar albums by shared lists; reading ranks nothing. */
export function useCollectionSimilar(id: string, refreshing = false) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: collectionSimilarKey(id),
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        collectionSimilarPath(id),
        CollectionSimilarSchema,
        { signal },
      ),
    staleTime: clientCacheStaleTime,
    refetchInterval: (query) =>
      refreshing || isActiveSimilarJob(query.state.data?.job)
        ? LASTFM_SYNC_POLL_MS
        : false,
  })
}

/** Ranks the album's similar albums by shared lists in the request. */
export function useRefreshCollectionSimilar(id: string) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  return useMutation({
    retry: false,
    mutationFn: () =>
      fetchApiData(
        apiBaseUrl,
        collectionSimilarPath(id),
        CollectionSimilarSchema,
        { method: 'POST' },
      ),
    onSuccess: async (similar) => {
      const queryKey = collectionSimilarKey(id)
      await client.cancelQueries({ queryKey, exact: true })
      client.setQueryData(queryKey, similar)
    },
  })
}

/** Matches the item on TIDAL, or reads it once matched, in the request. */
export function useRefreshTidalSimilar(kind: TidalSimilarKind, id: string) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  return useMutation({
    retry: false,
    mutationFn: () =>
      fetchApiData(apiBaseUrl, similarPath(kind, id), TidalSimilarSchema, {
        method: 'POST',
      }),
    onSuccess: async (similar) => {
      const queryKey = similarKey(kind, id)
      await client.cancelQueries({ queryKey, exact: true })
      const previous = client.getQueryData<TidalSimilar>(queryKey)
      client.setQueryData(queryKey, similar)
      void invalidateChangedSimilarPlayback(client, previous, similar)
    },
  })
}

/** An album suggestion with a Spotify match, including one already saved locally. */
export function spotifyAlbumPlayable(
  item: TidalSimilarItem,
): PlayableItem | null {
  const spotify = item.spotify
  if (!spotify) return null
  const library = item.library
  return {
    kind: 'album',
    uri: `spotify:album:${spotify.spotifyId}`,
    title: spotify.title,
    artist: spotify.artists.join(', '),
    albumId: library?.id ?? null,
    albumTitle: spotify.title,
    artworkUrl: spotify.artworkUrl,
    trackCount: spotify.trackCount,
    credits: spotify.artists.map((name) => ({ id: null, name })),
  }
}

/** Play and queue for a Spotify album the library may not hold. */
export function SpotifyPlayButton({
  item,
  place,
  more,
  afterQueue,
}: {
  item: PlayableItem
  place: 'row' | 'tile'
  more?: ReactNode
  /** Provider marks, after the group. */
  afterQueue?: ReactNode
}) {
  const view = usePlaybackForPlayButton()
  const controls = usePlaybackControls()
  const pair = usePlaybackPair(playbackItemFeedbackKey(item))
  if (!view.enabled)
    return (
      <PlayPair
        place={place}
        title={item.title}
        disabled
        disabledReason={unavailableReason(true, view)}
        onPlay={() => undefined}
        onQueue={() => undefined}
        more={more}
        afterQueue={afterQueue}
      />
    )
  const { snapshot } = view
  const current = view.current?.uri === item.uri
  const playing = current && snapshot !== null && !snapshot.paused
  return (
    <PlayPair
      place={place}
      title={item.title}
      playing={playing}
      {...pair.buttons}
      onPlay={() =>
        pair.start(item, playing, () =>
          playFromView(controls, view, item, current),
        )
      }
      onQueue={() => pair.enqueue(item, () => controls.enqueue(item))}
      more={more}
      afterQueue={afterQueue}
    />
  )
}

/** The album suggestion's play pair, including a cached Spotify lookup. */
function suggestedAlbumPlay(
  item: TidalSimilarItem,
  title: string,
  place: 'row' | 'tile',
  more?: ReactNode,
) {
  const library = item.library
  const playable = library?.spotifyId ? null : spotifyAlbumPlayable(item)
  if (playable)
    return <SpotifyPlayButton item={playable} place={place} more={more} />
  if (item.state === 'library' && library)
    return (
      <AlbumReferencePlayButton
        id={library.id}
        title={title}
        place={place}
        more={more}
      />
    )
  return more ? <BrowseActions place={place}>{more}</BrowseActions> : undefined
}

function similarGenreLink(
  item: SimilarItem,
):
  | Pick<ComponentProps<typeof DetailLink>, 'kind' | 'id' | 'tab' | 'view'>
  | undefined {
  if (isLastfmSimilarItem(item)) return undefined
  if (item.genreEvidence)
    return {
      kind: 'job',
      id: item.genreEvidence.jobId,
      tab: 'data',
      view: { jobResponse: item.genreEvidence.responseId },
    }
  if (item.genreSource === 'artist' && item.genreArtist)
    return { kind: 'artist', id: item.genreArtist.id }
}

function SimilarGenres({
  item,
  title,
  limit,
}: {
  item: SimilarItem
  title: string
  limit?: number
}) {
  const names = similarGenres(item)
  if (names.length === 0) return null
  const genres = (
    <Pills
      wrap={limit === undefined}
      max={limit}
      moreTitle={names.slice(limit).join(', ')}
      label={`Genres for ${title}`}
    >
      {names.map((genre) => (
        <Pill key={genre}>{genre}</Pill>
      ))}
    </Pills>
  )
  const source = similarGenreLink(item)
  return source ? <DetailLink {...source}>{genres}</DetailLink> : genres
}

function SimilarAlbumSummary({
  view,
  title,
  detailId,
  artworkUrl,
  artists,
  year,
  status,
  genres,
  play,
  actions,
}: {
  view: 'grid' | 'table'
  title: string
  detailId?: string
  artworkUrl?: string | null
  artists: ReactNode
  year?: string
  status: ReactNode
  genres: ReactNode
  play: ReactNode
  actions: ReactNode
}) {
  const kind = 'album'
  const name = detailId ? (
    <DetailLink
      kind={kind}
      id={detailId}
      title={title}
      className={view === 'table' ? 'ds-cell-title' : undefined}
    >
      {title}
    </DetailLink>
  ) : (
    <span className={view === 'table' ? 'ds-cell-title' : undefined}>
      {title}
    </span>
  )
  if (view === 'table')
    return (
      <TableRow>
        <TableCell>
          <span className="ds-cell-id">
            <MediaThumb kind={kind} src={artworkUrl} />
            {name}
            {play}
          </span>
        </TableCell>
        <TableCell>{artists}</TableCell>
        <TableCell align="end">{year}</TableCell>
        <TableCell>{status}</TableCell>
        <TableCell>{genres}</TableCell>
        <TableCell>{actions}</TableCell>
      </TableRow>
    )
  return (
    <Card
      art={
        <MediaArt kind={kind} src={artworkUrl} overlay={play}>
          {detailId
            ? (image) => (
                <DetailLink
                  kind={kind}
                  id={detailId}
                  className="browse-art-link"
                  tabIndex={-1}
                  aria-hidden="true"
                >
                  {image}
                </DetailLink>
              )
            : undefined}
        </MediaArt>
      }
      title={<CardTitle>{name}</CardTitle>}
      by={artists}
      meta={<span>{year}</span>}
      tags={
        <>
          {status}
          {genres}
          {actions}
        </>
      }
    />
  )
}

function similarItemTitle(item: TidalSimilarItem) {
  return item.track?.title ?? item.library?.title ?? tidalSuggestionTitle(item)
}

function similarItemId(item: TidalSimilarItem) {
  return item.track?.id ?? item.library?.id ?? item.catalogMediaItemId
}

/** Use the originating recommendation's decision in its chosen track's Overview. */
export function useSimilarTrackOverviewMatch(trackId: string) {
  const { params } = useDetailView()
  const origin = readSimilarMatchOrigin(params)
  const view = params.toString()
  const router = useRouter()
  const inspector = useDetailInspector()
  const lastfm = origin?.similarMatchSource === 'lastfm'
  const seedId = origin?.similarMatchSeed ?? ''
  const tidalList = useTidalSimilar(
    'track',
    seedId,
    false,
    origin?.similarMatchSource === 'tidal',
  )
  const lastfmList = useLastfmSimilar(seedId, lastfm)
  const items = lastfm ? lastfmList.data?.items : tidalList.data?.items
  const item =
    origin &&
    items?.find((entry) => similarItemKey(entry) === origin.similarMatchKey)
  const targetId =
    item?.track?.id ?? item?.library?.id ?? item?.matchReview?.targetId

  // The selected track owns the overview, playback and listening facts. Replacing
  // this step in the detail trail keeps Back pointed at the recommendation list.
  useEffect(() => {
    if (!targetId || targetId === trackId) return
    if (inspector?.active) {
      const { active } = inspector
      if (active.kind === 'track' && active.id === trackId)
        inspector.replace({ ...active, id: targetId, view }, active)
      return
    }
    router.replace(
      detailPageHref(
        { kind: 'track', id: targetId },
        new URLSearchParams(view),
      ),
      { scroll: false },
    )
  }, [inspector, router, targetId, trackId, view])

  return item?.matchReview && targetId === trackId
    ? { seedId, item, scrobbles: item.matchReview.decision?.scrobbles }
    : null
}

export function SimilarTrack({
  seedId,
  row,
  view,
  compact,
  columns,
  select,
  rowProps,
  selected,
  index,
  sortedValue,
  onFilter,
  filterHref,
  createPlaybackSource,
  detailId,
  addition,
  libraryError,
  inLibrary,
  evidence = [],
  spotifySearch,
  showArtistWithTitle,
}: SimilarTrackRowOptions & {
  seedId: string
  detailId: string | undefined
  /** Add to Library while the suggestion is outside the library. */
  addition?: LibraryAddition
  /** Why the last Add to Library failed. */
  libraryError?: ReactNode
  inLibrary: boolean
  /** The stored provider response the list came from, and how it plays. */
  evidence?: readonly DetailMenuItem[]
  /** A Last.fm suggestion's manual Spotify search, offered while it cannot play. */
  spotifySearch?: SpotifySearchSuggestion
  showArtistWithTitle?: boolean
}) {
  const { item } = row
  const playlistEntry = 'playlistEntryKey' in item
  const [choosing, setChoosing] = useState(false)
  const report = useReportResult()
  const client = useQueryClient()
  const lastfm = isLastfmSimilarItem(item)
  const stored = item.track
  const nativeEntryKey =
    playlistEntry && occurrenceSpotifyId(item)
      ? item.playlistEntryKey
      : undefined
  const track = {
    ...row.track,
    id: detailId,
    detailView: similarMatchOriginView(seedId, item),
  }
  const { title } = track
  const reference =
    stored?.albumLinkStrategy !== undefined && stored.spotifyMatch !== undefined
      ? trackAlbumReference({
          ...stored,
          albumLinkStrategy: stored.albumLinkStrategy,
          spotifyMatch: stored.spotifyMatch,
        })
      : null
  const albumName =
    reference?.album?.title ??
    track.albumName ??
    track.album?.title ??
    (reference?.openBySpotify ? 'Album' : null)
  const playbackTrack = similarPlaybackTrack({ ...row, detailId })
  const playable = libraryTrackPlayable(playbackTrack)
  const unavailableReason = playlistEntry
    ? item.occurrence?.unavailableReason
    : undefined
  const unavailable = !playable && (
    <span
      className="ds-cell-note ds-truncate"
      title={unavailableReason ?? undefined}
    >
      {unavailableReason ?? 'Unavailable'}
    </span>
  )
  const useLibrarySpotifySearch = !lastfm || !hasUnresolvedSimilarMatches(item)
  const matchAction =
    (inLibrary || playlistEntry) &&
    detailId &&
    useLibrarySpotifySearch &&
    !(playlistEntry && playable) ? (
      <TrackSpotifyMatchAction
        allowShadow={playlistEntry}
        onMatched={
          playlistEntry
            ? () => void invalidatePublicPlaylistRows(client, seedId)
            : undefined
        }
        track={{
          ...track,
          id: detailId,
          inLibrary,
          spotifyMatch: stored?.spotifyMatch ?? 'unmatched',
        }}
      />
    ) : (
      !playable &&
      spotifySearch && <TrackSpotifyMatchAction suggestion={spotifySearch} />
    )
  const playbackSource = playable ? createPlaybackSource(playable) : undefined
  const album =
    albumName &&
    (reference?.openBySpotify && detailId ? (
      <SpotifyAlbumReferenceLink
        trackId={detailId}
        spotifyAlbumId={reference.exactId}
      >
        {albumName}
      </SpotifyAlbumReferenceLink>
    ) : (
      <TrackBrowseAlbum
        track={{ album: reference ? reference.album : track.album, albumName }}
        filterHref={filterHref}
      />
    ))
  const menuItems: DetailMenuItem[] = []
  // A playlist entry names its library track in `track`.
  const libraryMatchId =
    item.library?.id ?? (item.track?.inLibrary ? item.track.id : undefined)
  if (libraryMatchId && item.libraryMatch) {
    menuItems.push({
      label: 'Library match',
      detail: {
        kind: 'track',
        id: libraryMatchId,
        tab: 'sources',
        view: track.detailView,
      },
      title: `Matched by ${libraryMatchLabels[item.libraryMatch.basis]} ${item.libraryMatch.value}`,
    })
  }
  const genres = similarGenres(item)
  const genreSource = playlistEntry ? undefined : similarGenreLink(item)
  if (genres.length && genreSource)
    menuItems.push({ label: 'Genre source', detail: genreSource })
  menuItems.push(...evidence)
  const links = serviceLinks([
    ...trackServiceLinks(track, stored?.lastfmSource),
    ...(playlistEntry
      ? []
      : [
          lastfm
            ? { provider: 'lastfm', label: 'Last.fm', url: item.url }
            : { provider: 'tidal', label: 'TIDAL', url: item.url },
        ]),
  ])
  for (const link of links) {
    menuItems.push({
      label: `Open on ${link.label}`,
      href: link.url,
      external: true,
    })
  }
  const more =
    addition || ((inLibrary || playlistEntry) && detailId) || nativeEntryKey ? (
      <ItemMore
        library="tracks"
        chooseLibraryPlaylist={
          playlistEntry && detailId && !addition
            ? () => setChoosing(true)
            : undefined
        }
        item={{ id: detailId, title }}
        playlistEntryKey={nativeEntryKey}
        detailView={track.detailView}
        addition={addition}
        extraItems={menuItems}
      />
    ) : (
      <RowMoreMenu title={title} items={menuItems} />
    )
  const titleActions = (
    <>
      {item.matchReview && (
        <SimilarTrackMatchReviewAction
          seedId={seedId}
          item={item}
          playbackSource={createPlaybackSource}
        />
      )}
      {matchAction}
      {libraryError}
      {choosing && detailId && (
        <DestinationDialog
          selection={{
            identity: detailId,
            count: 1,
            resolve: async () => [detailId],
            complete: (receipt) => report({ text: receipt.message }),
          }}
          library="tracks"
          onClose={() => setChoosing(false)}
        />
      )}
      {(view === 'list' ||
        (view === 'table' &&
          !columns.some((field) => field.key === 'artist'))) &&
        unavailable}
    </>
  )
  const play = (
    <LibraryTrackPlayButton
      track={playbackTrack}
      place={view === 'grid' ? 'tile' : 'row'}
      source={playbackSource}
      more={more}
    />
  )
  const artists = (
    <TrackArtistLinks
      track={track}
      fallbackHref={(value) => filterHref({ field: 'artist', value })}
    />
  )
  const genreTags =
    !playlistEntry && genres.length ? (
      <SimilarGenres item={item} title={title} limit={2} />
    ) : (
      <TrackBrowseTags
        track={row.track}
        onFilter={onFilter}
        filterHref={filterHref}
      />
    )
  // Explore's rows show where each list placed the track (SIMILAR-21).
  const tags = row.explore ? (
    <ExploreEvidencePills evidence={row.explore} title={title} />
  ) : (
    genreTags
  )
  if (view === 'grid')
    return (
      <TrackCard
        track={track}
        artists={artists}
        compact={compact}
        play={play}
        tags={tags}
        titleActions={titleActions}
        status={unavailable}
        sortedValue={sortedValue}
        selected={selected}
        index={index}
      />
    )
  if (view === 'list')
    return (
      <TrackListRow
        track={track}
        selected={selected}
        index={index}
        by={
          <>
            {artists}
            {album && <> · {album}</>}
          </>
        }
        play={play}
        tags={tags}
        titleActions={titleActions}
      />
    )
  const values: Record<string, ReactNode> = {
    title: (
      <TrackTableTitle
        track={track}
        titleActions={titleActions}
        play={play}
        subtitle={
          showArtistWithTitle && track.artists.length > 0
            ? track.artists.join(', ')
            : undefined
        }
      />
    ),
    artist: unavailable ? (
      <span className="ds-cell-lines">
        <span className="ds-truncate">{artists}</span>
        {unavailable}
      </span>
    ) : (
      artists
    ),
    album: album ?? <EmptyValue />,
    genre: genres.length ? genreTags : undefined,
    ...(lastfm
      ? {
          [similarMatchField.key]: formatBrowseValue(
            similarMatchField,
            item.match,
          ),
        }
      : {}),
    ...(row.explore
      ? {
          [similarEvidenceField.key]: tags,
          [similarLinksField.key]: formatCount(row.explore.links),
        }
      : {}),
  }
  return (
    <TableRow data-item-index={index} selected={selected} {...rowProps}>
      {select}
      {columns.map((field) => (
        <TableCell
          key={field.key}
          align={field.type === 'number' ? 'end' : undefined}
          sticky={field.key === 'title' ? rowSelectionWidth : undefined}
          stickyEdge={field.key === 'title'}
        >
          {values[field.key] ?? (
            <TrackBrowseValue
              track={row.track}
              field={field}
              onFilter={onFilter}
              filterHref={filterHref}
            />
          )}
        </TableCell>
      ))}
    </TableRow>
  )
}

export function SimilarRow(
  props: {
    itemId: string
    item: TidalSimilarItem
    awaitingSave?: boolean
  } & (
    | { kind: 'album'; view?: BrowseView }
    | { kind: 'track'; options: SimilarTrackRowOptions }
  ),
) {
  const { kind, itemId, item, awaitingSave = false } = props
  const catalogId =
    props.kind === 'track' ? props.options.row.detailId : similarItemId(item)
  const client = useQueryClient()
  const { apiBaseUrl } = useConfig()
  const announceAddition = useAnnounceLibraryAddition()
  const title = similarItemTitle(item)
  const target = {
    kind,
    catalogId,
    externalId: item.spotify?.spotifyId ?? `tidal:${item.tidalId}`,
  }
  const receipt = useLibraryAddition(
    target,
    awaitingSave ? undefined : Boolean(item.track?.inLibrary || item.library),
  )
  const mutationKey = ['add-similar', kind, itemId, item.tidalId]
  // Switching layouts remounts the row while an addition can still be running.
  const latestAdd = useMutationState({
    filters: { mutationKey, exact: true },
    select: ({ state }) => ({ status: state.status, error: state.error }),
  }).at(-1)
  const add = useMutation({
    mutationKey,
    retry: false,
    mutationFn: () =>
      saveLibraryAddition(
        client,
        target,
        async () =>
          (
            await fetchApiData(
              apiBaseUrl,
              `${similarPath(kind, itemId)}/${encodeURIComponent(item.tidalId)}/library`,
              TidalSimilarAddResultSchema,
              { method: 'POST' },
            )
          ).id,
      ),
    onSuccess: () => {
      announceAddition(kind, title)
      return invalidateManualMediaAddition(client, kind)
    },
  })
  const detailId = receipt?.committedId ?? catalogId
  const inLibrary = Boolean(
    receipt?.committedId || item.track?.inLibrary || item.library,
  )
  const addition: LibraryAddition | undefined =
    inLibrary || item.hiddenLibraryMatch
      ? undefined
      : {
          add: () =>
            existingLibraryAddition(client, target) ?? add.mutateAsync(),
          feedback: receipt?.feedback,
          disabled: awaitingSave,
        }
  const libraryError = latestAdd?.status === 'error' && (
    <Notice tone="danger">
      {errorMessage(latestAdd.error, `Could not add ${title} to the library.`)}
    </Notice>
  )
  if (props.kind === 'track')
    return (
      <SimilarTrack
        {...props.options}
        seedId={itemId}
        detailId={detailId}
        addition={addition}
        libraryError={libraryError}
        inLibrary={inLibrary}
      />
    )
  const view = props.view ?? 'list'
  const place = inLibrary
    ? 'library'
    : item.state === 'library'
      ? item.spotify
        ? 'spotify'
        : 'unsearched'
      : item.state
  const match = item.libraryMatch
  const matchEvidence =
    item.library && match ? (
      <DetailLink
        kind="album"
        id={item.library.id}
        tab="sources"
        title={`Matched by ${libraryMatchLabels[match.basis]} ${match.value}`}
      >
        In library
      </DetailLink>
    ) : null
  const more =
    addition || (inLibrary && detailId) ? (
      <ItemMore
        library="albums"
        item={{ id: detailId, title }}
        addition={addition}
      />
    ) : undefined
  const artworkUrl =
    item.library?.artworkUrl ?? item.spotify?.artworkUrl ?? null
  const genres = <SimilarGenres item={item} title={title} />
  const play = suggestedAlbumPlay(
    item,
    title,
    view === 'grid' ? 'tile' : 'row',
    more,
  )
  const actions = (
    <span className="ds-actions">
      {!inLibrary &&
        (place === 'spotify' && item.spotify ? (
          <SuggestionLink
            href={item.spotify.url}
            service="Spotify"
            itemTitle={title}
          />
        ) : (
          <SuggestionLink href={item.url} service="TIDAL" itemTitle={title} />
        ))}
      {libraryError}
    </span>
  )
  if (view === 'table' || view === 'grid')
    return (
      <SimilarAlbumSummary
        view={view}
        title={title}
        detailId={detailId}
        artworkUrl={artworkUrl}
        artists={item.artists.join(', ')}
        year={item.releaseDate?.slice(0, 4)}
        status={matchEvidence ?? suggestionPlaceLabels[place]}
        genres={genres}
        play={play}
        actions={actions}
      />
    )
  return (
    <SuggestionRow
      place={place}
      thumb={<MediaThumb kind={kind} src={artworkUrl} size={40} />}
      title={
        detailId ? (
          <RowTitle>
            <DetailLink kind={kind} id={detailId} title={title}>
              {title}
            </DetailLink>
          </RowTitle>
        ) : (
          <span className="ds-row-title" title={title}>
            {title}
          </span>
        )
      }
      details={[
        item.artists.join(', '),
        item.releaseDate?.slice(0, 4),
        detailId && !inLibrary ? 'Outside library' : null,
      ]}
      placeEvidence={matchEvidence}
      badges={genres}
      play={play}
      actions={actions}
    />
  )
}

/** A state of the Similar tab, under the track's choice of source. */
function SourceLine({
  choice,
  children,
}: {
  choice: ReactNode
  children: ReactNode
}) {
  if (!choice) return children
  return (
    <>
      <FilterLine>{choice}</FilterLine>
      {children}
    </>
  )
}

function SimilarLoading() {
  return (
    <List compact>
      <SuggestionRowSkeleton />
      <SuggestionRowSkeleton />
      <SuggestionRowSkeleton />
    </List>
  )
}

export function similarCounts(items: readonly TidalSimilarItem[]) {
  const count = (state: TidalSimilarItem['state']) =>
    items.filter((item) => item.state === state).length
  return `${formatCount(items.length)} from TIDAL · ${formatCount(count('library'))} in library · ${formatCount(count('spotify'))} on Spotify`
}

/**
 * Which TIDAL ID the list was read with (SONO-27), opening the job that
 * recorded it.
 */
function SimilarSource({ source }: { source: TidalSimilarSource }) {
  const label =
    source.kind === 'sonovault' ? 'TIDAL ID from Sonovault' : 'TIDAL match'
  return (
    <>
      {' · '}
      {source.jobId ? (
        <DetailLink kind="job" id={source.jobId} title="Open job">
          {label}
        </DetailLink>
      ) : (
        label
      )}
    </>
  )
}

/** Why the item is not matched on TIDAL, with what can be done about it. */
function UnmatchedState({
  similar,
  requesting,
  feedback,
  onRequest,
  onReview,
}: {
  similar: TidalSimilar
  requesting: boolean
  feedback?: ButtonFeedback
  onRequest: () => void
  onReview?: () => void
}) {
  const { kind, matchJob, unmatched } = similar
  const match = (
    <Button
      size="xs"
      disabled={requesting}
      feedback={feedback}
      onClick={onRequest}
    >
      Match on TIDAL
    </Button>
  )
  if (!requesting && unmatched?.reason === 'review')
    return (
      <State
        size="sm"
        title={`${formatItemCount(unmatched.candidateCount, TIDAL_TRACKS)} to review`}
        action={
          <Button
            size="xs"
            aria-haspopup="dialog"
            disabled={!onReview}
            onClick={onReview}
          >
            Review
          </Button>
        }
      >
        Choose one to read similar tracks.
      </State>
    )
  if (!requesting && unmatched?.reason === 'no-isrc')
    return (
      <State size="sm" title="No ISRC">
        TIDAL matches tracks by ISRC.
      </State>
    )
  if (unmatched?.reason === 'not-found')
    return (
      <State
        size="sm"
        title={feedback ? `Similar ${plural[kind]}` : 'Not on TIDAL'}
        action={match}
      >
        TIDAL has no track with ISRC {unmatched.isrc}
        {matchJob && (
          <>
            {' · '}
            <DetailLink kind="job" id={matchJob.jobId} title="Open job">
              Match job
            </DetailLink>
          </>
        )}
      </State>
    )
  return (
    <State
      size="sm"
      title={feedback ? `Similar ${plural[kind]}` : 'Not matched on TIDAL'}
      action={match}
    >
      {matchJob?.status === 'failed' && matchJob.errorMessage
        ? matchJob.errorMessage
        : `Similar ${plural[kind]} come from TIDAL.`}
    </State>
  )
}

/** The tab's content for one loaded `TidalSimilar`. */
export function SimilarBody({
  similar,
  requesting,
  requestFailed = false,
  requestCompleted = false,
  onRequest,
  onReview,
  choice,
}: {
  similar: TidalSimilar
  /** The match or read is running in a request. */
  requesting: boolean
  /** The request failed: an unread item stops showing Loading. */
  requestFailed?: boolean
  requestCompleted?: boolean
  onRequest: () => void
  /** Opens the review of the TIDAL tracks a match left; none until it can. */
  onReview?: () => void
  /** A track's choice of source, in the line above the list. */
  choice?: ReactNode
}) {
  const { kind, matched, matchJob, job, lookupJob, readAt, source, items } =
    similar
  const noun = plural[kind]
  const [density] = useNestedGridDensity('album')
  const [view, changeView] = useNestedMediaView('similar-album', 'list')
  // A track's read also maps its similar tracks through Sonovault.
  const reading =
    kind === 'track' ? 'Reading from TIDAL and Sonovault' : 'Reading from TIDAL'
  const readingList = requesting || isActiveSimilarJob(job)
  const matching = isActiveSimilarJob(matchJob) || (requesting && !matched)
  function currentFeedback(): ButtonFeedback | undefined {
    if (matching)
      return matchJob?.status === 'queued'
        ? { phase: 'queued', label: 'TIDAL match queued' }
        : { phase: 'running', label: 'Matching on TIDAL…' }
    if (!matched) {
      if (
        requestFailed ||
        (matchJob?.status === 'failed' &&
          similar.unmatched?.reason !== 'not-found')
      )
        return { phase: 'failed', label: 'Match failed · retry' }
      if (matchJob?.status === 'cancelled')
        return { phase: 'cancelled', label: 'Match cancelled' }
      return requestCompleted ? { phase: 'done', label: 'No match' } : undefined
    }
    if (readingList) {
      if (job?.status === 'queued')
        return { phase: 'queued', label: 'TIDAL read queued' }
      return {
        phase: 'running',
        label:
          items.length && !readAt
            ? 'Received from TIDAL · updating library matches'
            : reading + '…',
      }
    }
    if (isActiveSimilarJob(lookupJob))
      return lookupJob?.status === 'queued'
        ? { phase: 'queued', label: 'Spotify lookup queued' }
        : { phase: 'running', label: 'Finding on Spotify…' }
    if (requestFailed || job?.status === 'failed')
      return { phase: 'failed', label: 'Read failed · retry' }
    if (job?.status === 'cancelled')
      return { phase: 'cancelled', label: 'Read cancelled' }
    if (lookupJob?.status === 'failed')
      return { phase: 'partial', label: 'Read · Spotify lookup failed' }
    if (lookupJob?.status === 'cancelled')
      return { phase: 'partial', label: 'Read · Spotify lookup cancelled' }
    if (requestCompleted && readAt)
      return {
        phase: 'done',
        label: items.length ? `${items.length} loaded` : 'None found',
      }
  }
  const feedback = currentFeedback()
  if (!matched || matching)
    return (
      <SourceLine choice={choice}>
        <UnmatchedState
          similar={similar}
          requesting={requesting || matching}
          feedback={feedback}
          onRequest={onRequest}
          {...(onReview ? { onReview } : {})}
        />
      </SourceLine>
    )
  // An album never read is read when its list opens; a track waits for the
  // owner to ask.
  const neverRead = !items.length && !readAt && !job && !requestFailed
  if (
    !items.length &&
    !readAt &&
    (readingList || (neverRead && kind === 'album'))
  )
    return (
      <SourceLine choice={choice}>
        <Button
          size="xs"
          disabled
          feedback={feedback ?? { phase: 'pending', label: reading + '…' }}
        >
          Read again
        </Button>
        <SimilarLoading />
      </SourceLine>
    )
  if (neverRead)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title="Not read from TIDAL"
          action={
            <Button size="xs" feedback={feedback} onClick={onRequest}>
              Read from TIDAL
            </Button>
          }
        />
      </SourceLine>
    )
  const readAgain = (
    <Button
      size="xs"
      disabled={requesting}
      feedback={feedback}
      onClick={onRequest}
    >
      <RefreshCw className="ds-i" data-size="sm" aria-hidden />
      Read again
    </Button>
  )
  if (!readAt && !items.length)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title={feedback ? `Similar ${noun}` : 'Could not read from TIDAL'}
          action={readAgain}
          error
        >
          {job?.errorMessage}
        </State>
      </SourceLine>
    )
  if (!items.length)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title={feedback ? `Similar ${noun}` : `TIDAL has no similar ${noun}`}
          action={readAgain}
        >
          Read {formatDate(readAt)}
          {source && <SimilarSource source={source} />}
        </State>
      </SourceLine>
    )
  const label = `Similar ${noun}`
  const rows =
    kind === 'album' &&
    items.map((item) => (
      <SimilarRow
        key={item.tidalId}
        kind="album"
        itemId={similar.itemId}
        item={item}
        view={view}
        awaitingSave={!readAt}
      />
    ))
  const sourceLink = source && <SimilarSource source={source} />
  const refresh = (
    <Button
      size="xs"
      variant="ghost"
      icon
      aria-label="Read again from TIDAL"
      title={
        readAt
          ? `Read again from TIDAL · updated ${formatDate(readAt)}`
          : 'Read again from TIDAL'
      }
      disabled={readingList}
      feedback={feedback}
      onClick={onRequest}
    >
      <RefreshCw className="ds-i" data-size="sm" aria-hidden />
    </Button>
  )
  return (
    <div>
      {job?.status === 'failed' && (!readAt || job.errorMessage) && (
        <Notice tone="danger">
          {readAt
            ? job.errorMessage
            : 'TIDAL returned these tracks, but the library update failed. Read again to retry.'}
        </Notice>
      )}
      {kind === 'album' && (
        <FilterLine>
          <BrowseViewSwitch detail view={view} onChange={changeView} />
          <ToolbarCount>
            {similarCounts(items)}
            {sourceLink}
          </ToolbarCount>
          {choice}
          {refresh}
        </FilterLine>
      )}
      {kind === 'track' ? (
        <SimilarTrackBrowser
          items={items}
          readAt={readAt}
          seedId={similar.itemId}
          count={(visible) => (
            <>
              {visible < items.length && `${formatCount(visible)} of `}
              {`${formatCount(items.length)} from TIDAL`}
              {sourceLink}
            </>
          )}
          end={
            <>
              {choice}
              {refresh}
            </>
          }
        >
          {(options) =>
            isLastfmSimilarItem(options.row.item) ||
            'playlistEntryKey' in options.row.item ? null : (
              <SimilarRow
                key={options.row.item.tidalId}
                kind="track"
                itemId={similar.itemId}
                item={options.row.item}
                options={options}
                awaitingSave={!readAt}
              />
            )
          }
        </SimilarTrackBrowser>
      ) : view === 'grid' ? (
        <CardGrid aria-label={label} min={gridCardMin(kind, density)}>
          {rows}
        </CardGrid>
      ) : view === 'table' ? (
        <Table aria-label={label}>
          <TableHeader>
            <TableRow>
              <TableHead>Title</TableHead>
              <TableHead>Artists</TableHead>
              <TableHead align="end">Year</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Genres</TableHead>
              <TableHead>Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>{rows}</TableBody>
        </Table>
      ) : (
        <List compact aria-label={label}>
          {rows}
        </List>
      )}
    </div>
  )
}

/** The stored Last.fm response a list was read from (SIMILAR-09). */
function lastfmResponse(
  response: NonNullable<LastfmSimilar['response']>,
): Pick<ComponentProps<typeof DetailLink>, 'kind' | 'id' | 'tab' | 'view'> {
  return {
    kind: 'job',
    id: response.jobId,
    tab: 'data',
    view: { jobResponse: response.responseId },
  }
}

/** How a Last.fm suggestion's Spotify track was found (SIMILAR-17). */
const lastfmSpotifySources: Record<
  Exclude<LastfmSpotifySource, 'spotify'>,
  string
> = {
  manual: 'chosen by hand',
  sonovault: 'Sonovault by ISRC',
  musicbrainz: 'MusicBrainz link',
}

/** What the local MusicBrainz lookup said of a suggestion it did not match. */
const musicbrainzMisses = {
  unmatched: 'No MusicBrainz recording',
  ambiguous: 'Several MusicBrainz recordings',
  skipped: 'MusicBrainz lookup ran out of time',
  unavailable: 'MusicBrainz unavailable',
}

/**
 * A Last.fm suggestion's playback evidence for its More menu: its
 * MusicBrainz recording and ISRC, then how its Spotify track was found, or,
 * when it has none, what was tried, opening the lookup job or the read.
 */
export function lastfmSpotifyEvidence(
  item: LastfmSimilarItem,
  { job, lookupJob }: Pick<LastfmSimilar, 'job' | 'lookupJob'>,
): DetailMenuItem[] {
  const items: DetailMenuItem[] = []
  const outcome = item.musicbrainz
  if (outcome?.status === 'matched')
    items.push({
      label: outcome.isrc
        ? `MusicBrainz recording · ISRC ${outcome.isrc}`
        : 'MusicBrainz recording',
      href: `https://musicbrainz.org/recording/${outcome.recordingMbid}`,
      external: true,
    })
  if (item.spotify && item.spotifySource) {
    const how =
      item.spotifySource === 'spotify'
        ? outcome?.status === 'matched' && outcome.isrc
          ? 'Spotify search by ISRC'
          : 'Spotify search by name'
        : lastfmSpotifySources[item.spotifySource]
    items.push({
      label: `Spotify match: ${how}`,
      href: spotifyTrackSearchUrl(item.spotify),
      external: true,
    })
    return items
  }
  if (item.state !== 'none' && item.state !== 'unsearched') return items
  const tried = lookupJob ?? job
  if (!tried) return items
  items.push({
    label: [
      suggestionPlaceLabels[item.state],
      outcome
        ? outcome.status === 'matched'
          ? null
          : musicbrainzMisses[outcome.status]
        : 'Not looked up in MusicBrainz',
    ]
      .filter(Boolean)
      .join(' · '),
    detail: { kind: 'job', id: tried.jobId },
  })
  return items
}

function LastfmResponseLink({
  response,
}: {
  response: LastfmSimilar['response']
}) {
  if (!response) return null
  return (
    <>
      {' · '}
      <DetailLink
        {...lastfmResponse(response)}
        title="Open the Last.fm response"
      >
        Last.fm response
      </DetailLink>
    </>
  )
}

/** The Last.fm source of a track's Similar tab (SIMILAR-07 to 09). */
export function LastfmSimilarBody({
  similar,
  requesting,
  requestFailed = false,
  requestCompleted = false,
  onRequest,
  choice,
}: {
  similar: LastfmSimilar
  /** The read is running in a request. */
  requesting: boolean
  /** The request failed: the track shows the failure, not the first read. */
  requestFailed?: boolean
  requestCompleted?: boolean
  onRequest: () => void
  choice: ReactNode
}) {
  const { job, lookupJob, readAt, items, response } = similar
  function currentFeedback(): ButtonFeedback | undefined {
    if (requesting) return { phase: 'running', label: 'Reading from Last.fm…' }
    if (isActiveSimilarJob(lookupJob))
      return lookupJob?.status === 'queued'
        ? { phase: 'queued', label: 'Spotify lookup queued' }
        : { phase: 'running', label: 'Finding on Spotify…' }
    if (requestFailed || job?.status === 'failed')
      return { phase: 'failed', label: 'Read failed · retry' }
    if (job?.status === 'cancelled')
      return { phase: 'cancelled', label: 'Read cancelled' }
    if (lookupJob?.status === 'failed')
      return { phase: 'partial', label: 'Read · Spotify lookup failed' }
    if (lookupJob?.status === 'cancelled')
      return { phase: 'partial', label: 'Read · Spotify lookup cancelled' }
    if (requestCompleted && readAt)
      return {
        phase: 'done',
        label: items.length ? `${items.length} loaded` : 'None found',
      }
  }
  const feedback = currentFeedback()
  if (!readAt && requesting)
    return (
      <SourceLine choice={choice}>
        <Button size="xs" disabled feedback={feedback}>
          Read again
        </Button>
        <SimilarLoading />
      </SourceLine>
    )
  // A track never read from Last.fm waits for the owner to ask.
  if (!readAt && !job && !requestFailed)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title="Not read from Last.fm"
          action={
            <Button size="xs" onClick={onRequest}>
              Read from Last.fm
            </Button>
          }
        />
      </SourceLine>
    )
  const readAgain = (
    <Button
      size="xs"
      disabled={requesting}
      feedback={feedback}
      onClick={onRequest}
    >
      <RefreshCw className="ds-i" data-size="sm" aria-hidden />
      Read again
    </Button>
  )
  if (!readAt)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title={feedback ? 'Similar tracks' : 'Could not read from Last.fm'}
          action={readAgain}
          error
        >
          {job?.errorMessage}
        </State>
      </SourceLine>
    )
  if (!items.length)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title={feedback ? 'Similar tracks' : 'Last.fm has no similar tracks'}
          action={readAgain}
        >
          Read {formatDate(readAt)}
          <LastfmResponseLink response={response} />
        </State>
      </SourceLine>
    )
  const refresh = (
    <Button
      size="xs"
      variant="ghost"
      icon
      aria-label="Read again from Last.fm"
      title={`Read again from Last.fm · updated ${formatDate(readAt)}`}
      disabled={requesting}
      feedback={feedback}
      onClick={onRequest}
    >
      <RefreshCw className="ds-i" data-size="sm" aria-hidden />
    </Button>
  )
  return (
    <div>
      {job?.status === 'failed' && job.errorMessage && (
        <Notice tone="danger">{job.errorMessage}</Notice>
      )}
      <SimilarTrackBrowser
        source="lastfm"
        items={items}
        readAt={readAt}
        seedId={similar.itemId}
        count={(visible) => (
          <>
            {visible < items.length && `${formatCount(visible)} of `}
            {`${formatCount(items.length)} from Last.fm`}
            <LastfmResponseLink response={response} />
          </>
        )}
        end={
          <>
            {choice}
            {refresh}
          </>
        }
      >
        {(options) => (
          <LastfmSimilarTrack
            key={similarItemKey(options.row.item)}
            options={options}
            similar={similar}
          />
        )}
      </SimilarTrackBrowser>
    </div>
  )
}

/**
 * One Last.fm suggestion, as the Last.fm source and Explore show it: its
 * stored response and playback evidence in More, and a manual Spotify search
 * while it cannot play.
 */
function LastfmSimilarTrack({
  options,
  similar,
}: {
  options: SimilarTrackRowOptions
  similar: LastfmSimilar
}) {
  const { item } = options.row
  const lastfm = isLastfmSimilarItem(item) ? item : null
  const evidence: DetailMenuItem[] = similar.response
    ? [{ label: 'Last.fm response', detail: lastfmResponse(similar.response) }]
    : []
  return (
    <SimilarTrack
      {...options}
      seedId={similar.itemId}
      detailId={options.row.detailId}
      // Last.fm suggestions offer no Add to Library (SIMILAR-08).
      inLibrary={Boolean(options.row.track.inLibrary)}
      evidence={
        lastfm
          ? [...evidence, ...lastfmSpotifyEvidence(lastfm, similar)]
          : evidence
      }
      {...(lastfm
        ? {
            spotifySearch: {
              seedId: similar.itemId,
              lastfmPath: lastfm.lastfmPath,
              title: lastfm.title,
              artists: lastfm.artists,
              durationSec: lastfm.durationSec,
            },
          }
        : {})}
    />
  )
}

/** Where the stored TIDAL and Last.fm lists placed an Explore track. */
export function ExploreEvidenceDetails({
  evidence,
}: {
  evidence: ExploreEvidence
}) {
  const { tidal, lastfm } = evidence
  return (
    <KeyValues
      items={[
        ...(tidal
          ? [
              {
                label: 'TIDAL list',
                value: `Position ${formatCount(tidal.position)} of ${formatCount(tidal.of)}`,
              },
            ]
          : []),
        ...(lastfm
          ? [
              {
                label: 'Last.fm list',
                value: `Match ${formatBrowseValue(similarMatchField, lastfm.match)}, position ${formatCount(lastfm.position)} of ${formatCount(lastfm.of)}`,
              },
            ]
          : []),
        { label: 'Sources', value: formatCount(evidence.sources) },
        { label: 'Links', value: formatCount(evidence.links) },
      ]}
    />
  )
}

/**
 * An Explore track's evidence (SIMILAR-21): TIDAL's position and Last.fm's
 * match, opening where each list placed it.
 */
export function ExploreEvidencePills({
  evidence,
  title,
}: {
  evidence: ExploreEvidence
  title: string
}) {
  const { tidal, lastfm } = evidence
  return (
    <span className="dtl-similar-evidence">
      <Pills max={2} label={`Evidence for ${title}`}>
        {tidal && <Pill>{`TIDAL ${formatCount(tidal.position)}`}</Pill>}
        {lastfm && (
          <Pill>
            {`Last.fm ${formatBrowseValue(similarMatchField, lastfm.match)}`}
          </Pill>
        )}
      </Pills>
      <SourcePopover name={title}>
        <ExploreEvidenceDetails evidence={evidence} />
      </SourcePopover>
    </span>
  )
}

/** A read Explore can ask for, with its request's state. */
export type ExploreRead = {
  /** The read is running in a request. */
  requesting: boolean
  /** The request failed. */
  requestFailed?: boolean
  onRequest: () => void
}

/** Why a source adds nothing to Explore yet, with what can be done. */
type ExploreGap = {
  kind: 'unmatched' | 'unread' | 'reading' | 'failed'
  text: string
  action: ReactNode
}

/** A list Explore can use only once it has been read (SIMILAR-10). */
function exploreGap(
  name: string,
  list: Pick<TidalSimilar | LastfmSimilar, 'job' | 'readAt'>,
  read: ExploreRead,
  running: ButtonFeedback,
): ExploreGap | null {
  if (list.readAt) return null
  if (read.requesting || isActiveSimilarJob(list.job))
    return {
      kind: 'reading',
      text: `Not read from ${name}`,
      action: (
        <Button size="xs" disabled feedback={running}>
          {`Read from ${name}`}
        </Button>
      ),
    }
  if (list.job || read.requestFailed)
    return {
      kind: 'failed',
      text: `Could not read from ${name}`,
      action: (
        <Button size="xs" onClick={read.onRequest}>
          <RefreshCw className="ds-i" data-size="sm" aria-hidden />
          Read again
        </Button>
      ),
    }
  return {
    kind: 'unread',
    text: `Not read from ${name}`,
    action: (
      <Button size="xs" onClick={read.onRequest}>
        {`Read from ${name}`}
      </Button>
    ),
  }
}

/**
 * The Explore source of a track's Similar tab (SIMILAR-21): the stored TIDAL
 * and Last.fm lists as one list, a track both name as one row. Opening it
 * reads nothing; a list not read offers its own read.
 */
export function ExploreSimilarBody({
  tidal,
  lastfm,
  artists = [],
  readTidal,
  readLastfm,
  onShowTidal,
  choice,
}: {
  tidal: TidalSimilar
  lastfm: LastfmSimilar
  /** The seed's credited artists, which the Filters drawer can hide. */
  artists?: readonly string[]
  readTidal: ExploreRead
  readLastfm: ExploreRead
  /** Switches to the TIDAL source, where the track is matched on TIDAL. */
  onShowTidal: () => void
  choice: ReactNode
}) {
  const tidalItems = tidal.readAt ? tidal.items : null
  const lastfmItems = lastfm.readAt ? lastfm.items : null
  const entries = useMemo(
    () => exploreSimilarEntries(tidalItems ?? [], lastfmItems ?? []),
    [tidalItems, lastfmItems],
  )
  const evidence = useMemo(() => exploreEvidenceByKey(entries), [entries])
  const tidalGap: ExploreGap | null = tidal.matched
    ? exploreGap(
        'TIDAL',
        tidal,
        readTidal,
        tidal.job?.status === 'queued'
          ? { phase: 'queued', label: 'TIDAL read queued' }
          : { phase: 'running', label: 'Reading from TIDAL and Sonovault…' },
      )
    : {
        kind: 'unmatched',
        text: 'Not matched on TIDAL',
        action: (
          <Button size="xs" onClick={onShowTidal}>
            Show TIDAL
          </Button>
        ),
      }
  const lastfmGap = exploreGap('Last.fm', lastfm, readLastfm, {
    phase: 'running',
    label: 'Reading from Last.fm…',
  })
  const gaps = [tidalGap, lastfmGap].filter((gap) => gap !== null)
  const notices = gaps.map((gap) => (
    <Notice key={gap.text} action={gap.action}>
      {gap.text}
    </Notice>
  ))
  if (!entries.length) {
    // Neither list read, and nothing failed or needs a match first.
    if (
      tidalGap &&
      lastfmGap &&
      gaps.every((gap) => gap.kind === 'unread' || gap.kind === 'reading')
    )
      return (
        <SourceLine choice={choice}>
          <State
            size="sm"
            title="Not read from TIDAL or Last.fm"
            action={
              <span className="ds-actions">
                {tidalGap.action}
                {lastfmGap.action}
              </span>
            }
          />
        </SourceLine>
      )
    return (
      <SourceLine choice={choice}>
        {notices}
        {gaps.length < 2 && (
          <State
            size="sm"
            title={`No similar tracks from ${
              tidalGap ? 'Last.fm' : lastfmGap ? 'TIDAL' : 'TIDAL or Last.fm'
            }`}
          />
        )}
      </SourceLine>
    )
  }
  const count = entries.length
  return (
    <div>
      {notices}
      <SimilarTrackBrowser
        source="explore"
        items={entries.map((entry) => entry.item)}
        explore={{ evidence, artists }}
        readAt={exploreReadAt(
          tidalItems ? tidal.readAt : null,
          lastfmItems ? lastfm.readAt : null,
        )}
        seedId={tidal.itemId}
        count={(visible) => (
          <>
            {visible < count && `${formatCount(visible)} of `}
            {`${formatCount(count)} from Explore`}
          </>
        )}
        end={choice}
      >
        {(options) => {
          const { item } = options.row
          if (isLastfmSimilarItem(item))
            return (
              <LastfmSimilarTrack
                key={similarItemKey(item)}
                options={options}
                similar={lastfm}
              />
            )
          if ('playlistEntryKey' in item) return null
          return (
            <SimilarRow
              key={item.tidalId}
              kind="track"
              itemId={tidal.itemId}
              item={item}
              options={options}
            />
          )
        }}
      </SimilarTrackBrowser>
    </div>
  )
}

const ALBUMS = { one: 'album', other: 'albums' }
const SHARED_LISTS = { one: 'shared list', other: 'shared lists' }

/** A list weight or score, to two decimals. */
function formatWeight(value: number) {
  return value.toFixed(2)
}

/**
 * Why an album is on the Lists source (SIMILAR-12): the score's calculation,
 * then the shared lists, heaviest first, each opening its collection, and
 * how many more the album shares than are kept.
 */
export function SharedListsEvidence({ item }: { item: CollectionSimilarItem }) {
  const shared = formatWeight(item.shared)
  const own = formatWeight(item.norm)
  const hidden = item.listCount - item.lists.length
  return (
    <>
      <KeyValues
        items={[
          { label: 'Shared weight', value: shared },
          { label: 'Own weight', value: own },
          {
            label: 'Score',
            value: `${shared} ÷ √${own} = ${formatWeight(item.score)}`,
          },
        ]}
      />
      <ul className="data-picker" aria-label="Shared lists">
        {item.lists.map((list) => (
          <li key={list.collectionId}>
            <span className="ds-cell-lines">
              <DetailLink
                kind="collection"
                mediaType="album"
                id={list.collectionId}
                title={`Open ${list.name}`}
                className="ds-truncate"
              >
                {list.name}
              </DetailLink>
              <span className="ds-help">
                {[
                  list.provider && providerLabel(list.provider),
                  formatItemCount(list.memberCount, ALBUMS),
                  `weight ${formatWeight(list.weight)}`,
                  list.counted ? null : 'counted once with its near-duplicate',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
          </li>
        ))}
        {hidden > 0 && (
          <li>
            <span className="ds-help">{`${formatCount(hidden)} more not shown`}</span>
          </li>
        )}
      </ul>
    </>
  )
}

/** How many lists the album shares, opening their evidence. */
function SharedLists({
  item,
  title,
}: {
  item: CollectionSimilarItem
  title: string
}) {
  return (
    <Pills>
      <Pill asChild>
        <span className="browse-filter-pill">
          <PillLabel>{formatItemCount(item.listCount, SHARED_LISTS)}</PillLabel>
          <SourcePopover name={title} inPill>
            <SharedListsEvidence item={item} />
          </SourcePopover>
        </span>
      </Pill>
    </Pills>
  )
}

/** A suggestion outside the library with a known Spotify album. */
function collectionAlbumPlayable(
  item: CollectionSimilarItem,
  spotifyId: string,
): PlayableItem {
  return {
    kind: 'album',
    uri: `spotify:album:${spotifyId}`,
    title: item.title,
    artist: item.artists.join(', '),
    albumId: null,
    albumTitle: item.title,
    artworkUrl: item.artworkUrl,
    trackCount: null,
    credits: item.artists.map((name) => ({ id: null, name })),
  }
}

/** One album of the Lists source, in or outside the library. */
export function ListSimilarRow({
  item,
  view = 'list',
}: {
  item: CollectionSimilarItem
  view?: BrowseView
}) {
  const { id, title, inLibrary, spotifyId } = item
  const place = inLibrary ? 'library' : spotifyId ? 'spotify' : 'none'
  const playPlace = view === 'grid' ? 'tile' : 'row'
  const more = (
    <CatalogItemMore
      library="albums"
      kind="album"
      item={{ id, title, inLibrary }}
    />
  )
  const play = inLibrary ? (
    <AlbumReferencePlayButton
      id={id}
      title={title}
      place={playPlace}
      more={more}
    />
  ) : spotifyId ? (
    <SpotifyPlayButton
      item={collectionAlbumPlayable(item, spotifyId)}
      place={playPlace}
      more={more}
    />
  ) : (
    <BrowseActions place={playPlace}>{more}</BrowseActions>
  )
  const actions = !inLibrary && spotifyId && (
    <span className="ds-actions">
      <SuggestionLink
        href={`https://open.spotify.com/album/${spotifyId}`}
        service="Spotify"
        itemTitle={title}
      />
    </span>
  )
  const artists = item.artists.join(', ')
  const year = item.releaseDate?.slice(0, 4)
  const shared = <SharedLists item={item} title={title} />
  if (view === 'table' || view === 'grid')
    return (
      <SimilarAlbumSummary
        view={view}
        title={title}
        detailId={id}
        artworkUrl={item.artworkUrl}
        artists={artists}
        year={year}
        status={suggestionPlaceLabels[place]}
        genres={shared}
        play={play}
        actions={actions}
      />
    )
  return (
    <SuggestionRow
      place={place}
      thumb={<MediaThumb kind="album" src={item.artworkUrl} size={40} />}
      title={
        <RowTitle>
          <DetailLink kind="album" id={id} title={title}>
            {title}
          </DetailLink>
        </RowTitle>
      }
      details={[artists, year, inLibrary ? null : 'Outside library']}
      badges={shared}
      play={play}
      actions={actions}
    />
  )
}

export function listSimilarCounts(items: readonly CollectionSimilarItem[]) {
  const library = items.filter((item) => item.inLibrary).length
  const spotify = items.filter(
    (item) => !item.inLibrary && item.spotifyId,
  ).length
  return `${formatCount(items.length)} from lists · ${formatCount(library)} in library · ${formatCount(spotify)} on Spotify`
}

/**
 * A ranking to make when the list opens: never ranked, or ranked before a
 * later list pass changed the weights, and no ranking failed or running.
 */
export function collectionSimilarNeedsRank({
  lists,
  computedAt,
  stale,
  job,
}: CollectionSimilar) {
  return (
    lists > 0 && (!computedAt || stale) && (!job || job.status === 'succeeded')
  )
}

/** The Lists source of an album's Similar tab (SIMILAR-11 to 13). */
export function ListSimilarBody({
  similar,
  requesting,
  requestFailed = false,
  requestCompleted = false,
  onRequest,
  choice,
}: {
  similar: CollectionSimilar
  /** The ranking is running in a request. */
  requesting: boolean
  /** The request failed: the album shows the failure, not Loading. */
  requestFailed?: boolean
  requestCompleted?: boolean
  onRequest: () => void
  choice: ReactNode
}) {
  const { lists, computedAt, job, items } = similar
  const [density] = useNestedGridDensity('album')
  const [view, changeView] = useNestedMediaView('similar-album', 'list')
  const ranking = requesting || isActiveSimilarJob(job)
  function currentFeedback(): ButtonFeedback | undefined {
    if (requesting) return { phase: 'running', label: 'Ranking…' }
    if (job?.status === 'queued')
      return { phase: 'queued', label: 'Ranking queued' }
    if (job?.status === 'running')
      return { phase: 'running', label: 'Ranking…' }
    if (requestFailed || job?.status === 'failed')
      return { phase: 'failed', label: 'Rank failed · retry' }
    if (job?.status === 'cancelled')
      return { phase: 'cancelled', label: 'Rank cancelled' }
    if (requestCompleted && computedAt)
      return {
        phase: 'done',
        label: items.length ? `${items.length} ranked` : 'None found',
      }
  }
  const feedback = currentFeedback()
  if (lists === 0)
    return (
      <SourceLine choice={choice}>
        <State size="sm" title="On no list with other albums" />
      </SourceLine>
    )
  if (
    !items.length &&
    (ranking || (collectionSimilarNeedsRank(similar) && !requestFailed))
  )
    return (
      <SourceLine choice={choice}>
        <Button
          size="xs"
          disabled
          feedback={feedback ?? { phase: 'pending', label: 'Ranking…' }}
        >
          Rank again
        </Button>
        <SimilarLoading />
      </SourceLine>
    )
  const rankAgain = (
    <Button
      size="xs"
      disabled={requesting}
      feedback={feedback}
      onClick={onRequest}
    >
      <RefreshCw className="ds-i" data-size="sm" aria-hidden />
      Rank again
    </Button>
  )
  if (!computedAt && !items.length)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title={feedback ? 'Similar albums' : 'Could not rank albums'}
          action={rankAgain}
          error
        >
          {job?.errorMessage}
        </State>
      </SourceLine>
    )
  if (!items.length)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title={feedback ? 'Similar albums' : 'No albums share its lists'}
          action={rankAgain}
        >
          Ranked {formatDate(computedAt)}
        </State>
      </SourceLine>
    )
  const label = 'Similar albums'
  const rows = items.map((item) => (
    <ListSimilarRow key={item.id} item={item} view={view} />
  ))
  return (
    <div>
      {job?.status === 'failed' && job.errorMessage && (
        <Notice tone="danger">{job.errorMessage}</Notice>
      )}
      <FilterLine>
        <BrowseViewSwitch detail view={view} onChange={changeView} />
        <ToolbarCount>{listSimilarCounts(items)}</ToolbarCount>
        {choice}
        <Button
          size="xs"
          variant="ghost"
          icon
          aria-label="Rank again"
          title={
            computedAt
              ? `Rank again · ranked ${formatDate(computedAt)}`
              : 'Rank again'
          }
          disabled={ranking}
          feedback={feedback}
          onClick={onRequest}
        >
          <RefreshCw className="ds-i" data-size="sm" aria-hidden />
        </Button>
      </FilterLine>
      {view === 'grid' ? (
        <CardGrid aria-label={label} min={gridCardMin('album', density)}>
          {rows}
        </CardGrid>
      ) : view === 'table' ? (
        <Table aria-label={label}>
          <TableHeader>
            <TableRow>
              <TableHead>Title</TableHead>
              <TableHead>Artists</TableHead>
              <TableHead align="end">Year</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Shared lists</TableHead>
              <TableHead>Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>{rows}</TableBody>
        </Table>
      ) : (
        <List compact aria-label={label}>
          {rows}
        </List>
      )}
    </div>
  )
}

/** The track as the TIDAL review shows it, from its cached detail. */
function useReviewTrack(id: string, enabled: boolean) {
  const { apiBaseUrl } = useConfig()
  const detail = useQuery({ ...trackDetailOptions(apiBaseUrl, id), enabled })
  return detail.data ? reviewTrack(detail.data) : null
}

function reviewTrack(item: TrackDetail): TidalReviewTrack {
  return { ...item, isrc: item.isrc ?? item.isrcs[0]?.isrc ?? null }
}

/** The stored list could not be loaded. */
function SimilarLoadFailed({
  noun,
  retry,
}: {
  noun: string
  retry: () => Promise<unknown>
}) {
  return (
    <State
      size="sm"
      title={`Could not load similar ${noun}`}
      error
      action={
        <ReadButton size="xs" read={retry}>
          <RefreshCw className="ds-i" data-size="sm" aria-hidden />
          Retry
        </ReadButton>
      }
    >
      The request failed.
    </State>
  )
}

/** The URL setting that holds an album's or track's choice of Similar source. */
export const SIMILAR_SOURCE_PARAM = 'similarSource'

/**
 * TIDAL when the track has a TIDAL list, or a TIDAL match not yet read;
 * otherwise Last.fm, which needs only the track's artist and title
 * (SIMILAR-07).
 */
export function defaultSimilarSource(
  tidal: TidalSimilar | undefined,
): SimilarProvider {
  return tidal && (tidal.items.length > 0 || (tidal.matched && !tidal.readAt))
    ? 'tidal'
    : 'lastfm'
}

const SIMILAR_SOURCES: readonly { value: TrackSimilarSource; label: string }[] =
  [
    { value: 'tidal', label: 'TIDAL' },
    { value: 'lastfm', label: 'Last.fm' },
    { value: 'explore', label: 'Explore' },
  ]

/**
 * TIDAL's similar items, played through Spotify. A matched album that was
 * never read is read once when the list opens, in that request. A track is
 * read when the owner asks (SIMILAR-10), in a request that also maps its
 * suggestions through Sonovault; the Spotify search of the rest is a job. A
 * track whose match left TIDAL tracks for review opens that review here,
 * and is read once the owner has chosen one.
 */
function TidalSimilarItems({
  kind,
  id,
  choice,
}: {
  kind: TidalSimilarKind
  id: string
  choice?: ReactNode
}) {
  const client = useQueryClient()
  const refresh = useRefreshTidalSimilar(kind, id)
  const similar = useTidalSimilar(kind, id, refresh.isPending)
  const requested = useRef(false)
  const data = similar.data
  const unread = Boolean(data?.matched && !data.job && !data.readAt)
  const { mutate } = refresh
  const [reviewing, setReviewing] = useState(false)
  const track = useReviewTrack(
    id,
    kind === 'track' && data?.unmatched?.reason === 'review',
  )
  // The dialog's choice matches the track: load the tab again to read it.
  const chosen =
    useTidalTrackMatch(id, kind === 'track' && reviewing).data?.match
      ?.tidalTrackId ?? null
  useEffect(() => {
    if (chosen)
      void client.invalidateQueries({ queryKey: similarKey(kind, id) })
  }, [chosen, client, kind, id])
  // An album is read when its list opens. A track is read on request: Read
  // from TIDAL, or after the match the owner asked for here, with Match on
  // TIDAL or by choosing a track in the review.
  // A match already saved, such as one made in Sources, is not a request
  // made here.
  const [matchAsked, setMatchAsked] = useState(false)
  const [reviewed, setReviewed] = useState(false)
  const readNow =
    unread && (kind === 'album' || matchAsked || (reviewed && chosen !== null))
  useEffect(() => {
    if (!readNow || requested.current) return
    requested.current = true
    mutate()
  }, [readNow, mutate])
  const request = () => {
    if (data && !data.matched) setMatchAsked(true)
    mutate()
  }
  if (!data)
    return (
      <SourceLine choice={choice}>
        {similar.isError ? (
          <SimilarLoadFailed
            noun={plural[kind]}
            retry={() => similar.refetch()}
          />
        ) : (
          <SimilarLoading />
        )}
      </SourceLine>
    )
  return (
    <>
      <SimilarBody
        similar={data}
        requesting={refresh.isPending}
        requestFailed={refresh.isError}
        requestCompleted={refresh.isSuccess}
        onRequest={request}
        choice={choice}
        {...(track
          ? {
              onReview: () => {
                setReviewed(true)
                setReviewing(true)
              },
            }
          : {})}
      />
      {refresh.isError && (
        <Notice tone="danger">
          {errorMessage(refresh.error, 'Could not reach TIDAL.')}
        </Notice>
      )}
      {reviewing && track && (
        <TidalTrackMatchReviewDialog
          track={track}
          onClose={() => setReviewing(false)}
        />
      )}
    </>
  )
}

/**
 * Last.fm's similar tracks for a track, mapped to library tracks on each
 * read. A track is read from Last.fm when the owner asks (SIMILAR-10), in
 * that request.
 */
function LastfmSimilarItems({ id, choice }: { id: string; choice: ReactNode }) {
  const refresh = useRefreshLastfmSimilar(id)
  const similar = useLastfmSimilar(id)
  const data = similar.data
  if (!data)
    return (
      <SourceLine choice={choice}>
        {similar.isError ? (
          <SimilarLoadFailed noun="tracks" retry={() => similar.refetch()} />
        ) : (
          <SimilarLoading />
        )}
      </SourceLine>
    )
  return (
    <>
      <LastfmSimilarBody
        similar={data}
        requesting={refresh.isPending}
        requestFailed={refresh.isError}
        requestCompleted={refresh.isSuccess}
        onRequest={() => refresh.mutate()}
        choice={choice}
      />
      {refresh.isError && (
        <Notice tone="danger">
          {errorMessage(refresh.error, 'Could not reach Last.fm.')}
        </Notice>
      )}
    </>
  )
}

/**
 * Albums that share the album's lists, ranked in a request when the list
 * opens with no ranking or a stale one, and with Rank again.
 */
function ListSimilarItems({ id, choice }: { id: string; choice: ReactNode }) {
  const refresh = useRefreshCollectionSimilar(id)
  const similar = useCollectionSimilar(id, refresh.isPending)
  const requested = useRef(false)
  const data = similar.data
  const rankNow = Boolean(data && collectionSimilarNeedsRank(data))
  const { mutate } = refresh
  useEffect(() => {
    if (!rankNow || requested.current) return
    requested.current = true
    mutate()
  }, [rankNow, mutate])
  if (!data)
    return (
      <SourceLine choice={choice}>
        {similar.isError ? (
          <SimilarLoadFailed noun="albums" retry={() => similar.refetch()} />
        ) : (
          <SimilarLoading />
        )}
      </SourceLine>
    )
  return (
    <>
      <ListSimilarBody
        similar={data}
        requesting={refresh.isPending}
        requestFailed={refresh.isError}
        requestCompleted={refresh.isSuccess}
        onRequest={() => mutate()}
        choice={choice}
      />
      {refresh.isError && (
        <Notice tone="danger">
          {errorMessage(refresh.error, 'Could not rank albums.')}
        </Notice>
      )}
    </>
  )
}

/**
 * Explore (SIMILAR-21): the stored TIDAL and Last.fm lists as one. Loading
 * them makes no provider request; each list not read is read only when the
 * owner asks (SIMILAR-10).
 */
function ExploreSimilarItems({
  id,
  artists,
  choice,
  onShowTidal,
}: {
  id: string
  artists?: readonly string[]
  choice: ReactNode
  onShowTidal: () => void
}) {
  const readTidal = useRefreshTidalSimilar('track', id)
  const readLastfm = useRefreshLastfmSimilar(id)
  const tidal = useTidalSimilar('track', id, readTidal.isPending)
  const lastfm = useLastfmSimilar(id)
  if (!tidal.data || !lastfm.data)
    return (
      <SourceLine choice={choice}>
        {tidal.isError || lastfm.isError ? (
          <SimilarLoadFailed
            noun="tracks"
            retry={() =>
              Promise.all([
                tidal.isError ? tidal.refetch() : null,
                lastfm.isError ? lastfm.refetch() : null,
              ])
            }
          />
        ) : (
          <SimilarLoading />
        )}
      </SourceLine>
    )
  return (
    <>
      <ExploreSimilarBody
        tidal={tidal.data}
        lastfm={lastfm.data}
        artists={artists}
        readTidal={{
          requesting: readTidal.isPending,
          requestFailed: readTidal.isError,
          onRequest: () => readTidal.mutate(),
        }}
        readLastfm={{
          requesting: readLastfm.isPending,
          requestFailed: readLastfm.isError,
          onRequest: () => readLastfm.mutate(),
        }}
        onShowTidal={onShowTidal}
        choice={choice}
      />
      {readTidal.isError && (
        <Notice tone="danger">
          {errorMessage(readTidal.error, 'Could not reach TIDAL.')}
        </Notice>
      )}
      {readLastfm.isError && (
        <Notice tone="danger">
          {errorMessage(readLastfm.error, 'Could not reach Last.fm.')}
        </Notice>
      )}
    </>
  )
}

/**
 * A track's Similar tab: TIDAL's or Last.fm's similar tracks, or both as
 * Explore, chosen in the line above the list and kept in the URL. Each
 * source keeps its own search, filters, sort and layout.
 */
function TrackSimilarItems({
  id,
  artists,
}: {
  id: string
  artists?: readonly string[]
}) {
  const view = useDetailView()
  const tidal = useTidalSimilar('track', id)
  const requested = TrackSimilarSourceSchema.safeParse(
    view.params.get(SIMILAR_SOURCE_PARAM),
  ).data
  if (!requested && !tidal.data && !tidal.isError) return <SimilarLoading />
  const source = requested ?? defaultSimilarSource(tidal.data)
  function choose(next: TrackSimilarSource) {
    if (next === source) return
    const params = new URLSearchParams(view.params)
    for (const key of browseStateKeys) params.delete(key)
    params.set(SIMILAR_SOURCE_PARAM, next)
    view.replace(params)
  }
  const choice = (
    <Segmented
      label="Similar tracks from"
      value={source}
      options={SIMILAR_SOURCES}
      onChange={choose}
    />
  )
  if (source === 'explore')
    return (
      <ExploreSimilarItems
        id={id}
        artists={artists}
        choice={choice}
        onShowTidal={() => choose('tidal')}
      />
    )
  return source === 'lastfm' ? (
    <LastfmSimilarItems id={id} choice={choice} />
  ) : (
    <TidalSimilarItems kind="track" id={id} choice={choice} />
  )
}

/**
 * TIDAL when the album is matched on TIDAL or has a TIDAL list; otherwise
 * Lists (SIMILAR-11).
 */
export function defaultAlbumSimilarSource(
  tidal: TidalSimilar | undefined,
): AlbumSimilarSource {
  return tidal && (tidal.matched || tidal.items.length > 0) ? 'tidal' : 'lists'
}

const ALBUM_SIMILAR_SOURCES: readonly {
  value: AlbumSimilarSource
  label: string
}[] = [
  { value: 'tidal', label: 'TIDAL' },
  { value: 'lists', label: 'Lists' },
]

/**
 * An album's Similar tab: TIDAL's similar albums or the albums on the same
 * lists, chosen in the line above the list and kept in the URL.
 */
function AlbumSimilarItems({ id }: { id: string }) {
  const view = useDetailView()
  const tidal = useTidalSimilar('album', id)
  const requested = AlbumSimilarSourceSchema.safeParse(
    view.params.get(SIMILAR_SOURCE_PARAM),
  ).data
  if (!requested && !tidal.data && !tidal.isError) return <SimilarLoading />
  const source = requested ?? defaultAlbumSimilarSource(tidal.data)
  const choice = (
    <Segmented
      label="Similar albums from"
      value={source}
      options={ALBUM_SIMILAR_SOURCES}
      onChange={(next) => {
        if (next === source) return
        const params = new URLSearchParams(view.params)
        for (const key of browseStateKeys) params.delete(key)
        params.set(SIMILAR_SOURCE_PARAM, next)
        view.replace(params)
      }}
    />
  )
  return source === 'lists' ? (
    <ListSimilarItems id={id} choice={choice} />
  ) : (
    <TidalSimilarItems kind="album" id={id} choice={choice} />
  )
}

/**
 * The Similar tab of an album or track. An album chooses between TIDAL and
 * its lists; a track between TIDAL, Last.fm and Explore.
 */
export function SimilarItems({
  kind,
  id,
  artists,
}: {
  kind: TidalSimilarKind
  id: string
  /** A track's credited artists, which Explore can hide. */
  artists?: readonly string[]
}) {
  return kind === 'track' ? (
    <TrackSimilarItems id={id} artists={artists} />
  ) : (
    <AlbumSimilarItems id={id} />
  )
}
