'use client'

import { ReadButton } from '@/components/read-button'
import { JobStatusIndicator } from './job-indicator'
import Link from 'next/link'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { BrowseCountSchema } from '@repo/schemas/browse'
import {
  PendingAdditionInputSchema,
  PendingAdditionResultSchema,
  type PendingAdditionResult,
} from '@repo/schemas/playlist-sync'
import { SpotifyAccountStatusSchema } from '@repo/schemas/spotify'
import {
  PlaylistAlbumAdditionsSchema,
  PlaylistBrowsePageSchema,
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
  playlistJobActivityLabel,
} from '@/utils/playlist-sync'
import {
  TrackPlaylistAdditionInputSchema,
  TrackPlaylistAdditionsSchema,
  type TrackPlaybackSimilar,
} from '@repo/schemas/track-playlist-additions'

type Addition = { playlistId: string; job: SpotifyPlaylistJob }
type PlaylistMediaType = 'album' | 'track'
export type SpotifyDestination = Pick<PlaylistSummary, 'id' | 'name'>

type Added = Extract<PendingAdditionResult, { outcome: 'added' }>
type SpotifyPlaylistActions = {
  busy: (playlistId: string) => boolean
  onChoose: (
    playlist: SpotifyDestination,
    onAdded: (addition: Added) => void,
  ) => void
}

/** A choice the stored playlist already holds some or all of. */
type DuplicatesReview = {
  playlist: SpotifyDestination
  check: PlaylistAlbumCheck
  heldAlbum?: boolean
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
  })
  const additionList = enabled ? (additions.data?.additions ?? []) : []
  const ids = relatedPlaylistIds(additionList)
  const playlists = useQuery<PlaylistSummary[]>({
    queryKey: relatedPlaylistsKey(ids),
    enabled: ids.length > 0,
    queryFn: ({ signal }) => loadRelatedPlaylists(apiBaseUrl, ids, signal),
  })
  const resolvedOnce = useRef<string | null>(null)
  const replacement = resolvedTrackReplacement(id, additionList)
  useEffect(() => {
    if (!replacement || resolvedOnce.current === replacement) return
    resolvedOnce.current = replacement
    resolvedCallback.current?.(replacement)
    void invalidateScrobbleLinks(client, id)
  }, [replacement, id, client])
  return { additions, additionList, playlists }
}

export function AdditionState({
  addition,
  name,
}: {
  addition: Addition
  name: string
}) {
  const { job } = addition
  const progress = playlistJobActivityLabel(job)
  return (
    <li className="dtl-addition">
      <span>{name}</span>
      <JobStatusIndicator
        provider="spotify"
        job={job}
        name={`Add to ${name}`}
      />
      {progress && <span className="ds-muted">{progress}</span>}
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
 * The Spotify recording the player plays for a track, and the Similar row it
 * played from, sent with its Spotify playlist addition. The server adds the
 * recording only when stored evidence links it to the track.
 */
export type TrackPlayback = {
  spotifyTrackId?: string
  similar?: TrackPlaybackSimilar
}

type TrackAdditionOptions = TrackPlayback & { playlistEntryKey?: string }

/** Store the requested recording for the playlist's next sync. */
export function requestTrackPlaylistAddition(
  apiBaseUrl: string,
  id: string,
  playlistId: string,
  { playlistEntryKey, spotifyTrackId, similar }: TrackAdditionOptions,
  duplicates?: PlaylistDuplicates,
) {
  return fetchApiData(
    apiBaseUrl,
    `/api/v1/tracks/${encodeURIComponent(id)}/playlist-additions`,
    PendingAdditionResultSchema,
    {
      method: 'POST',
      body: JSON.stringify(
        TrackPlaylistAdditionInputSchema.parse({
          playlistId,
          duplicates,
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
  id: string | string[],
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
    heldAlbum: boolean
    onAdded: (addition: Added) => void
  } | null>(null)
  const add = useMutation({
    mutationKey,
    mutationFn: async ({
      id: playlistId,
      duplicates,
    }: SpotifyDestination & { duplicates?: PlaylistDuplicates }) => {
      if (mediaType === 'track' && typeof id === 'string')
        return requestTrackPlaylistAddition(
          apiBaseUrl,
          id,
          playlistId,
          {
            playlistEntryKey,
            spotifyTrackId,
            similar,
          },
          duplicates,
        )
      return fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/${encodeURIComponent(playlistId)}/additions`,
        PendingAdditionResultSchema,
        {
          method: 'POST',
          body: JSON.stringify(
            PendingAdditionInputSchema.parse(
              typeof id === 'string'
                ? { albumId: id, duplicates }
                : { tracks: id.map((trackId) => ({ trackId })), duplicates },
            ),
          ),
        },
      )
    },
    onSuccess: (result) => {
      if (result.outcome === 'added' && result.added)
        void invalidatePlaylists(client)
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
  const destinations: SpotifyPlaylistActions = {
    busy: (playlistId) => pendingDestinations.includes(playlistId),
    onChoose: (playlist, onAdded) => {
      if (pendingDestinations.includes(playlist.id)) return
      add.mutate(playlist, {
        onSuccess: (result) => {
          if (result.outcome === 'ask')
            setReview({
              playlist,
              check: result.check,
              // A whole album waiting to be listed is itself the matching item.
              heldAlbum:
                mediaType === 'album' && result.check.sample[0]?.id === id,
              onAdded,
            })
          else onAdded(result)
        },
      })
    },
  }
  const reviewing = review && {
    playlist: review.playlist,
    check: review.check,
    heldAlbum: review.heldAlbum,
    busy: add.isPending,
    feedback: (duplicates: PlaylistDuplicates) =>
      add.variables?.id === review.playlist.id &&
      add.variables.duplicates === duplicates
        ? mutationFeedback(add, {
            pending: 'Requesting addition…',
            success: 'Added',
            error: 'Could not add · retry',
          })
        : undefined,
    onAdd: (duplicates: PlaylistDuplicates) =>
      add.mutate(
        { ...review.playlist, duplicates },
        {
          onSuccess: (result) => {
            if (result.outcome === 'ask') return
            setReview(null)
            review.onAdded(result)
          },
        },
      ),
    onCancel: () => setReview(null),
  }
  return {
    destinations,
    pendingDestination: add.isPending ? add.variables.id : undefined,
    pendingLabel: 'Adding…',
    review: reviewing ?? undefined,
    notice: add.isError ? (
      <Notice tone="danger">
        {errorMessage(
          add.error,
          `Could not add the ${mediaType} to the playlist.`,
        )}
      </Notice>
    ) : null,
  }
}

/** The track, or the album's tracks, as the duplicates step names them. */
export function albumTracksSubject(
  check: PlaylistAlbumCheck,
  heldAlbum = false,
): PlaylistSubject {
  return {
    library: heldAlbum ? 'albums' : 'tracks',
    selection: { ids: check.sample.map((item) => item.id) },
    count: heldAlbum ? 1 : (check.total ?? check.present),
    title:
      heldAlbum || check.total === 1 ? (check.sample[0]?.title ?? null) : null,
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
      subject={albumTracksSubject(review.check, review.heldAlbum)}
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
}: Pick<SpotifyPlaylistActions, 'busy'> & {
  onChoose: (playlist: SpotifyDestination) => void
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
