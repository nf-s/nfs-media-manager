'use client'

import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import {
  PlaylistProviderSchema,
  PublicPlaylistLimitSchema,
  PublicPlaylistSyncSettingsSchema,
  SoundchartsIdSchema,
  SoundchartsPlaylistSchema,
  SoundchartsSnapshotEntriesSchema,
  type PlaylistProvider,
  type PublicPlaylistSyncSettings,
  type SoundchartsPlaylist,
  type SoundchartsPlaylistEntry,
} from '@repo/schemas/soundcharts'
import { PlaylistSyncScheduleSchema } from '@repo/schemas/tracks'
import { Facts, KeyValues, Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { JobStatusIndicator } from './job-indicator'
import { Select } from '@repo/ui/components/ds/toolbar'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { usePhoneWidth } from '@/hooks/useGridDensity'
import { fetchApiData } from '@/utils/api'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import { providerLabel } from '@/utils/field-provenance'
import { youtubeScheduleLabels } from '@/utils/youtube'
import { libraryTrackPlayable } from '@/utils/playback'
import {
  similarBrowseRow,
  similarPlaybackTrack,
  type PublicPlaylistBrowseItem,
} from '@/utils/similar-track-browse'
import type { DetailMenuItem } from './action-menu'
import {
  LibraryAdditionFailures,
  useCatalogLibraryAddition,
} from './catalog-detail'
import { useDetailView } from './detail-inspector-context'
import { DetailLink } from './detail-link'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'
import { soundchartsPlaylistPlatform } from './public-playlist-appearances'
import { ReadButton } from './read-button'
import {
  soundchartsReadKey,
  soundchartsReadOptions,
} from './soundcharts-refresh'

const SimilarTrack = lazy(async () => ({
  default: (await import('./similar-items')).SimilarTrack,
}))
const SimilarTrackBrowser = lazy(async () => ({
  default: (await import('./track-browser')).SimilarTrackBrowser,
}))

export function publicPlaylistSeed(params: URLSearchParams) {
  return SoundchartsIdSchema.safeParse(params.get('seedTrackId')).data
}

function browseItem(
  entry: SoundchartsPlaylistEntry,
  provider: PlaylistProvider,
): PublicPlaylistBrowseItem {
  const { track } = entry
  const native = provider !== 'soundcharts'
  return {
    playlistEntryKey: entry.key,
    playlistDateAdded: entry.dateAdded ?? null,
    title: track?.title ?? entry.title ?? 'Track unavailable',
    artists:
      native && entry.artists?.length
        ? entry.artists
        : native && entry.artist
          ? [entry.artist]
          : track?.artists.length
            ? track.artists
            : entry.artist
              ? [entry.artist]
              : [],
    artworkUrl: track?.artworkUrl ?? entry.artworkUrl,
    durationSec: track?.durationSec ?? entry.durationSec,
    ...(native ? { occurrence: entry, occurrenceProvider: provider } : {}),
    sourceResponseId: entry.responseId,
    sourceJobId: entry.responseJobId,
    releaseDate: track?.releaseDate ?? null,
    version: null,
    code: track?.isrc ?? null,
    matchReview: entry.matchReview,
    track: track ?? undefined,
    playbackSpotifyTrackId: track?.playbackSpotifyTrackId,
    state: track?.inLibrary
      ? 'library'
      : track?.spotifyTrackId
        ? 'spotify'
        : 'unsearched',
    library: null,
    libraryMatch: entry.libraryMatch ?? null,
    spotify: null,
    genres: [],
    genreArtist: null,
    genreSource: null,
    genreEvidence: null,
  }
}

function loadingListing(job: SoundchartsPlaylist['job']) {
  return job?.status === 'queued' || job?.status === 'running'
}

function failedListing(job: SoundchartsPlaylist['job']) {
  return job?.status === 'failed' || job?.status === 'cancelled'
}

type PlaylistReadAction = 'load' | 'more' | 'sync' | 'full' | 'select'

/**
 * The stored copy of a public playlist. Opening it never reads the playlist
 * from its source: a playlist with no stored copy waits for `load`, and a
 * stale one for `refresh`, since either can queue a long, paid read. It only
 * follows a read that is already running.
 */
export function usePublicPlaylist(id: string, enabled: boolean) {
  const detail = useDetailView()
  const client = useQueryClient()
  const { apiBaseUrl } = useConfig()
  const seed = publicPlaylistSeed(detail.params)
  const base = `/api/v1/soundcharts/playlists/${encodeURIComponent(id)}/snapshot`
  const path = seed
    ? `${base}?${new URLSearchParams({ seedTrackId: seed })}`
    : base
  const key = soundchartsReadKey(apiBaseUrl, path)
  const query = useQuery({
    ...soundchartsReadOptions(apiBaseUrl, path, SoundchartsPlaylistSchema),
    enabled,
    refetchInterval: ({ state }) =>
      loadingListing(state.data?.job ?? null) ? 3000 : false,
  })
  const {
    mutate,
    isPending,
    variables,
    error,
    data: submitted,
  } = useMutation({
    ...detailNetwork,
    scope: { id: `${apiBaseUrl}${base}` },
    mutationFn: ({
      path,
      provider,
      refresh,
      joinJobId,
      action,
      limit,
    }: {
      path: string
      provider?: PlaylistProvider
      refresh?: boolean
      joinJobId?: string
      action?: PlaylistReadAction
      limit?: number | null
    }) => {
      const [base, query] = path.split('?')
      const params = new URLSearchParams(query)
      if (provider) params.set('provider', provider)
      if (refresh) params.set('refresh', 'true')
      if (joinJobId) params.set('joinJobId', joinJobId)
      if (action) params.set('action', action)
      if (limit !== undefined)
        params.set('limit', limit === null ? 'all' : String(limit))
      const url = params.size ? `${base}?${params}` : path
      return fetchApiData(apiBaseUrl, url, SoundchartsPlaylistSchema, {
        method: 'POST',
        signal: detailRequestSignal(undefined, 120_000),
      })
    },
    onSuccess: async (result, { path: requestPath, provider, action }) => {
      const target = soundchartsReadKey(apiBaseUrl, requestPath)
      await client.cancelQueries({ queryKey: target, exact: true })
      client.setQueryData<SoundchartsPlaylist>(target, (current) =>
        current &&
        current.job?.jobId === result.job?.jobId &&
        (current.job?.finishedAt ||
          (current.snapshot?.jobId === result.snapshot?.jobId &&
            (current.snapshot?.loaded ?? 0) >
              (result.snapshot?.loaded ?? 0))) &&
        loadingListing(result.job)
          ? current
          : result,
      )
      if (provider || action)
        await client.invalidateQueries({
          predicate: ({ queryKey }) =>
            queryKey[0] === 'soundcharts' &&
            queryKey[1] === apiBaseUrl &&
            typeof queryKey[2] === 'string' &&
            queryKey[2].split('?')[0] === requestPath.split('?')[0] &&
            queryKey[2] !== requestPath &&
            queryKey.length === 3,
        })
    },
  })
  const data = enabled ? query.data : undefined
  const job = data?.job ?? null
  const writing = isPending && variables?.path === path
  const switching =
    writing &&
    !!variables?.provider &&
    variables.provider !== data?.selectedProvider
  const submitError = variables?.path === path ? error : null
  const failedSwitch = submitError ? variables?.provider : undefined
  const chosen =
    (writing ? variables?.provider : undefined) ??
    data?.selectedProvider ??
    (data?.syncSettings ? 'soundcharts' : undefined)
  const chosenReason = data?.providers?.find(
    ({ provider }) => provider === chosen,
  )?.unavailableReason
  const attempted = useRef(new Set<string>())
  const attemptKey = JSON.stringify([path, data?.selectedProvider, job?.jobId])
  // Joining a read already running queues nothing.
  useEffect(() => {
    if (
      !data?.configured ||
      !data.joinRequired ||
      !data.job?.jobId ||
      !query.isSuccess ||
      writing ||
      attempted.current.has(attemptKey)
    )
      return
    attempted.current.add(attemptKey)
    mutate({ path, joinJobId: data.job.jobId })
  }, [data, query.isSuccess, writing, attemptKey, mutate, path])

  const first = data?.snapshot
  const version = first?.jobId
  const shownProvider = first?.provider ?? 'soundcharts'
  const loaded = first?.loaded
  const published = first != null && first.complete !== false
  const previous = useRef<{
    id: string
    version?: string
    published: boolean
  } | null>(null)
  useEffect(() => {
    if (!data) return
    if (
      published &&
      previous.current?.id === id &&
      (!previous.current.published || previous.current.version !== version)
    ) {
      // Coverage queries share the playlist prefix.
      void client.invalidateQueries({ queryKey: ['playlist', id] })
    }
    previous.current = { id, version, published }
  }, [client, id, version, data, published])
  const rest = useInfiniteQuery({
    ...detailNetwork,
    queryKey: [...key, 'entries', shownProvider, version],
    enabled: !switching && !!version && first?.nextOffset != null,
    initialPageParam: first?.nextOffset ?? 0,
    retry: false,
    queryFn: async ({ pageParam, signal }) => {
      if (!version) throw new Error('Missing snapshot version')
      const params = new URLSearchParams({ version, offset: String(pageParam) })
      const result = await fetchApiData(
        apiBaseUrl,
        `${base}/entries?${params}`,
        SoundchartsSnapshotEntriesSchema,
        { signal: detailRequestSignal(signal) },
      )
      if (
        result.jobId !== version ||
        result.provider !== shownProvider ||
        (result.nextOffset != null && result.nextOffset <= pageParam)
      )
        throw new Error('Playlist version changed')
      if (!result.entries.length) throw new Error('Missing snapshot entries')
      return result
    },
    getNextPageParam: (page, _pages, offset) => {
      if (loaded === undefined) return page.nextOffset
      const next = offset + page.entries.length
      return next < loaded ? next : undefined
    },
  })
  const { fetchNextPage, hasNextPage, isFetching, isError } = rest
  useEffect(() => {
    if (
      enabled &&
      !switching &&
      version &&
      hasNextPage &&
      !isFetching &&
      !isError
    )
      void fetchNextPage()
  }, [
    enabled,
    switching,
    version,
    hasNextPage,
    isFetching,
    isError,
    fetchNextPage,
  ])
  const items = useMemo(
    () =>
      first
        ? [
            ...first.entries,
            ...(rest.data?.pages.flatMap((page) => page.entries) ?? []),
          ].map((entry) => browseItem(entry, shownProvider))
        : [],
    [first, rest.data, shownProvider],
  )
  const playable = useMemo(
    () =>
      items.map((item) =>
        libraryTrackPlayable(similarPlaybackTrack(similarBrowseRow(item))),
      ),
    [items],
  )
  const complete =
    !!first &&
    !first.limited &&
    first.complete !== false &&
    items.length === first.total
  const savedLoaded =
    !!first &&
    (first.limited || first.complete !== false) &&
    items.length === (first.loaded ?? first.total) &&
    !rest.isError
  const subscribers =
    data?.source.subscriberCount ?? data?.placement?.subscriberCount
  const provider = providerLabel(chosen ?? 'soundcharts')
  const progress = loadingListing(job)
  const retained =
    first &&
    chosen !== undefined &&
    (chosen !== shownProvider ||
      (failedSwitch && failedSwitch !== shownProvider) ||
      (first.jobId !== job?.jobId &&
        (writing || progress || submitError || failedListing(job))))
      ? `Showing tracks from ${providerLabel(shownProvider)}.`
      : null
  const refresh = () => {
    attempted.current.add(attemptKey)
    mutate(
      data?.syncSettings ? { path, action: 'sync' } : { path, refresh: true },
    )
  }
  /** The first read of a playlist with no stored copy. */
  const load = (limit?: number | null) => {
    attempted.current.add(attemptKey)
    mutate(
      data?.syncSettings
        ? {
            path,
            action: 'load',
            limit: limit === undefined ? data.syncSettings.limit : limit,
          }
        : { path },
    )
  }
  const canRetry = failedSwitch
    ? data?.providers?.some(
        ({ provider, unavailableReason }) =>
          provider === failedSwitch && !unavailableReason,
      )
    : data?.configured && !chosenReason
  function retry() {
    if (
      variables?.path === path &&
      !variables.joinJobId &&
      (submitError ||
        (failedListing(job) && submitted?.job?.jobId === job?.jobId))
    ) {
      mutate(variables)
    } else if (data?.syncSettings && !first) {
      load()
    } else refresh()
  }
  const jobLink = job && (
    <JobStatusIndicator
      provider={data?.selectedProvider ?? 'soundcharts'}
      job={job}
      name={`Read playlist from ${provider}`}
    />
  )
  const reading = writing || (progress && !failedSwitch)
  const canRead = !!data?.configured && !chosenReason && !progress && !writing
  /** The read in progress: requested, then its job's state. */
  const readPhase: 'pending' | 'queued' | 'running' | null = writing
    ? 'pending'
    : progress
      ? job?.status === 'queued'
        ? 'queued'
        : 'running'
      : null
  const failure =
    query.isError && !failedSwitch ? (
      <Notice
        tone="danger"
        action={
          <ReadButton size="xs" read={query.refetch}>
            Retry
          </ReadButton>
        }
      >
        {errorMessage(query.error, 'Could not read playlist snapshot.')}{' '}
        {retained}
      </Notice>
    ) : !reading && (submitError || failedListing(job)) ? (
      <Notice
        tone="attention"
        action={
          canRetry && (
            <Button size="xs" onClick={retry}>
              Retry
            </Button>
          )
        }
      >
        {data?.selectedProvider
          ? `Could not load tracks from ${failedSwitch ? providerLabel(failedSwitch) : provider}.`
          : 'Could not refresh playlist snapshot.'}{' '}
        {submitError
          ? errorMessage(submitError, 'The request failed.')
          : job?.errorMessage}{' '}
        {retained} {jobLink}
      </Notice>
    ) : null
  return {
    data,
    items,
    playable,
    complete,
    savedLoaded,
    load: canRead ? load : undefined,
    loadMore:
      data?.syncSettings &&
      canRead &&
      savedLoaded &&
      first?.limited &&
      first.loaded !== undefined &&
      first.loaded < first.total &&
      chosen === shownProvider &&
      first.canResume !== false
        ? () => mutate({ path, action: 'more' })
        : undefined,
    sourceControl:
      data && chosen && (data.providers?.length || data.syncSettings)
        ? {
            providers: data.providers ?? [],
            chosen,
            writing,
            canRefresh: canRead,
            reading: readPhase,
            refresh,
            full: () => mutate({ path, action: 'full' }),
            select: (provider: PlaylistProvider) => {
              if (
                provider === chosen ||
                writing ||
                !data.providers?.some(
                  (option) =>
                    option.provider === provider && !option.unavailableReason,
                )
              )
                return
              attempted.current.add(JSON.stringify([path, provider]))
              mutate(
                data.syncSettings
                  ? { path, provider, action: 'select' }
                  : { path, provider },
              )
            },
          }
        : null,
    /** Figures for the header. */
    figures:
      subscribers != null
        ? [{ label: 'subscribers', value: formatCount(subscribers) }]
        : [],
    /** Figures for the top of Coverage, once every track has loaded. */
    coverageStats: complete
      ? [
          {
            label: 'in library',
            value: formatCount(
              items.filter((item) => item.track?.inLibrary).length,
            ),
          },
          {
            label: 'playable',
            value: formatCount(playable.filter(Boolean).length),
          },
        ]
      : [],
    status:
      !enabled || failure ? null : reading ? (
        <Notice
          action={
            progress &&
            (!variables?.provider ||
              variables.provider === data?.selectedProvider)
              ? jobLink
              : null
          }
        >
          {progress
            ? `Tracks from ${provider}`
            : data?.selectedProvider
              ? `Loading tracks from ${provider}…`
              : 'Checking Soundcharts for playlist snapshot…'}{' '}
          {retained}
        </Notice>
      ) : chosenReason || retained ? (
        <Notice>
          {chosenReason} {retained}
        </Notice>
      ) : null,
    /** A failed read, shown with the source in Sources. */
    failure: enabled ? failure : null,
    more: rest.isError ? (
      <Notice
        tone="danger"
        action={
          <ReadButton
            size="xs"
            read={() =>
              rest.isFetchNextPageError ? rest.fetchNextPage() : rest.refetch()
            }
          >
            Retry
          </ReadButton>
        }
      >
        Could not load the remaining tracks.
      </Notice>
    ) : null,
    loading: query.isPending || writing || progress,
  }
}

/**
 * The service that reads the playlist, in the Sync section where an imported
 * Spotify playlist has its schedule. Choosing one saves it for this playlist.
 */
export function PublicPlaylistSourceSelect({
  control,
  disabled,
}: {
  control: NonNullable<ReturnType<typeof usePublicPlaylist>['sourceControl']>
  disabled?: boolean
}) {
  const reasonsId = useId()
  const reasons = control.providers.flatMap(
    ({ provider, unavailableReason }) =>
      unavailableReason
        ? [`${providerLabel(provider)}: ${unavailableReason}`]
        : [],
  )
  return (
    <>
      <Select
        className="max-w-full"
        aria-label="Source"
        aria-describedby={reasons.length ? reasonsId : undefined}
        aria-busy={control.writing || undefined}
        value={control.chosen}
        disabled={control.writing || disabled}
        onChange={(event) => {
          const { success, data } = PlaylistProviderSchema.safeParse(
            event.target.value,
          )
          if (success) control.select(data)
        }}
      >
        {control.providers.map(({ provider, unavailableReason }) => (
          <option
            key={provider}
            value={provider}
            disabled={Boolean(unavailableReason)}
            title={unavailableReason ?? undefined}
          >
            {providerLabel(provider)}
            {provider === 'soundcharts' && ' (known matches only)'}
            {unavailableReason && ' · unavailable'}
          </option>
        ))}
      </Select>
      {reasons.length > 0 && (
        <span className="sr-only" id={reasonsId}>
          {reasons.join(' ')}
        </span>
      )}
    </>
  )
}

/**
 * Add to Library of the playlist's tracks, keyed by the playlist so their
 * failures show above its list.
 */
export function publicPlaylistAdditionKey(playlistId: string) {
  return ['add-public-playlist-track', playlistId]
}

/**
 * A snapshot or Explore track with a catalog ID: outside the library its
 * More menu offers Add to Library and Add to playlist….
 */
export function CatalogPlaylistTrack({
  title,
  listKey,
  ...row
}: ComponentProps<typeof SimilarTrack> & {
  detailId: string
  title: string
  listKey?: readonly unknown[]
}) {
  const library = useCatalogLibraryAddition({
    id: row.detailId,
    kind: 'track',
    title,
    inLibrary: row.inLibrary,
    listKey: listKey ?? publicPlaylistAdditionKey(row.seedId),
  })
  return (
    <SimilarTrack
      {...row}
      detailId={library.savedId}
      inLibrary={!library.addition}
      addition={library.addition}
    />
  )
}

/**
 * What a first read of the playlist would load and through which service,
 * so its size and cost show before it is started.
 */
function notLoaded(data: SoundchartsPlaylist) {
  const count = data.source.trackCount ?? data.placement?.reportedCount
  const tracks =
    count == null
      ? ''
      : `${formatItemCount(count, { one: 'track', other: 'tracks' })}. `
  return `${tracks}Load tracks reads the playlist through ${providerLabel(data.selectedProvider ?? 'soundcharts')}, which can use its credits.`
}

function playlistTotal(data: SoundchartsPlaylist) {
  return (
    data.snapshot?.total ??
    data.source.trackCount ??
    data.placement?.reportedCount
  )
}

function creditEstimate(
  provider: PlaylistProvider | undefined,
  tracks: number | null | undefined,
) {
  const pageSize = provider === 'social-fetch' ? 50 : 100
  if (tracks == null) return `1 credit per ${pageSize} tracks`
  return formatItemCount(Math.max(1, Math.ceil(tracks / pageSize)), {
    one: 'credit',
    other: 'credits',
  })
}

function readCount(data: SoundchartsPlaylist, limit: number | null) {
  const total = playlistTotal(data)
  return limit === null ? total : Math.min(limit, total ?? limit)
}

function TrackLimitSelect({
  data,
  limit,
  onChange,
  disabled,
  label,
}: {
  data: SoundchartsPlaylist
  limit: number | null
  onChange: (limit: number | null) => void
  disabled?: boolean
  label: string
}) {
  const total = playlistTotal(data)
  const highest = Math.min(10_000, Math.max(100, limit ?? 0, total ?? 10_000))
  return (
    <Select
      aria-label={label}
      value={limit ?? 'all'}
      disabled={disabled}
      onChange={(event) => {
        const parsed = PublicPlaylistLimitSchema.nullable().safeParse(
          event.target.value === 'all' ? null : Number(event.target.value),
        )
        if (parsed.success) onChange(parsed.data)
      }}
    >
      {Array.from({ length: Math.floor(highest / 100) }, (_, index) => {
        const count = (index + 1) * 100
        return (
          <option key={count} value={count}>
            First {formatCount(count)}
          </option>
        )
      })}
      <option value="all">All tracks</option>
    </Select>
  )
}

function PublicPlaylistLoad({
  playlist,
  data,
  savedLimit,
  onSettings,
}: {
  playlist: ReturnType<typeof usePublicPlaylist>
  data: SoundchartsPlaylist
  savedLimit: number | null
  onSettings: () => void
}) {
  const [limit, setLimit] = useState(savedLimit)
  const count = readCount(data, limit)
  const provider = data.selectedProvider ?? 'soundcharts'
  return (
    <State
      title="Tracks not loaded"
      action={
        <>
          <div className="ds-actions dtl-wrap">
            <TrackLimitSelect
              label="Tracks to load"
              data={data}
              limit={limit}
              onChange={setLimit}
            />
            <Button
              disabled={!playlist.load}
              onClick={() => playlist.load?.(limit)}
            >
              Load tracks
            </Button>
          </div>
          <p className="ds-help">
            {limit === null
              ? 'Reads the entire playlist and shows the newest additions first.'
              : 'Reads from the top of the playlist and shows the newest additions first. New tracks further down can be missed.'}
          </p>
          <Button size="sm" variant="link" onClick={onSettings}>
            Sync settings
          </Button>
        </>
      }
    >
      {providerLabel(provider)} · {provider === 'soundcharts' && 'about '}
      {creditEstimate(provider, count)}
      {count != null &&
        ` for ${formatItemCount(count, { one: 'track', other: 'tracks' })}`}
    </State>
  )
}

export function PublicPlaylistSyncPanel({
  playlist,
  data,
  settings,
  importAction,
  importBusy,
  importStatus,
}: {
  playlist: ReturnType<typeof usePublicPlaylist>
  data: SoundchartsPlaylist
  settings: PublicPlaylistSyncSettings
  importAction?: ReactNode
  importBusy?: boolean
  importStatus?: ReactNode
}) {
  const client = useQueryClient()
  const { apiBaseUrl } = useConfig()
  const savedKey = JSON.stringify(settings)
  const [edit, setEdit] = useState<{
    savedKey: string
    settings: PublicPlaylistSyncSettings
  } | null>(null)
  const draft = edit?.savedKey === savedKey ? edit.settings : settings
  const dirty = JSON.stringify(draft) !== savedKey
  const control = playlist.sourceControl
  const provider = data.selectedProvider ?? 'soundcharts'
  const count = readCount(data, draft.limit)
  const total = playlistTotal(data)
  const snapshot = data.snapshot
  const loaded = snapshot?.loaded ?? snapshot?.total
  const settingsPath = `/api/v1/soundcharts/playlists/${encodeURIComponent(data.source.playlistId)}/sync-settings`
  const save = useMutation({
    ...detailNetwork,
    mutationFn: (value: PublicPlaylistSyncSettings) =>
      fetchApiData(apiBaseUrl, settingsPath, PublicPlaylistSyncSettingsSchema, {
        method: 'PUT',
        body: JSON.stringify(value),
        signal: detailRequestSignal(),
      }),
    onSuccess: async (syncSettings) => {
      const prefix = `/api/v1/soundcharts/playlists/${encodeURIComponent(data.source.playlistId)}/snapshot`
      const match = {
        predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
          queryKey.length === 3 &&
          queryKey[0] === 'soundcharts' &&
          queryKey[1] === apiBaseUrl &&
          typeof queryKey[2] === 'string' &&
          queryKey[2].split('?')[0] === prefix,
      }
      await client.cancelQueries(match)
      client.setQueriesData<SoundchartsPlaylist>(match, (current) =>
        current ? { ...current, syncSettings } : current,
      )
      await client.invalidateQueries(match)
    },
  })
  const update = (value: Partial<PublicPlaylistSyncSettings>) => {
    setEdit({ savedKey, settings: { ...draft, ...value } })
    save.reset()
  }
  const busy = importBusy || save.isPending || Boolean(control?.reading)
  const saveFeedback = mutationFeedback(save, {
    pending: 'Saving settings…',
    success: 'Settings saved',
    error: 'Settings save failed',
  })
  return (
    <Section
      title="Sync"
      className="dtl-playlist-contents"
      aside={
        <>
          <Button
            disabled={
              !control?.canRefresh ||
              busy ||
              dirty ||
              Boolean(snapshot?.pauseReason && settings.mode === 'new')
            }
            aria-label="Refresh"
            onClick={() => control?.refresh()}
          >
            Refresh
          </Button>
          {importAction}
        </>
      }
    >
      {playlist.failure}
      {playlist.status}
      {importStatus}
      <div className="ds-actions dtl-wrap">
        {control && control.providers.length > 1 && (
          <label className="ds-field">
            <span className="ds-label">Source</span>
            <PublicPlaylistSourceSelect
              control={control}
              disabled={importBusy || save.isPending || dirty}
            />
          </label>
        )}
        <label className="ds-field">
          <span className="ds-label">Track limit</span>
          <TrackLimitSelect
            label="Track limit"
            data={data}
            limit={draft.limit}
            disabled={busy}
            onChange={(limit) => update({ limit })}
          />
        </label>
      </div>
      <div className="ds-actions dtl-wrap">
        <label className="ds-field">
          <span className="ds-label">Sync mode</span>
          <Select
            aria-label="Sync mode"
            value={draft.mode}
            disabled={busy}
            onChange={(event) => {
              if (event.target.value === 'new' || event.target.value === 'full')
                update({ mode: event.target.value })
            }}
          >
            <option value="new">New tracks only</option>
            <option value="full">Full sync</option>
          </Select>
        </label>
        <label className="ds-field">
          <span className="ds-label">Schedule</span>
          <Select
            aria-label="Schedule"
            value={draft.schedule}
            disabled={busy}
            onChange={(event) => {
              const parsed = PlaylistSyncScheduleSchema.safeParse(
                event.target.value,
              )
              if (parsed.success) update({ schedule: parsed.data })
            }}
          >
            {PlaylistSyncScheduleSchema.options.map((schedule) => (
              <option key={schedule} value={schedule}>
                {youtubeScheduleLabels[schedule]}
              </option>
            ))}
          </Select>
        </label>
      </div>
      <p className="ds-help">
        {draft.mode === 'new'
          ? 'Stop when saved tracks match. Keeps older tracks and won’t detect removals or changes further down.'
          : `Read all tracks, including moves and removals. About ${creditEstimate(provider, total)} per sync.`}
      </p>
      {draft.mode === 'new' && (
        <p className="ds-help">
          {count != null
            ? `Check up to ${formatCount(count)} tracks per sync · ${provider === 'soundcharts' ? 'about' : 'up to'} `
            : 'Check all tracks per sync · '}
          {creditEstimate(provider, count)}. If there’s no match, pause for
          review.
        </p>
      )}
      {draft.schedule !== 'off' && (
        <p className="ds-help">
          Each scheduled check uses {providerLabel(provider)} credits.
        </p>
      )}
      {dirty && (
        <p className="ds-help">
          Save settings before refreshing or changing source.
        </p>
      )}
      <div className="ds-actions dtl-wrap">
        <Button
          disabled={busy || !dirty}
          feedback={saveFeedback}
          onClick={() => save.mutate(draft)}
        >
          Save settings
        </Button>
        <span className="sr-only" role="status">
          {saveFeedback?.label}
        </span>
      </div>
      {save.isError && (
        <Notice tone="danger">
          {errorMessage(save.error, 'Could not save sync settings.')}
        </Notice>
      )}
      {snapshot && loaded != null ? (
        <Facts
          items={[
            {
              label: 'Tracks saved',
              value: `${formatCount(loaded)} of ${formatCount(snapshot.total)}`,
            },
            { label: 'Last checked', value: formatDate(snapshot.observedAt) },
          ]}
        />
      ) : (
        <p className="ds-help">Load tracks before the first sync.</p>
      )}
      {snapshot?.pauseReason && (
        <Notice tone="attention">{snapshot.pauseReason}</Notice>
      )}
      {!snapshot && importAction && (
        <p className="ds-help">Load all tracks before importing.</p>
      )}
      {snapshot &&
        (snapshot.limited || snapshot.pauseReason) &&
        importAction && (
          <p className="ds-help">
            Import playlist requires the whole playlist. Complete a full refresh
            before importing.
          </p>
        )}
      {(snapshot?.limited || snapshot?.pauseReason) && (
        <div className="ds-actions dtl-wrap">
          <Button
            disabled={busy || dirty || !control?.canRefresh}
            onClick={() => control?.full()}
          >
            Full refresh
          </Button>
          <span className="ds-help">
            Read all tracks · about {creditEstimate(provider, total)}.
          </span>
        </div>
      )}
    </Section>
  )
}

export function PublicPlaylistTracks({
  playlist,
  name,
  onSettings,
}: {
  playlist: ReturnType<typeof usePublicPlaylist>
  name: string
  onSettings: () => void
}) {
  const detail = useDetailView()
  const mobile = usePhoneWidth()
  const { items, data } = playlist
  const snapshot = data?.snapshot
  if (!data) return playlist.loading ? <Skeleton /> : null
  if (!snapshot)
    return playlist.loading ? (
      <Skeleton />
    ) : data.syncSettings ? (
      <PublicPlaylistLoad
        key={String(data.syncSettings.limit)}
        data={data}
        playlist={playlist}
        savedLimit={data.syncSettings.limit}
        onSettings={onSettings}
      />
    ) : (
      <State
        title="Tracks not loaded"
        action={
          playlist.load && (
            <Button onClick={() => playlist.load?.()}>Load tracks</Button>
          )
        }
      >
        {playlist.load
          ? notLoaded(data)
          : !data.configured &&
            !data.providers &&
            'Soundcharts is unavailable.'}
      </State>
    )
  const id = data.source.playlistId
  const loaded = snapshot.loaded ?? snapshot.total
  const remaining = Math.max(0, snapshot.total - loaded)
  const nextCount = Math.min(100, remaining)
  return (
    <Section title="Tracks" flush>
      <LibraryAdditionFailures mutationKey={publicPlaylistAdditionKey(id)} />
      {data.syncSettings && (
        <>
          {snapshot.pauseReason && (
            <Notice
              tone="attention"
              action={
                <Button size="xs" onClick={onSettings}>
                  Review full sync
                </Button>
              }
            >
              {snapshot.pauseReason}
            </Notice>
          )}
          <div className="ds-actions dtl-wrap">
            {snapshot.limited &&
              snapshot.canResume !== false &&
              remaining > 0 && (
                <Button
                  disabled={!playlist.loadMore}
                  onClick={playlist.loadMore}
                >
                  Load next {formatCount(nextCount)}
                </Button>
              )}
            {snapshot.limited &&
              (snapshot.canResume === false || remaining === 0) &&
              !snapshot.pauseReason && (
                <Button onClick={onSettings}>Review full sync</Button>
              )}
            <Button
              disabled={
                !playlist.sourceControl?.canRefresh ||
                Boolean(
                  snapshot.pauseReason && data.syncSettings.mode === 'new',
                )
              }
              onClick={() => playlist.sourceControl?.refresh()}
            >
              Sync now
            </Button>
            <Button size="sm" variant="link" onClick={onSettings}>
              Sync settings
            </Button>
          </div>
          {snapshot.limited && (
            <p className="ds-help">
              {formatCount(loaded)} of {formatCount(snapshot.total)} tracks
              {snapshot.canResume !== false &&
                remaining > 0 &&
                ` · about ${creditEstimate(snapshot.provider ?? data.selectedProvider, nextCount)} for the next page.`}
              {(snapshot.canResume === false || remaining === 0) &&
                ' · A full refresh is needed to verify the whole playlist.'}
            </p>
          )}
        </>
      )}
      <Suspense fallback={<Skeleton />}>
        <SimilarTrackBrowser
          playlist={{
            name,
            href: detail.workspaceHref(detail.params),
            twoLineRows: Boolean(mobile && data.providers?.length),
          }}
          seedId={id}
          items={items}
          readAt={null}
          count={(visible) => (
            <>
              {(visible !== snapshot.total || !playlist.complete) &&
                `${formatCount(visible)} of `}
              {formatItemCount(snapshot.total, {
                one: 'track',
                other: 'tracks',
              })}
            </>
          )}
          end={null}
        >
          {(options) => {
            const { detailId, track, item } = options.row
            const evidence: DetailMenuItem[] = []
            if (detailId)
              evidence.push({
                label: 'Appears in',
                detail: { kind: 'track', id: detailId, tab: 'appearances' },
              })
            evidence.push({
              label: 'View source',
              detail: {
                kind: 'job',
                id:
                  ('playlistEntryKey' in item && item.sourceJobId) ||
                  snapshot.jobId,
                tab: 'data',
                view: {
                  jobResponse:
                    ('playlistEntryKey' in item && item.sourceResponseId) ||
                    snapshot.responseId,
                },
              },
            })
            const row = {
              ...options,
              seedId: id,
              inLibrary: !!track.inLibrary,
              showArtistWithTitle: Boolean(mobile && data.providers?.length),
              evidence,
            }
            return detailId ? (
              <CatalogPlaylistTrack
                {...row}
                detailId={detailId}
                title={track.title}
              />
            ) : (
              <SimilarTrack {...row} detailId={undefined} />
            )
          }}
        </SimilarTrackBrowser>
      </Suspense>
      {playlist.more}
    </Section>
  )
}

type Receipt = Pick<
  NonNullable<SoundchartsPlaylist['snapshot']>,
  'jobId' | 'responseId' | 'observedAt'
>
function DateEvidence({ receipt }: { receipt: Receipt }) {
  return (
    <>
      {formatDate(receipt.observedAt)} ·{' '}
      <DetailLink
        kind="job"
        id={receipt.jobId}
        tab="data"
        view={{ jobResponse: receipt.responseId }}
      >
        Open response
      </DetailLink>
    </>
  )
}

/**
 * The playlist's source evidence for its row in Sources: the snapshot from
 * the service that read it, and the facts from the service that found it.
 */
export function publicPlaylistSourceBlocks(data: SoundchartsPlaylist) {
  const { source, snapshot, placement } = data
  const subscribers = source.subscriberCount ?? placement?.subscriberCount
  const facts = [
    [
      'Platform',
      soundchartsPlaylistPlatform(source.platform, source.storefront),
    ],
    ['Curator', source.curator],
    ['Type', source.playlistType],
    ['Country', source.countryCode],
    ['Last checked', source.lastCrawledAt && formatDate(source.lastCrawledAt)],
    ['Subscribers', subscribers != null ? formatCount(subscribers) : null],
    ['Genres', source.genres?.join(', ')],
    ['Entered', placement?.enteredAt && formatDate(placement.enteredAt)],
    ['Exited', placement?.exitedAt && formatDate(placement.exitedAt)],
  ]
  const snapshotEvidence = snapshot && {
    label: 'Snapshot',
    value: <DateEvidence receipt={snapshot} />,
  }
  const discovery = providerLabel(source.discoveryProvider ?? 'soundcharts')
  const reader =
    snapshot?.provider && snapshot.provider !== 'soundcharts'
      ? providerLabel(snapshot.provider)
      : discovery
  const separate = reader !== discovery
  return [
    ...(separate && snapshotEvidence
      ? [{ title: reader, content: <KeyValues items={[snapshotEvidence]} /> }]
      : []),
    {
      title: discovery,
      content: (
        <KeyValues
          items={[
            ...facts.flatMap(([label, value]) =>
              label && value ? [{ label, value }] : [],
            ),
            ...(!separate && snapshotEvidence ? [snapshotEvidence] : []),
            ...(source.metadataReceipt
              ? [
                  {
                    label: 'Metadata',
                    value: <DateEvidence receipt={source.metadataReceipt} />,
                  },
                ]
              : []),
            ...(placement
              ? [
                  {
                    label: 'Placement',
                    value: <DateEvidence receipt={placement} />,
                  },
                ]
              : []),
          ]}
        />
      ),
    },
  ]
}
