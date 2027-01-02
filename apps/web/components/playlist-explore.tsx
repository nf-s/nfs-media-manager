'use client'

import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  PlaylistExploreSchema,
  PlaylistMatchJobsSchema,
  PlaylistMatchQuoteSchema,
  type PlaylistExplore,
  type PlaylistExploreSource,
  type PlaylistMatchQuote,
} from '@repo/schemas/playlist-explore'
import {
  similarItemKey,
  SIMILAR_LOOKUP_ROW_LIMIT,
  type SimilarProvider,
} from '@repo/schemas/tidal'
import { Segmented } from '@repo/ui/components/ds/segmented'
import { PlaylistOverlaps } from './playlist-overlaps'
import { PlaylistLists } from './playlist-lists'
import { PlaylistAlbums } from './playlist-albums'
import { playlistTabReset } from '@/utils/playlist-links'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { FilterLine } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import {
  playlistExploreCost,
  playlistExplorePage,
  playlistExploreRows,
  playlistExploreSize,
} from '@/utils/playlist-explore'
import { PLAYLIST_SYNC_POLL_MS } from '@/utils/playlist-sync'
import {
  exploreLookupCost,
  type ExploreEvidence,
} from '@/utils/similar-explore'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import { LibraryAdditionFailures } from './catalog-detail'
import { useDetailView } from './detail-inspector-context'
import { JobStatusIndicator } from './job-indicator'
import { errorMessage } from './lastfm-sync'
import {
  FirstPlaylistContext,
  type PlaylistDestination,
} from './library-playlist-picker'
import { useConfig } from './providers'
import { CatalogPlaylistTrack } from './public-playlist-detail'
import { ReadButton } from './read-button'
import {
  ExploreEvidenceDetails,
  isActiveSimilarJob,
  SimilarTrack,
} from './similar-items'
import { SimilarTrackBrowser } from './track-browser'

export type PlaylistExploreProps = {
  target: {
    kind: 'playlist' | 'public-playlist' | 'library-playlist'
    id: string
  }
  name: string
  firstPlaylist?: PlaylistDestination
  albums?: boolean
  tracksOnly?: boolean
}

function reading(data: PlaylistExplore | undefined) {
  return (
    isActiveSimilarJob(data?.tidal.job) || isActiveSimilarJob(data?.lastfm.job)
  )
}

function matching(data: PlaylistExplore | undefined) {
  return data?.matchJobs?.some(isActiveSimilarJob) ?? false
}

function ReadStatus({
  provider,
  source,
}: {
  provider: 'tidal' | 'lastfm'
  source: PlaylistExploreSource
}) {
  const { job, progress } = source
  if (!job) return null
  const name = provider === 'tidal' ? 'TIDAL' : 'Last.fm'
  return (
    <span className="ds-actions">
      {name}
      <JobStatusIndicator
        provider={provider}
        name={`Read ${name} lists`}
        job={job}
        count={
          progress
            ? `${formatCount(progress.done)} of ${formatCount(progress.total)}`
            : undefined
        }
      />
    </span>
  )
}

export function PlaylistExploreControls({
  data,
  busy,
  onRead,
  pending,
}: {
  data: PlaylistExplore
  busy: boolean
  pending?: Record<SimilarProvider, boolean>
  onRead: (provider: SimilarProvider) => void
}) {
  const { tidal, lastfm } = data
  const overBudget = lastfm.budget && lastfm.missing > lastfm.budget.remaining
  return (
    <>
      <FilterLine>
        <span className="ds-help">{playlistExploreCost(data)}</span>
        {(['tidal', 'lastfm'] as const).map((provider) => (
          <span className="ds-actions" key={provider}>
            <Button
              size="xs"
              disabled={
                busy ||
                pending?.[provider] ||
                isActiveSimilarJob(data[provider].job) ||
                !data[provider].missing ||
                (provider === 'lastfm' && Boolean(overBudget))
              }
              onClick={() => onRead(provider)}
            >
              {provider === 'tidal' ? 'Read TIDAL' : 'Read Last.fm'}
            </Button>
            <ReadStatus provider={provider} source={data[provider]} />
          </span>
        ))}
      </FilterLine>
      {overBudget && (
        <Notice>
          These lists need more Last.fm requests than are left this month.
        </Notice>
      )}
      {[tidal, lastfm].map(({ job }) =>
        job?.status === 'failed' && job.errorMessage ? (
          <Notice key={job.jobId} tone="danger">
            {job.errorMessage}
          </Notice>
        ) : null,
      )}
    </>
  )
}

export function PlaylistMatchCost({ quote }: { quote: PlaylistMatchQuote }) {
  const { skips } = quote
  const reasons = [
    skips.matched &&
      `${formatCount(skips.matched)} already matched or in the playlist`,
    skips.core && `${formatCount(skips.core)} in Core`,
    skips.pending && `${formatCount(skips.pending)} pending`,
    skips.recent &&
      formatItemCount(skips.recent, {
        one: 'recent miss',
        other: 'recent misses',
      }),
    skips.ambiguous &&
      formatItemCount(skips.ambiguous, {
        one: 'ambiguous library match',
        other: 'ambiguous library matches',
      }),
    skips.unavailable &&
      `${formatCount(skips.unavailable)} without search details`,
    skips.duplicate &&
      formatItemCount(skips.duplicate, {
        one: 'duplicate',
        other: 'duplicates',
      }),
  ].filter(Boolean)
  return (
    <>
      <p>
        {formatItemCount(quote.rows, {
          one: 'unplayable suggestion',
          other: 'unplayable suggestions',
        })}{' '}
        in ranks 1–{formatCount(SIMILAR_LOOKUP_ROW_LIMIT)}, before filters and
        sorting.
      </p>
      {reasons.length > 0 && (
        <p className="ds-help">Skipped {reasons.join(' · ')}</p>
      )}
      <p>{exploreLookupCost(quote)}</p>
      {quote.rows > 0 && (
        <p className="ds-help">
          Up to{' '}
          {formatItemCount(quote.catalogueMax, {
            one: 'catalogue request',
            other: 'catalogue requests',
          })}
          {quote.sonovault > 0 ? ' including Spotify fallback' : ''}, plus
          authentication. Quote valid for five minutes.
        </p>
      )}
    </>
  )
}

function usePlaylistMatchAction({
  data,
  busy,
  path,
  queryKey,
}: {
  data: PlaylistExplore | undefined
  busy: boolean
  path: string
  queryKey: readonly string[]
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const plan = useMutation({
    mutationFn: () =>
      fetchApiData(
        apiBaseUrl,
        `${path}/lookup/plan`,
        PlaylistMatchQuoteSchema,
        { method: 'POST' },
      ),
    retry: false,
  })
  const confirm = useMutation({
    mutationFn: (quote: PlaylistMatchQuote) =>
      fetchApiData(apiBaseUrl, `${path}/lookup`, PlaylistMatchJobsSchema, {
        method: 'POST',
        body: JSON.stringify(quote),
      }),
    retry: false,
    onSuccess: (matchJobs) => {
      client.setQueriesData<PlaylistExplore>(
        { queryKey },
        (saved) => saved && { ...saved, matchJobs },
      )
      plan.reset()
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey })
    },
  })
  if (!data) return null
  const quote = plan.data
  const disabled =
    busy ||
    reading(data) ||
    matching(data) ||
    confirm.isPending ||
    plan.isPending
  const jobs = data.matchJobs ?? []
  const failed = jobs.find((job) => job.status === 'failed')
  if (!data.total && !jobs.length && !quote && !plan.error) return null
  return (
    <>
      <FilterLine>
        <Button
          size="xs"
          disabled={disabled || !data.total}
          onClick={() => {
            confirm.reset()
            plan.mutate()
          }}
        >
          {plan.isPending
            ? 'Checking cost…'
            : confirm.isError || plan.isError
              ? 'Check cost again'
              : 'Match on Spotify'}
        </Button>
        {jobs.map(({ progress, ...job }) => {
          const provider = job.provider === 'spotify' ? 'Spotify' : 'Sonovault'
          return (
            <span key={job.jobId} className="ds-actions">
              {provider}
              <JobStatusIndicator
                provider={job.provider}
                name={`${provider} playlist match`}
                job={job}
                count={
                  progress
                    ? `${formatCount(progress.done)} of ${formatCount(progress.total)}`
                    : undefined
                }
              />
            </span>
          )
        })}
      </FilterLine>
      {failed && (
        <Notice tone="danger">
          {failed.errorMessage ?? 'A match job failed.'} Check the cost again
          before matching.
        </Notice>
      )}
      {!quote && (confirm.error || plan.error) && (
        <Notice tone="danger">
          {errorMessage(
            confirm.error ?? plan.error,
            'Could not check the match. Check the cost again.',
          )}
        </Notice>
      )}
      {quote && (
        <BrowseSelectionDialog
          title="Match on Spotify"
          pending={confirm.isPending}
          progress="Queuing matches…"
          onClose={() => plan.reset()}
        >
          <PlaylistMatchCost quote={quote} />
          {confirm.isError && (
            <Notice tone="danger">
              {errorMessage(
                confirm.error,
                'Could not queue the match. Check the cost again.',
              )}
            </Notice>
          )}
          <FilterLine>
            <Button onClick={() => plan.reset()}>Cancel</Button>
            {confirm.isError ? (
              <Button
                onClick={() => {
                  confirm.reset()
                  plan.mutate()
                }}
              >
                Check cost again
              </Button>
            ) : (
              quote.rows > 0 && (
                <Button
                  disabled={disabled}
                  onClick={() => confirm.mutate(quote)}
                >
                  Confirm match
                </Button>
              )
            )}
          </FilterLine>
        </BrowseSelectionDialog>
      )}
    </>
  )
}

/** Opening Explore only reads saved results. Reads, quotes and matches need separate clicks. */
export default function PlaylistExploreView(props: PlaylistExploreProps) {
  const detail = useDetailView()
  const options = [
    ...(props.albums
      ? [
          { value: 'albums', label: 'Albums' },
          { value: 'lists', label: 'Lists' },
        ]
      : []),
    { value: 'tracks', label: 'Tracks' },
    ...(!props.tracksOnly ? [{ value: 'playlists', label: 'Playlists' }] : []),
  ]
  const preferred = props.albums ? 'albums' : 'tracks'
  const mode =
    options.find((option) => option.value === detail.params.get('exploreMode'))
      ?.value ?? preferred
  const { target } = props
  const kind =
    target.kind === 'library-playlist' ? 'library-playlist' : 'playlist'
  const path = `/api/v1/playlist-explore/${kind}/${encodeURIComponent(target.id)}`
  return (
    <>
      {!props.tracksOnly && (
        <FilterLine>
          <Segmented
            label="Explore mode"
            wrap
            value={mode}
            options={options}
            onChange={(next) => {
              if (next === mode) return
              const params = new URLSearchParams(detail.params)
              for (const key of playlistTabReset) params.delete(key)
              if (next !== preferred) params.set('exploreMode', next)
              detail.replace(params)
            }}
          />
        </FilterLine>
      )}
      {mode === 'albums' ? (
        <FirstPlaylistContext.Provider value={props.firstPlaylist}>
          <PlaylistAlbums path={path} kind={kind} id={target.id} />
        </FirstPlaylistContext.Provider>
      ) : mode === 'lists' ? (
        <PlaylistLists path={path} kind={kind} id={target.id} />
      ) : mode === 'playlists' ? (
        <PlaylistOverlaps path={path} kind={kind} id={target.id} />
      ) : (
        <ExploreTracks key={path} {...props} path={path} kind={kind} />
      )}
    </>
  )
}

function useProviderRead(
  path: string,
  key: string[],
  provider: SimilarProvider,
) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  return useMutation({
    mutationFn: () =>
      fetchApiData(
        apiBaseUrl,
        `${path}/read?provider=${provider}`,
        PlaylistExploreSchema,
        {
          method: 'POST',
        },
      ),
    retry: false,
    // The other provider might have started since this receipt was produced.
    onSuccess: (result) => {
      client.setQueriesData<PlaylistExplore>(
        { queryKey: key },
        (saved) => saved && { ...saved, [provider]: result[provider] },
      )
    },
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  })
}

function ExploreTracks({
  path,
  kind,
  target,
  name,
  firstPlaylist,
}: PlaylistExploreProps & { path: string; kind: PlaylistExplore['kind'] }) {
  const { apiBaseUrl } = useConfig()
  const detail = useDetailView()
  const [evidence, setEvidence] = useState<{
    title: string
    value: ExploreEvidence
  } | null>(null)
  const page = playlistExplorePage(detail.params)
  // Job completion invalidates playlist reads, including inactive ranked pages.
  const key = ['playlist', target.id, 'explore', kind, 'tracks']
  const query = useQuery({
    ...detailNetwork,
    queryKey: [...key, page],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${path}?browse=true&page=${page}&size=${playlistExploreSize}`,
        PlaylistExploreSchema,
        { signal: detailRequestSignal(signal) },
      ),
    retry: false,
    refetchInterval: ({ state }) =>
      reading(state.data) || matching(state.data)
        ? PLAYLIST_SYNC_POLL_MS
        : false,
  })
  const reads = {
    tidal: useProviderRead(path, key, 'tidal'),
    lastfm: useProviderRead(path, key, 'lastfm'),
  }
  const pending = {
    tidal: reads.tidal.isPending,
    lastfm: reads.lastfm.isPending,
  }
  const data = query.data
  // A quote applies to the playlist and must survive a change of ranked rows.
  const matchAction = usePlaylistMatchAction({
    data,
    busy: pending.tidal || pending.lastfm || query.isRefetchError,
    path,
    queryKey: key,
  })
  const rows = useMemo(() => data && playlistExploreRows(data), [data])
  function goTo(next: number) {
    const params = new URLSearchParams(detail.params)
    if (next === 1) params.delete('explorePage')
    else params.set('explorePage', String(next))
    detail.replace(params)
  }
  const retry = (
    <ReadButton size="xs" read={() => query.refetch()}>
      Retry
    </ReadButton>
  )
  if (!data || !rows) {
    if (query.isPending) return <Skeleton />
    const refused =
      query.error &&
      'statusCode' in query.error &&
      query.error.statusCode === 422
    return (
      <State
        size="sm"
        title={errorMessage(query.error, 'Could not load Explore.')}
        action={refused ? undefined : retry}
      />
    )
  }
  const additionKey = ['add-playlist-explore-track', kind, target.id]
  const pages = Math.ceil(data.total / data.size)
  const controls = (
    <>
      <PlaylistExploreControls
        data={data}
        busy={query.isRefetchError || matching(data)}
        pending={pending}
        onRead={(provider) => reads[provider].mutate()}
      />
      {matchAction}
      {query.isRefetchError && (
        <Notice tone="danger" action={retry}>
          Could not update Explore.
        </Notice>
      )}
      {(['tidal', 'lastfm'] as const).map(
        (provider) =>
          reads[provider].isError && (
            <Notice key={provider} tone="danger">
              {provider === 'tidal' ? 'TIDAL' : 'Last.fm'} ·{' '}
              {errorMessage(
                reads[provider].error,
                'Could not start reading lists.',
              )}
            </Notice>
          ),
      )}
      {(pages > 1 || page > 1) && (
        <FilterLine>
          <Button
            size="xs"
            disabled={page === 1}
            onClick={() => goTo(Math.min(page - 1, Math.max(pages, 1)))}
          >
            Previous page
          </Button>
          <span className="ds-help">
            {page > pages
              ? 'This page is no longer available.'
              : `Page ${formatCount(page)} of ${formatCount(pages)} · Search, filters and sorting apply to this page.`}
          </span>
          <Button
            size="xs"
            disabled={page >= pages}
            onClick={() => goTo(page + 1)}
          >
            Next page
          </Button>
        </FilterLine>
      )}
    </>
  )
  if (!rows.items.length)
    return (
      <>
        {controls}
        <State
          size="sm"
          title={
            !data.tracks.length
              ? 'No tracks to explore'
              : data.total
                ? 'No suggestions on this page'
                : data.tidal.read || data.lastfm.read
                  ? 'No similar tracks from TIDAL or Last.fm'
                  : 'Not read from TIDAL or Last.fm'
          }
        />
      </>
    )
  return (
    <FirstPlaylistContext.Provider value={firstPlaylist}>
      <LibraryAdditionFailures mutationKey={additionKey} />
      <SimilarTrackBrowser
        key={page}
        source="explore"
        items={rows.items}
        explore={{
          evidence: rows.evidence,
          artists: [],
          playlist: { name, href: detail.workspaceHref(detail.params) },
        }}
        seedId={target.id}
        readAt={null}
        count={(visible) =>
          `${visible < data.total ? formatCount(visible) + ' of ' : ''}${formatCount(data.total)} from Explore`
        }
        end={null}
        line={controls}
      >
        {(options) => {
          const { item, detailId, track, explore } = options.row
          // Compact cards, phone lists and custom table columns can hide the pills.
          const props = {
            ...options,
            seedId: target.id,
            inLibrary: Boolean(track.inLibrary),
            evidence: explore
              ? [
                  {
                    label: 'Playlist evidence',
                    onSelect: () =>
                      setEvidence({ title: track.title, value: explore }),
                  },
                ]
              : [],
          }
          return detailId ? (
            <CatalogPlaylistTrack
              key={similarItemKey(item)}
              {...props}
              detailId={detailId}
              title={track.title}
              listKey={additionKey}
            />
          ) : (
            <SimilarTrack
              key={similarItemKey(item)}
              {...props}
              detailId={undefined}
            />
          )
        }}
      </SimilarTrackBrowser>
      {evidence && (
        <BrowseSelectionDialog
          title={evidence.title}
          onClose={() => setEvidence(null)}
        >
          <ExploreEvidenceDetails evidence={evidence.value} />
        </BrowseSelectionDialog>
      )}
    </FirstPlaylistContext.Provider>
  )
}
