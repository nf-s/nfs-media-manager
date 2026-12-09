'use client'

import { openReadFeedback, ReadButton } from '@/components/read-button'
import { DetailLink } from './detail-link'
import Link from 'next/link'
import {
  useDeferredValue,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react'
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
import { Input } from '@repo/ui/components/ui/input'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { Status, type StatusState } from '@repo/ui/components/ds/status'
import { formatCount, formatDateTime } from '@repo/ui/lib/format'
import { useConfig } from './providers'
import { errorMessage, invalidateScrobbleLinks } from './lastfm-sync'
import AllowPlaylistChanges from './spotify-playlist-changes'
import { fetchApiData } from '@/utils/api'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { useRecentPlaylists } from '@/hooks/useRecentPlaylists'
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
  action: ReactNode
  notice: ReactNode
  receipt?: AdditionReceipt
  destinations?: SpotifyPlaylistActions
  pendingDestination?: string
  /** What the pending destination's row says while its request runs. */
  pendingLabel?: string
  review?: DuplicatesReview
}

/** Playlists with more entries than this get a filter in the picker. */
const FILTER_THRESHOLD = 8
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
 * Adding an album or track to a playlist, in two parts: the action for the
 * section head, present when the Spotify connection allows the change, and
 * the notice for the section when it does not or when an addition fails.
 */
export function useAddToPlaylist(
  mediaType: PlaylistMediaType,
  id: string,
  additions: Addition[],
  playlists: PlaylistSummary[] | undefined,
  playlistEntryKey?: string,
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
        ? fetchApiData(
            apiBaseUrl,
            `/api/v1/tracks/${encodeURIComponent(id)}/playlist-additions/check?${new URLSearchParams(
              {
                playlistId,
                ...(playlistEntryKey && { playlistEntryKey }),
              },
            )}`,
            PlaylistEntryCheckSchema,
          )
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
              }),
            ),
          },
        )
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
      action: null,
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
  if (!status) return { action: null, notice: null }
  if (!status.connected || !status.playlists)
    return {
      action: null,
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
      action: null,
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
  const addition =
    additions.find((entry) => entry.job.jobId === add.data?.job.jobId) ??
    add.data
  const imported = playlists?.find(({ id }) => id === addition?.playlistId)
    ?.sync.job
  const followOn =
    imported &&
    addition?.job.finishedAt &&
    (playlistJobActive(imported) ||
      Boolean(
        imported.finishedAt && imported.finishedAt >= addition.job.finishedAt,
      ))
      ? imported
      : null
  const feedback: ButtonFeedback | undefined = add.isPending
    ? { phase: 'pending', label: 'Requesting addition…' }
    : check.isPending
      ? { phase: 'pending', label: 'Checking playlist…' }
      : add.isError
        ? { phase: 'failed', label: 'Could not add · retry' }
        : check.isError
          ? { phase: 'failed', label: 'Could not check · retry' }
          : addition?.job.status === 'queued'
            ? { phase: 'queued', label: 'Addition queued' }
            : addition?.job.status === 'running'
              ? {
                  phase: 'running',
                  label:
                    playlistJobActivityLabel(addition.job) ??
                    'Adding on Spotify…',
                }
              : addition?.job.status === 'cancelled'
                ? { phase: 'cancelled', label: 'Addition cancelled' }
                : addition?.job.status === 'failed'
                  ? { phase: 'failed', label: 'Addition failed · retry' }
                  : addition?.job.status === 'succeeded' &&
                      playlistJobActive(followOn)
                    ? {
                        phase: 'running',
                        label: 'Added on Spotify · syncing copy',
                      }
                    : addition?.job.status === 'succeeded' &&
                        followOn?.status === 'succeeded'
                      ? { phase: 'done', label: 'Added · playlist updated' }
                      : addition?.job.status === 'succeeded' &&
                          (followOn?.status === 'failed' ||
                            followOn?.status === 'cancelled')
                        ? {
                            phase: 'partial',
                            label: 'Added on Spotify · sync stopped',
                          }
                        : addition?.job.status === 'succeeded'
                          ? { phase: 'done', label: 'Added on Spotify' }
                          : undefined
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
    receipt:
      addition && feedback && !add.isPending && !add.isError
        ? { jobId: addition.job.jobId, label: feedback.label }
        : undefined,
    action: (
      <PlaylistPicker
        mediaType={mediaType}
        {...destinations}
        feedback={feedback}
        destination={add.variables?.name ?? check.variables?.name}
        review={reviewing ?? undefined}
      />
    ),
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

function PlaylistPicker({
  mediaType,
  busy,
  onChoose,
  feedback,
  destination,
  review,
}: {
  mediaType: PlaylistMediaType
  busy: (playlistId: string) => boolean
  onChoose: (playlist: SpotifyDestination) => void
  feedback?: ButtonFeedback
  destination?: string
  review?: DuplicatesReview
}) {
  const id = useId()
  const titleId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const name = useDeferredValue(search.trim())
  const matches = useSpotifyPlaylistMatches(open, name)
  const recent = useRecentPlaylists({
    library: mediaType === 'album' ? 'albums' : 'tracks',
    scope: 'spotify',
    enabled: open,
  })
  const shortcuts = name ? [] : recent
  const { choices, failed } = matches
  const reviewing = Boolean(review)
  const wasReviewing = useRef(false)
  // The picker closes when a playlist is chosen; it opens again on the
  // duplicates step, and closes once that step is answered.
  useEffect(() => {
    const node = panel.current
    if (!node) return
    const shown = node.matches(':popover-open')
    if (reviewing && !shown) node.showPopover()
    if (!reviewing && shown && wasReviewing.current) node.hidePopover()
    wasReviewing.current = reviewing
  }, [reviewing])
  useEffect(() => {
    if (!open) return
    panel.current?.focus({ preventScroll: true })
    function position() {
      if (!trigger.current || !panel.current) return
      const rect = trigger.current.getBoundingClientRect()
      const box = panel.current.getBoundingClientRect()
      panel.current.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - box.width - 8))}px`
      panel.current.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - box.height - 8))}px`
    }
    position()
    const observer = new ResizeObserver(position)
    if (panel.current) observer.observe(panel.current)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open])
  function close() {
    panel.current?.hidePopover()
    trigger.current?.focus()
  }
  function choose(playlist: SpotifyDestination) {
    close()
    onChoose(playlist)
  }
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="link"
        size="xs"
        popoverTarget={id}
        aria-expanded={open}
        aria-controls={id}
        aria-label={
          destination ? `Add to Spotify playlist · ${destination}` : undefined
        }
        title={destination}
        feedback={
          feedback ??
          openReadFeedback(
            open,
            !failed && !choices.hasTotal,
            failed,
            'Playlists loaded',
          )
        }
      >
        Add to Spotify playlist
      </Button>
      <div
        id={id}
        ref={panel}
        popover="auto"
        role="region"
        tabIndex={-1}
        aria-labelledby={titleId}
        className="ds-pop dtl-pop"
        onToggle={(event) => {
          setOpen(event.newState === 'open')
          if (event.newState === 'closed') review?.onCancel()
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          close()
        }}
      >
        {review ? (
          <SpotifyDuplicatesStep
            headingId={titleId}
            review={review}
            onCancel={review.onCancel}
          />
        ) : (
          <>
            <div className="dtl-pop-head">
              <h2 className="ds-pop-head" id={titleId}>
                Add to Spotify playlist
              </h2>
              <Button variant="ghost" size="xs" onClick={close}>
                Close
              </Button>
            </div>
            {(search ||
              choices.total > FILTER_THRESHOLD ||
              !choices.hasTotal) && (
              <Input
                aria-label="Filter playlists"
                placeholder="Filter playlists..."
                value={search}
                maxLength={200}
                onChange={(event) => setSearch(event.target.value)}
              />
            )}
            {shortcuts.length > 0 && (
              <div
                role="group"
                aria-label="Recently added to"
                className="ds-pop-list"
              >
                <div className="ds-pop-head">Recently added to</div>
                {shortcuts.map(({ playlist }) => (
                  <RecentSpotifyPlaylistRow
                    key={playlist.id}
                    playlist={playlist}
                    disabled={busy(playlist.id)}
                    onChoose={choose}
                  />
                ))}
              </div>
            )}
            <SpotifyPlaylistResults
              matches={matches}
              recentIds={shortcuts.map(({ playlist }) => playlist.id)}
              mediaType={mediaType}
              name={name}
              busy={busy}
              onChoose={choose}
            />
          </>
        )}
      </div>
    </>
  )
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

function useSpotifyPlaylistMatches(
  open: boolean,
  name: string,
  rowHeight = 32,
) {
  const { apiBaseUrl } = useConfig()
  const scope = { acceptsAdditions: 'true', ...(name ? { name } : {}) }
  const count = useQuery({
    queryKey: ['playlists', 'picker-count', name],
    enabled: open,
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
    enabled: open,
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
    if (open && conflict !== undefined)
      void refetchCount({ cancelRefetch: false })
  }, [open, conflict, refetchCount])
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
  pendingLabel,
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
  const matches = useSpotifyPlaylistMatches(true, name, rowHeight)
  return (
    <SpotifyPlaylistResults
      matches={matches}
      mediaType={mediaType}
      name={name}
      busy={busy}
      onChoose={onChoose}
      inLibraryPicker
      excludePlaylistId={excludePlaylistId}
      recentIds={recentIds}
      pendingDestination={pendingDestination}
      pendingLabel={pendingLabel}
    />
  )
}

function SpotifyPlaylistResults({
  matches: { choices, failed, retry },
  mediaType,
  name,
  busy,
  onChoose,
  inLibraryPicker = false,
  excludePlaylistId,
  recentIds,
  pendingDestination,
  pendingLabel = 'Requesting addition…',
}: SpotifyPlaylistActions & {
  matches: ReturnType<typeof useSpotifyPlaylistMatches>
  mediaType: PlaylistMediaType
  name: string
  inLibraryPicker?: boolean
  excludePlaylistId?: string
  recentIds: string[]
  pendingDestination?: string
  pendingLabel?: string
}) {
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
      {inLibraryPicker && <div className="ds-pop-head">Spotify playlists</div>}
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
          <p className="ds-help">
            {inLibraryPicker
              ? 'No matching Spotify playlists.'
              : 'No playlists match this filter.'}
          </p>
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
          aria-label={
            inLibraryPicker ? 'Spotify playlists' : 'Available playlists'
          }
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
                          {inLibraryPicker && 'Spotify · '}
                          {formatCount(playlist.trackCount)}{' '}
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
