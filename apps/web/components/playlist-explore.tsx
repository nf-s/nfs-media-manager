'use client'

import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  PlaylistExploreSchema,
  type PlaylistExplore,
  type PlaylistExploreSource,
} from '@repo/schemas/playlist-explore'
import { similarItemKey } from '@repo/schemas/tidal'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { FilterLine } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import {
  playlistExploreCost,
  playlistExplorePage,
  playlistExploreRows,
  playlistExploreSize,
} from '@/utils/playlist-explore'
import { PLAYLIST_SYNC_POLL_MS } from '@/utils/playlist-sync'
import type { ExploreEvidence } from '@/utils/similar-explore'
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
}

function reading(data: PlaylistExplore | undefined) {
  return (
    isActiveSimilarJob(data?.tidal.job) || isActiveSimilarJob(data?.lastfm.job)
  )
}

function ReadStatus({
  name,
  source,
}: {
  name: string
  source: PlaylistExploreSource
}) {
  const { job, progress } = source
  if (!job) return null
  return (
    <span className="ds-actions">
      {name}
      <JobStatusIndicator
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
}: {
  data: PlaylistExplore
  busy: boolean
  onRead: () => void
}) {
  const { tidal, lastfm } = data
  const missing = tidal.missing + lastfm.missing
  const overBudget = lastfm.budget && lastfm.missing > lastfm.budget.remaining
  return (
    <>
      <FilterLine>
        <span className="ds-help">{playlistExploreCost(data)}</span>
        <Button
          size="xs"
          disabled={busy || reading(data) || !missing || Boolean(overBudget)}
          onClick={onRead}
        >
          Read lists
        </Button>
        <ReadStatus name="TIDAL" source={tidal} />
        <ReadStatus name="Last.fm" source={lastfm} />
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

/** Like Two hops, opening Explore only reads saved results. Only Read lists posts. */
export default function PlaylistExploreView({
  target,
  name,
  firstPlaylist,
}: PlaylistExploreProps) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const detail = useDetailView()
  const [evidence, setEvidence] = useState<{
    title: string
    value: ExploreEvidence
  } | null>(null)
  const page = playlistExplorePage(detail.params)
  const kind =
    target.kind === 'library-playlist' ? 'library-playlist' : 'playlist'
  const path = `/api/v1/playlist-explore/${kind}/${encodeURIComponent(target.id)}`
  // Job completion invalidates playlist reads, including inactive ranked pages.
  const key = ['playlist', target.id, 'explore', kind]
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
      reading(state.data) ? PLAYLIST_SYNC_POLL_MS : false,
  })
  const read = useMutation({
    mutationFn: () =>
      fetchApiData(apiBaseUrl, `${path}/read`, PlaylistExploreSchema, {
        method: 'POST',
      }),
    retry: false,
    // The receipt carries the new jobs but only a default page without Browse fields.
    onSuccess: ({ tidal, lastfm }) => {
      client.setQueriesData<PlaylistExplore>(
        { queryKey: key },
        (saved) => saved && { ...saved, tidal, lastfm },
      )
    },
    // Even a refused provider can leave the other provider's job running.
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  })
  const data = query.data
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
        busy={read.isPending || query.isRefetchError}
        onRead={() => read.mutate()}
      />
      {query.isRefetchError && (
        <Notice tone="danger" action={retry}>
          Could not update Explore.
        </Notice>
      )}
      {read.isError && (
        <Notice tone="danger">
          {errorMessage(read.error, 'Could not start reading lists.')}
        </Notice>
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
