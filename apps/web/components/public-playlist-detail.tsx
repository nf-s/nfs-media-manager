'use client'

import { lazy, Suspense, useEffect, useId, useMemo, useRef } from 'react'
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import {
  PlaylistProviderSchema,
  SoundchartsIdSchema,
  SoundchartsPlaylistSchema,
  type PlaylistProvider,
  type SoundchartsPlaylist,
  type SoundchartsPlaylistEntry,
} from '@repo/schemas/soundcharts'
import { KeyValues, Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { Status } from '@repo/ui/components/ds/status'
import { Select } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { usePhoneWidth } from '@/hooks/useGridDensity'
import { fetchApiData } from '@/utils/api'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import { providerLabel } from '@/utils/field-provenance'
import { libraryTrackPlayable } from '@/utils/playback'
import {
  similarBrowseRow,
  similarPlaybackTrack,
  type PublicPlaylistBrowseItem,
} from '@/utils/similar-track-browse'
import type { DetailMenuItem } from './action-menu'
import { CatalogLibraryAction } from './catalog-detail'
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
    libraryMatch: null,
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

/** Only the first read can refresh a snapshot. Subsequent reads stay on its saved version. */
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
  const { mutate, isPending, variables, error } = useMutation({
    ...detailNetwork,
    scope: { id: `${apiBaseUrl}${base}` },
    mutationFn: ({
      path,
      provider,
      refresh,
    }: {
      path: string
      provider?: PlaylistProvider
      refresh?: boolean
    }) => {
      const [base, query] = path.split('?')
      const params = new URLSearchParams(query)
      if (provider) params.set('provider', provider)
      if (refresh) params.set('refresh', 'true')
      const url = params.size ? `${base}?${params}` : path
      return fetchApiData(apiBaseUrl, url, SoundchartsPlaylistSchema, {
        method: 'POST',
        signal: detailRequestSignal(undefined, 120_000),
      })
    },
    onSuccess: async (result, { path: requestPath, provider }) => {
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
      if (provider)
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
    (writing ? variables?.provider : undefined) ?? data?.selectedProvider
  const chosenReason = data?.providers?.find(
    ({ provider }) => provider === chosen,
  )?.unavailableReason
  const attempted = useRef(new Set<string>())
  const attemptKey = JSON.stringify([path, data?.selectedProvider])
  useEffect(() => {
    if (
      !data?.configured ||
      (!data.stale && !data.joinRequired) ||
      !query.isSuccess ||
      writing ||
      attempted.current.has(attemptKey) ||
      failedListing(job) ||
      (!data.joinRequired &&
        loadingListing(job) &&
        (data.selectedProvider || job?.status === 'running'))
    )
      return
    attempted.current.add(attemptKey)
    mutate({ path })
  }, [data, query.isSuccess, writing, attemptKey, job, mutate, path])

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
      if (seed) params.set('seedTrackId', seed)
      const result = await fetchApiData(
        apiBaseUrl,
        `${base}?${params}`,
        SoundchartsPlaylistSchema,
        { signal: detailRequestSignal(signal) },
      )
      if (
        result.snapshot?.jobId !== version ||
        (result.snapshot.provider ?? 'soundcharts') !== shownProvider ||
        (result.snapshot.nextOffset != null &&
          result.snapshot.nextOffset <= pageParam)
      )
        throw new Error('Playlist version changed')
      if (!result.snapshot.entries.length)
        throw new Error('Missing snapshot entries')
      return result.snapshot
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
    !!first && first.complete !== false && items.length === first.total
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
    mutate({ path, refresh: true })
  }
  const canRetry = failedSwitch
    ? data?.providers?.some(
        ({ provider, unavailableReason }) =>
          provider === failedSwitch && !unavailableReason,
      )
    : data?.configured && !chosenReason
  function retry() {
    if (failedSwitch) mutate({ path, provider: failedSwitch })
    else refresh()
  }
  const jobLink = job && (
    <DetailLink kind="job" id={job.jobId}>
      View job
    </DetailLink>
  )
  return {
    data,
    items,
    playable,
    complete,
    sourceControl:
      data?.providers?.length && chosen
        ? {
            providers: data.providers,
            chosen,
            writing,
            canRefresh:
              data.configured && !chosenReason && !progress && !writing,
            refresh,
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
              mutate({ path, provider })
            },
          }
        : null,
    stats: [
      ...(subscribers != null
        ? [{ label: 'subscribers', value: formatCount(subscribers) }]
        : []),
      ...(complete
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
        : []),
    ],
    status: !enabled ? null : query.isError && !failedSwitch ? (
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
    ) : writing || (progress && !failedSwitch) ? (
      <Notice
        action={
          !variables?.provider || variables.provider === data?.selectedProvider
            ? jobLink
            : null
        }
      >
        <Status state={job?.status === 'queued' ? 'queued' : 'running'}>
          {data?.selectedProvider
            ? `Loading tracks from ${provider}…`
            : 'Checking Soundcharts for playlist snapshot…'}
        </Status>{' '}
        {retained}
      </Notice>
    ) : submitError || failedListing(job) ? (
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
    ) : chosenReason || retained ? (
      <Notice>
        {chosenReason} {retained}
      </Notice>
    ) : null,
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

export function PublicPlaylistSourceControls({
  control,
}: {
  control: ReturnType<typeof usePublicPlaylist>['sourceControl']
}) {
  const reasonsId = useId()
  if (!control) return null
  const reasons = control.providers.flatMap(
    ({ provider, unavailableReason }) =>
      unavailableReason
        ? [`${providerLabel(provider)}: ${unavailableReason}`]
        : [],
  )
  return (
    <>
      <label className="max-w-full">
        Source{' '}
        <Select
          className="max-w-full"
          aria-describedby={reasons.length ? reasonsId : undefined}
          value={control.chosen}
          disabled={control.writing}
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
      </label>
      {reasons.length > 0 && (
        <span className="sr-only" id={reasonsId}>
          {reasons.join(' ')}
        </span>
      )}
      <Button
        type="button"
        size="xs"
        onClick={control.refresh}
        disabled={!control.canRefresh}
      >
        Refresh
      </Button>
    </>
  )
}

export function PublicPlaylistTracks({
  playlist,
  name,
}: {
  playlist: ReturnType<typeof usePublicPlaylist>
  name: string
}) {
  const detail = useDetailView()
  const mobile = usePhoneWidth()
  const { items, data } = playlist
  const snapshot = data?.snapshot
  if (!data) return playlist.loading ? <Skeleton /> : null
  if (!snapshot)
    return playlist.loading ? (
      <Skeleton />
    ) : (
      <State title="No stored snapshot">
        {!data.configured && !data.providers && 'Soundcharts is unavailable.'}
      </State>
    )
  const id = data.source.playlistId
  return (
    <Section title="Tracks" flush>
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
                id: snapshot.jobId,
                tab: 'data',
                view: {
                  jobResponse:
                    ('playlistEntryKey' in item && item.sourceResponseId) ||
                    snapshot.responseId,
                },
              },
            })
            return (
              <SimilarTrack
                {...options}
                seedId={id}
                detailId={detailId}
                inLibrary={!!track.inLibrary}
                showArtistWithTitle={Boolean(mobile && data.providers?.length)}
                libraryAction={
                  detailId && (
                    <CatalogLibraryAction
                      kind="track"
                      id={detailId}
                      title={track.title}
                      inLibrary={!!track.inLibrary}
                      inline
                    />
                  )
                }
                evidence={evidence}
              />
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

export function PublicPlaylistSources({ data }: { data: SoundchartsPlaylist }) {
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
  const native = snapshot?.provider && snapshot.provider !== 'soundcharts'
  return (
    <>
      {native && snapshotEvidence && (
        <Section title={providerLabel(snapshot.provider ?? 'soundcharts')}>
          <KeyValues items={[snapshotEvidence]} />
        </Section>
      )}
      <Section title="Soundcharts">
        <KeyValues
          items={[
            ...facts.flatMap(([label, value]) =>
              label && value ? [{ label, value }] : [],
            ),
            ...(!native && snapshotEvidence ? [snapshotEvidence] : []),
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
      </Section>
    </>
  )
}
