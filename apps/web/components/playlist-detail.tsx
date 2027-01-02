'use client'

import { shouldAutoFocusText } from '@repo/ui/lib/focus'
import { ResultFeedbackScope, ResultSegmented } from './result-feedback'

import { ReadButton } from '@/components/read-button'
import {
  Suspense,
  useDeferredValue,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ListMusic } from 'lucide-react'
import type { BrowseFilter } from '@repo/schemas/browse'
import { CoverageEntriesSchema } from '@repo/schemas/coverage'
import { EXPLORE_TRACKS_LIMIT } from '@repo/schemas/tidal'
import {
  PendingAdditionUndoSchema,
  PendingAdditionsSchema,
  PlaylistDuplicatePolicySchema,
  type PlaylistDuplicatePolicy,
} from '@repo/schemas/playlist-sync'
import { ConfirmAction } from './confirm-action'
import {
  ImportedPlaylistLocation,
  PlaylistImportButton,
} from './playlist-folder-actions'
import { dispatchJobCancellation } from '@/utils/job-bulk-actions'
import {
  BulkCancelJobsResultSchema,
  EnrichmentResultSchema,
} from '@repo/schemas/job'
import {
  PlaylistDetailSchema,
  PlaylistEntrySortSchema,
  PlaylistPresentationSchema,
  PlaylistSummarySchema,
  PlaylistSyncScheduleSchema,
  type PlaylistDetail,
  type PlaylistDetailQuery,
  type PlaylistPresentation,
  type PlaylistSummary,
  type PlaylistSyncSchedule,
  type SpotifyPlaylistImportInput,
  type SpotifyPlaylistImportDestination,
} from '@repo/schemas/tracks'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import {
  Facts,
  Section,
  Stats,
  type StatItem,
} from '@repo/ui/components/ds/facts'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { Progress } from '@repo/ui/components/ds/meter'
import { PlayHeaderButtons } from '@repo/ui/components/ds/play'
import { RowPlayPair } from './action-menu'
import { Select } from '@repo/ui/components/ds/toolbar'
import {
  Button,
  mutationFeedback,
  type ButtonFeedback,
} from '@repo/ui/components/ui/button'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import {
  formatCount,
  formatDateTime,
  formatItemCount,
} from '@repo/ui/lib/format'
import { useDetailPlaceholder } from '@/hooks/useDetailPlaceholder'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { usePlaylistTrackSelection } from '@/hooks/useTrackSelection'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import { detailQuery, detailRequestSignal } from '@/utils/detail-request'
import {
  playlistPlaceholder,
  type PlaylistPlaceholder,
} from '@/utils/detail-placeholders/playlist'
import {
  COVERAGE_SUBJECT_PARAM,
  GAP_FILTER_PARAM,
  coverageEntriesKey,
  coverageEntriesPath,
  coverageSubject,
  coverageSubjectParams,
  gapFilter,
  gapFilterParam,
  gapFilterParams,
  gapFilterValue,
  gapLabels,
  type GapFilter,
} from '@/utils/coverage-entries'
import { parseBrowseView, type BrowseView } from '@/utils/media-grid'
import { providerLabel } from '@/utils/field-provenance'
import {
  PlaylistTabSchema,
  playlistBrowseHref,
  playlistFilter,
  playlistAlbumSorts,
  playlistPresentationLabels,
  playlistHref,
  playlistEntryView,
  playlistEntryViewParam,
  type PlaylistTab,
} from '@/utils/playlist-links'
import {
  PLAYLIST_SYNC_POLL_MS,
  formatPlaylistDuration,
  invalidatePlaylists,
  playlistJobActive,
  playlistJobActivityLabel,
  playlistJobProgress,
  playlistNextSync,
  playlistSourceLabel,
  playlistSyncRequest,
  publicPlaylistSyncable,
  spotifyPlaylistId,
} from '@/utils/playlist-sync'
import { libraryItemCount } from '@/utils/library-playlists'
import {
  createPlaylistPlaybackSource,
  createSimilarTracksPlaybackSource,
} from '@/utils/playback-source'
import { libraryTrackPlayable, type PlayableItem } from '@/utils/playback'
import {
  publicPlaylistPage,
  publicPlaylistRows,
  type PublicSnapshot,
} from '@/utils/public-playlist-entries'
import { similarPlaybackTrack } from '@/utils/similar-track-browse'
import { browsePageSize } from '@/utils/virtual-browse'
import { youtubeScheduleLabels } from '@/utils/youtube'
import { errorMessage } from './lastfm-sync'
import { usePlayback, usePlaybackControls } from './playback-provider'
import { queueButtonRequest, usePlaybackPair } from './playback-button-feedback'
import { useDetailInspector, useDetailView } from './detail-inspector-context'
import { JobStatusIndicator } from './job-indicator'
import { CreatorDetailState } from './creator-detail-state'
import { DetailArt } from './detail-frame'
import { PlaylistDetailTabs, PlaylistExploreTab } from './playlist-detail-tabs'
import { DetailMore, type DetailMenuItem } from './detail-more'
import { libraryAddMenuItem } from './item-more'
import ServiceIconLinks from './service-icon-links'
import { type ListeningTabLink, useScrobbleFigures } from './listening-stats'
import { BrowseFilterMenu } from './browse-filter-menu'
import { ListeningTrend } from './listening-trend'
import { PlaylistCoverage } from './metadata-coverage'
import { GapFilterControls, GapSelection } from './playlist-gaps'
import {
  TrackEntriesTable,
  trackEntryKey,
  type IndexedTrackEntry,
  type TrackEntryColumn,
} from './track-entries-table'
import { useConfig } from './providers'
import { ProviderSources } from './provider-sources'
import {
  PublicPlaylistActions,
  PublicPlaylistSourceSelect,
  PublicPlaylistSyncPanel,
  PublicPlaylistTracks,
  publicPlaylistSourceBlocks,
  usePublicPlaylist,
} from './public-playlist-detail'
import type { SoundchartsPlaylist } from '@repo/schemas/soundcharts'
import {
  SoundchartsPlaylistSchema,
  soundchartsPlatformLabels,
} from '@repo/schemas/soundcharts'
import { Pill, Pills } from '@repo/ui/components/ds/pill'
import { CatalogDiscoveries, useCatalogLibraryAddition } from './catalog-detail'
import { useJobBatch } from './job-button-feedback'
import { JobBatchReceipt } from './job-bulk-actions'
import { useNestedMediaView } from './nested-media-view'

function playlistPath(
  id: string,
  page: number,
  size: number,
  {
    sortBy = 'position',
    direction = 'asc',
    q,
    kinds,
    groupBy,
  }: Partial<PlaylistDetailQuery> = {},
) {
  return `/api/v1/playlists/${encodeURIComponent(id)}?${new URLSearchParams({
    page: String(page),
    size: String(size),
    sortBy,
    direction,
    ...(q ? { q } : {}),
    ...(kinds?.length ? { kinds: JSON.stringify(kinds) } : {}),
    ...(groupBy ? { groupBy } : {}),
  })}`
}

/** The playlist with its sync state, re-read while its import is queued or running. */
function usePlaylistSummary(id: string) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: ['playlist', id],
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, playlistPath(id, 1, 1), PlaylistDetailSchema, {
        signal: detailRequestSignal(signal),
      }),
    refetchInterval: (query) =>
      playlistJobActive(query.state.data?.sync.job)
        ? PLAYLIST_SYNC_POLL_MS
        : false,
    ...detailQuery,
  })
}

export function PlaylistPlayButton({
  snapshot,
  captured,
  capturedComplete = true,
  playlist,
  total,
  compact = true,
  presentation,
  more,
}: {
  snapshot?: PublicSnapshot
  captured?: readonly (PlayableItem | null)[]
  capturedComplete?: boolean
  playlist: Pick<PlaylistSummary, 'id' | 'name'> &
    Partial<
      Pick<
        PlaylistSummary,
        'trackCount' | 'albumCount' | 'artworkUrl' | 'inLibrary'
      >
    >
  total?: number
  /** The row pair; without it, the labelled buttons of a detail header. */
  compact?: boolean
  presentation?: BrowseView
  /** More actions after Queue, in the row pair only. */
  more?: ReactNode
}) {
  const { apiBaseUrl } = useConfig()
  const view = usePlayback()
  const controls = usePlaybackControls()
  const detail = useDetailView()
  const inspector = useDetailInspector()
  const playback = usePlaybackPair(`playlist:${playlist.id}`)
  const loadingActions = useRef(new Set<'play' | 'queue'>())
  const [loading, setLoading] = useState<Record<'play' | 'queue', boolean>>({
    play: false,
    queue: false,
  })
  const [error, setError] = useState('')
  const [failedAction, setFailedAction] = useState<'play' | 'queue' | null>(
    null,
  )
  const resume = useRef<{
    version: string
    index: number
    added: number
  } | null>(null)
  const knownCount =
    total ??
    (playlist.trackCount !== undefined && playlist.albumCount !== undefined
      ? playlist.trackCount + playlist.albumCount
      : undefined)
  const hasEntries = knownCount === undefined || knownCount > 0
  async function play(action: 'play' | 'queue') {
    if (loadingActions.current.has(action)) return
    loadingActions.current.add(action)
    setLoading((current) => ({ ...current, [action]: true }))
    setError('')
    setFailedAction(null)
    try {
      const summary =
        total === undefined
          ? await fetchApiData(
              apiBaseUrl,
              playlistPath(playlist.id, 1, 1),
              PlaylistDetailSchema,
            )
          : undefined
      const current =
        snapshot ??
        (summary?.publicSnapshot
          ? (
              await fetchApiData(
                apiBaseUrl,
                `/api/v1/soundcharts/playlists/${encodeURIComponent(playlist.id)}/snapshot`,
                SoundchartsPlaylistSchema,
              )
            ).snapshot
          : undefined)
      const count =
        current?.loaded ??
        current?.total ??
        total ??
        summary?.items.totalCount ??
        0
      const returnParams = new URLSearchParams(detail.params)
      returnParams.delete('tab')
      if (presentation) returnParams.set('view', presentation)
      const href =
        total !== undefined
          ? detail.href(returnParams)
          : (inspector?.href({ kind: 'playlist', id: playlist.id }) ??
            playlistHref(playlist.id))
      const metadata = {
        detail: libraryItemCount('tracks', playlist.trackCount ?? count),
        inLibrary: playlist.inLibrary,
        artworkUrl: playlist.artworkUrl,
      }
      const savedSnapshot = captured && captured.length <= EXPLORE_TRACKS_LIMIT
      const source = savedSnapshot
        ? createSimilarTracksPlaybackSource(playlist.id, captured, 0, {
            name: playlist.name,
            href: detail.workspaceHref(returnParams),
            metadata,
          })
        : createPlaylistPlaybackSource({
            apiBaseUrl,
            id: playlist.id,
            params: new URLSearchParams(
              current ? { version: current.jobId } : undefined,
            ),
            initialTracks: current
              ? publicPlaylistRows(
                  current.entries,
                  current.provider ?? 'soundcharts',
                ).map((row) => libraryTrackPlayable(similarPlaybackTrack(row)))
              : undefined,
            href,
            label: playlist.name,
            metadata,
            total: count,
            startIndex: 0,
          })
      if (captured && !savedSnapshot)
        source.load = async (index) => {
          const item = captured[index]
          return item ? [item] : []
        }
      const pending =
        action === 'queue' &&
        current &&
        resume.current?.version === current.jobId
          ? resume.current
          : null
      let added = pending?.added ?? 0
      let queued: PlayableItem[] = []
      function addPage() {
        if (!queued.length) return
        const batch = queued
        queued = []
        added += batch.length
        playback.queue.run(
          queueButtonRequest(
            (next, previous) =>
              next.queue.filter(
                (item) => !previous.queue.some(({ key }) => key === item.key),
              ).length >= batch.length,
            `${formatCount(added)} queued in app`,
            'Adding to queue…',
          ),
          () => batch.forEach((item) => controls.enqueue(item)),
        )
      }
      if (action === 'queue' && !pending) resume.current = null
      for (let index = pending?.index ?? 0; index < count; index += 1) {
        if (
          action === 'queue' &&
          current &&
          index > 0 &&
          index % browsePageSize === 0
        ) {
          addPage()
          resume.current = { version: current.jobId, index, added }
        }
        const items = await source.load(index)
        if (action === 'queue') {
          queued.push(...items)
          continue
        }
        const [first] = items
        if (!first) continue
        playback.start(first, false, () =>
          controls.play(first, { ...source, startIndex: index }),
        )
        return
      }
      if (action === 'queue') {
        addPage()
        resume.current = null
      }
      if (!added) {
        setFailedAction(action)
        setError('No playable tracks.')
      }
    } catch (error) {
      setFailedAction(action)
      setError(
        action === 'queue' && resume.current?.added
          ? `${formatCount(resume.current.added)} queued. Could not load the remaining tracks. Choose Add to queue again to resume.`
          : errorMessage(error, 'Could not load tracks.'),
      )
    } finally {
      loadingActions.current.delete(action)
      setLoading((current) => ({ ...current, [action]: false }))
    }
  }
  const incomplete =
    captured !== undefined &&
    (!capturedComplete || captured.length !== knownCount)
  const disabled = incomplete || !hasEntries || !view.enabled
  const reason = incomplete
    ? 'Waiting for all tracks.'
    : !hasEntries
      ? 'No tracks.'
      : !view.enabled
        ? 'Connect Spotify playback in the player.'
        : undefined
  function feedback(action: 'play' | 'queue'): ButtonFeedback | undefined {
    if (loading[action]) return { phase: 'pending', label: 'Loading tracks…' }
    if (failedAction === action)
      return {
        phase: 'failed',
        label:
          error === 'No playable tracks.'
            ? 'No playable tracks'
            : 'Load failed · retry',
      }
    return playback[action].feedback
  }
  const pair = {
    title: playlist.name,
    disabled,
    disabledReason: reason,
    playDisabled: loading.play || playback.play.pending,
    queueDisabled: loading.queue,
    playFeedback: feedback('play'),
    queueFeedback: feedback('queue'),
    onPlay: () => void play('play'),
    onQueue: () => void play('queue'),
  }
  return (
    <>
      {compact ? (
        <RowPlayPair place="row" {...pair} more={more} />
      ) : (
        <PlayHeaderButtons {...pair} />
      )}
      {error && error !== 'No playable tracks.' && (
        <span role="alert" className="ds-muted">
          {error}
        </span>
      )}
    </>
  )
}

/** Preserve the scroll and playback offsets when adjacent pages overlap after a sync. */
export function playlistWindowSlots(
  slots: readonly { index: number; item: IndexedTrackEntry | undefined }[],
) {
  const seen = new Set<string>()
  return slots.map((slot) => {
    if (slot.item === undefined) return slot
    if (seen.has(slot.item.key)) return { index: slot.index, item: null }
    seen.add(slot.item.key)
    return slot
  })
}

function PlaylistEntries({
  publicSource,
  snapshot,
  onSettings,
  playlist,
  contents,
  canSwitch,
  presentation,
  onPresentationChange,
  addFilter,
}: {
  publicSource: boolean
  snapshot?: ReturnType<typeof usePublicPlaylist>
  onSettings: () => void
  playlist: PlaylistDetail
  contents: PlaylistPresentation
  canSwitch: boolean
  presentation: BrowseView
  onPresentationChange: (view: BrowseView) => void
  /** Adds a filter to the Browse page behind the inspector. */
  addFilter?: (filter: BrowseFilter) => void
}) {
  const { apiBaseUrl } = useConfig()
  const detail = useDetailView()
  const { id } = playlist
  const remove = useRemoveAddition(id)
  const { queue, batch } = usePlaylistSyncJob(id)
  const view = playlistEntryView(detail.params.get('playlistView'), id)
  const albums = contents === 'albums'
  const groupBy: PlaylistDetailQuery['groupBy'] = albums ? 'album' : undefined
  const sortBy =
    albums && !playlistAlbumSorts.includes(view.sortBy)
      ? 'position'
      : view.sortBy
  const direction = sortBy === view.sortBy ? view.direction : 'asc'
  const search = view.q ?? ''
  const q = useDeferredValue(search.trim())
  const kinds = albums ? [] : (view.kinds ?? [])
  function viewParams(
    patch: Partial<PlaylistDetailQuery> & { contents?: PlaylistPresentation },
    nextPresentation = presentation,
  ) {
    const params = new URLSearchParams(detail.params)
    params.set(
      'playlistView',
      playlistEntryViewParam(id, { ...view, ...patch }),
    )
    params.delete('tab')
    if (patch.contents && patch.contents !== contents) params.delete('view')
    else params.set('view', nextPresentation)
    return params
  }
  function onSort(key: TrackEntryColumn, direction: 'asc' | 'desc') {
    const parsed = PlaylistEntrySortSchema.safeParse(key)
    if (parsed.success)
      detail.replace(
        viewParams({
          sortBy: parsed.data,
          direction,
        }),
      )
  }
  const filter = gapFilter(detail.params.get(GAP_FILTER_PARAM), id)
  function setFilter(next: GapFilter | null) {
    const params = viewParams({})
    if (next) params.set(GAP_FILTER_PARAM, gapFilterParam(id, next))
    else params.delete(GAP_FILTER_PARAM)
    detail.replace(params)
  }
  // Only the table can select rows, so Metadata gaps shows it without the
  // view switch; the owner's view returns when the filter is turned off.
  const shownView: BrowseView = filter ? 'table' : presentation
  const selectionKey = JSON.stringify([
    id,
    contents,
    filter,
    q,
    kinds,
    sortBy,
    direction,
    playlist.importedAt,
  ])
  const [selection, setSelection] = useState({
    key: '',
    rows: new Map<string, IndexedTrackEntry>(),
  })
  const selected =
    selection.key === selectionKey
      ? selection.rows
      : new Map<string, IndexedTrackEntry>()
  const query = { sortBy, direction, q, kinds, groupBy }
  const current =
    !filter && !albums ? (snapshot?.data?.snapshot ?? undefined) : undefined
  const snapshotParams = current
    ? new URLSearchParams({ version: current.jobId, sortBy, direction, q })
    : undefined
  const entries = useVirtualTable<
    Pick<
      PlaylistDetail['items'],
      | 'totalCount'
      | 'pendingCount'
      | 'notSentCount'
      | 'attemptedNotSent'
      | 'maxScrobbles'
    > & {
      name: string
      albumCount: number | null
      items: IndexedTrackEntry[]
    }
  >({
    queryKey: filter
      ? coverageEntriesKey(id, query, filter)
      : [
          'playlist',
          id,
          albums ? 'albums' : current ? 'public-entries' : 'entries',
          ...(current
            ? [current.jobId, current.loaded, current.observedAt]
            : []),
          sortBy,
          direction,
          q,
          kinds,
        ],
    pageSize: browsePageSize,
    presentation: {
      view: shownView,
      mediaType: 'album',
      // Grouped albums' cards have no tags; track cards drop them when compact.
      tagsLine: albums ? 'never' : 'above-compact',
      listHead: !albums,
    },
    fitDetail: albums || Boolean(filter) || shownView !== 'table',
    loadPage: async (page, size, signal) => {
      if (filter) {
        const result = await fetchApiData(
          apiBaseUrl,
          coverageEntriesPath(id, page, size, query, filter),
          CoverageEntriesSchema,
          { signal },
        )
        return {
          ...result,
          items: result.items.map(({ entry, gaps }, offset) => ({
            entry,
            gaps,
            key: trackEntryKey(entry),
            index: (page - 1) * size + offset,
          })),
        }
      }
      if (current && snapshotParams) {
        const tracks = !kinds.length || kinds.includes('track')
        const first =
          page === 1 && !q && sortBy === 'position' && direction === 'asc'
        const result =
          first || !tracks
            ? undefined
            : await publicPlaylistPage(
                apiBaseUrl,
                id,
                snapshotParams,
                page,
                detailRequestSignal(signal),
              )
        const totalCount = tracks
          ? (result?.totalCount ?? current.loaded ?? current.total)
          : 0
        const list = tracks ? (result?.entries ?? current.entries) : []
        const items = publicPlaylistRows(
          list,
          result?.provider ?? current.provider ?? 'soundcharts',
        ).map((publicRow, offset): IndexedTrackEntry => {
          const occurrence = list[offset]
          if (!occurrence) throw new Error('Missing playlist entry')
          return {
            entry: {
              kind: 'track',
              track: publicRow.track,
              position: occurrence.position,
              addedAt: occurrence.dateAdded ?? null,
            },
            publicRow,
            key: occurrence.key,
            index: (page - 1) * size + offset,
          }
        })
        return {
          totalCount,
          items,
          name: playlist.name,
          albumCount: null,
          maxScrobbles: result?.maxScrobbles ?? playlist.items.maxScrobbles,
        }
      }
      const result = await fetchApiData(
        apiBaseUrl,
        playlistPath(id, page, size, query),
        PlaylistDetailSchema,
        { signal },
      )
      return {
        ...result.items,
        name: result.name,
        albumCount: null,
        items: result.items.items.map((entry, offset) => ({
          entry,
          key: trackEntryKey(entry),
          index: (page - 1) * size + offset,
        })),
      }
    },
  })
  const selectionTracks = usePlaylistTrackSelection(
    entries,
    ({ entry, publicRow }: IndexedTrackEntry) =>
      publicRow
        ? (publicRow.detailId ?? null)
        : entry.kind === 'track'
          ? entry.track.id
          : null,
    JSON.stringify([shownView, playlist.importedAt]),
  )
  const tracks =
    !albums &&
    shownView === 'table' &&
    !(kinds.length === 1 && kinds[0] === 'album')
      ? selectionTracks
      : undefined
  const gapTracks =
    filter && tracks?.count && tracks.positionsResolved
      ? entries.loadedSlots.flatMap(({ item, index }) =>
          item.entry.kind === 'track' && tracks.has(index, item.entry.track.id)
            ? [item]
            : [],
        )
      : []
  const total = entries.total
  const pending = entries.firstPage?.pendingCount ?? 0
  const notSent = entries.firstPage?.notSentCount ?? 0
  const { job } = playlist.sync
  const active = playlistJobActive(job)
  const paused = job?.status === 'failed' || job?.status === 'cancelled'
  const request = playlist.sync.syncable ? playlistSyncRequest(playlist) : null
  const warning = queue.isError
    ? errorMessage(queue.error, 'Could not request the sync.')
    : queue.data?.queued === 0
      ? queue.data.warnings.join(' ')
      : null
  const resultGroups = [
    ...(notSent
      ? [
          {
            start: total - pending - notSent,
            label: 'Not sent',
            note: entries.firstPage?.attemptedNotSent
              ? `${formatCount(notSent)} · attempted additions cannot be removed`
              : `${formatCount(notSent)} · open More to remove`,
          },
        ]
      : []),
    ...(pending
      ? [
          {
            start: total - pending,
            label: 'Pending',
            note: `${formatCount(pending)} · ${paused ? 'paused until a manual sync completes' : active ? 'sync in progress' : 'sent with the next sync, 5–10 min after the last addition'}`,
            action:
              request &&
              (active && job ? (
                <JobStatusIndicator
                  provider={job.provider}
                  job={job}
                  name="Sync playlist"
                />
              ) : (
                <Button
                  size="xs"
                  variant={shownView === 'table' ? 'default' : 'link'}
                  disabled={queue.isPending || batch?.active}
                  feedback={
                    queue.isPending
                      ? { phase: 'pending', label: 'Requesting sync…' }
                      : undefined
                  }
                  onClick={() => queue.mutate(request)}
                >
                  Sync now
                </Button>
              )),
          },
        ]
      : []),
  ]
  const albumCount = entries.firstPage?.albumCount
  const matching = q || kinds.length
  const gapProvider = filter?.provider
    ? `${providerLabel(filter.provider)} `
    : ''
  const anyProvider = filter?.provider ? '' : ' from at least one provider'
  const gapDescription =
    filter?.gap === 'missing'
      ? `missing ${gapProvider}metadata${anyProvider}`
      : `with stale ${gapProvider}metadata${anyProvider}`
  const noun = albums
    ? { one: 'album', other: 'albums' }
    : { one: 'entry', other: 'entries' }
  const count = formatItemCount(
    total,
    matching
      ? { one: `matching ${noun.one}`, other: `matching ${noun.other}` }
      : noun,
  )
  const gapCount =
    filter && typeof albumCount === 'number'
      ? `${formatItemCount(albumCount, { one: 'library album', other: 'library albums' })} ${gapDescription}`
      : null
  return (
    <ResultFeedbackScope
      identity={JSON.stringify([
        id,
        contents,
        filter,
        sortBy,
        direction,
        q,
        kinds,
      ])}
      result={entries}
    >
      <Section
        title={canSwitch ? 'Contents' : albums ? 'Albums' : 'Tracks'}
        className="dtl-playlist-contents"
        aside={
          <>
            {canSwitch && (
              <ResultSegmented<PlaylistPresentation>
                label="Playlist contents"
                value={contents}
                options={[
                  { value: 'albums', label: 'Albums' },
                  { value: 'tracks', label: 'Tracks' },
                ]}
                onChange={(next) =>
                  detail.replace(viewParams({ contents: next }))
                }
              />
            )}
            <GapFilterControls
              playlistId={id}
              filter={filter}
              onChange={setFilter}
            />
            <BrowseFilterMenu
              // Browse has no Metadata gaps filter, so it could not show the same rows.
              show={
                filter
                  ? undefined
                  : {
                      label: albums ? 'Show in Albums' : 'Show in Tracks',
                      href: playlistBrowseHref(contents, playlist.name, {
                        q,
                        sortBy,
                        direction,
                        view: shownView,
                      }),
                    }
              }
              filter={playlistFilter(playlist.name)}
              addFilter={addFilter}
            />
          </>
        }
      >
        {warning && <Notice tone="danger">{warning}</Notice>}
        {remove.isError && (
          <Notice tone="danger">
            {errorMessage(remove.error, 'Could not remove the addition.')}
          </Notice>
        )}
        {current && snapshot && (
          <PublicPlaylistActions playlist={snapshot} onSettings={onSettings} />
        )}
        <TrackEntriesTable
          snapshot={current}
          resultGroups={resultGroups}
          entryPlaylist={({ entry }) => {
            const additionId =
              entry.kind === 'track' && entry.canRemoveAddition
                ? entry.pendingAdditionId
                : undefined
            return {
              kind: 'imported',
              id,
              onRemove: additionId
                ? () => remove.mutate(additionId)
                : undefined,
              reason:
                entry.kind === 'track' && entry.pendingState === 'not-sent'
                  ? (entry.pendingError ?? undefined)
                  : undefined,
            }
          }}
          showPosition={!publicSource}
          maxScrobbles={entries.firstPage?.maxScrobbles}
          playlistId={id}
          selection={tracks}
          scope={albums ? 'playlist-albums' : 'playlist'}
          addFilter={addFilter}
          window={{
            slots: playlistWindowSlots(entries.slots),
            total,
            hasTotal: entries.hasTotal,
            rowHeight: entries.rowHeight,
            height: entries.height,
            columns: entries.columns,
            density: entries.density,
            gap: entries.gap,
            padTop: entries.padTop,
            padBottom: entries.padBottom,
            compactList: entries.compactList,
            scroller: entries.scroller,
            onScroll: entries.onScroll,
          }}
          view={shownView}
          onViewChange={
            filter
              ? undefined
              : (next) => {
                  onPresentationChange(next)
                  detail.replace(viewParams({}, next))
                }
          }
          search={search}
          onSearch={(search) => detail.replace(viewParams({ q: search }))}
          sortBy={sortBy}
          direction={direction}
          onSort={onSort}
          count={
            entries.hasTotal
              ? gapCount && albums && !matching
                ? gapCount
                : [count, gapCount].filter(Boolean).join(' · ')
              : undefined
          }
          pending={!entries.hasTotal}
          empty={
            matching
              ? `No matching ${noun.other}.`
              : filter
                ? 'No entries match this metadata gap.'
                : albums
                  ? playlist.trackCount > 0
                    ? 'No linked library albums. Open Tracks to see the playlist entries.'
                    : 'No library albums.'
                  : 'No tracks.'
          }
          error={
            entries.isError ? (
              <>
                {albums ? 'Could not load albums.' : 'Could not load tracks.'}{' '}
                <ReadButton size="xs" read={entries.retry}>
                  Retry
                </ReadButton>
              </>
            ) : undefined
          }
          kindFilter={
            albums
              ? undefined
              : {
                  value: kinds,
                  onChange: (kinds) => detail.replace(viewParams({ kinds })),
                }
          }
          gaps={
            filter
              ? {
                  label: gapLabels[filter.gap],
                  selected: new Set(selected.keys()),
                  onSelect: (row, checked) => {
                    const rows = new Map(selected)
                    if (checked) rows.set(row.key, row)
                    else rows.delete(row.key)
                    setSelection({ key: selectionKey, rows })
                  },
                }
              : undefined
          }
          source={
            filter || albums
              ? undefined
              : ({ entry, index, publicRow }) =>
                  createPlaylistPlaybackSource({
                    apiBaseUrl,
                    id,
                    params:
                      snapshotParams ??
                      new URLSearchParams({
                        sortBy,
                        direction,
                        q,
                        kinds: JSON.stringify(kinds),
                      }),
                    href: detail.href(viewParams({ q })),
                    label: entries.firstPage?.name ?? 'Playlist',
                    metadata: {
                      detail: libraryItemCount('tracks', playlist.trackCount),
                      inLibrary: playlist.inLibrary,
                      artworkUrl: playlist.artworkUrl,
                    },
                    total,
                    startIndex: index,
                    initialEntry: publicRow ? undefined : entry,
                    initialPlayable: publicRow
                      ? (libraryTrackPlayable(
                          similarPlaybackTrack(publicRow),
                        ) ?? undefined)
                      : undefined,
                  })
          }
        />
        {filter && (
          <GapSelection
            key={gapFilterValue(filter)}
            playlistId={id}
            filter={filter}
            tracks={tracks}
            rows={[...selected.values(), ...gapTracks]}
            onClear={() => {
              tracks?.clear()
              setSelection({ key: selectionKey, rows: new Map() })
            }}
          />
        )}
      </Section>
    </ResultFeedbackScope>
  )
}

/**
 * Playlist type as a group in the header's More menu: Automatic, or one kind
 * the playlist is always shown as. `failed` says the last choice was not
 * saved.
 */
function usePlaylistType(playlist: PlaylistSummary): {
  menu: DetailMenuItem
  feedback?: ButtonFeedback
} {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const detail = useDetailView()
  const update = useMutation({
    mutationFn: (presentation: PlaylistPresentation | null) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/${encodeURIComponent(playlist.id)}/presentation`,
        PlaylistSummarySchema,
        { method: 'PUT', body: JSON.stringify({ presentation }) },
      ),
    onSuccess: (summary) => {
      client.setQueryData<PlaylistDetail>(['playlist', playlist.id], (old) =>
        old ? { ...old, ...summary } : old,
      )
      void client.invalidateQueries({ queryKey: ['playlists'] })
    },
  })
  function choose(presentation: PlaylistPresentation | null) {
    update.mutate(presentation, {
      onSuccess: () => {
        const params = new URLSearchParams(detail.params)
        const view = playlistEntryView(params.get('playlistView'), playlist.id)
        params.delete('view')
        params.set(
          'playlistView',
          playlistEntryViewParam(playlist.id, {
            ...view,
            contents: undefined,
            kinds: undefined,
          }),
        )
        detail.replace(params)
      },
    })
  }
  const current = playlist.presentationOverride ?? null
  return {
    menu: {
      group: 'Playlist type',
      disabled: update.isPending,
      choices: [
        {
          label: 'Automatic',
          checked: current === null,
          onSelect: () => choose(null),
        },
        ...PlaylistPresentationSchema.options.map((value) => ({
          label: playlistPresentationLabels[value],
          checked: current === value,
          onSelect: () => choose(value),
        })),
      ],
    },
    feedback: mutationFeedback(update, {
      pending: 'Saving playlist type…',
      success: 'Playlist type saved',
      error: 'Could not save playlist type',
    }),
  }
}

type SyncRequest = NonNullable<ReturnType<typeof playlistSyncRequest>>

function useRemoveAddition(playlistId: string) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  return useMutation({
    mutationFn: async (additionId: string) => {
      const result = await fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/${encodeURIComponent(playlistId)}/pending-additions/${encodeURIComponent(additionId)}`,
        PendingAdditionUndoSchema,
        { method: 'DELETE' },
      )
      if (result.kept)
        throw new Error('Sync has already attempted this addition.')
    },
    onSettled: () => invalidatePlaylists(client),
  })
}

function usePlaylistSyncJob(playlistId: string) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({
        queryKey: ['playlist', playlistId],
        exact: true,
      }),
      client.invalidateQueries({ queryKey: ['playlists'] }),
      client.invalidateQueries({ queryKey: ['jobs'] }),
      client.invalidateQueries({ queryKey: ['job-activity'] }),
    ])
  const queue = useMutation({
    mutationFn: ({
      path,
      body,
      destination,
    }: SyncRequest & { destination?: SpotifyPlaylistImportDestination }) =>
      fetchApiData(apiBaseUrl, path, EnrichmentResultSchema, {
        method: 'POST',
        body: JSON.stringify({ ...body, destination }),
      }),
    onSettled: refresh,
  })
  const batch = useJobBatch(
    apiBaseUrl,
    queue.data?.queued ? queue.data.batchId : undefined,
  )

  const stop = useMutation({
    mutationFn: async (job: NonNullable<PlaylistSummary['sync']['job']>) => {
      const result = await dispatchJobCancellation(
        [{ id: job.jobId, status: job.status }],
        true,
        (input) =>
          fetchApiData(
            apiBaseUrl,
            '/api/v1/scrape/jobs/cancel',
            BulkCancelJobsResultSchema,
            { method: 'POST', body: JSON.stringify(input) },
          ),
        () => {},
      )
      const failure = result.results.find(
        (entry) => entry.status !== 'cancelled',
      )
      if (failure)
        throw new Error(failure.message ?? 'The sync job was not cancelled.')
    },
    onSettled: refresh,
  })
  return { queue, batch, stop }
}

const duplicateLabels: Record<PlaylistDuplicatePolicy, string> = {
  skip: 'Skip duplicates',
  again: 'Add again',
  ask: 'Ask each time',
}

/**
 * Sync in Sources. An imported Spotify playlist or Liked Songs has its
 * schedule and Sync now. Outside the library, a public playlist has its own
 * read limit and sync mode. Imports require a complete Spotify listing.
 */
function PlaylistSyncPanel({
  playlist,
  publicSource,
}: {
  playlist: PlaylistSummary
  /** The playlist's public source, when it is read through one. */
  publicSource?: ReturnType<typeof usePublicPlaylist>
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const { sync } = playlist
  const publicSettings = publicSource?.data?.syncSettings
  // The summary decides; how the playlist was opened never does.
  const isPublic =
    publicPlaylistSyncable(playlist) &&
    publicSource !== undefined &&
    (publicSource.data === undefined ||
      publicSource.data.source.platform === 'spotify')
  const control = isPublic ? (publicSource?.sourceControl ?? null) : null
  const request = playlistSyncRequest(playlist)
  const imported = !isPublic || playlist.source === 'spotify'
  const priorJob = useRef<string | undefined>(undefined)
  async function updateSummary(summary: PlaylistSummary) {
    client.setQueryData<PlaylistDetail>(['playlist', playlist.id], (old) =>
      old ? { ...old, ...summary } : old,
    )
    await client.invalidateQueries({ queryKey: ['playlists'] })
  }
  const schedule = useMutation({
    mutationFn: (value: PlaylistSyncSchedule) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/${encodeURIComponent(playlist.id)}/sync-schedule`,
        PlaylistSummarySchema,
        { method: 'PUT', body: JSON.stringify({ schedule: value }) },
      ),
    onSuccess: updateSummary,
  })
  const { queue, batch, stop } = usePlaylistSyncJob(playlist.id)
  const duplicates = useMutation({
    mutationFn: (duplicatePolicy: PlaylistDuplicatePolicy) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/${encodeURIComponent(playlist.id)}/duplicate-policy`,
        PlaylistSummarySchema,
        { method: 'PUT', body: JSON.stringify({ duplicatePolicy }) },
      ),
    onSuccess: updateSummary,
  })
  const pending = useQuery({
    queryKey: ['playlist', playlist.id, 'pending-additions'],
    enabled: sync.syncable && playlist.source === 'spotify',
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/${encodeURIComponent(playlist.id)}/pending-additions`,
        PendingAdditionsSchema,
        { signal },
      ),
    ...detailQuery,
  })
  const notSent =
    pending.data?.additions.filter((row) => row.state === 'not-sent').length ??
    0
  const unlisted = pending.data?.additions.filter((row) => !row.trackId) ?? []
  const remove = useRemoveAddition(playlist.id)
  if (!sync.syncable && !isPublic && !publicSettings)
    return (
      <Section title="Sync">
        <p className="ds-help">This playlist is not synced from Spotify.</p>
      </Section>
    )
  const { job } = sync
  const active = playlistJobActive(job)
  const progress = job
    ? (playlistJobActivityLabel(job) ??
      (job.activity ? null : playlistJobProgress(job.progress)))
    : null
  const refused = queue.data?.queued === 0
  const scheduleFeedback = mutationFeedback(schedule, {
    pending: 'Saving schedule…',
    success: 'Schedule saved',
    error: 'Schedule save failed',
  })
  const receiptJob =
    job &&
    (active || (queue.isSuccess && !refused && job.jobId !== priorJob.current))
      ? job
      : null
  const scheduleError = schedule.isError ? errorMessage(schedule.error, '') : ''
  const queueWarning = queue.isError
    ? errorMessage(queue.error, '')
    : refused
      ? queue.data?.warnings.join(' ')
      : undefined
  const syncFeedback: ButtonFeedback | undefined = queue.isPending
    ? {
        phase: 'pending',
        label: imported ? 'Requesting sync…' : 'Requesting import…',
      }
    : queue.isError || refused
      ? {
          phase: 'failed',
          label: imported
            ? 'Sync request failed · retry'
            : 'Import request failed · retry',
        }
      : undefined
  const syncBusy = queue.isPending || batch?.active || active
  const refreshFeedback: ButtonFeedback | undefined =
    control?.reading === 'pending' && !syncBusy
      ? { phase: 'pending', label: 'Requesting refresh…' }
      : undefined
  const eligible =
    !isPublic ||
    Boolean(
      control?.providers.some(
        (source) =>
          source.provider === control.chosen &&
          source.provider !== 'soundcharts' &&
          !source.unavailableReason,
      ),
    )
  const importLabel = playlist.inLibrary ? 'Import tracks' : 'Import playlist'
  const syncLabel = imported ? 'Sync now' : importLabel
  const verifiedPublicSource =
    publicSource?.complete &&
    !publicSource.data?.snapshot?.pauseReason &&
    publicSource.data?.snapshot?.provider ===
      publicSource.data?.selectedProvider
  const importAction = (
    <PlaylistImportButton
      pending={queue.isPending}
      title={
        publicSettings && !verifiedPublicSource
          ? 'Complete a full refresh before importing.'
          : eligible || !control
            ? undefined
            : 'Select Social Fetch or Groundsocial to import.'
      }
      disabled={
        !request ||
        !eligible ||
        Boolean(control?.writing) ||
        syncBusy ||
        Boolean(publicSettings && (!verifiedPublicSource || control?.reading))
      }
      feedback={syncFeedback}
      description={
        playlist.inLibrary
          ? `Add eligible tracks from “${playlist.name}” to your library. Unavailable tracks will be skipped.`
          : playlist.name
      }
      onImport={async (destination) => {
        if (!request) return
        priorJob.current = job?.jobId
        await queue.mutateAsync({ ...request, destination })
      }}
    >
      {importLabel}
    </PlaylistImportButton>
  )
  if (publicSource?.data && publicSettings)
    return (
      <PublicPlaylistSyncPanel
        key={playlist.id}
        data={publicSource.data}
        settings={publicSettings}
        playlist={publicSource}
        importAction={isPublic && !imported ? importAction : undefined}
        importBusy={syncBusy}
        importStatus={
          isPublic &&
          !imported && (
            <>
              {(batch || job) && (
                <Facts
                  items={[
                    {
                      label: 'Latest import',
                      value:
                        batch && !receiptJob ? (
                          <JobBatchReceipt
                            batch={batch}
                            name="Import playlist"
                          />
                        ) : (
                          <JobStatusIndicator
                            provider={job?.provider}
                            job={job}
                            name="Import playlist"
                          />
                        ),
                    },
                  ]}
                />
              )}
              {progress && <span className="ds-muted">{progress}</span>}
              {(queueWarning ||
                (job?.status === 'failed' && job.errorMessage)) && (
                <Notice tone="danger">
                  {queueWarning ?? job?.errorMessage}
                </Notice>
              )}
            </>
          )
        }
      />
    )
  const actions = (
    <>
      {isPublic ? (
        control && <PublicPlaylistSourceSelect control={control} />
      ) : (
        <>
          <Select
            aria-label="Schedule"
            title={scheduleFeedback?.label}
            aria-busy={schedule.isPending || undefined}
            aria-invalid={schedule.isError || undefined}
            value={
              schedule.isPending
                ? (schedule.variables ?? sync.schedule)
                : sync.schedule
            }
            disabled={schedule.isPending || duplicates.isPending}
            onChange={(event) => {
              const parsed = PlaylistSyncScheduleSchema.safeParse(
                event.target.value,
              )
              if (parsed.success) schedule.mutate(parsed.data)
            }}
          >
            {PlaylistSyncScheduleSchema.options.map((value) => (
              <option key={value} value={value}>
                {youtubeScheduleLabels[value]}
              </option>
            ))}
          </Select>
          {playlist.acceptsAdditions && (
            <Select
              aria-label="Duplicates"
              aria-busy={duplicates.isPending || undefined}
              aria-invalid={duplicates.isError || undefined}
              disabled={schedule.isPending || duplicates.isPending}
              value={
                duplicates.isPending
                  ? duplicates.variables
                  : (sync.duplicatePolicy ?? 'skip')
              }
              onChange={(event) => {
                const policy = PlaylistDuplicatePolicySchema.safeParse(
                  event.target.value,
                )
                if (policy.success) duplicates.mutate(policy.data)
              }}
            >
              {PlaylistDuplicatePolicySchema.options.map((policy) => (
                <option key={policy} value={policy}>
                  {duplicateLabels[policy]}
                </option>
              ))}
            </Select>
          )}
          <span className="sr-only" role="status">
            {scheduleFeedback?.label}
          </span>
        </>
      )}
      {isPublic && (
        <Button
          type="button"
          disabled={!control?.canRefresh || syncBusy}
          feedback={refreshFeedback}
          aria-label="Refresh"
          onClick={() => control?.refresh()}
        >
          Refresh
        </Button>
      )}
      {isPublic &&
        control?.reading &&
        control.reading !== 'pending' &&
        publicSource?.data?.job &&
        publicSource.data.job.jobId !== job?.jobId && (
          <JobStatusIndicator
            provider={publicSource.data.selectedProvider}
            job={publicSource.data.job}
            name="Refresh playlist"
          />
        )}
      {!imported ? (
        importAction
      ) : (
        <Button
          type="button"
          disabled={
            !request || !eligible || Boolean(control?.writing) || syncBusy
          }
          feedback={syncFeedback}
          aria-label={syncLabel}
          title={
            eligible || !control
              ? undefined
              : 'Select Social Fetch or Groundsocial to import.'
          }
          onClick={() => {
            if (!request) return
            priorJob.current = job?.jobId
            queue.mutate(request)
          }}
        >
          {syncLabel}
        </Button>
      )}
      {job && active && !isPublic && (
        <ConfirmAction
          question="Stop the sync job?"
          details="Unsent additions stay pending. Tracks already sent stay on Spotify."
          confirmLabel="Stop"
          confirmVariant="danger"
          disabled={stop.isPending}
          feedback={mutationFeedback(stop, {
            pending: 'Stopping…',
            success: 'Sync stopped',
            error: 'Stop unconfirmed',
          })}
          onConfirm={() => stop.mutate(job)}
        >
          Stop
        </ConfirmAction>
      )}
    </>
  )
  return (
    <Section
      title="Sync"
      className="dtl-playlist-contents"
      aside={
        // A public source's three controls wrap on a phone like any section's.
        isPublic ? actions : <span className="ds-actions">{actions}</span>
      }
    >
      <p className="ds-help">
        {playlist.acceptsAdditions
          ? 'Sync reads the playlist from Spotify, adds its tracks to your library and sends the tracks added here.'
          : 'Sync adds playlist tracks to your library.'}
        {isPublic &&
          (imported
            ? ' Refresh and Sync now read the playlist through the selected source, which can use its credits.'
            : ' Refresh reads the playlist through the selected source, which can use its credits. Import playlist uses a listing from the last day when there is one.')}
      </p>
      {publicSource?.failure}
      {scheduleError && <Notice tone="danger">{scheduleError}</Notice>}
      {queueWarning && <Notice tone="danger">{queueWarning}</Notice>}
      {duplicates.isError && (
        <Notice tone="danger">
          {errorMessage(
            duplicates.error,
            'Could not save the duplicate setting.',
          )}
        </Notice>
      )}
      {stop.isError && (
        <Notice tone="danger">
          {errorMessage(stop.error, 'Could not stop the sync.')}
        </Notice>
      )}
      {remove.isError && (
        <Notice tone="danger">
          {errorMessage(remove.error, 'Could not remove the addition.')}
        </Notice>
      )}
      {pending.isError && (
        <Notice tone="danger">Could not load pending additions.</Notice>
      )}
      <Facts
        items={[
          { label: 'Last checked', value: formatDateTime(sync.lastCheckedAt) },
          {
            label: 'Contents stored',
            value: formatDateTime(playlist.importedAt),
          },
          ...(playlist.acceptsAdditions || sync.pendingAdditions || notSent
            ? [
                {
                  label: 'Pending additions',
                  value: [
                    formatCount(sync.pendingAdditions ?? 0),
                    notSent ? `${formatCount(notSent)} not sent` : null,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                },
              ]
            : []),
          ...(!active && !isPublic
            ? [
                {
                  label: 'Next sync',
                  value: playlistNextSync(sync),
                },
              ]
            : []),
          {
            label: playlist.acceptsAdditions ? 'Latest sync' : 'Latest import',
            value:
              batch && !receiptJob ? (
                <JobBatchReceipt batch={batch} name="Import playlist" />
              ) : (
                <JobStatusIndicator
                  provider={job?.provider}
                  job={job}
                  name="Import playlist"
                />
              ),
          },
          ...(job?.finishedAt
            ? [{ label: 'Finished', value: formatDateTime(job.finishedAt) }]
            : []),
        ]}
      />
      {unlisted.map((row) => (
        <Notice
          key={row.id}
          action={
            row.canRemove && (
              <Button
                size="xs"
                disabled={remove.isPending}
                onClick={() => remove.mutate(row.id)}
              >
                Remove from this playlist
              </Button>
            )
          }
        >
          {row.title ?? row.spotifyTrackId ?? row.spotifyAlbumId} ·{' '}
          {row.state === 'not-sent' ? row.error : 'Pending'}
        </Notice>
      ))}
      {job && active && !job.activity && job.progress?.totalPages ? (
        <div aria-label="Import progress">
          <Progress
            done={job.progress.pagesRead}
            total={job.progress.totalPages}
          />
        </div>
      ) : (
        progress && <span className="ds-muted">{progress}</span>
      )}
      {job?.status === 'failed' && job.errorMessage && (
        <Notice tone="danger">{job.errorMessage}</Notice>
      )}
    </Section>
  )
}

/**
 * The playlist's art, kind, name, facts, figures and Spotify logo. A list
 * row holds them all; the play pair, actions, the public snapshot's figures
 * and the scrobbles figure's link to Listening come with the API's record.
 */
function PlaylistDetailHeader({
  publicSource,
  playlist,
  figures = [],
  listening,
  play,
  actions,
  loadedTrackCount,
}: {
  publicSource?: SoundchartsPlaylist['source']
  playlist: Pick<
    PlaylistPlaceholder,
    | 'id'
    | 'artworkUrl'
    | 'presentation'
    | 'name'
    | 'source'
    | 'ownerName'
    | 'inLibrary'
    | 'albumCount'
    | 'trackCount'
    | 'durationSec'
    | 'spotifyUrl'
  >
  /** Figures after scrobbles and last played. */
  figures?: readonly StatItem[]
  listening?: ListeningTabLink
  play?: ReactNode
  actions?: ReactNode
  loadedTrackCount?: number
}) {
  const headerFigures = useScrobbleFigures(
    'playlist',
    playlist.id,
    figures,
    listening,
  )
  const sourceLabel = publicSource
    ? soundchartsPlatformLabels[publicSource.platform]
    : playlistSourceLabel(playlist.source)
  const url = publicSource?.sourceUrl ?? playlist.spotifyUrl
  return (
    <DetailHeader
      art={
        <DetailArt
          src={playlist.artworkUrl}
          fallback={<ListMusic className="ds-i" aria-hidden="true" />}
        />
      }
      kind={playlistPresentationLabels[playlist.presentation]}
      title={playlist.name}
      by={
        [
          sourceLabel ? `from ${sourceLabel}` : null,
          playlist.ownerName ? `by ${playlist.ownerName}` : null,
        ]
          .filter(Boolean)
          .join(' · ') || undefined
      }
      facts={[
        playlist.inLibrary === false ? 'Outside library' : null,
        ...(playlist.presentation === 'albums'
          ? [
              formatItemCount(playlist.albumCount, {
                one: 'album',
                other: 'albums',
              }),
            ]
          : []),
        playlist.presentation === 'tracks' || playlist.trackCount > 0 ? (
          <>
            {formatItemCount(playlist.trackCount, {
              one: 'track',
              other: 'tracks',
            })}
            {loadedTrackCount !== undefined &&
              ` · ${formatCount(loadedTrackCount)} loaded`}
          </>
        ) : null,
        playlist.durationSec > 0
          ? formatPlaylistDuration(playlist.durationSec)
          : null,
      ]}
      figures={headerFigures}
      play={play}
      links={
        url && (
          <ServiceIconLinks
            links={[
              {
                provider: publicSource?.platform ?? 'spotify',
                label: publicSource
                  ? soundchartsPlatformLabels[publicSource.platform]
                  : 'Spotify',
                url,
              },
            ]}
            itemTitle={playlist.name}
          />
        )
      }
      actions={actions}
    />
  )
}

/** The Coverage tab's figures; a list row holds them all. */
function playlistStats(
  playlist: Pick<PlaylistPlaceholder, 'albumCount' | 'linkedTrackCount'>,
  publicSnapshot: boolean,
) {
  return [
    {
      label: publicSnapshot ? 'albums' : 'library albums',
      value: formatCount(playlist.albumCount),
    },
    { label: 'linked tracks', value: formatCount(playlist.linkedTrackCount) },
  ]
}

/**
 * A playlist's header: play pair, Spotify logo and More, with Playlist type
 * in More. `searchTracks` adds Filter tracks, which reveals the search of a
 * public snapshot's own track list.
 */
function PlaylistHeader({
  snapshot,
  playlist,
  presentation,
  listening,
  searchTracks,
}: {
  snapshot?: ReturnType<typeof usePublicPlaylist>
  playlist: PlaylistDetail
  presentation: BrowseView
  listening: ListeningTabLink
  searchTracks?: () => void
}) {
  const type = usePlaylistType(playlist)
  const stored = playlist.inLibrary && snapshot?.data?.snapshot
  const library = useCatalogLibraryAddition({
    id: playlist.id,
    kind: 'playlist',
    title: playlist.name,
    inLibrary: playlist.inLibrary ?? true,
  })
  return (
    <>
      <PlaylistDetailHeader
        playlist={playlist}
        publicSource={snapshot?.data?.source}
        figures={snapshot?.figures}
        listening={listening}
        loadedTrackCount={
          snapshot?.data?.snapshot && !snapshot.complete
            ? (snapshot.data.snapshot.loaded ?? snapshot.items.length)
            : undefined
        }
        play={
          <PlaylistPlayButton
            playlist={playlist}
            total={
              stored
                ? (stored.loaded ?? stored.total)
                : snapshot
                  ? snapshot.data?.snapshot?.limited && snapshot.savedLoaded
                    ? snapshot.items.length
                    : (snapshot.data?.snapshot?.total ?? 0)
                  : playlist.items.totalCount
            }
            snapshot={stored || undefined}
            captured={stored ? undefined : snapshot?.playable}
            capturedComplete={
              snapshot?.complete ||
              Boolean(snapshot?.data?.snapshot?.limited && snapshot.savedLoaded)
            }
            compact={false}
            presentation={presentation}
          />
        }
        actions={
          <>
            {library.error}
            {playlist.inLibrary !== false && (
              <ImportedPlaylistLocation playlist={playlist} />
            )}
            <DetailActionsSpacer />
            <DetailMore
              crumb={{ title: playlist.name }}
              feedback={library.addition?.feedback ?? type.feedback}
              items={[
                ...(library.addition
                  ? [libraryAddMenuItem(library.addition)]
                  : []),
                ...(searchTracks
                  ? [{ label: 'Filter tracks', onSelect: searchTracks }]
                  : []),
                type.menu,
              ]}
            />
          </>
        }
      />
    </>
  )
}

/**
 * The detail before the API's record arrives: the header, figures and
 * description of the playlist's list row, with the entries
 * loading or failed. Nothing here writes or plays: the play pair, the
 * library action, More, the tabs and the sync state come with the record.
 */
function PlaylistPlaceholderView({
  playlist,
  failed,
  retry,
}: {
  playlist: PlaylistPlaceholder
  failed: boolean
  retry: () => Promise<unknown>
}) {
  usePlaceholderCrumb({ title: playlist.name })
  return (
    <article className="dtl-detail">
      {failed && (
        <CreatorDetailState partial retry={retry} subject="playlist" />
      )}
      <PlaylistDetailHeader playlist={playlist} />
      {playlist.description && (
        <Section title="About">
          <p className="dtl-text">{playlist.description}</p>
        </Section>
      )}
      {!failed && (
        <CreatorDetailState partial pending retry={retry} subject="playlist" />
      )}
    </article>
  )
}

export default function PlaylistDetailView({
  publicSource,
  id,
  tab,
  onTabChange,
  addFilter,
}: {
  publicSource?: boolean
  id: string
  tab: PlaylistTab
  onTabChange: (tab: PlaylistTab) => void
  /**
   * Adds a filter to the Browse page behind the inspector, keeping it open;
   * without it the filter menu offers only Show in Tracks or Albums.
   */
  addFilter?: (filter: BrowseFilter) => void
}) {
  const client = useQueryClient()
  const detail = useDetailView()
  const article = useRef<HTMLElement>(null)
  const [focusSearch, setFocusSearch] = useState(false)
  useEffect(() => {
    if (!focusSearch || tab !== 'overview') return
    const frame = requestAnimationFrame(() => {
      const field =
        article.current?.querySelector<HTMLInputElement>('.ds-toolbar input')
      if (shouldAutoFocusText()) field?.focus()
      else field?.scrollIntoView({ block: 'nearest' })
      setFocusSearch(false)
    })
    return () => cancelAnimationFrame(frame)
  }, [focusSearch, tab])
  const summary = usePlaylistSummary(id)
  const showSnapshot = summary.data
    ? !!summary.data.publicSnapshot ||
      Boolean(publicSource && !summary.data.source && !summary.data.inLibrary)
    : !!publicSource
  // An imported public playlist keeps its source in Sources. Neither kind
  // reads the playlist by itself: Load tracks and Refresh do.
  const publicSync = showSnapshot || !!summary.data?.sync.publicImport
  const savedPublic = showSnapshot && summary.data?.inLibrary === true
  const snapshot = usePublicPlaylist(
    summary.data?.id ?? id,
    publicSync,
    showSnapshot && (!savedPublic || tab === 'coverage'),
  )
  const placeholder = useDetailPlaceholder(
    playlistPlaceholder,
    id,
    summary.data === undefined,
  )
  const view = playlistEntryView(detail.params.get('playlistView'), id)
  const defaultContents = showSnapshot
    ? (summary.data?.presentationOverride ?? 'tracks')
    : (summary.data?.presentation ?? 'tracks')
  const canSwitch = Boolean(
    summary.data &&
    (defaultContents === 'albums'
      ? summary.data.trackCount
      : summary.data.albumCount),
  )
  const contents = canSwitch
    ? (view.contents ?? (view.kinds?.length ? 'tracks' : defaultContents))
    : defaultContents
  const [savedPresentation, setPresentation] = useNestedMediaView(
    `playlist-${contents}`,
    contents === 'albums' ? 'grid' : 'table',
  )
  const presentation = parseBrowseView(
    detail.params.get('view'),
    savedPresentation,
  )
  const active = playlistJobActive(summary.data?.sync.job)
  const wasActive = useRef(active)
  useEffect(() => {
    if (wasActive.current && !active) void invalidatePlaylists(client)
    wasActive.current = active
  }, [active, client])

  if (!summary.data)
    return placeholder ? (
      <PlaylistPlaceholderView
        playlist={placeholder}
        failed={summary.isError}
        retry={() => summary.refetch()}
      />
    ) : (
      <CreatorDetailState
        pending={summary.isPending}
        retry={() => summary.refetch()}
        subject="playlist"
      />
    )
  const source = showSnapshot ? snapshot.data?.source : undefined
  const current = showSnapshot ? snapshot.data?.snapshot : undefined
  const playlist: PlaylistDetail = source
    ? {
        ...summary.data,
        name: savedPublic ? summary.data.name : source.name,
        description: source.description ?? summary.data.description,
        ownerName: source.curator ?? summary.data.ownerName,
        artworkUrl: source.artworkUrl ?? summary.data.artworkUrl,
        importedAt: current?.observedAt ?? summary.data.importedAt,
        presentation: defaultContents,
        trackCount:
          current?.total ?? source.trackCount ?? summary.data.trackCount,
      }
    : summary.data
  const genres = source?.genres ?? []
  const evidence = snapshot.data
    ? publicPlaylistSourceBlocks(snapshot.data)
    : undefined
  const filtered = gapFilter(detail.params.get(GAP_FILTER_PARAM), id)
  const listeningParams = new URLSearchParams(detail.params)
  listeningParams.set('tab', 'listening')
  return (
    <article ref={article} className="dtl-detail">
      {summary.isRefetchError && (
        <CreatorDetailState
          stale
          retry={() => summary.refetch()}
          subject="playlist"
        />
      )}
      <PlaylistHeader
        snapshot={showSnapshot ? snapshot : undefined}
        key={playlist.id}
        playlist={playlist}
        presentation={presentation}
        listening={{
          href: detail.workspaceHref(listeningParams),
          onOpen: () => onTabChange('listening'),
        }}
        searchTracks={
          showSnapshot && contents === 'tracks' && !filtered
            ? () => {
                setFocusSearch(true)
                onTabChange('overview')
              }
            : undefined
        }
      />
      <PlaylistDetailTabs
        music
        explore
        label="Playlist details"
        value={tab}
        onChange={(value) => {
          const parsed = PlaylistTabSchema.safeParse(value)
          if (parsed.success) onTabChange(parsed.data)
        }}
      >
        <TabsContent value="overview">
          {showSnapshot && (snapshot.failure ?? snapshot.status)}
          {(playlist.description || genres.length > 0) && (
            <Section title="About">
              {playlist.description && (
                <p className="dtl-text">{playlist.description}</p>
              )}
              {genres.length > 0 && (
                <Pills wrap label="Genres">
                  {genres.map((genre) => (
                    <Pill key={genre}>{genre}</Pill>
                  ))}
                </Pills>
              )}
            </Section>
          )}
          {showSnapshot &&
          contents === 'tracks' &&
          !filtered &&
          !(savedPublic && current) ? (
            <PublicPlaylistTracks
              playlist={snapshot}
              name={playlist.name}
              onSettings={() => onTabChange('sources')}
            />
          ) : (
            <Suspense fallback={<Skeleton />}>
              <PlaylistEntries
                publicSource={showSnapshot}
                snapshot={savedPublic ? snapshot : undefined}
                onSettings={() => onTabChange('sources')}
                playlist={playlist}
                contents={contents}
                canSwitch={canSwitch}
                presentation={presentation}
                onPresentationChange={setPresentation}
                addFilter={addFilter}
              />
            </Suspense>
          )}
        </TabsContent>
        <PlaylistExploreTab
          albums={contents === 'albums'}
          target={{
            kind: showSnapshot ? 'public-playlist' : 'playlist',
            id: playlist.id,
          }}
          name={playlist.name}
          firstPlaylist={
            !showSnapshot && playlist.acceptsAdditions
              ? { source: 'spotify', playlist }
              : undefined
          }
        />
        <TabsContent value="listening">
          <ListeningTrend kind="playlist" id={playlist.id} />
        </TabsContent>
        <TabsContent value="coverage">
          {showSnapshot && (snapshot.failure ?? snapshot.status)}
          <Section flush>
            <Stats
              items={[
                ...playlistStats(playlist, showSnapshot),
                ...(showSnapshot ? snapshot.coverageStats : []),
              ]}
            />
          </Section>
          {showSnapshot && !current && !snapshot.loading ? (
            <Notice>Load tracks to see coverage.</Notice>
          ) : showSnapshot && current?.limited ? (
            <Notice
              action={
                <Button size="xs" onClick={() => onTabChange('sources')}>
                  Review full sync
                </Button>
              }
            >
              A full refresh is needed to see coverage for the entire playlist.
            </Notice>
          ) : showSnapshot && (current?.complete === false || !current) ? (
            <Notice>Coverage is available after all tracks load.</Notice>
          ) : (
            <PlaylistCoverage
              publicSource={showSnapshot}
              id={playlist.id}
              subject={coverageSubject(
                detail.params.get(COVERAGE_SUBJECT_PARAM),
              )}
              onSubjectChange={(subject) =>
                detail.replace(coverageSubjectParams(detail.params, subject))
              }
              onShowGap={(provider, gap) =>
                detail.replace(
                  gapFilterParams(detail.params, id, {
                    gap,
                    provider: provider.provider,
                  }),
                )
              }
            />
          )}
        </TabsContent>
        <TabsContent value="sources">
          <ProviderSources
            rows={
              source
                ? [
                    {
                      id: source.platform,
                      label: soundchartsPlatformLabels[source.platform],
                      identifier:
                        source.platform === 'spotify'
                          ? (spotifyPlaylistId(source.sourceUrl) ??
                            spotifyPlaylistId(playlist.spotifyUrl) ??
                            undefined)
                          : undefined,
                      updatedAt: current?.observedAt,
                      blocks: evidence,
                      links: source.sourceUrl
                        ? [
                            {
                              provider: source.platform,
                              label: soundchartsPlatformLabels[source.platform],
                              url: source.sourceUrl,
                            },
                          ]
                        : undefined,
                    },
                  ]
                : [
                    {
                      id:
                        playlist.source ??
                        (playlist.spotifyUrl ? 'spotify' : 'legacy'),
                      label:
                        playlist.source === 'spotify' || playlist.spotifyUrl
                          ? 'Spotify'
                          : playlistSourceLabel(playlist.source),
                      identifier:
                        spotifyPlaylistId(playlist.spotifyUrl) ?? undefined,
                      updatedAt: playlist.importedAt ?? undefined,
                      blocks: evidence,
                      links: playlist.spotifyUrl
                        ? [
                            {
                              provider: 'spotify',
                              label: 'Spotify',
                              url: playlist.spotifyUrl,
                            },
                          ]
                        : undefined,
                    },
                  ]
            }
          />
          <CatalogDiscoveries kind="playlist" id={playlist.id} />
          <PlaylistSyncPanel
            playlist={summary.data}
            publicSource={publicSync ? snapshot : undefined}
          />
        </TabsContent>
      </PlaylistDetailTabs>
    </article>
  )
}
