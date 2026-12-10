'use client'

import { ReadButton } from '@/components/read-button'
import { DetailLink } from './detail-link'
import Link from 'next/link'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { BrowseCountSchema } from '@repo/schemas/browse'
import { SpotifyAccountStatusSchema } from '@repo/schemas/spotify'
import {
  PlaylistAlbumAdditionInputSchema,
  PlaylistAlbumAdditionSchema,
  PlaylistAlbumAdditionsSchema,
  PlaylistBrowsePageSchema,
  PlaylistAlbumCheckSchema,
  PlaylistEntryCheckSchema,
  type PlaylistDuplicates,
  type PlaylistAlbumCheck,
  type PlaylistSummary,
  type SpotifyPlaylistJob,
} from '@repo/schemas/tracks'
import {
  Button,
  mutationFeedback,
  type ButtonFeedback,
} from '@repo/ui/components/ui/button'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { Status, type StatusState } from '@repo/ui/components/ds/status'
import { formatCount, formatDateTime } from '@repo/ui/lib/format'
import { useConfig } from './providers'
import { errorMessage, invalidateScrobbleLinks } from './lastfm-sync'
import AllowPlaylistChanges from './spotify-playlist-changes'
import { fetchApiData } from '@/utils/api'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { scopedHref } from '@/utils/media-scope'
import type { PlaylistSubject } from '@/utils/library-playlists'
import { PickerDuplicatesStep } from './playlist-duplicates-step'
import {
  invalidatePlaylists,
  playlistJobActive,
  playlistJobActivityLabel,
} from '@/utils/playlist-sync'
import {
  TrackPlaylistAdditionInputSchema,
  TrackPlaylistAdditionSchema,
  TrackPlaylistAdditionsSchema,
  type TrackPlaybackSimilar,
} from '@repo/schemas/track-playlist-additions'

type Addition = { playlistId: string; job: SpotifyPlaylistJob }
type PlaylistMediaType = 'album' | 'track'
type AdditionReceipt = { jobId: string; label: string }
export type SpotifyDestination = Pick<PlaylistSummary, 'id' | 'name'>

type SpotifyPlaylistActions = {
  busy: (playlistId: string) => boolean
  onChoose: (
    playlist: SpotifyDestination,
    onQueued?: (addition: Addition) => void,
  ) => void
}

/** A choice the stored playlist already holds some or all of. */
type DuplicatesReview = {
  playlist: SpotifyDestination
  check: PlaylistAlbumCheck
  busy: boolean
  feedback: (duplicates: PlaylistDuplicates) => ButtonFeedback | undefined
  onAdd: (duplicates: PlaylistDuplicates) => void
  onCancel: () => void
}

type SpotifyPlaylistControl = {
  notice: ReactNode
  destinations?: SpotifyPlaylistActions
  pendingDestination?: string
  /** What the pending destination's row says while its request runs. */
  pendingLabel?: string
  review?: DuplicatesReview
}

const PICKER_PAGE_SIZE = 25
const RELATED_PLAYLIST_BATCH_SIZE = 100

const additionLabels: Record<SpotifyPlaylistJob['status'], string> = {
  queued: 'Queued',
  running: 'Adding',
  succeeded: 'Added',
  failed: 'Failed',
  cancelled: 'Cancelled',
}
const additionStates: Record<SpotifyPlaylistJob['status'], StatusState> = {
  queued: 'queued',
  running: 'running',
  succeeded: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
}

/** Playlists re-imported after an item was added to them, while that import runs. */
function followOnImports(
  additions: Addition[],
  playlists: PlaylistSummary[] | undefined,
) {
  const added = new Set(
    additions
      .filter((addition) => addition.job.status === 'succeeded')
      .map((addition) => addition.playlistId),
  )
  return (playlists ?? []).some(
    (playlist) =>
      added.has(playlist.id) && playlistJobActive(playlist.sync.job),
  )
}

function relatedPlaylistIds(additions: Addition[]) {
  return [...new Set(additions.map((addition) => addition.playlistId))].sort()
}

function relatedPlaylistsKey(ids: string[]) {
  return ['playlists', 'related', ids]
}

async function loadRelatedPlaylists(
  apiBaseUrl: string,
  ids: string[],
  signal: AbortSignal,
) {
  const playlists: PlaylistSummary[] = []
  for (
    let offset = 0;
    offset < ids.length;
    offset += RELATED_PLAYLIST_BATCH_SIZE
  ) {
    const batch = ids.slice(offset, offset + RELATED_PLAYLIST_BATCH_SIZE)
    const params = new URLSearchParams({
      ids: JSON.stringify(batch),
      size: String(batch.length),
    })
    const page = await fetchApiData(
      apiBaseUrl,
      `/api/v1/playlists/browse-page?${params}`,
      PlaylistBrowsePageSchema,
      { signal },
    )
    playlists.push(...page.items)
  }
  return playlists
}

export function resolvedTrackReplacement(
  id: string,
  additions: Array<Addition & { resolvedTrackId?: string | null }>,
) {
  return (
    additions.find(
      (addition) =>
        addition.job.status === 'succeeded' &&
        addition.resolvedTrackId &&
        addition.resolvedTrackId !== id,
    )?.resolvedTrackId ?? null
  )
}

export function usePlaylistAdditions(
  mediaType: PlaylistMediaType,
  id: string,
  onTrackResolved?: (trackId: string) => void,
  enabled = true,
) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const resolvedCallback = useRef(onTrackResolved)
  resolvedCallback.current = onTrackResolved
  const additions = useQuery({
    enabled,
    queryKey: [
      mediaType === 'album' ? 'playlist-additions' : 'track-playlist-additions',
      id,
    ],
    queryFn: async ({ signal }) => {
      if (mediaType === 'track')
        return fetchApiData(
          apiBaseUrl,
          `/api/v1/tracks/${encodeURIComponent(id)}/playlist-additions`,
          TrackPlaylistAdditionsSchema,
          { signal },
        )
      return fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/additions?${new URLSearchParams({ albumId: id })}`,
        PlaylistAlbumAdditionsSchema,
        { signal },
      )
    },
    refetchInterval: (query) =>
      query.state.data?.additions.some((addition) =>
        playlistJobActive(addition.job),
      ) ||
      followOnImports(
        query.state.data?.additions ?? [],
        client.getQueryData<PlaylistSummary[]>(
          relatedPlaylistsKey(
            relatedPlaylistIds(query.state.data?.additions ?? []),
          ),
        ),
      )
        ? 2000
        : false,
  })
  const additionList = enabled ? (additions.data?.additions ?? []) : []
  const adding = additionList.some((addition) =>
    playlistJobActive(addition.job),
  )
  const ids = relatedPlaylistIds(additionList)
  const playlists = useQuery<PlaylistSummary[]>({
    queryKey: relatedPlaylistsKey(ids),
    enabled: ids.length > 0,
    refetchInterval: (query) =>
      adding || followOnImports(additionList, query.state.data) ? 2000 : false,
    queryFn: ({ signal }) => loadRelatedPlaylists(apiBaseUrl, ids, signal),
  })
  const importing = followOnImports(additionList, playlists.data)
  // The playlist import can replace an album-derived Last.fm identity.
  // Resolve that identity before refreshing an open detail request.
  const following = adding || importing
  const wasFollowing = useRef(following)
  const completed = additionList
    .filter((addition) => addition.job.status === 'succeeded')
    .map((addition) => addition.job.jobId)
    .sort()
    .join(',')
  const observedCompleted = useRef('')
  const resolvedOnce = useRef<string | null>(null)
  const replacement = resolvedTrackReplacement(id, additionList)
  useEffect(() => {
    if (!replacement || resolvedOnce.current === replacement) return
    resolvedOnce.current = replacement
    resolvedCallback.current?.(replacement)
    void invalidateScrobbleLinks(client, id)
  }, [replacement, id, client])
  const refetchAdditions = additions.refetch
  const refetchPlaylists = playlists.refetch
  useEffect(() => {
    if (
      (wasFollowing.current && !following) ||
      (completed && completed !== observedCompleted.current)
    ) {
      void (async () => {
        const latestPlaylists = await refetchPlaylists()
        const latest = await refetchAdditions()
        if (latestPlaylists.isError || latest.isError) return
        if (followOnImports(latest.data?.additions ?? [], latestPlaylists.data))
          return
        const next = resolvedTrackReplacement(id, latest.data?.additions ?? [])
        if (next && mounted.current && resolvedOnce.current !== next) {
          resolvedOnce.current = next
          resolvedCallback.current?.(next)
        }
        await Promise.all([
          next
            ? invalidateScrobbleLinks(client, id)
            : invalidatePlaylists(client),
          client.invalidateQueries({ queryKey: ['jobs'] }),
          client.invalidateQueries({ queryKey: ['job-activity'] }),
        ])
      })()
    }
    wasFollowing.current = following
    observedCompleted.current = completed
  }, [following, completed, client, id, refetchAdditions, refetchPlaylists])

  return { additions, additionList, playlists, following }
}

export function AdditionState({
  addition,
  name,
  receipt,
}: {
  addition: Addition
  name: string
  receipt?: AdditionReceipt
}) {
  const { job } = addition
  const progress = playlistJobActivityLabel(job)
  const onButton = receipt?.jobId === job.jobId
  return (
    <li className="dtl-addition">
      <span>{name}</span>
      <DetailLink kind="job" id={job.jobId} title="Open job">
        {onButton ? (
          'Open addition job'
        ) : (
          <Status state={additionStates[job.status]}>
            {additionLabels[job.status]}
          </Status>
        )}
      </DetailLink>
      {progress && (!onButton || progress !== receipt.label) && (
        <span className="ds-muted">{progress}</span>
      )}
      {job.status === 'succeeded' && job.finishedAt && (
        <time className="ds-muted" dateTime={job.finishedAt}>
          {formatDateTime(job.finishedAt)}
        </time>
      )}
      {job.status === 'failed' && job.errorMessage && (
        <span className="dtl-addition-error" role="alert">
          {job.errorMessage}
        </span>
      )}
    </li>
  )
}

/** The list of additions under a playlist control. */
export function AdditionList({ children }: { children: ReactNode }) {
  return (
    <ul className="dtl-additions" aria-label="Additions">
      {children}
    </ul>
  )
}

/**
 * Adding an album or track to a Spotify playlist from the Add to playlist
 * picker: the destinations, present when the Spotify connection allows the
 * change, and the notice for the picker when it does not or when an addition
 * fails.
 */
/**
 * The Spotify recording the player plays for a track, and the Similar row it
 * played from, sent with its Spotify playlist addition. The server adds the
 * recording only when stored evidence links it to the track.
 */
export type TrackPlayback = {
  spotifyTrackId?: string
  similar?: TrackPlaybackSimilar
}

type TrackAdditionOptions = TrackPlayback & { playlistEntryKey?: string }

/**
 * Whether the stored copy of a Spotify playlist holds the track already. A
 * query string is flat, so the Similar row goes as three fields.
 */
export function checkTrackPlaylistAddition(
  apiBaseUrl: string,
  id: string,
  playlistId: string,
  { playlistEntryKey, spotifyTrackId, similar }: TrackAdditionOptions,
) {
  return fetchApiData(
    apiBaseUrl,
    `/api/v1/tracks/${encodeURIComponent(id)}/playlist-additions/check?${new URLSearchParams(
      {
        playlistId,
        ...(playlistEntryKey && { playlistEntryKey }),
        ...(spotifyTrackId && { spotifyTrackId }),
        ...(similar && {
          similarSource: similar.source,
          similarSeedId: similar.seedId,
          similarKey: similar.key,
        }),
      },
    )}`,
    PlaylistEntryCheckSchema,
  )
}

/** Queues the job adding one track to a Spotify playlist. */
export function requestTrackPlaylistAddition(
  apiBaseUrl: string,
  id: string,
  playlistId: string,
  { playlistEntryKey, spotifyTrackId, similar }: TrackAdditionOptions,
) {
  return fetchApiData(
    apiBaseUrl,
    `/api/v1/tracks/${encodeURIComponent(id)}/playlist-additions`,
    TrackPlaylistAdditionSchema,
    {
      method: 'POST',
      body: JSON.stringify(
        TrackPlaylistAdditionInputSchema.parse({
          playlistId,
          playlistEntryKey,
          spotifyTrackId,
          similar,
        }),
      ),
    },
  )
}

export function useAddToPlaylist(
  mediaType: PlaylistMediaType,
  id: string,
  additions: Addition[],
  playlistEntryKey?: string,
  { spotifyTrackId, similar }: TrackPlayback = {},
): SpotifyPlaylistControl {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const account = useQuery({
    queryKey: ['spotify-account'],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/status',
        SpotifyAccountStatusSchema,
        { signal },
      ),
  })
  const mutationKey = [
    'add-to-spotify-playlist',
    mediaType,
    id,
    playlistEntryKey,
    spotifyTrackId,
    similar?.source,
    similar?.seedId,
    similar?.key,
  ]
  const pendingDestinations = useMutationState({
    filters: { mutationKey, exact: true, status: 'pending' },
    select: ({ state: { variables } }) =>
      variables &&
      typeof variables === 'object' &&
      'id' in variables &&
      typeof variables.id === 'string'
        ? variables.id
        : null,
  })
  const [review, setReview] = useState<{
    playlist: SpotifyDestination
    check: PlaylistAlbumCheck
    onQueued?: (addition: Addition) => void
  } | null>(null)
  // The stored copy says what is there already; Spotify is not asked.
  const check = useMutation({
    mutationFn: ({ id: playlistId }: SpotifyDestination) =>
      mediaType === 'track'
        ? checkTrackPlaylistAddition(apiBaseUrl, id, playlistId, {
            playlistEntryKey,
            spotifyTrackId,
            similar,
          })
        : fetchApiData(
            apiBaseUrl,
            `/api/v1/playlists/${encodeURIComponent(playlistId)}/additions/check?${new URLSearchParams({ albumId: id })}`,
            PlaylistAlbumCheckSchema,
          ),
  })
  const add = useMutation({
    mutationKey,
    mutationFn: async ({
      id: playlistId,
      duplicates,
    }: SpotifyDestination & { duplicates?: PlaylistDuplicates }) => {
      if (mediaType === 'track')
        return requestTrackPlaylistAddition(apiBaseUrl, id, playlistId, {
          playlistEntryKey,
          spotifyTrackId,
          similar,
        })
      return fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/${encodeURIComponent(playlistId)}/additions`,
        PlaylistAlbumAdditionSchema,
        {
          method: 'POST',
          body: JSON.stringify(
            PlaylistAlbumAdditionInputSchema.parse({ albumId: id, duplicates }),
          ),
        },
      )
    },
    onSettled: () => {
      void Promise.all([
        client.invalidateQueries({
          queryKey: [
            mediaType === 'album'
              ? 'playlist-additions'
              : 'track-playlist-additions',
            id,
          ],
        }),
        client.invalidateQueries({ queryKey: ['jobs'] }),
        client.invalidateQueries({ queryKey: ['job-activity'] }),
      ])
    },
  })
  const importHref = scopedHref('/imports/spotify-playlists', mediaType)
  const status = account.data
  if (account.isError)
    return {
      notice: (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => account.refetch()}>
              Retry
            </ReadButton>
          }
        >
          Could not load the Spotify connection.
        </Notice>
      ),
    }
  if (!status) return { notice: null }
  if (!status.connected || !status.playlists)
    return {
      notice: (
        <Notice
          action={
            <Button asChild size="xs">
              <Link href={importHref}>Connect Spotify</Link>
            </Button>
          }
        >
          Adding to a playlist needs a connected Spotify account.
        </Notice>
      ),
    }
  if (!status.playlistChanges)
    return {
      notice: (
        <Notice action={<AllowPlaylistChanges playlistLibrary={mediaType} />}>
          The Spotify connection does not allow playlist changes.
        </Notice>
      ),
    }
  const active = new Set([
    ...pendingDestinations,
    ...(check.isPending ? [check.variables.id] : []),
    ...additions
      .filter((addition) => playlistJobActive(addition.job))
      .map((addition) => addition.playlistId),
  ])
  const destinations: SpotifyPlaylistActions = {
    busy: (playlistId) => active.has(playlistId),
    onChoose: (playlist, onQueued) => {
      if (active.has(playlist.id)) return
      check.mutate(playlist, {
        onSuccess: (result) => {
          if (result.present === 0)
            add.mutate(
              { ...playlist, duplicates: 'skip' },
              { onSuccess: onQueued },
            )
          else setReview({ playlist, check: result, onQueued })
        },
      })
    },
  }
  const reviewing = review && {
    playlist: review.playlist,
    check: review.check,
    busy: add.isPending,
    feedback: (duplicates: PlaylistDuplicates) =>
      add.variables?.id === review.playlist.id &&
      add.variables.duplicates === duplicates
        ? mutationFeedback(add, {
            pending: 'Requesting addition…',
            success: 'Queued',
            error: 'Could not add · retry',
          })
        : undefined,
    onAdd: (duplicates: PlaylistDuplicates) =>
      add.mutate(
        { ...review.playlist, duplicates },
        {
          onSuccess: (queued) => {
            setReview(null)
            review.onQueued?.(queued)
          },
        },
      ),
    onCancel: () => setReview(null),
  }
  return {
    destinations,
    pendingDestination: add.isPending
      ? add.variables.id
      : check.isPending
        ? check.variables.id
        : undefined,
    pendingLabel: check.isPending ? 'Checking…' : 'Requesting addition…',
    review: reviewing ?? undefined,
    notice: add.isError ? (
      <Notice tone="danger">
        {errorMessage(
          add.error,
          `Could not add the ${mediaType} to the playlist.`,
        )}
      </Notice>
    ) : check.isError ? (
      <Notice tone="danger">
        {errorMessage(check.error, 'Could not check the playlist.')}
      </Notice>
    ) : null,
  }
}

/** The track, or the album's tracks, as the duplicates step names them. */
export function albumTracksSubject(check: PlaylistAlbumCheck): PlaylistSubject {
  return {
    library: 'tracks',
    selection: { ids: check.sample.map((item) => item.id) },
    count: check.total ?? check.present,
    title: check.total === 1 ? (check.sample[0]?.title ?? null) : null,
  }
}

/** Add again or skip the album's tracks that the stored playlist holds. */
export function SpotifyDuplicatesStep({
  headingId,
  review,
  onCancel,
}: {
  headingId: string
  review: DuplicatesReview
  onCancel: () => void
}) {
  return (
    <PickerDuplicatesStep
      headingId={headingId}
      subject={albumTracksSubject(review.check)}
      playlistName={review.playlist.name}
      check={review.check}
      feedback={review.feedback}
      busy={review.busy}
      onCancel={onCancel}
      onAdd={review.onAdd}
    />
  )
}

function useSpotifyPlaylistMatches(name: string, rowHeight: number) {
  const { apiBaseUrl } = useConfig()
  const scope = { acceptsAdditions: 'true', ...(name ? { name } : {}) }
  const count = useQuery({
    queryKey: ['playlists', 'picker-count', name],
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/browse-count?${new URLSearchParams(scope)}`,
        BrowseCountSchema,
        { signal },
      ),
  })
  const choices = useVirtualTable({
    queryKey: ['playlists', 'picker', name],
    pageSize: PICKER_PAGE_SIZE,
    rowHeight,
    headerHeight: 0,
    totalCount: count.data?.totalCount,
    loadPage: async (page, size, signal) => {
      const params = new URLSearchParams({
        ...scope,
        page: String(page),
        size: String(size),
      })
      const result = await fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/browse-page?${params}`,
        PlaylistBrowsePageSchema,
        { signal },
      )
      return {
        ...result,
        totalCount:
          page === 1 && !result.hasMore ? result.items.length : undefined,
      }
    },
  })
  const conflict = choices.conflictingPage
  const refetchCount = count.refetch
  useEffect(() => {
    if (conflict !== undefined) void refetchCount({ cancelRefetch: false })
  }, [conflict, refetchCount])
  const countError =
    count.isError && (!choices.hasTotal || conflict !== undefined)
  const failed = choices.isError || countError
  return {
    choices,
    failed,
    retry: () => Promise.all([choices.retry(), countError && count.refetch()]),
  }
}

export function RecentSpotifyPlaylistRow({
  playlist,
  disabled,
  pending,
  onChoose,
}: {
  playlist: SpotifyDestination
  disabled: boolean
  /** The label of the request running for this row. */
  pending?: string
  onChoose: (playlist: SpotifyDestination) => void
}) {
  return (
    <button
      type="button"
      className="ds-menu-item"
      disabled={disabled}
      title={playlist.name}
      onClick={() => onChoose(playlist)}
    >
      <span className="ds-truncate">{playlist.name}</span>
      <span className="ds-muted">{pending ?? 'Spotify'}</span>
    </button>
  )
}

export function ImportedPlaylistResults({
  mediaType,
  excludePlaylistId,
  recentIds,
  name,
  rowHeight,
  pendingDestination,
  pendingLabel = 'Requesting addition…',
  busy,
  onChoose,
}: SpotifyPlaylistActions & {
  mediaType: PlaylistMediaType
  excludePlaylistId?: string
  recentIds: string[]
  name: string
  rowHeight: number
  pendingDestination?: string
  pendingLabel?: string
}) {
  const { choices, failed, retry } = useSpotifyPlaylistMatches(name, rowHeight)
  const importHref = scopedHref('/imports/spotify-playlists', mediaType)
  const rows = choices.slots.filter(
    ({ item }) =>
      !item || (item.id !== excludePlaylistId && !recentIds.includes(item.id)),
  )
  const allExcluded =
    choices.hasTotal &&
    choices.total > 0 &&
    choices.total === choices.slots.length - rows.length
  if (allExcluded && recentIds.length && !failed) return null
  return (
    <>
      <div className="ds-pop-head">Spotify playlists</div>
      {failed && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={retry}>
              Retry
            </ReadButton>
          }
        >
          Could not load playlists.
        </Notice>
      )}
      {choices.hasTotal && (choices.total === 0 || allExcluded) && !failed ? (
        name || allExcluded ? (
          <p className="ds-help">No matching Spotify playlists.</p>
        ) : (
          <p className="ds-help">
            No imported playlist accepts{' '}
            {mediaType === 'album' ? 'albums' : 'tracks'}.{' '}
            {mediaType === 'album' ? 'Albums' : 'Tracks'} can be added to
            imported Spotify playlists the account owns or collaborates on.{' '}
            <Link href={importHref}>Import playlists</Link>
          </p>
        )
      ) : (
        <div
          className="dtl-pop-list"
          ref={choices.scroller}
          onScroll={choices.onScroll}
          role="region"
          aria-label="Spotify playlists"
          aria-busy={!choices.hasTotal || choices.isFetching}
          tabIndex={0}
          data-inspector-scroll=""
        >
          <ul role="list">
            {choices.padTop > 0 && (
              <li aria-hidden="true" style={{ height: choices.padTop }} />
            )}
            {rows.map(({ index, item: playlist }) =>
              playlist ? (
                <li
                  key={index}
                  style={{ height: choices.rowHeight }}
                  aria-posinset={index + 1}
                  aria-setsize={choices.hasTotal ? choices.total : undefined}
                >
                  <button
                    type="button"
                    className="ds-menu-item"
                    disabled={busy(playlist.id)}
                    title={playlist.name}
                    onClick={() => onChoose(playlist)}
                  >
                    <span className="ds-truncate">{playlist.name}</span>
                    <span className="ds-muted">
                      {pendingDestination === playlist.id ? (
                        pendingLabel
                      ) : (
                        <>
                          Spotify · {formatCount(playlist.trackCount)}{' '}
                          {playlist.trackCount === 1 ? 'track' : 'tracks'}
                        </>
                      )}
                    </span>
                  </button>
                </li>
              ) : (
                <li
                  key={index}
                  className="dtl-pop-placeholder"
                  aria-hidden="true"
                  style={{ height: choices.rowHeight }}
                >
                  <Skeleton width="70%" height={12} />
                </li>
              ),
            )}
            {choices.padBottom > 0 && (
              <li aria-hidden="true" style={{ height: choices.padBottom }} />
            )}
          </ul>
        </div>
      )}
    </>
  )
}
