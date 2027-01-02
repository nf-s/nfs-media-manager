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
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { Check, RefreshCw } from 'lucide-react'
import { formatBrowseValue } from '@repo/schemas/browse'
import {
  LastfmSimilarSchema,
  SimilarHopsSchema,
  SimilarLookupPlanSchema,
  SimilarLookupResultSchema,
  SIMILAR_LOOKUP_ROW_LIMIT,
  TidalSimilarAddResultSchema,
  TidalSimilarSchema,
  isLastfmSimilarItem,
  similarItemKey,
  tidalSuggestionTitle,
  type LastfmSimilar,
  type LastfmSimilarItem,
  type LastfmSpotifySource,
  type SimilarHops,
  type SimilarItem,
  type SimilarLookupJobs,
  type SimilarLookupRow,
  type SimilarProvider,
  type SimilarReadStep,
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
import { KeyValues, Section } from '@repo/ui/components/ds/facts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import {
  existingLibraryAddition,
  saveLibraryAddition,
  useLibraryAddition,
  useLibraryAdditionsSaved,
  type LibraryAddition,
} from '@/hooks/use-library-addition'
import { List } from '@repo/ui/components/ds/list-row'
import { EmptyValue, Pill, Pills } from '@repo/ui/components/ds/pill'
import { BrowseActions } from '@repo/ui/components/ds/play'
import { Segmented } from '@repo/ui/components/ds/segmented'
import {
  playbackItemFeedbackKey,
  usePlaybackPair,
} from './playback-button-feedback'
import {
  SuggestionRowSkeleton,
  suggestionPlaceLabels,
} from '@repo/ui/components/ds/suggestion'
import { FilterLine } from '@repo/ui/components/ds/toolbar'
import {
  Button,
  ButtonFeedbackLabel,
  type ButtonFeedback,
} from '@repo/ui/components/ui/button'
import {
  TableCell,
  TableRow,
  TableSelectionResult,
} from '@repo/ui/components/ui/table'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { usePhoneWidth } from '@/hooks/useGridDensity'
import { useExploreBranch } from '@/hooks/use-explore-branch'
import { fetchApiData } from '@/utils/api'
import { detailPageHref } from '@/utils/detail-inspector'
import { pageItems, property } from '@/utils/detail-placeholder'
import { trackDetailOptions } from '@/utils/detail-queries'
import { jobDetailOptions } from '@/utils/job-data'
import { LASTFM_SYNC_POLL_MS } from '@/utils/lastfm-sync'
import { invalidateManualMediaAddition } from '@/utils/manual-media-add'
import { clientCacheStaleTime } from '@/utils/query-cache'
import { libraryTrackPlayable, type PlayableItem } from '@/utils/playback'
import {
  createSimilarTracksPlaybackSource,
  trackSourceMetadata,
} from '@/utils/playback-source'
import { trackAlbumReference } from '@/utils/track-album-notices'
import { spotifyTrackSearchUrl, trackServiceLinks } from '@/utils/track-links'
import { providerLabel } from '@/utils/field-provenance'
import { TrackCard, TrackListRow, TrackTableTitle } from './track-browse-views'
import {
  SimilarTrackBrowser,
  type SimilarTrackRowOptions,
} from './track-browser'
import { rowSelectionWidth } from './merge-bar'
import {
  useTrackSpotifyMatch,
  type TrackMatchTarget,
} from './track-spotify-match-action'
import type { SpotifySearchSuggestion } from './spotify-track-search'
import { TrackArtistLinks } from './creator-links'
import { serviceLinks } from './service-icon-links'
import { RowMoreMenu, RowPlayPair, type DetailMenuItem } from './action-menu'
import { SpotifyAlbumReferenceLink } from './spotify-album-reference-link'
import { CatalogItemMore, LibraryAdditionFailures } from './catalog-detail'
import {
  SimilarAlbumBrowser,
  type SimilarAlbumEntry,
} from './similar-album-browser'
import { SourcePopover } from './metadata-source-control'
import { DetailLink } from './detail-link'
import { JobStatusIndicator, type IndicatedJob } from './job-indicator'
import { errorMessage } from './lastfm-sync'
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
import { ScrobbleShare, shareColumn } from './listening-meters'

import {
  lastfmSimilarKey,
  lastfmSimilarPath,
  similarHopsKey,
  similarHopsPath,
  similarKey,
  similarLookupPath,
  similarPath,
  similarTrackBrowseKey,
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
  browseColumnAlign,
  similarEvidenceField,
  similarLinksField,
  similarMatchField,
  similarMatchOriginView,
  similarPlaybackTrack,
  similarTrackPlayback,
} from '@/utils/similar-track-browse'
import {
  EXPLORE_DEPTHS,
  TrackSimilarSourceSchema,
  exploreEvidenceByKey,
  exploreHopRequests,
  exploreLookupCost,
  exploreLookupRow,
  exploreLookupState,
  exploreReadAt,
  exploreSimilarEntries,
  isDirectEntry,
  readExploreDepth,
  type ExploreDepth,
  type ExploreEntry,
  type ExploreEvidence,
  type ExploreHopLinks,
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

/** A Sonovault or Spotify lookup of the list is queued or running. */
function lookupActive(lookups: SimilarLookupJobs) {
  return (
    isActiveSimilarJob(lookups.sonovault) || isActiveSimilarJob(lookups.spotify)
  )
}

function anyActive(similar: TidalSimilar | undefined) {
  return Boolean(
    similar &&
    (isActiveSimilarJob(similar.matchJob) ||
      isActiveSimilarJob(similar.job) ||
      isActiveSimilarJob(similar.lookupJob) ||
      lookupActive(similar.lookupJobs)),
  )
}

const STEP_NAMES: Record<SimilarReadStep, string> = {
  tidal: 'TIDAL',
  lastfm: 'Last.fm',
  musicbrainz: 'MusicBrainz',
  sonovault: 'Sonovault',
}
const stepList = new Intl.ListFormat('en-GB', {
  style: 'long',
  type: 'conjunction',
})

/**
 * What a read is called: the steps its job's record shows it ran, else the
 * steps it runs, such as "Read from Last.fm, MusicBrainz and Sonovault".
 */
export function similarReadName(
  job: TidalSimilarJob | null,
  steps: readonly SimilarReadStep[],
) {
  const named = job?.steps?.length ? job.steps : steps
  return `Read from ${stepList.format(named.map((step) => STEP_NAMES[step]))}`
}

/** A read's button while it starts, before its job is returned. */
function readingFeedback(steps: readonly SimilarReadStep[]): ButtonFeedback {
  return {
    phase: 'running',
    label: `Reading from ${stepList.format(steps.map((step) => STEP_NAMES[step]))}…`,
  }
}

/**
 * A Similar job's indicator. A queued job is loaded to say whether its
 * provider holds it back, as the sync indicator does.
 */
function SimilarJobIndicator({
  job,
  name,
}: {
  job: TidalSimilarJob
  name: string
}) {
  const { apiBaseUrl } = useConfig()
  const queued = job.status === 'queued'
  const current = useQuery({
    ...jobDetailOptions(apiBaseUrl, job.jobId),
    enabled: queued,
  })
  const shown: IndicatedJob =
    queued && current.data?.status === 'queued'
      ? { ...current.data, jobId: current.data.id }
      : job
  return <JobStatusIndicator job={shown} name={name} />
}

/** The control that started a job, with the job's indicator beside it. */
function WithJob({
  job,
  name,
  children,
}: {
  /** None while the control says what it started, before the job returns. */
  job: TidalSimilarJob | null
  name: string
  children: ReactNode
}) {
  if (!job) return children
  return (
    <span className="ds-actions">
      {children}
      <SimilarJobIndicator job={job} name={name} />
    </span>
  )
}

const LOOKUP_NAMES = {
  sonovault: 'Sonovault lookup',
  spotify: 'Spotify lookup',
} as const

/**
 * The lookups a read queued, each named by its step, while one is at work
 * or did not finish. A failed refresh can leave the previous list on screen.
 * Keep its lookup failures until a new read replaces the list.
 */
export function SimilarLookups({
  similar: { lookupJobs: lookups, job: read, readAt, savedReadCreatedAt },
}: {
  similar: Pick<
    TidalSimilar | LastfmSimilar,
    'lookupJobs' | 'job' | 'readAt' | 'savedReadCreatedAt'
  >
}) {
  // A read can queue its lookups before the list is saved at readAt.
  const start =
    savedReadCreatedAt ??
    (read?.status === 'succeeded'
      ? read.createdAt
      : (readAt ?? read?.createdAt))
  const since = start ? Date.parse(start) : null
  const items = (['sonovault', 'spotify'] as const).flatMap((step) => {
    const job = lookups[step]
    if (!job || job.status === 'succeeded') return []
    if (
      !isActiveSimilarJob(job) &&
      since !== null &&
      Date.parse(job.createdAt) < since
    )
      return []
    return [
      {
        label: LOOKUP_NAMES[step],
        value: <SimilarJobIndicator job={job} name={LOOKUP_NAMES[step]} />,
      },
    ]
  })
  return items.length ? <KeyValues items={items} /> : null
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
 * Spotify, polled while its read or the lookup the read queued is at work,
 * and while a read runs in a request, whose job shows the step it is on.
 */
export function useLastfmSimilar(
  id: string,
  { enabled = true, refreshing = false } = {},
) {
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
      refreshing ||
      isActiveSimilarJob(query.state.data?.job) ||
      isActiveSimilarJob(query.state.data?.lookupJob) ||
      (query.state.data !== undefined &&
        lookupActive(query.state.data.lookupJobs))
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
      void client.invalidateQueries({
        queryKey: similarTrackBrowseKey('lastfm', id),
      })
    },
    // A read that failed in the request keeps its job: load it.
    onError: () =>
      client.invalidateQueries({ queryKey: lastfmSimilarKey(id), exact: true }),
  })
}

/**
 * The track's second hop from stored lists (SIMILAR-23), polled while a Two
 * hops read is at work. Loading it makes no provider request.
 */
export function useSimilarHops(id: string, refreshing = false) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: similarHopsKey(id),
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, similarHopsPath(id), SimilarHopsSchema, {
        signal,
      }),
    staleTime: clientCacheStaleTime,
    // Rows held by a read's lookup (`lookups.pending`) are followed too.
    refetchInterval: ({ state: { data } }) =>
      refreshing ||
      isActiveSimilarJob(data?.tidal.job) ||
      isActiveSimilarJob(data?.lastfm.job) ||
      isActiveSimilarJob(data?.lookups.job) ||
      Boolean(data?.lookups.pending.isrcs.length) ||
      Boolean(data?.lookups.pending.paths.length)
        ? LASTFM_SYNC_POLL_MS
        : false,
  })
}

/**
 * What a Match click on these rows would spend now (SIMILAR-24). Asking
 * reads stored lists and lookups only: no provider request.
 */
export function useSimilarLookupPlan(
  id: string,
  rows: readonly SimilarLookupRow[],
) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: [...similarHopsKey(id), 'lookup-plan', rows],
    enabled: rows.length > 0 && rows.length <= SIMILAR_LOOKUP_ROW_LIMIT,
    staleTime: 0,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${similarLookupPath(id)}/plan`,
        SimilarLookupPlanSchema,
        { method: 'POST', body: JSON.stringify({ rows }), signal },
      ),
  })
}

/**
 * Explore's Match click (SIMILAR-24): queues the Sonovault and Spotify
 * lookups of the rows, then follows them on the Two hops list.
 */
export function useSimilarLookup(id: string) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  return useMutation({
    retry: false,
    mutationFn: (rows: readonly SimilarLookupRow[]) =>
      fetchApiData(
        apiBaseUrl,
        similarLookupPath(id),
        SimilarLookupResultSchema,
        {
          method: 'POST',
          body: JSON.stringify({ rows }),
        },
      ),
    onSettled: () => client.invalidateQueries({ queryKey: similarHopsKey(id) }),
  })
}

/** Reads one provider's missing branch lists in the request (SIMILAR-23). */
export function useReadSimilarHops(id: string, provider: SimilarProvider) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  return useMutation({
    retry: false,
    mutationFn: () =>
      fetchApiData(
        apiBaseUrl,
        `${similarHopsPath(id)}/${provider}`,
        SimilarHopsSchema,
        { method: 'POST' },
      ),
    onSettled: () =>
      client.invalidateQueries({ queryKey: similarHopsKey(id), exact: true }),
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
      if (kind === 'track')
        void client.invalidateQueries({
          queryKey: similarTrackBrowseKey('tidal', id),
        })
    },
    // A match or read that failed in the request keeps its job: load it.
    onError: () =>
      client.invalidateQueries({ queryKey: similarKey(kind, id), exact: true }),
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
      <RowPlayPair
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
    <RowPlayPair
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
  const lastfmList = useLastfmSimilar(seedId, { enabled: lastfm })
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

/**
 * An Explore row's Match click (SIMILAR-24): `ready` offers Match on
 * Spotify in More; `pending` while its lookup runs; `failed` with the error,
 * offered again; `none` when a click on it found nothing to look up.
 */
export type SimilarRowLookup = {
  state: 'ready' | 'pending' | 'failed' | 'none'
  error?: string | null
  onLookup: () => void
}

const lookupNotes = {
  pending: 'Matching…',
  failed: 'Could not match',
  none: 'Nothing to look up',
}

export function SimilarTrack({
  seedId,
  row,
  exploreFromHere,
  maxScrobbles,
  gridMeter,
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
  inLibrary,
  evidence = [],
  spotifySearch,
  showArtistWithTitle,
  lookup,
}: SimilarTrackRowOptions & {
  seedId: string
  detailId: string | undefined
  /** Add to Library while the suggestion is outside the library. */
  addition?: LibraryAddition
  inLibrary: boolean
  /** The stored provider response the list came from, and how it plays. */
  evidence?: readonly DetailMenuItem[]
  /** A Last.fm suggestion's manual Spotify search, offered while it cannot play. */
  spotifySearch?: SpotifySearchSuggestion
  showArtistWithTitle?: boolean
  /** Explore's Match click for a row that cannot play (SIMILAR-24). */
  lookup?: SimilarRowLookup
}) {
  const { item } = row
  const playlistEntry = 'playlistEntryKey' in item
  const playlistExplore = row.explore?.playlistTracks !== undefined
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
    detailView: playlistExplore
      ? undefined
      : similarMatchOriginView(seedId, item),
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
  const lookupState = !playable && lookup ? lookup.state : null
  const [menuOpen, setMenuOpen] = useState(false)
  const checkLookup = lookupState === 'ready' || lookupState === 'failed'
  const onMenuOpenChange = menuOpen || checkLookup ? setMenuOpen : undefined
  const plan = useSimilarLookupPlan(
    seedId,
    menuOpen && !playlistEntry && checkLookup ? [exploreLookupRow(item)] : [],
  )
  const unavailableReason = playlistEntry
    ? item.occurrence?.unavailableReason
    : lookupState && lookupState !== 'ready'
      ? lookupNotes[lookupState]
      : undefined
  const unavailable = !playable && (
    <span
      className="ds-cell-note ds-truncate"
      title={
        (lookupState === 'failed' ? lookup?.error : unavailableReason) ??
        undefined
      }
    >
      {unavailableReason ?? 'Unavailable'}
    </span>
  )
  const useLibrarySpotifySearch = !lastfm || !hasUnresolvedSimilarMatches(item)
  const match: TrackMatchTarget | undefined =
    (inLibrary || playlistEntry) &&
    detailId &&
    useLibrarySpotifySearch &&
    !(playlistEntry && playable)
      ? {
          allowShadow: playlistEntry,
          onMatched: playlistEntry
            ? () => void invalidatePublicPlaylistRows(client, seedId)
            : undefined,
          track: {
            ...track,
            id: detailId,
            inLibrary,
            spotifyMatch: stored?.spotifyMatch ?? 'unmatched',
          },
        }
      : !playable && spotifySearch
        ? { suggestion: spotifySearch }
        : undefined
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
  if (exploreFromHere && detailId)
    menuItems.push({
      label: 'Explore from here',
      detail: {
        kind: 'track',
        id: detailId,
        tab: 'similar',
        view: { [SIMILAR_SOURCE_PARAM]: 'explore' },
      },
    })
  else if (exploreFromHere)
    menuItems.push({ label: 'Explore from here', onSelect: exploreFromHere })
  if (lookup && checkLookup && menuOpen) {
    if (plan.isSuccess && !plan.isFetching && plan.data.rows > 0) {
      menuItems.push({ label: 'Match on Spotify', onSelect: lookup.onLookup })
    } else {
      menuItems.push({
        label:
          plan.isFetching || plan.isPending
            ? 'Checking Spotify match…'
            : plan.isError
              ? 'Could not check Spotify match. Reopen to retry.'
              : 'No Spotify lookup available',
        disabled: true,
        onSelect: lookup.onLookup,
      })
    }
  }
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
  const manualMatch = useTrackSpotifyMatch(match)
  const phoneRow = usePhoneWidth() && view !== 'grid'
  // Explore's Match on Spotify queues a lookup. Keep its separate manual
  // search beside the title, or under its original name in the phone sheet.
  if (manualMatch && (!lookup || phoneRow))
    menuItems.push(
      lookup
        ? { ...manualMatch.menuItem, label: 'Find on Spotify' }
        : manualMatch.menuItem,
    )
  const more =
    addition || ((inLibrary || playlistEntry) && detailId) || nativeEntryKey ? (
      <ItemMore
        library="tracks"
        item={{ id: detailId, title }}
        playlistEntryKey={nativeEntryKey}
        {...similarTrackPlayback(seedId, { ...row, detailId })}
        detailView={track.detailView}
        addition={addition}
        extraItems={menuItems}
        onMenuOpenChange={onMenuOpenChange}
      />
    ) : (
      <RowMoreMenu
        title={title}
        items={menuItems}
        onOpenChange={onMenuOpenChange}
      />
    )
  const play = (
    <LibraryTrackPlayButton
      track={playbackTrack}
      place={view === 'grid' ? 'tile' : 'row'}
      source={playbackSource}
      more={more}
    />
  )
  const titleActions = (
    <>
      {!playlistExplore && item.matchReview && (
        <SimilarTrackMatchReviewAction
          seedId={seedId}
          item={item}
          playbackSource={createPlaybackSource}
        />
      )}
      {!phoneRow && manualMatch?.icon}
      {manualMatch?.dialog}
      {(view === 'list' ||
        (view === 'table' &&
          !columns.some((field) => field.key === 'artist'))) &&
        unavailable}
    </>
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
        meter={gridMeter}
        selected={selected}
        index={index}
      />
    )
  if (view === 'list')
    return (
      <TrackListRow
        track={track}
        maxScrobbles={maxScrobbles}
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
    ...(playlistEntry && {
      kind: 'Track',
      added: item.playlistDateAdded ? (
        formatDate(item.playlistDateAdded)
      ) : (
        <EmptyValue />
      ),
    }),
    [shareColumn.key]: (
      <ScrobbleShare count={row.track.scrobbles} most={maxScrobbles} />
    ),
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
    <TableRow
      aria-rowindex={index + 2}
      data-item-index={index}
      selected={selected}
      {...rowProps}
    >
      {select}
      {columns.map((field) => (
        <TableCell
          key={field.key}
          align={browseColumnAlign(field)}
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

/** What an Add to Library of a TIDAL suggestion saves, and its receipts. */
function similarAdditionTarget(
  kind: TidalSimilarKind,
  item: TidalSimilarItem,
  catalogId: string | undefined,
) {
  return {
    kind,
    catalogId,
    externalId: item.spotify?.spotifyId ?? `tidal:${item.tidalId}`,
  }
}

/**
 * Add to Library for a TIDAL suggestion outside the library. The mutation is
 * keyed by the list and the suggestion, so its failure shows above the list
 * (`LibraryAdditionFailures`) whichever layout is open.
 */
function useSimilarAddition({
  kind,
  itemId,
  item,
  catalogId,
  awaitingSave,
  listKey,
}: {
  kind: TidalSimilarKind
  itemId: string
  item: TidalSimilarItem
  catalogId: string | undefined
  awaitingSave: boolean
  listKey?: readonly string[]
}) {
  const client = useQueryClient()
  const { apiBaseUrl } = useConfig()
  const announceAddition = useAnnounceLibraryAddition()
  const title = similarItemTitle(item)
  const target = similarAdditionTarget(kind, item, catalogId)
  const receipt = useLibraryAddition(
    target,
    awaitingSave ? undefined : Boolean(item.track?.inLibrary || item.library),
  )
  const add = useMutation({
    mutationKey: [...(listKey ?? ['add-similar', kind, itemId]), item.tidalId],
    meta: { title },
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
  return { addition, detailId, inLibrary }
}

/** A TIDAL track suggestion in the Tracks Browse views. */
export function SimilarRow({
  itemId,
  item,
  awaitingSave = false,
  options,
  lookup,
}: {
  itemId: string
  item: TidalSimilarItem
  awaitingSave?: boolean
  options: SimilarTrackRowOptions
  lookup?: SimilarRowLookup
}) {
  const { addition, detailId, inLibrary } = useSimilarAddition({
    kind: 'track',
    itemId,
    item,
    catalogId: options.row.detailId,
    awaitingSave,
  })
  return (
    <SimilarTrack
      {...options}
      seedId={itemId}
      detailId={detailId}
      addition={addition}
      inLibrary={inLibrary}
      lookup={lookup}
    />
  )
}

/** Where an album suggestion plays, once an addition has saved it. */
function albumPlace(item: TidalSimilarItem, inLibrary: boolean) {
  if (inLibrary) return 'library'
  if (item.state === 'library') return item.spotify ? 'spotify' : 'unsearched'
  return item.state
}

/** The suggestion's place, opening the library match's evidence. */
function SimilarAlbumStatus({
  itemId,
  item,
  awaitingSave,
}: {
  itemId: string
  item: TidalSimilarItem
  awaitingSave: boolean
}) {
  const { inLibrary } = useSimilarAddition({
    kind: 'album',
    itemId,
    item,
    catalogId: similarItemId(item),
    awaitingSave,
  })
  const match = item.libraryMatch
  if (item.library && match)
    return (
      <DetailLink
        kind="album"
        id={item.library.id}
        tab="sources"
        title={`Matched by ${libraryMatchLabels[match.basis]} ${match.value}`}
      >
        In library
      </DetailLink>
    )
  return suggestionPlaceLabels[albumPlace(item, inLibrary)]
}

/**
 * The album suggestion's play group. More holds Add to Library outside the
 * library, and the album on Spotify or TIDAL.
 */
function SimilarAlbumPlay({
  itemId,
  item,
  place,
  awaitingSave,
  evidence,
  listKey,
}: {
  itemId: string
  item: TidalSimilarItem
  place: 'row' | 'tile'
  awaitingSave: boolean
  evidence?: ReactNode
  listKey?: readonly string[]
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const { addition, detailId, inLibrary } = useSimilarAddition({
    kind: 'album',
    itemId,
    item,
    catalogId: similarItemId(item),
    awaitingSave,
    listKey,
  })
  const title = similarItemTitle(item)
  const links: DetailMenuItem[] = inLibrary
    ? []
    : [
        albumPlace(item, inLibrary) === 'spotify' && item.spotify
          ? { label: 'Open on Spotify', href: item.spotify.url, external: true }
          : { label: 'Open on TIDAL', href: item.url, external: true },
      ]
  if (evidence) links.unshift({ label: 'Why this album', onSelect: setAnchor })
  const more =
    addition || (inLibrary && detailId) ? (
      <ItemMore
        library="albums"
        item={{ id: detailId, title }}
        addition={addition}
        extraItems={links}
      />
    ) : (
      <RowMoreMenu title={title} items={links} />
    )
  return suggestedAlbumPlay(
    item,
    title,
    place,
    <>
      {more}
      {anchor && (
        <SourcePopover
          name={title}
          menuAnchor={anchor}
          initiallyOpen
          onClose={() => setAnchor(null)}
        >
          {evidence}
        </SourcePopover>
      )}
    </>,
  )
}

/**
 * A TIDAL album suggestion as the Albums Browse views show it. `saved` is an
 * Add to Library that saved it since the list was read, so the Library sort
 * reads the status its row shows.
 */
export function tidalAlbumEntry(
  itemId: string,
  item: TidalSimilarItem,
  awaitingSave: boolean,
  saved = false,
  evidence?: ReactNode,
  listKey?: readonly string[],
): SimilarAlbumEntry {
  const title = similarItemTitle(item)
  return {
    key: item.tidalId,
    id: similarItemId(item),
    title,
    artworkUrl: item.library?.artworkUrl ?? item.spotify?.artworkUrl ?? null,
    artists: item.artists,
    releaseDate: item.releaseDate,
    status:
      suggestionPlaceLabels[
        albumPlace(
          item,
          Boolean(saved || item.track?.inLibrary || item.library),
        )
      ],
    statusNode: (
      <SimilarAlbumStatus
        itemId={itemId}
        item={item}
        awaitingSave={awaitingSave}
      />
    ),
    tags: (max) =>
      similarGenres(item).length ? (
        <SimilarGenres item={item} title={title} limit={max} />
      ) : null,
    play: (place, whyInMenu) => (
      <SimilarAlbumPlay
        evidence={whyInMenu ? evidence : undefined}
        listKey={listKey}
        itemId={itemId}
        item={item}
        place={place}
        awaitingSave={awaitingSave}
      />
    ),
  }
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

function inLibraryAndOnSpotify(items: readonly TidalSimilarItem[]) {
  const count = (state: TidalSimilarItem['state']) =>
    items.filter((item) => item.state === state).length
  return [
    `${formatCount(count('library'))} in library`,
    `${formatCount(count('spotify'))} on Spotify`,
  ]
}

export function similarCounts(items: readonly TidalSimilarItem[]) {
  return [
    `${formatCount(items.length)} from TIDAL`,
    ...inLibraryAndOnSpotify(items),
  ].join(' · ')
}

/** The visible part of a list: "12 of 20 from TIDAL". */
function countOf(visible: number, total: number, from: string) {
  return `${visible < total ? `${formatCount(visible)} of ` : ''}${formatCount(total)} from ${from}`
}

type EvidenceLink = Pick<
  ComponentProps<typeof DetailLink>,
  'kind' | 'id' | 'tab' | 'view'
>

/**
 * The count in the line above a Similar list. On a phone the line keeps to
 * one row: the count alone, opening its evidence, with the rest of the line
 * (counts by place, which ID was read) in its title.
 */
function SimilarCount({
  count,
  more,
  link,
  children,
}: {
  count: string
  more: readonly string[]
  link?: EvidenceLink
  /** The whole count line, on wider screens. */
  children: ReactNode
}) {
  const phone = usePhoneWidth()
  if (!phone) return children
  const title = [count, ...more].join(' · ')
  return link ? (
    <DetailLink {...link} title={title}>
      {count}
    </DetailLink>
  ) : (
    <span title={title}>{count}</span>
  )
}

function sourceLabel(source: TidalSimilarSource) {
  return source.kind === 'sonovault' ? 'TIDAL ID from Sonovault' : 'TIDAL match'
}

/**
 * Which TIDAL ID the list was read with (SONO-27), opening the job that
 * recorded it.
 */
function SimilarSource({ source }: { source: TidalSimilarSource }) {
  const label = sourceLabel(source)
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
    <WithJob job={feedback ? null : matchJob} name="Match on TIDAL">
      <Button
        size="xs"
        disabled={requesting}
        feedback={feedback}
        onClick={onRequest}
      >
        Match on TIDAL
      </Button>
    </WithJob>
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
        title={requesting ? `Similar ${plural[kind]}` : 'Not on TIDAL'}
        action={match}
      >
        TIDAL has no track with ISRC {unmatched.isrc}
      </State>
    )
  return (
    <State
      size="sm"
      title={requesting ? `Similar ${plural[kind]}` : 'Not matched on TIDAL'}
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
  readOnOpen = similar.kind === 'album',
  requesting,
  requestFailed = false,
  onRequest,
  onReview,
  choice,
}: {
  similar: TidalSimilar
  readOnOpen?: boolean
  /** The match or read is running in a request. */
  requesting: boolean
  /** The request failed: an unread item stops showing Loading. */
  requestFailed?: boolean
  onRequest: () => void
  /** Opens the review of the TIDAL tracks a match left; none until it can. */
  onReview?: () => void
  /** A track's choice of source, in the line above the list. */
  choice?: ReactNode
}) {
  const { kind, matched, matchJob, job, readAt, source, items } = similar
  const albumsSaved = useLibraryAdditionsSaved(
    kind === 'album'
      ? items.map((item) =>
          similarAdditionTarget(kind, item, similarItemId(item)),
        )
      : [],
  )
  const noun = plural[kind]
  // A track's read also maps its similar tracks through Sonovault.
  const readSteps: SimilarReadStep[] =
    kind === 'track' ? ['tidal', 'sonovault'] : ['tidal']
  const readName = similarReadName(job, readSteps)
  const readingList = requesting || isActiveSimilarJob(job)
  const matching = isActiveSimilarJob(matchJob) || (requesting && !matched)
  // Until the match or read the request started shows its job, the button
  // says what it started; then the job's indicator shows its state.
  const pending: ButtonFeedback | undefined = !requesting
    ? undefined
    : !matched
      ? isActiveSimilarJob(matchJob)
        ? undefined
        : { phase: 'running', label: 'Matching on TIDAL…' }
      : isActiveSimilarJob(job)
        ? undefined
        : readingFeedback(readSteps)
  const readJob = pending ? null : job
  if (!matched || matching)
    return (
      <SourceLine choice={choice}>
        <UnmatchedState
          similar={similar}
          requesting={requesting || matching}
          feedback={pending}
          onRequest={onRequest}
          {...(onReview ? { onReview } : {})}
        />
      </SourceLine>
    )
  // An unread library album starts loading when its list opens.
  const neverRead = !items.length && !readAt && !job && !requestFailed
  if (!items.length && !readAt && (readingList || (neverRead && readOnOpen)))
    return (
      <SourceLine choice={choice}>
        <WithJob job={readJob} name={readName}>
          <Button
            size="xs"
            disabled
            feedback={
              readJob
                ? undefined
                : (pending ?? {
                    ...readingFeedback(readSteps),
                    phase: 'pending',
                  })
            }
          >
            Read again
          </Button>
        </WithJob>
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
            <Button size="xs" onClick={onRequest}>
              Read from TIDAL
            </Button>
          }
        />
      </SourceLine>
    )
  const readAgain = (
    <WithJob job={readJob} name={readName}>
      <Button
        size="xs"
        disabled={readingList}
        feedback={pending}
        onClick={onRequest}
      >
        <RefreshCw className="ds-i" data-size="sm" aria-hidden />
        Read again
      </Button>
    </WithJob>
  )
  if (!readAt && !items.length)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title="Could not read from TIDAL"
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
          title={`TIDAL has no similar ${noun}`}
          action={readAgain}
        >
          Read {formatDate(readAt)}
          {source && <SimilarSource source={source} />}
        </State>
      </SourceLine>
    )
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
      feedback={pending}
      onClick={onRequest}
    >
      <RefreshCw className="ds-i" data-size="sm" aria-hidden />
    </Button>
  )
  const end = (
    <>
      {choice}
      <WithJob
        job={readJob}
        name={
          // TIDAL's list is in; the library matches are still being saved.
          readJob?.status === 'running' && !readAt
            ? `${readName}: received from TIDAL, updating library matches`
            : readName
        }
      >
        {refresh}
      </WithJob>
    </>
  )
  function count(visible: number) {
    const text = countOf(visible, items.length, 'TIDAL')
    const places = kind === 'album' ? inLibraryAndOnSpotify(items) : []
    return (
      <SimilarCount
        count={text}
        more={[...places, ...(source ? [sourceLabel(source)] : [])]}
        link={source?.jobId ? { kind: 'job', id: source.jobId } : undefined}
      >
        {[text, ...places].join(' · ')}
        {sourceLink}
      </SimilarCount>
    )
  }
  return (
    <div>
      {job?.status === 'failed' && (!readAt || job.errorMessage) && (
        <Notice tone="danger">
          {readAt
            ? job.errorMessage
            : 'TIDAL returned these tracks, but the library update failed. Read again to retry.'}
        </Notice>
      )}
      <LibraryAdditionFailures
        mutationKey={['add-similar', kind, similar.itemId]}
      />
      <SimilarLookups similar={similar} />
      {kind === 'track' ? (
        <SimilarTrackBrowser
          items={items}
          readAt={readAt}
          seedId={similar.itemId}
          seedTitle={similar.itemTitle}
          count={count}
          end={end}
        >
          {(options) =>
            isLastfmSimilarItem(options.row.item) ||
            'playlistEntryKey' in options.row.item ? null : (
              <SimilarRow
                key={options.row.item.tidalId}
                itemId={similar.itemId}
                item={options.row.item}
                options={options}
                awaitingSave={!readAt}
              />
            )
          }
        </SimilarTrackBrowser>
      ) : (
        <SimilarAlbumBrowser
          storage="similar-album"
          label="Similar albums"
          entries={items.map((item, index) =>
            tidalAlbumEntry(
              similar.itemId,
              item,
              !readAt,
              albumsSaved[index] ?? false,
            ),
          )}
          count={count}
          end={end}
        />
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
  onRequest,
  choice,
}: {
  similar: LastfmSimilar
  /** The read is running in a request. */
  requesting: boolean
  /** The request failed: the track shows the failure, not the first read. */
  requestFailed?: boolean
  onRequest: () => void
  choice: ReactNode
}) {
  const { job, readAt, items, response } = similar
  const readingList = requesting || isActiveSimilarJob(job)
  // Until the read the request started shows its job, the button says what
  // it started; then the job's indicator shows its state and steps.
  const pending: ButtonFeedback | undefined =
    requesting && !isActiveSimilarJob(job)
      ? readingFeedback(['lastfm'])
      : undefined
  const readJob = pending ? null : job
  const readName = similarReadName(job, ['lastfm'])
  if (!readAt && readingList)
    return (
      <SourceLine choice={choice}>
        <WithJob job={readJob} name={readName}>
          <Button size="xs" disabled feedback={pending}>
            Read again
          </Button>
        </WithJob>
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
    <WithJob job={readJob} name={readName}>
      <Button
        size="xs"
        disabled={readingList}
        feedback={pending}
        onClick={onRequest}
      >
        <RefreshCw className="ds-i" data-size="sm" aria-hidden />
        Read again
      </Button>
    </WithJob>
  )
  if (!readAt)
    return (
      <SourceLine choice={choice}>
        <State
          size="sm"
          title="Could not read from Last.fm"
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
          title="Last.fm has no similar tracks"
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
      disabled={readingList}
      feedback={pending}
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
      <SimilarLookups similar={similar} />
      <SimilarTrackBrowser
        source="lastfm"
        items={items}
        readAt={readAt}
        seedId={similar.itemId}
        count={(visible) => {
          const count = countOf(visible, items.length, 'Last.fm')
          return (
            <SimilarCount
              count={count}
              more={response ? ['Open the Last.fm response'] : []}
              link={response ? lastfmResponse(response) : undefined}
            >
              {count}
              <LastfmResponseLink response={response} />
            </SimilarCount>
          )
        }}
        end={
          <>
            {choice}
            <WithJob job={readJob} name={readName}>
              {refresh}
            </WithJob>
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
  lookup,
}: {
  options: SimilarTrackRowOptions
  similar: LastfmSimilar
  lookup?: SimilarRowLookup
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
      lookup={lookup}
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

/** Direct recommendations shown in the main Tracks Browse. */
export function SavedSimilarBrowseTrack({
  options,
  seedId,
  lastfm,
}: {
  options: SimilarTrackRowOptions
  seedId: string
  lastfm: LastfmSimilar | null | undefined
}) {
  const { item } = options.row
  if (isLastfmSimilarItem(item))
    return lastfm ? (
      <LastfmSimilarTrack options={options} similar={lastfm} />
    ) : null
  if ('playlistEntryKey' in item) return null
  return <SimilarRow itemId={seedId} item={item} options={options} />
}

const LISTS = { one: 'list', other: 'lists' }
const READING_HOP_LISTS: ButtonFeedback = {
  phase: 'running',
  label: 'Reading lists…',
}

/** Where the stored TIDAL and Last.fm lists placed an Explore track. */
export function ExploreEvidenceDetails({
  evidence,
}: {
  evidence: ExploreEvidence
}) {
  const { tidal, lastfm, tidalLists, lastfmLists } = evidence
  const sections: [string, ExploreHopLinks | undefined][] = [
    ['TIDAL', tidalLists],
  ]
  if (evidence.playlistTracks !== undefined)
    sections.push(['Last.fm', lastfmLists])
  return (
    <>
      <KeyValues
        items={[
          ...(evidence.playlistTracks !== undefined
            ? [
                {
                  label: 'Playlist tracks',
                  value: formatCount(evidence.playlistTracks),
                },
              ]
            : []),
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
          ...(lastfmLists && evidence.playlistTracks === undefined
            ? [
                {
                  label: 'Last.fm lists',
                  value: `${formatCount(lastfmLists.links.length)} of ${formatCount(lastfmLists.of)}`,
                },
              ]
            : []),
          { label: 'Sources', value: formatCount(evidence.sources) },
          { label: 'Links', value: formatCount(evidence.links) },
        ]}
      />
      {sections.map(
        ([provider, lists]) =>
          lists && (
            <Section
              key={provider}
              title={`${provider} lists`}
              note={`${formatCount(lists.links.length)} of ${formatCount(lists.of)}`}
            >
              <ul className="data-picker" aria-label={`${provider} lists`}>
                {lists.links.map((link, index) => (
                  <li key={index}>
                    <span className="ds-cell-lines">
                      <span className="ds-truncate" title={link.from}>
                        {link.from}
                      </span>
                      <span className="ds-help">
                        {`Position ${formatCount(link.position)}`}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ),
      )}
    </>
  )
}

/**
 * An Explore track's evidence (SIMILAR-21, SIMILAR-23): TIDAL's position,
 * the TIDAL lists of its first results that name it, Last.fm's match and
 * Last.fm's lists, opening where each list placed it.
 */
export function ExploreEvidencePills({
  evidence,
  title,
}: {
  evidence: ExploreEvidence
  title: string
}) {
  const { tidal, lastfm, tidalLists, lastfmLists } = evidence
  return (
    <span className="dtl-similar-evidence">
      <Pills max={2} label={`Evidence for ${title}`}>
        {evidence.playlistTracks !== undefined && (
          <Pill>
            {formatItemCount(evidence.playlistTracks, {
              one: 'track',
              other: 'tracks',
            })}
          </Pill>
        )}
        {tidal && <Pill>{`TIDAL ${formatCount(tidal.position)}`}</Pill>}
        {tidalLists && (
          <Pill>{`TIDAL ${formatItemCount(tidalLists.links.length, LISTS)}`}</Pill>
        )}
        {lastfm && (
          <Pill>
            {`Last.fm ${formatBrowseValue(similarMatchField, lastfm.match)}`}
          </Pill>
        )}
        {lastfmLists && (
          <Pill>
            {`Last.fm ${formatItemCount(lastfmLists.links.length, LISTS)}`}
          </Pill>
        )}
      </Pills>
      <SourcePopover name={title}>
        <ExploreEvidenceDetails evidence={evidence} />
      </SourcePopover>
    </span>
  )
}

const REQUESTS = { one: 'request', other: 'requests' }

/** One provider's part of the Two hops line: what a read would cost now. */
function hopCost(
  name: string,
  source: SimilarHops['tidal'],
  missing: number,
  reading: boolean,
) {
  const total = source.branches.length
  if (!total) return null
  if (reading)
    return `${name} ${formatCount(total - missing)} of ${formatCount(total)} lists`
  if (missing) return `${name} ${formatItemCount(missing, REQUESTS)}`
  return `${name} ${formatItemCount(total, LISTS)} stored`
}

/**
 * Explore's depth (SIMILAR-23): Direct or Two hops, with the requests a
 * Two hops read would make now, counting only lists not stored, and the
 * read itself, run only on a click.
 */
function ExploreDepthLine({
  hops,
  depth,
  onDepthChange,
  read,
  radio,
}: {
  hops?: SimilarHops
  depth: ExploreDepth
  onDepthChange: (depth: ExploreDepth) => void
  read?: ExploreRead
  radio: ReactNode
}) {
  const missing = hops ? exploreHopRequests(hops) : null
  const reading = Boolean(
    read?.requesting ||
    isActiveSimilarJob(hops?.tidal.job) ||
    isActiveSimilarJob(hops?.lastfm.job),
  )
  const cost =
    hops && missing
      ? [
          hopCost('TIDAL', hops.tidal, missing.tidal, reading),
          hopCost('Last.fm', hops.lastfm, missing.lastfm, reading),
        ]
          .filter(Boolean)
          .join(' · ')
      : ''
  const canRead = missing && (missing.tidal > 0 || missing.lastfm > 0)
  return (
    <FilterLine>
      <Segmented
        label="Depth"
        value={depth}
        options={EXPLORE_DEPTHS}
        onChange={onDepthChange}
      />
      {cost && <span className="ds-help">{cost}</span>}
      {depth === 'two' && read && (canRead || reading) && (
        <Button
          size="xs"
          disabled={reading}
          feedback={reading ? READING_HOP_LISTS : undefined}
          onClick={read.onRequest}
        >
          <span className="dtl-explore-read-label">
            <span>Read lists</span>
            <span
              aria-hidden="true"
              className="ds-actions dtl-explore-read-size"
            >
              <ButtonFeedbackLabel feedback={READING_HOP_LISTS} />
            </span>
          </span>
        </Button>
      )}
      {radio}
    </FilterLine>
  )
}

/** Start the playable rows in the current Browse order, without matching. */
function ExploreRadio({
  seedId,
  seedTitle,
  tracks,
  params,
}: {
  seedId: string
  seedTitle?: string
  tracks: readonly PlayableItem[]
  params: URLSearchParams
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const view = usePlaybackForPlayButton()
  const controls = usePlaybackControls()
  const playback = usePlaybackPair(`explore-radio:${seedId}`)
  const first = tracks[0]
  function play() {
    if (!first || !view.enabled) return
    const target = new URLSearchParams(params)
    target.set('tab', 'similar')
    target.set(SIMILAR_SOURCE_PARAM, 'explore')
    const source = createSimilarTracksPlaybackSource(seedId, tracks, 0, {
      name: 'Explore',
      href: detailPageHref({ kind: 'track', id: seedId }, target),
      metadata: trackSourceMetadata(
        client.getQueryData(trackDetailOptions(apiBaseUrl, seedId).queryKey),
        seedTitle,
      ),
    })
    playback.start(first, false, () =>
      controls.play(first, { ...source, startInOrder: true }),
    )
  }
  return (
    <Button
      size="xs"
      disabled={!first || !view.enabled || playback.play.pending}
      feedback={playback.play.feedback}
      title={
        !first
          ? 'No playable tracks are shown.'
          : !view.enabled
            ? unavailableReason(true, view)
            : undefined
      }
      onClick={play}
    >
      Play as radio
    </Button>
  )
}

/** Explore's Match click (SIMILAR-24), with its request's state. */
export type ExploreLookup = {
  /** The rows the request is sending now. */
  requesting: readonly SimilarLookupRow[]
  /** The rows of a failed request, by `provider:key`, with its error. */
  failed: ReadonlyMap<string, string>
  /**
   * The last request's answer: the rows it sent, by `provider:key`, how many
   * it queued lookups for and why Spotify refused the rest.
   */
  done: {
    sent: ReadonlySet<string>
    queued: number
    refused: string | null
  } | null
  onLookup: (rows: readonly SimilarLookupRow[]) => void
}

const lookupRowKey = ({ provider, key }: SimilarLookupRow) =>
  `${provider}:${key}`
const ROWS = { one: 'row', other: 'rows' }

/** The rows of a Match click on these items: those not matched yet. */
function exploreLookupRows(
  items: readonly (TidalSimilarItem | LastfmSimilarItem)[],
  lookups: SimilarHops['lookups'] | undefined,
) {
  return items.flatMap((item) => {
    const state = exploreLookupState(item, lookups)
    return state === 'ready' || state === 'failed'
      ? [exploreLookupRow(item)]
      : []
  })
}

/**
 * The selection's Match on Spotify (SIMILAR-24) with one line beside it: what
 * the click would spend now, counting only the selected rows that still need
 * each lookup; then the request running, what it queued or why it failed,
 * while the selection holds no row it did not send. The status slot keeps
 * the selection's actions in place as the message changes.
 */
export function ExploreLookupAction({
  seedId,
  rows,
  lookup,
}: {
  seedId: string
  rows: readonly SimilarLookupRow[]
  lookup: ExploreLookup
}) {
  const over = rows.length > SIMILAR_LOOKUP_ROW_LIMIT
  const plan = useSimilarLookupPlan(seedId, rows)
  const requesting = lookup.requesting.length > 0
  const sentOnly = (sent: { has: (key: string) => boolean }) =>
    rows.every((row) => sent.has(lookupRowKey(row)))
  const error =
    !requesting && sentOnly(lookup.failed)
      ? lookup.failed.values().next().value
      : undefined
  const done =
    !requesting && lookup.done && sentOnly(lookup.done.sent)
      ? lookup.done
      : null
  if (!rows.length && !requesting && !done && error === undefined) return null
  const cost = over
    ? `Select up to ${formatItemCount(SIMILAR_LOOKUP_ROW_LIMIT, ROWS)} to match`
    : plan.data
      ? exploreLookupCost(plan.data)
      : plan.isError
        ? 'Could not count the lookups'
        : 'Counting lookups…'
  const status = requesting
    ? `Matching ${formatItemCount(lookup.requesting.length, ROWS)}…`
    : (error ??
      (done
        ? `Queued ${formatItemCount(done.queued, ROWS)}${done.refused !== null ? ` · Spotify: ${done.refused}` : ''}`
        : cost))
  return (
    <>
      <span className="dtl-explore-lookup-status" tabIndex={0} title={status}>
        {requesting ? (
          <span role="status">{status}</span>
        ) : error !== undefined ? (
          <span role="alert">{status}</span>
        ) : done ? (
          <TableSelectionResult
            icon={<Check className="ds-i" data-size="sm" aria-hidden="true" />}
          >
            {status}
          </TableSelectionResult>
        ) : (
          <span className="ds-muted">{status}</span>
        )}
      </span>
      <Button
        disabled={requesting || over || !plan.data?.rows}
        onClick={() => lookup.onLookup(rows)}
      >
        Match on Spotify
      </Button>
    </>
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
  steps: readonly SimilarReadStep[],
): ExploreGap | null {
  if (list.readAt) return null
  const { job } = list
  const readName = similarReadName(job, steps)
  if (read.requesting || isActiveSimilarJob(job)) {
    // Until the read shows its job, the button says what it started.
    const pending = !isActiveSimilarJob(job)
    return {
      kind: 'reading',
      text: `Not read from ${name}`,
      action: (
        <WithJob job={pending ? null : job} name={readName}>
          <Button
            size="xs"
            disabled
            feedback={pending ? readingFeedback(steps) : undefined}
          >
            {`Read from ${name}`}
          </Button>
        </WithJob>
      ),
    }
  }
  if (job || read.requestFailed)
    return {
      kind: 'failed',
      text: `Could not read from ${name}`,
      action: (
        <WithJob job={job} name={readName}>
          <Button size="xs" onClick={read.onRequest}>
            <RefreshCw className="ds-i" data-size="sm" aria-hidden />
            Read again
          </Button>
        </WithJob>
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

type BranchStep = {
  entry: ExploreEntry
  previous: URLSearchParams
  from?: ExploreEntry['keys']
  fromTrack?: ExploreEntry['keys']
}

function BranchListNotice({
  branch: { provider, key, list, read },
}: {
  branch: ReturnType<typeof useExploreBranch>
}) {
  if (!key || list.data?.readAt) return null
  const name = provider === 'tidal' ? 'TIDAL' : 'Last.fm'
  if (list.isPending) return <SimilarLoading />
  if (list.isError)
    return (
      <Notice
        tone="danger"
        action={
          <ReadButton size="xs" read={() => list.refetch()}>
            Retry
          </ReadButton>
        }
      >
        {errorMessage(
          list.error,
          `Could not load saved recommendations from ${name}.`,
        )}
      </Notice>
    )
  return (
    <Notice
      tone={read.isError ? 'danger' : undefined}
      action={
        <Button
          size="xs"
          disabled={read.isPending || list.isFetching}
          onClick={() => read.mutate()}
        >
          {read.isPending
            ? `Reading from ${name}…`
            : read.isError
              ? 'Read again'
              : `Read from ${name}`}
        </Button>
      }
    >
      {read.isError
        ? `Could not read from ${name}. ${errorMessage(read.error, 'Try again.')}`
        : `Not read from ${name}`}
    </Notice>
  )
}

/** Explore a provider suggestion in place. Its lists are branches, never a new library track. */
function ExploreBranch({
  id,
  step,
  onOpen,
  onBack,
}: {
  id: string
  step: BranchStep
  onOpen: (entry: ExploreEntry, fromTrack: ExploreEntry['keys']) => void
  onBack: () => void
}) {
  const { item, keys } = step.entry
  const tidal = useExploreBranch(
    id,
    'tidal',
    keys.tidal,
    step.from?.tidal,
    step.fromTrack?.tidal,
  )
  const lastfm = useExploreBranch(
    id,
    'lastfm',
    keys.lastfm,
    step.from?.lastfm,
    step.fromTrack?.lastfm,
  )
  const entries = useMemo(
    () =>
      exploreSimilarEntries(
        tidal.list.data?.tidalItems ?? [],
        lastfm.list.data?.lastfmItems ?? [],
      ),
    [tidal.list.data, lastfm.list.data],
  )
  const evidence = useMemo(() => exploreEvidenceByKey(entries), [entries])
  const byKey = useMemo(
    () => new Map(entries.map((entry) => [similarItemKey(entry.item), entry])),
    [entries],
  )
  const title = isLastfmSimilarItem(item)
    ? item.title
    : tidalSuggestionTitle(item)
  return (
    <>
      <FilterLine>
        <Button size="xs" onClick={onBack}>
          Back to results
        </Button>
        <span>
          {[item.artists.join(', '), title].filter(Boolean).join(' – ')}
        </span>
      </FilterLine>
      <BranchListNotice branch={tidal} />
      <BranchListNotice branch={lastfm} />
      {entries.length ? (
        <SimilarTrackBrowser
          source="explore"
          items={entries.map((entry) => entry.item)}
          explore={{ evidence, artists: item.artists }}
          seedId={id}
          // Branch rows already include Browse metadata. The root track's
          // optional metadata query would refer to a different list.
          readAt={null}
          count={(visible) =>
            `${visible < entries.length ? formatCount(visible) + ' of ' : ''}${formatCount(entries.length)} from Explore`
          }
          end={null}
        >
          {(options) => {
            const key = similarItemKey(options.row.item)
            const entry = byKey.get(key)
            return (
              <SimilarTrack
                key={key}
                {...options}
                seedId={id}
                detailId={options.row.detailId}
                inLibrary={Boolean(options.row.track.inLibrary)}
                exploreFromHere={
                  entry
                    ? () =>
                        onOpen(entry, {
                          tidal: tidal.list.data?.trackId,
                          lastfm: lastfm.list.data?.trackId,
                        })
                    : undefined
                }
              />
            )
          }}
        </SimilarTrackBrowser>
      ) : (
        (tidal.list.data?.readAt || lastfm.list.data?.readAt) && (
          <State size="sm" title="No similar tracks in the saved lists" />
        )
      )}
    </>
  )
}

/**
 * The Explore source of a track's Similar tab (SIMILAR-21): the stored TIDAL
 * and Last.fm lists as one list, a track both name as one row. Opening it
 * reads nothing; a list not read offers its own read.
 */
export function ExploreSimilarBody({
  tidal,
  lastfm,
  hops,
  depth = 'two',
  onDepthChange,
  readHops,
  artists = [],
  readTidal,
  readLastfm,
  onShowTidal,
  choice,
  lookup,
}: {
  tidal: TidalSimilar
  lastfm: LastfmSimilar
  /** Matches rows that cannot play on a click (SIMILAR-24); absent offers none. */
  lookup?: ExploreLookup
  /** The stored lists of the first results (SIMILAR-23), once loaded. */
  hops?: SimilarHops
  depth?: ExploreDepth
  onDepthChange?: (depth: ExploreDepth) => void
  /** Reads the branch lists not stored yet; absent hides the action. */
  readHops?: ExploreRead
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
  const merged = useMemo(
    () => exploreSimilarEntries(tidalItems ?? [], lastfmItems ?? [], hops),
    [tidalItems, lastfmItems, hops],
  )
  const entries = useMemo(
    () => (depth === 'direct' ? merged.filter(isDirectEntry) : merged),
    [merged, depth],
  )
  const direct = useMemo(
    () =>
      new Set(
        merged.filter(isDirectEntry).map((entry) => similarItemKey(entry.item)),
      ),
    [merged],
  )
  const evidence = useMemo(() => exploreEvidenceByKey(entries), [entries])
  const lookups = hops?.lookups
  const view = useDetailView()
  const [steps, setSteps] = useState<BranchStep[]>([])
  const step = steps.at(-1)
  const byKey = useMemo(
    () => new Map(entries.map((entry) => [similarItemKey(entry.item), entry])),
    [entries],
  )
  function openBranch(entry: ExploreEntry, fromTrack?: ExploreEntry['keys']) {
    setSteps([
      ...steps,
      { entry, previous: view.params, from: step?.entry.keys, fromTrack },
    ])
    const params = new URLSearchParams(view.params)
    for (const key of browseStateKeys)
      if (key !== 'view' && key !== 'density') params.delete(key)
    view.replace(params)
  }
  if (step)
    return (
      <ExploreBranch
        key={steps.length}
        id={tidal.itemId}
        step={step}
        onOpen={openBranch}
        onBack={() => {
          setSteps(steps.slice(0, -1))
          view.replace(step.previous)
        }}
      />
    )
  function rowLookup(
    item: TidalSimilarItem | LastfmSimilarItem,
  ): SimilarRowLookup | undefined {
    const state = lookup && exploreLookupState(item, lookups)
    if (!lookup || !state) return undefined
    const row = exploreLookupRow(item)
    const key = lookupRowKey(row)
    const requestError = lookup.failed.get(key)
    // A click that queued nothing for the row says so on it.
    const nothing =
      lookup.done?.queued === 0 &&
      lookup.done.refused === null &&
      lookup.done.sent.has(key)
    return {
      state: lookup.requesting.some((sent) => lookupRowKey(sent) === key)
        ? 'pending'
        : requestError
          ? 'failed'
          : state !== 'pending' && nothing
            ? 'none'
            : state,
      error: requestError ?? lookups?.failed.error,
      onLookup: () => lookup.onLookup([row]),
    }
  }
  const tidalGap: ExploreGap | null = tidal.matched
    ? exploreGap('TIDAL', tidal, readTidal, ['tidal', 'sonovault'])
    : {
        kind: 'unmatched',
        text: 'Not matched on TIDAL',
        action: (
          <Button size="xs" onClick={onShowTidal}>
            Show TIDAL
          </Button>
        ),
      }
  const lastfmGap = exploreGap('Last.fm', lastfm, readLastfm, ['lastfm'])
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
        seedTitle={tidal.itemTitle}
        count={(visible) => (
          <>
            {visible < count && `${formatCount(visible)} of `}
            {`${formatCount(count)} from Explore`}
          </>
        )}
        end={choice}
        selectionActions={
          lookup &&
          ((rows) => (
            <ExploreLookupAction
              seedId={tidal.itemId}
              rows={exploreLookupRows(
                rows.flatMap(({ item }) =>
                  'playlistEntryKey' in item ? [] : [item],
                ),
                lookups,
              )}
              lookup={lookup}
            />
          ))
        }
        line={(tracks, params) =>
          onDepthChange && (
            <ExploreDepthLine
              hops={hops}
              depth={depth}
              onDepthChange={onDepthChange}
              read={readHops}
              radio={
                <ExploreRadio
                  seedId={tidal.itemId}
                  seedTitle={tidal.itemTitle}
                  tracks={tracks}
                  params={params}
                />
              }
            />
          )
        }
      >
        {(rowOptions) => {
          const entry = byKey.get(similarItemKey(rowOptions.row.item))
          const options = {
            ...rowOptions,
            exploreFromHere: entry ? () => openBranch(entry) : undefined,
          }
          const { item } = options.row
          // A track only a first result's list names offers what is free:
          // its library entry and its provider link (SIMILAR-23).
          if (!direct.has(similarItemKey(item)))
            return (
              <SimilarTrack
                key={similarItemKey(item)}
                {...options}
                seedId={tidal.itemId}
                detailId={options.row.detailId}
                inLibrary={Boolean(options.row.track.inLibrary)}
                lookup={
                  'playlistEntryKey' in item ? undefined : rowLookup(item)
                }
              />
            )
          if (isLastfmSimilarItem(item))
            return (
              <LastfmSimilarTrack
                key={similarItemKey(item)}
                options={options}
                similar={lastfm}
                lookup={rowLookup(item)}
              />
            )
          if ('playlistEntryKey' in item) return null
          return (
            <SimilarRow
              key={item.tidalId}
              itemId={tidal.itemId}
              item={item}
              options={options}
              lookup={rowLookup(item)}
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
      <SourcePopover
        name={title}
        pillLabel={formatItemCount(item.listCount, SHARED_LISTS)}
      >
        <SharedListsEvidence item={item} />
      </SourcePopover>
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

/** The play group of a Lists album, in or outside the library. */
function ListSimilarPlay({
  item,
  place,
  whyInMenu,
}: {
  item: CollectionSimilarItem
  place: 'row' | 'tile'
  whyInMenu?: boolean
}) {
  const { id, title, inLibrary, spotifyId } = item
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const extraItems: DetailMenuItem[] = []
  if (whyInMenu)
    extraItems.push({ label: 'Why this album', onSelect: setAnchor })
  if (!inLibrary && spotifyId)
    extraItems.push({
      label: 'Open on Spotify',
      href: `https://open.spotify.com/album/${spotifyId}`,
      external: true,
    })
  const more = (
    <>
      <CatalogItemMore
        library="albums"
        kind="album"
        item={{ id, title, inLibrary }}
        extraItems={extraItems}
      />
      {anchor && (
        <SourcePopover
          name={title}
          menuAnchor={anchor}
          initiallyOpen
          onClose={() => setAnchor(null)}
        >
          <SharedListsEvidence item={item} />
        </SourcePopover>
      )}
    </>
  )
  if (inLibrary)
    return (
      <AlbumReferencePlayButton
        id={id}
        title={title}
        place={place}
        more={more}
      />
    )
  if (spotifyId)
    return (
      <SpotifyPlayButton
        item={collectionAlbumPlayable(item, spotifyId)}
        place={place}
        more={more}
      />
    )
  return <BrowseActions place={place}>{more}</BrowseActions>
}

/** An album of the Lists source as the Albums Browse views show it. */
export function listAlbumEntry(item: CollectionSimilarItem): SimilarAlbumEntry {
  const { id, title, inLibrary, spotifyId } = item
  return {
    key: id,
    id,
    title,
    artworkUrl: item.artworkUrl,
    artists: item.artists,
    releaseDate: item.releaseDate,
    status:
      suggestionPlaceLabels[
        inLibrary ? 'library' : spotifyId ? 'spotify' : 'none'
      ],
    tags: () => null,
    sharedLists: item.listCount,
    shared: <SharedLists item={item} title={title} />,
    play: (place, whyInMenu) => (
      <ListSimilarPlay item={item} place={place} whyInMenu={whyInMenu} />
    ),
  }
}

function listSimilarPlaces(items: readonly CollectionSimilarItem[]) {
  const library = items.filter((item) => item.inLibrary).length
  const spotify = items.filter(
    (item) => !item.inLibrary && item.spotifyId,
  ).length
  return [
    `${formatCount(library)} in library`,
    `${formatCount(spotify)} on Spotify`,
  ]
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
  const listCounts = listSimilarPlaces(items)
  return (
    <div>
      {job?.status === 'failed' && job.errorMessage && (
        <Notice tone="danger">{job.errorMessage}</Notice>
      )}
      <SimilarAlbumBrowser
        storage="similar-album-lists"
        label="Similar albums"
        entries={items.map(listAlbumEntry)}
        count={(visible) => {
          const count = countOf(visible, items.length, 'lists')
          return (
            <SimilarCount count={count} more={listCounts}>
              {[count, ...listCounts].join(' · ')}
            </SimilarCount>
          )
        }}
        end={
          <>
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
          </>
        }
      />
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
 * TIDAL's similar items, played through Spotify. A matched library album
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
  readOnOpen = false,
}: {
  kind: TidalSimilarKind
  id: string
  choice?: ReactNode
  readOnOpen?: boolean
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
  // A library album is read when its list opens. Other items wait for Read
  // from TIDAL, or after the match the owner asked for here, with Match on
  // TIDAL or by choosing a track in the review.
  // A match already saved, such as one made in Sources, is not a request
  // made here.
  const [matchAsked, setMatchAsked] = useState(false)
  const [reviewed, setReviewed] = useState(false)
  const readNow =
    unread && (readOnOpen || matchAsked || (reviewed && chosen !== null))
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
        readOnOpen={readOnOpen}
        requesting={refresh.isPending}
        requestFailed={refresh.isError}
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
  const similar = useLastfmSimilar(id, { refreshing: refresh.isPending })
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
  const view = useDetailView()
  const readTidal = useRefreshTidalSimilar('track', id)
  const readLastfm = useRefreshLastfmSimilar(id)
  const tidal = useTidalSimilar('track', id, readTidal.isPending)
  const lastfm = useLastfmSimilar(id, { refreshing: readLastfm.isPending })
  const readTidalHops = useReadSimilarHops(id, 'tidal')
  const readLastfmHops = useReadSimilarHops(id, 'lastfm')
  const readingHops = readTidalHops.isPending || readLastfmHops.isPending
  const hops = useSimilarHops(id, readingHops)
  const match = useSimilarLookup(id)
  const client = useQueryClient()
  // A Match lookup that finished may have matched direct rows too.
  const lookupActive = isActiveSimilarJob(hops.data?.lookups.job)
  const wasLookupActive = useRef(lookupActive)
  useEffect(() => {
    if (wasLookupActive.current && !lookupActive) {
      void client.invalidateQueries({ queryKey: similarKey('track', id) })
      void client.invalidateQueries({ queryKey: lastfmSimilarKey(id) })
    }
    wasLookupActive.current = lookupActive
  }, [client, id, lookupActive])
  const sent = match.variables ?? []
  const lookup: ExploreLookup = {
    requesting: match.isPending ? sent : [],
    failed: match.isError
      ? new Map(
          sent.map((row) => [
            lookupRowKey(row),
            errorMessage(match.error, 'Could not match.'),
          ]),
        )
      : new Map(),
    done: match.data
      ? {
          sent: new Set(sent.map(lookupRowKey)),
          queued: match.data.rows,
          refused: match.data.refused,
        }
      : null,
    onLookup: (rows) => match.mutate(rows),
  }
  const depth = readExploreDepth(view.params)
  function chooseDepth(next: ExploreDepth) {
    const params = new URLSearchParams(view.params)
    if (next === 'direct') params.set('similarDepth', next)
    else params.delete('similarDepth')
    view.replace(params)
  }
  function readHops() {
    if (!hops.data) return
    const missing = exploreHopRequests(hops.data)
    if (missing.tidal) readTidalHops.mutate()
    if (missing.lastfm) readLastfmHops.mutate()
  }
  const hopsError = readTidalHops.error ?? readLastfmHops.error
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
        key={id}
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
        hops={hops.data}
        depth={depth}
        onDepthChange={chooseDepth}
        readHops={{
          requesting: readingHops,
          requestFailed: Boolean(hopsError),
          onRequest: readHops,
        }}
        onShowTidal={onShowTidal}
        choice={choice}
        lookup={lookup}
      />
      {hopsError && (
        <Notice tone="danger">
          {errorMessage(hopsError, 'Could not read the lists.')}
        </Notice>
      )}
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
function AlbumSimilarItems({
  id,
  inLibrary,
}: {
  id: string
  inLibrary: boolean
}) {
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
    <TidalSimilarItems
      kind="album"
      id={id}
      choice={choice}
      readOnOpen={inLibrary}
    />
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
  inLibrary = true,
}: {
  kind: TidalSimilarKind
  id: string
  inLibrary?: boolean
  /** A track's credited artists, which Explore can hide. */
  artists?: readonly string[]
}) {
  return kind === 'track' ? (
    <TrackSimilarItems id={id} artists={artists} />
  ) : (
    <AlbumSimilarItems id={id} inLibrary={inLibrary} />
  )
}
