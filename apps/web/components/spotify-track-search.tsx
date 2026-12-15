'use client'

import { CheckedTrackActions } from './track-merge-bar'

import { ReadButton } from '@/components/read-button'
import Link from 'next/link'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  queryOptions,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { X } from 'lucide-react'
import { z } from 'zod'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
import {
  SPOTIFY_TRACK_SEARCH_MARKET_REQUIRED,
  SpotifyInteractiveTrackSearchInputSchema,
  SpotifyInteractiveTrackSearchResultSchema,
  SpotifyTrackSearchAcceptInputSchema,
  SpotifyTrackSearchAcceptResultSchema,
  SpotifyTrackSearchInputSchema,
  SpotifyTrackSearchMarketSchema,
  SpotifyTrackSearchQuerySchema,
  SpotifyTrackSearchSchema,
  SpotifyTrackSearchStatusInputSchema,
  SpotifyTrackSearchStatusSchema,
  SpotifyTrackSearchTargetConflictSchema,
  spotifyInteractiveTrackSearchQuery,
  type SpotifyTrackSearch,
  type SpotifyTrackSearchCandidate,
  type SpotifyTrackSearchFreshness,
  type SpotifyTrackSearchInput,
  type SpotifyTrackSearchJob,
  type SpotifyTrackSearchStatus,
} from '@repo/schemas/spotify-track-search'
import {
  LastfmSimilarSchema,
  LastfmSimilarSpotifyMatchInputSchema,
  LastfmSimilarSpotifySearchInputSchema,
  LastfmSimilarSpotifySearchResultSchema,
  type LastfmSuggestion,
} from '@repo/schemas/tidal'
import type { TrackListItem } from '@repo/schemas/tracks'
import type { TrackRecordingLookupEvidence } from '@repo/schemas/track-recording-lookup'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { Status } from '@repo/ui/components/ds/status'
import {
  Button,
  mutationFeedback,
  type ButtonFeedback,
} from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import {
  formatCount,
  formatDateTime,
  formatItemCount,
} from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { detailPageHref } from '@/utils/detail-inspector'
import { dispatchFilmSelection } from '@/utils/film-selection'
import { LASTFM_SYNC_POLL_MS } from '@/utils/lastfm-sync'
import { lastfmSimilarKey, lastfmSimilarPath } from '@/utils/tidal-similar'
import { formatTrackDuration } from '@/utils/track-browse'
import { ConfirmAction } from './confirm-action'
import { DetailLink } from './detail-link'
import { errorMessage, invalidateScrobbleLinks } from './lastfm-sync'
import { MediaThumb } from './media-artwork'
import { useConfig } from './providers'
import { useSelectionBatch } from './job-button-feedback'
import { JobBatchReceipt } from './job-bulk-actions'
import { JobStatusIndicator } from './job-indicator'
import { useReportResult } from './result-line'
import { SecondaryTableSelectionBar } from './secondary-table'
import ServiceIconLinks from './service-icon-links'
import { spotifyTrackSearchUrl } from '@/utils/track-links'

const TRACKS = { one: 'track', other: 'tracks' }
const MATCHES = { one: 'match', other: 'matches' }
const spotifySearchPath = '/api/v1/spotify/tracks/search'
const spotifySearchKey = ['tracks', 'spotify-track-search']

export function spotifyAutomaticMatchHistoryHref(changeId: string) {
  return `/tracks/changes?${new URLSearchParams({ changeId })}`
}

function queueSpotifyTrackSearch(
  apiBaseUrl: string,
  input: SpotifyTrackSearchInput,
) {
  return fetchApiData(apiBaseUrl, spotifySearchPath, EnrichmentResultSchema, {
    method: 'POST',
    body: JSON.stringify(SpotifyTrackSearchInputSchema.parse(input)),
  })
}

const tabMarketKey = 'spotify-track-search:market'

function rememberedMarket() {
  try {
    return window.sessionStorage.getItem(tabMarketKey)
  } catch {
    return null
  }
}

/** Offer a market in place when the installation only has Spotify app credentials. */
function useSpotifyTrackSearchMarket() {
  const [market, setMarket] = useState<string | null>(null)
  const [failureMessage, setFailureMessage] = useState('')
  const marketNeeded = market !== null
  async function withMarket<T>(
    search: (market: string | undefined) => Promise<T>,
    fallback: string,
  ) {
    setFailureMessage('')
    const selected = SpotifyTrackSearchMarketSchema.safeParse(
      market ?? rememberedMarket(),
    )
    try {
      const result = await search(selected.data)
      if (marketNeeded && selected.success) {
        try {
          window.sessionStorage.setItem(tabMarketKey, selected.data)
        } catch {
          // Searching also works when the browser disables session storage.
        }
        setMarket(null)
      }
      return result
    } catch (failure) {
      const message = errorMessage(failure, fallback)
      if (message === SPOTIFY_TRACK_SEARCH_MARKET_REQUIRED)
        setMarket((value) => value ?? '')
      else setFailureMessage(message)
      throw failure
    }
  }
  return {
    withMarket,
    failureMessage,
    marketNeeded,
    invalidMarket:
      marketNeeded && !SpotifyTrackSearchMarketSchema.safeParse(market).success,
    marketField: marketNeeded && (
      <label className="ds-field">
        <span className="ds-label">Spotify market</span>
        <Input
          aria-label="Spotify market"
          value={market}
          placeholder="AU"
          maxLength={2}
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setMarket(event.target.value.toUpperCase())}
        />
        <span className="ds-help">
          Enter a two-letter country code, then search again. This tab will
          remember it.
        </span>
      </label>
    ),
  }
}

export function useQueueSpotifyTrackSearch() {
  const { apiBaseUrl } = useConfig()
  const market = useSpotifyTrackSearchMarket()
  return {
    ...market,
    queue: (input: SpotifyTrackSearchInput) =>
      market.withMarket(
        (selected) =>
          queueSpotifyTrackSearch(apiBaseUrl, {
            ...input,
            ...(selected ? { market: selected } : {}),
          }),
        'Could not queue the Spotify search.',
      ),
  }
}

export function invalidateSpotifySearchJobs(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ['tracks'] }),
    client.invalidateQueries({ queryKey: ['jobs'] }),
    client.invalidateQueries({ queryKey: ['job-activity'] }),
  ])
}

/** Read saved direct results and the legacy job history for the recording. */
export function useSavedSpotifyTrackSearch(trackId: string, enabled = true) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: [...spotifySearchKey, trackId],
    enabled,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${spotifySearchPath}/${encodeURIComponent(trackId)}`,
        SpotifyTrackSearchSchema,
        { signal },
      ),
    refetchInterval: (query) =>
      isActiveSpotifyTrackSearch(query.state.data?.job)
        ? LASTFM_SYNC_POLL_MS
        : false,
  })
}

export function isActiveSpotifyTrackSearch(
  job: SpotifyTrackSearchJob | null | undefined,
) {
  return job?.status === 'queued' || job?.status === 'running'
}

export function useSpotifyTrackSearchStatus(trackIds: readonly string[]) {
  return useSpotifyTrackSearchStatusGroups([trackIds])
}

export function useSpotifyTrackSearchStatusForPages(
  pages: readonly (readonly { track?: Pick<TrackListItem, 'id'> | null }[])[],
) {
  // Keep each page's batch stable as the visible rows change around it.
  return useSpotifyTrackSearchStatusGroups(
    pages.map((items) =>
      items.flatMap(({ track }) => (track ? [track.id] : [])),
    ),
  )
}

function useSpotifyTrackSearchStatusGroups(
  groups: readonly (readonly string[])[],
) {
  const { apiBaseUrl } = useConfig()
  const chunks = groups.flatMap((group) => {
    const ids = [...new Set(group)]
    return Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) =>
      ids.slice(index * 100, (index + 1) * 100),
    )
  })
  const queries = useQueries({
    queries: chunks.map((trackIds) =>
      queryOptions({
        queryKey: [...spotifySearchKey, 'status', trackIds],
        queryFn: ({ signal }) =>
          fetchApiData(
            apiBaseUrl,
            `${spotifySearchPath}/status`,
            SpotifyTrackSearchStatusSchema,
            {
              method: 'POST',
              body: JSON.stringify(
                SpotifyTrackSearchStatusInputSchema.parse({ trackIds }),
              ),
              signal,
            },
          ),
        refetchInterval: (query) =>
          query.state.data?.items.some(({ job }) =>
            isActiveSpotifyTrackSearch(job),
          )
            ? LASTFM_SYNC_POLL_MS
            : false,
      }),
    ),
  })
  return {
    byId: new Map(
      queries.flatMap(({ data }) =>
        (data?.items ?? []).map((item) => [item.trackId, item]),
      ),
    ),
    isPending: queries.some((query) => query.isPending),
    isError: queries.some((query) => query.isError),
    retry: () => Promise.all(queries.map((query) => query.refetch())),
  }
}

export function SpotifyTrackSearchSelectionBar({
  selectedIds,
  onSelect,
  onPendingChange,
  freshness,
  catalogScope,
  disabled = false,
  total,
  otherStatus,
  otherActions,
}: {
  selectedIds: string[]
  onSelect: (ids: string[]) => void
  onPendingChange: (pending: boolean) => void
  freshness?: SpotifyTrackSearchFreshness
  catalogScope?: CatalogScopeQuery
  disabled?: boolean
  total?: number
  /** Another provider's queueing status and actions for the same selection. */
  otherStatus?: ReactNode
  otherActions?: ReactNode
}) {
  const search = useQueueSpotifyTrackSearch()
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const [batchId, setBatchId] = useState('')
  const [progress, setProgress] = useState(0)
  const broad = selectedIds.length > 5
  const queue = useMutation({
    retry: false,
    mutationFn: (ids: string[]) => {
      const batch = crypto.randomUUID()
      setBatchId(batch)
      return dispatchFilmSelection(
        ids,
        (chunk) =>
          search.queue({
            trackIds: chunk,
            batchId: batch,
            confirmBroadRun: ids.length > 5,
            freshness,
            catalogScope,
          }),
        setProgress,
      )
    },
    onMutate: () => {
      setProgress(0)
      onPendingChange(true)
    },
    onSuccess: (result, ids) => {
      const completed = new Set(result.completed)
      onSelect(ids.filter((id) => !completed.has(id)))
    },
    onSettled: async () => {
      try {
        await invalidateSpotifySearchJobs(client)
      } finally {
        onPendingChange(false)
      }
    },
  })
  const jobs = useSelectionBatch(apiBaseUrl, batchId, queue.data)
  const queueFeedback: ButtonFeedback | undefined = queue.isPending
    ? {
        phase: 'pending',
        label: `Submitting · ${formatCount(progress)} confirmed`,
      }
    : queue.isError
      ? { phase: 'failed', label: 'Could not submit searches' }
      : undefined
  const controls = (
    <div className="sec-selectbar-actions">
      {search.marketField}
      {search.failureMessage && (
        <span role="alert">{search.failureMessage}</span>
      )}
      {queue.isError && !search.failureMessage && (
        <span role="alert">
          {errorMessage(queue.error, 'Could not queue Spotify track searches.')}
        </span>
      )}
      {queue.data &&
        ((!search.marketNeeded && !search.failureMessage) ||
          queue.data.completed.length > 0) && (
          <span>
            <JobBatchReceipt
              mediaType="track"
              batch={jobs}
              name="Search Spotify tracks"
            />
            {queue.data.skipped > 0 &&
              ` ${formatCount(queue.data.skipped)} skipped`}
            {queue.data.interrupted && ' Submission unconfirmed.'}
            {queue.data.warnings.map((warning) => (
              <span key={warning} className="block">
                {warning}
              </span>
            ))}
          </span>
        )}
      {otherStatus}
      {(selectedIds.length > 0 ||
        queueFeedback ||
        queue.data ||
        otherStatus) && (
        <span className="ds-actions flex-wrap">
          {(selectedIds.length > 0 || queueFeedback || queue.data) && (
            <ConfirmAction
              variant="primary"
              confirm={broad}
              question={`Search Spotify for ${formatItemCount(selectedIds.length, TRACKS)}?`}
              details="Each track uses one search job. Unique exact matches link automatically."
              confirmLabel="Search Spotify tracks"
              disabled={
                !selectedIds.length ||
                disabled ||
                queue.isPending ||
                jobs?.active ||
                search.invalidMarket
              }
              feedback={queueFeedback}
              onConfirm={() => queue.mutate(selectedIds)}
            >
              Search Spotify tracks
            </ConfirmAction>
          )}
          {otherActions}
        </span>
      )}
    </div>
  )
  if (
    queue.isPending ||
    disabled ||
    (!selectedIds.length && (queueFeedback || queue.data || otherStatus))
  ) {
    if (!selectedIds.length && !queueFeedback && !queue.data && !otherStatus)
      return null
    return (
      <SecondaryTableSelectionBar
        selectedCount={selectedIds.length}
        total={total}
        hideWhenEmpty
      >
        {controls}
        {selectedIds.length > 0 && (
          <Button
            size="xs"
            variant="ghost"
            disabled={queue.isPending}
            onClick={() => onSelect([])}
          >
            Clear selection
          </Button>
        )}
      </SecondaryTableSelectionBar>
    )
  }
  return (
    <CheckedTrackActions ids={selectedIds} onSelect={onSelect}>
      {controls}
    </CheckedTrackActions>
  )
}

export function SpotifyTrackSearchJobStatus({
  job,
}: {
  job: SpotifyTrackSearchJob
}) {
  return (
    <JobStatusIndicator
      provider="spotify"
      job={job}
      name="Search Spotify tracks"
    />
  )
}

export function SpotifyTrackSearchResult({
  job,
  onReview,
  disabled,
  currentTrackId,
}: {
  job: SpotifyTrackSearchJob
  onReview?: () => void
  disabled?: boolean
  currentTrackId?: string
}) {
  if (job.status !== 'succeeded') return null
  if (job.acceptedTrackId) {
    if (job.acceptedTrackId === currentTrackId) return null
    return (
      <DetailLink kind="track" id={job.acceptedTrackId} tab="sources">
        {job.matchMethod === 'automatic'
          ? 'Matched automatically'
          : 'Matched track'}
      </DetailLink>
    )
  }
  return (
    <SpotifyTrackSearchResultAction
      resultCount={job.resultCount}
      disabled={disabled}
      onReview={onReview}
    />
  )
}

function SpotifyTrackSearchResultAction({
  resultCount,
  onReview,
  disabled,
}: {
  resultCount: number | null
  onReview?: () => void
  disabled?: boolean
}) {
  if (!resultCount)
    return (
      <span className="ds-muted">
        {resultCount === null ? 'Search skipped' : 'No matches'}
      </span>
    )
  return (
    onReview && (
      <Button
        size="xs"
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={onReview}
      >
        Review matches
      </Button>
    )
  )
}

export function SpotifyTrackSearchJobCell(props: {
  job: SpotifyTrackSearchJob | null | undefined
  interactive?: SpotifyTrackSearchStatus['items'][number]['interactive']
  onReview?: () => void
  disabled?: boolean
}) {
  const { interactive } = props
  if (interactive && !isActiveSpotifyTrackSearch(props.job)) {
    const succeeded = interactive.status === 'succeeded'
    return (
      <div className="secondary-cell-actions">
        <Status state={succeeded ? 'done' : 'failed'} />
        {succeeded && (
          <SpotifyTrackSearchResultAction
            resultCount={interactive.resultCount}
            onReview={props.onReview}
            disabled={props.disabled}
          />
        )}
      </div>
    )
  }
  if (!props.job)
    return (
      <JobStatusIndicator
        provider="spotify"
        job={null}
        name="Search Spotify tracks"
      />
    )
  return (
    <div className="secondary-cell-actions">
      <SpotifyTrackSearchJobStatus job={props.job} />
      <SpotifyTrackSearchResult
        job={props.job}
        onReview={props.onReview}
        disabled={props.disabled}
      />
    </div>
  )
}

export type SearchTrack = Pick<
  TrackListItem,
  'id' | 'title' | 'artists' | 'albumName' | 'durationSec'
> & { isrc?: string | null }

/**
 * A Last.fm suggestion in a track's Similar list that is not a saved library
 * track (SIMILAR-17). The Spotify track chosen for it is saved against the
 * suggestion, not against a library track.
 */
export type SpotifySearchSuggestion = Pick<
  LastfmSuggestion,
  'lastfmPath' | 'title' | 'artists' | 'durationSec'
> & {
  /** The library track whose Similar list holds the suggestion. */
  seedId: string
}

/**
 * What a manual Spotify search finds a recording for: a library track, whose
 * match links the recording and keeps its history, or a Last.fm suggestion.
 */
export type SpotifySearchTarget =
  | {
      track: SearchTrack
      onMatched: (targetId: string, automatic?: boolean) => void
      onSearchLibrary?: () => void
      initialSelection?: SpotifyTrackSearchSelection
    }
  | { suggestion: SpotifySearchSuggestion }

function TrackIdentity({
  track,
}: {
  track: Omit<SearchTrack, 'id'> & { spotifyUrl?: string; isrc?: string | null }
}) {
  return (
    <div className="dtl-identity">
      <span className="ds-cell-id">
        <strong>{track.title}</strong>
        {track.spotifyUrl && (
          <ServiceIconLinks
            links={[
              {
                provider: 'spotify',
                label: 'Spotify',
                url: spotifyTrackSearchUrl(track),
              },
            ]}
          />
        )}
      </span>
      <span>{track.artists.join(', ') || 'Unknown artist'}</span>
      <span className="ds-muted">
        {track.albumName ?? 'Album unknown'}
        {track.durationSec !== null &&
          ` · ${formatTrackDuration(track.durationSec)}`}
      </span>
      {track.isrc && <span className="ds-muted">ISRC {track.isrc}</span>}
    </div>
  )
}

const targetConflictStatus = 409
const TargetConflictErrorSchema = z.object({
  statusCode: z.literal(targetConflictStatus),
  data: SpotifyTrackSearchTargetConflictSchema,
})

export function SpotifyTrackSearchConfirmation({
  candidate,
  failure,
  pending,
  onConfirm,
  onChooseAnother,
  onClose,
  linksRecording = true,
}: {
  candidate: SpotifyTrackSearchCandidate
  failure: unknown
  pending: boolean
  onConfirm: () => void
  onChooseAnother: () => void
  onClose: () => void
  /** False for a Last.fm suggestion, which has no recording or history. */
  linksRecording?: boolean
}) {
  const parsed = TargetConflictErrorSchema.safeParse(failure)
  const conflict = parsed.success ? parsed.data.data : undefined
  return (
    <>
      <Section title="Spotify track to link">
        <TrackIdentity track={candidate} />
        {linksRecording && !conflict && (
          <p className="ds-help">
            Link this Spotify track to the recording and keep its listening
            history.
          </p>
        )}
      </Section>
      {failure != null && (
        <Notice tone="danger">
          {errorMessage(failure, 'Could not save the Spotify match.')}
          {conflict && (
            <>
              {' '}
              <DetailLink
                kind="track"
                id={conflict.trackId}
                tab="sources"
                className="underline break-words"
                onClick={(event) => {
                  if (
                    event.button === 0 &&
                    !event.metaKey &&
                    !event.altKey &&
                    !event.ctrlKey &&
                    !event.shiftKey
                  )
                    onClose()
                }}
              >
                Open Sources for {conflict.title}
              </DetailLink>
            </>
          )}
        </Notice>
      )}
      <div className="ds-actions flex-wrap">
        <Button
          variant="primary"
          disabled={pending || Boolean(conflict)}
          onClick={onConfirm}
          feedback={
            pending
              ? { phase: 'pending', label: 'Saving match…' }
              : conflict
                ? { phase: 'waiting', label: 'Review conflict' }
                : failure
                  ? { phase: 'failed', label: 'Could not save match' }
                  : undefined
          }
        >
          Confirm Spotify match
        </Button>
        <Button disabled={pending} onClick={onChooseAnother}>
          Choose another track
        </Button>
      </div>
    </>
  )
}

type SearchReceipt = { jobId: string } | { searchId: string }
export type SpotifyTrackSearchSelection = SearchReceipt & {
  candidate: SpotifyTrackSearchCandidate
}

export function searchReceiptId(receipt: SearchReceipt) {
  return 'searchId' in receipt ? receipt.searchId : receipt.jobId
}

export function SpotifyMusicBrainzEvidenceLink({
  trackId,
  evidence,
  onNavigate,
  label = 'MusicBrainz evidence',
}: {
  trackId: string
  evidence: TrackRecordingLookupEvidence
  onNavigate?: () => void
  label?: string
}) {
  return (
    <Link
      href={detailPageHref(
        { kind: 'track', id: trackId },
        new URLSearchParams({
          tab: 'sources',
          sourceProvider: 'musicbrainz',
          sourceMode: 'history',
          sourceSnapshot: evidence.snapshotId,
        }),
      )}
      prefetch={false}
      onClick={(event) => {
        if (
          event.button === 0 &&
          !event.metaKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.shiftKey
        )
          onNavigate?.()
      }}
    >
      {label}
    </Link>
  )
}

export function spotifyTrackSearchSavedResults(
  search: SpotifyTrackSearch | undefined,
) {
  if (
    !search ||
    search.job?.acceptedTrackId ||
    search.resultJob?.acceptedTrackId ||
    search.interactiveResults?.some((result) => result.acceptedTrackId)
  )
    return []
  const primary = search.resultJob === undefined ? search.job : search.resultJob
  const legacy = [
    ...(primary
      ? [
          {
            job: primary,
            query: search.query,
            candidates: search.candidates,
            musicBrainzEvidence: search.musicBrainzEvidence,
          },
        ]
      : []),
    ...(search.earlierResults ?? []),
  ].flatMap(({ job, candidates, musicBrainzEvidence }) =>
    job.status === 'succeeded' && !job.acceptedTrackId
      ? [
          {
            receipt: { jobId: job.jobId },
            searchedAt: job.finishedAt ?? job.createdAt,
            candidates,
            ...(musicBrainzEvidence ? { musicBrainzEvidence } : {}),
          },
        ]
      : [],
  )
  const interactive = (search.interactiveResults ?? []).map(
    ({ searchId, searchedAt, candidates, musicBrainzEvidence }) => ({
      receipt: { searchId },
      searchedAt,
      candidates,
      ...(musicBrainzEvidence ? { musicBrainzEvidence } : {}),
    }),
  )
  const seen = new Set<string>()
  return [...interactive, ...legacy]
    .sort((first, second) => second.searchedAt.localeCompare(first.searchedAt))
    .flatMap((result) => {
      const candidates = result.candidates.filter(({ spotifyTrackId }) => {
        if (seen.has(spotifyTrackId)) return false
        seen.add(spotifyTrackId)
        return true
      })
      return candidates.length ? [{ ...result, candidates }] : []
    })
}

export function SpotifyTrackSearchCandidates({
  candidates,
  disabled,
  onSelect,
}: {
  candidates: readonly SpotifyTrackSearchCandidate[]
  disabled?: boolean
  onSelect?: (candidate: SpotifyTrackSearchCandidate) => void
}) {
  return (
    <List compact aria-label="Spotify track matches">
      {candidates.map((candidate) => (
        <ListRow
          key={candidate.spotifyTrackId}
          thumb={
            <MediaThumb kind="track" src={candidate.artworkUrl} size={40} />
          }
          title={
            candidate.catalogMediaItemId ? (
              <RowTitle>
                <DetailLink
                  kind="track"
                  id={candidate.catalogMediaItemId}
                  title={candidate.title}
                >
                  {candidate.title}
                </DetailLink>
              </RowTitle>
            ) : onSelect ? (
              <RowTitle>
                <button
                  type="button"
                  title={candidate.title}
                  aria-label={`Review ${candidate.title}${candidate.albumName ? ` from ${candidate.albumName}` : ''}`}
                  disabled={disabled}
                  onClick={() => onSelect(candidate)}
                >
                  {candidate.title}
                </button>
              </RowTitle>
            ) : (
              <span className="ds-row-title" title={candidate.title}>
                {candidate.title}
              </span>
            )
          }
          by={[
            candidate.artists.join(', '),
            candidate.albumName,
            candidate.declineReasons?.join(', '),
            candidate.durationSec !== null
              ? formatTrackDuration(candidate.durationSec)
              : null,
            candidate.inLibrary === undefined
              ? null
              : candidate.inLibrary
                ? 'In library'
                : 'Outside library',
          ]
            .filter(Boolean)
            .join(' · ')}
          action={
            <span className="ds-actions">
              <ServiceIconLinks
                links={[
                  {
                    provider: 'spotify',
                    label: 'Spotify',
                    url: spotifyTrackSearchUrl(candidate),
                  },
                ]}
              />
              {candidate.catalogMediaItemId && onSelect && (
                <Button
                  size="xs"
                  disabled={disabled}
                  aria-label={`Review ${candidate.title}${candidate.albumName ? ` from ${candidate.albumName}` : ''}`}
                  onClick={() => onSelect(candidate)}
                >
                  Review
                </Button>
              )}
            </span>
          }
        />
      ))}
    </List>
  )
}

export function SpotifyTrackSearchReview(
  props: SpotifySearchTarget & {
    onClose: () => void
    searchMode?: 'edit-query' | 'review-results'
    focusOrigin?: HTMLElement
  },
) {
  const { onClose, searchMode, focusOrigin } = props
  const library = 'track' in props ? props : null
  const suggestion = 'suggestion' in props ? props.suggestion : null
  const identity: Omit<SearchTrack, 'id'> =
    'track' in props
      ? props.track
      : {
          title: props.suggestion.title,
          artists: props.suggestion.artists,
          albumName: null,
          durationSec: props.suggestion.durationSec,
        }
  const { apiBaseUrl } = useConfig()
  const catalog = useSpotifyTrackSearchMarket()
  const client = useQueryClient()
  const report = useReportResult()
  const trackId = library?.track.id ?? ''
  const path = `${spotifySearchPath}/${encodeURIComponent(trackId)}`
  const suggestionPath = suggestion ? lastfmSimilarPath(suggestion.seedId) : ''
  const savedKey = [...spotifySearchKey, trackId]
  const lookupKey = suggestion
    ? [
        ...lastfmSimilarKey(suggestion.seedId),
        'spotify-search',
        suggestion.lastfmPath,
      ]
    : [...savedKey, 'lookup']
  const acceptanceKey = suggestion
    ? [
        ...lastfmSimilarKey(suggestion.seedId),
        'spotify-match',
        suggestion.lastfmPath,
      ]
    : [...savedKey, 'accept']
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const titleId = useId()
  const [draft, setDraft] = useState(() =>
    spotifyInteractiveTrackSearchQuery(identity.title, identity.artists),
  )
  const [edited, setEdited] = useState(false)
  // A suggestion's match is saved only when the owner chooses a result.
  const autoMatch = library !== null && searchMode === 'edit-query' && !edited
  const [chosen, setChosen] = useState<SpotifyTrackSearchSelection | null>(
    library?.initialSelection ?? null,
  )
  // A suggestion's searches have no saved history: they show while open.
  const [suggestionResults, setSuggestionResults] = useState<
    NonNullable<SpotifyTrackSearch['interactiveResults']>
  >([])
  const saved = useSavedSpotifyTrackSearch(trackId, library !== null)
  const search: {
    data: SpotifyTrackSearch | undefined
    isPending: boolean
    isError: boolean
    isSuccess: boolean
  } = library
    ? {
        data: saved.data,
        isPending: saved.isPending,
        isError: saved.isError,
        isSuccess: saved.isSuccess,
      }
    : {
        data: {
          job: null,
          query: '',
          candidates: [],
          interactiveResults: suggestionResults,
        },
        isPending: false,
        isError: false,
        isSuccess: false,
      }
  const lookup = useMutation({
    mutationKey: lookupKey,
    retry: false,
    mutationFn: (
      input: z.infer<typeof SpotifyInteractiveTrackSearchInputSchema>,
    ) =>
      catalog.withMarket(
        (market) =>
          suggestion
            ? fetchApiData(
                apiBaseUrl,
                `${suggestionPath}/spotify-search`,
                LastfmSimilarSpotifySearchResultSchema,
                {
                  method: 'POST',
                  body: JSON.stringify(
                    LastfmSimilarSpotifySearchInputSchema.parse({
                      lastfmPath: suggestion.lastfmPath,
                      query: input.query,
                      market,
                    }),
                  ),
                },
              )
            : fetchApiData(
                apiBaseUrl,
                path,
                SpotifyInteractiveTrackSearchResultSchema,
                {
                  method: 'POST',
                  body: JSON.stringify(
                    SpotifyInteractiveTrackSearchInputSchema.parse({
                      ...input,
                      market,
                    }),
                  ),
                },
              ),
        'Could not search Spotify.',
      ),
    onMutate: () =>
      library
        ? client.cancelQueries({ queryKey: savedKey, exact: true })
        : undefined,
    onSuccess: async (result) => {
      setChosen(null)
      if (!library) {
        setSuggestionResults((previous) => [
          result,
          ...previous.filter(({ searchId }) => searchId !== result.searchId),
        ])
        return
      }
      client.setQueryData<SpotifyTrackSearch>(savedKey, (previous) => ({
        ...previous,
        job: previous?.job ?? null,
        query: previous?.query ?? result.query,
        candidates: previous?.candidates ?? [],
        interactiveResults: [
          result,
          ...(previous?.interactiveResults ?? []).filter(
            ({ searchId }) => searchId !== result.searchId,
          ),
        ],
      }))
      if (result.acceptedTrackId && result.automaticChangeId) {
        report({
          text: 'Auto-matched to Spotify.',
          action: {
            label: 'View change',
            href: spotifyAutomaticMatchHistoryHref(result.automaticChangeId),
          },
        })
        library.onMatched(result.acceptedTrackId, true)
        onClose()
        await invalidateScrobbleLinks(client, trackId)
      }
    },
    onSettled: () => {
      if (!library) return
      void client.invalidateQueries({
        queryKey: [...spotifySearchKey, 'status'],
        predicate: ({ queryKey }) => {
          const trackIds = queryKey[3]
          return Array.isArray(trackIds) && trackIds.includes(trackId)
        },
      })
      void client.invalidateQueries({
        queryKey: ['tracks', 'metadata-selection'],
      })
    },
  })
  const accept = useMutation({
    mutationKey: acceptanceKey,
    retry: false,
    mutationFn: async (input: NonNullable<typeof chosen>) => {
      if (suggestion) {
        // A suggestion's results all come from searches made in this dialog.
        if (!('searchId' in input))
          throw new Error('Search Spotify again, then choose a track.')
        return {
          similar: await fetchApiData(
            apiBaseUrl,
            `${suggestionPath}/spotify-match`,
            LastfmSimilarSchema,
            {
              method: 'POST',
              body: JSON.stringify(
                LastfmSimilarSpotifyMatchInputSchema.parse({
                  lastfmPath: suggestion.lastfmPath,
                  searchId: input.searchId,
                  spotifyTrackId: input.candidate.spotifyTrackId,
                }),
              ),
            },
          ),
        }
      }
      return fetchApiData(
        apiBaseUrl,
        `${path}/accept`,
        SpotifyTrackSearchAcceptResultSchema,
        {
          method: 'POST',
          errorData: {
            status: targetConflictStatus,
            schema: SpotifyTrackSearchTargetConflictSchema,
          },
          body: JSON.stringify(
            SpotifyTrackSearchAcceptInputSchema.parse({
              ...('jobId' in input
                ? { jobId: input.jobId }
                : { searchId: input.searchId }),
              spotifyTrackId: input.candidate.spotifyTrackId,
            }),
          ),
        },
      )
    },
    onSuccess: async (result) => {
      if ('similar' in result) {
        // The saved list answers with the suggestion's new Spotify track.
        const queryKey = lastfmSimilarKey(result.similar.itemId)
        await client.cancelQueries({ queryKey, exact: true })
        client.setQueryData(queryKey, result.similar)
        onClose()
        return
      }
      const { targetId } = result
      library?.onMatched(targetId)
      onClose()
      await invalidateScrobbleLinks(
        client,
        trackId !== targetId ? trackId : undefined,
      )
    },
  })
  useEffect(() => {
    const element = dialog.current
    const previous = focusOrigin ?? document.activeElement
    if (!element?.open) element?.showModal()
    if (searchMode === 'edit-query') searchInput.current?.focus()
    else closeButton.current?.focus()
    return () => {
      element?.close()
      if (!(previous instanceof HTMLElement) || !previous.isConnected) return
      // Desktop More is hidden once the pointer and focus have both left its row.
      if (
        focusOrigin?.closest('.ds-play[data-place="row"]') &&
        getComputedStyle(previous).visibility === 'hidden'
      )
        previous
          .closest('tr, .ds-row')
          ?.querySelector<HTMLElement>('a[data-workspace-href]')
          ?.focus({ preventScroll: true })
      previous.focus({ preventScroll: true })
    }
  }, [searchMode, focusOrigin])
  const job = search.data?.job
  const latestInteractive = search.data?.interactiveResults?.[0]
  const jobTime = job?.finishedAt ?? job?.startedAt ?? job?.createdAt
  const directWasLatest =
    latestInteractive && (!jobTime || latestInteractive.searchedAt >= jobTime)
  const savedResults = spotifyTrackSearchSavedResults(search.data)
  const searchActive = isActiveSpotifyTrackSearch(job)
  const confirmation =
    !searchActive &&
    chosen &&
    savedResults.some(
      (result) =>
        searchReceiptId(result.receipt) === searchReceiptId(chosen) &&
        result.candidates.some(
          (candidate) =>
            candidate.spotifyTrackId === chosen.candidate.spotifyTrackId,
        ),
    )
      ? chosen
      : null
  const query = SpotifyTrackSearchQuerySchema.safeParse(draft)
  const changingMatch =
    accept.isPending ||
    (lookup.isPending && lookup.variables?.intent === 'match')
  const canSubmit =
    query.success &&
    !catalog.invalidMarket &&
    !search.isPending &&
    !lookup.isPending &&
    !accept.isPending &&
    !searchActive
  return (
    <dialog
      ref={dialog}
      className={searchMode ? 'sec-drawer' : 'dtl-dialog'}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!changingMatch) onClose()
      }}
      onClick={(event) => {
        event.stopPropagation()
        if (!changingMatch && event.target === event.currentTarget) onClose()
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className={searchMode ? 'ds-inspector' : 'dtl-dialog-inner'}>
        <div className="ds-inspector-bar">
          <div className="ds-crumbs">
            <b id={titleId}>Spotify track search</b>
          </div>
          <Button
            ref={closeButton}
            variant="ghost"
            icon
            aria-label="Close Spotify track search"
            disabled={changingMatch}
            onClick={onClose}
          >
            <X className="ds-i" aria-hidden="true" />
          </Button>
        </div>
        <div className={searchMode ? 'ds-inspector-body' : 'dtl-dialog-body'}>
          <Section
            title={library ? 'Library track' : 'Last.fm suggestion'}
            flush
          >
            <TrackIdentity track={identity} />
          </Section>
          {searchMode && (
            <Section>
              <form
                className="data-stack"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (
                    canSubmit &&
                    query.success &&
                    !client.isMutating({ mutationKey: lookupKey, exact: true })
                  )
                    lookup.mutate({
                      query: query.data,
                      intent: autoMatch ? 'match' : undefined,
                    })
                }}
              >
                <label className="ds-field">
                  <span className="ds-label">Search Spotify</span>
                  <Input
                    ref={searchInput}
                    type="search"
                    value={draft}
                    maxLength={200}
                    disabled={changingMatch}
                    onChange={(event) => {
                      setEdited(true)
                      setDraft(event.target.value)
                    }}
                  />
                </label>
                {autoMatch && (
                  <p className="ds-help">
                    One recording can link automatically when the library
                    evidence supports it.
                  </p>
                )}
                {catalog.marketField}
                <div className="ds-actions">
                  <Button
                    type="submit"
                    disabled={!canSubmit}
                    feedback={mutationFeedback(lookup, {
                      pending: 'Searching…',
                      success: lookup.data?.candidates.length
                        ? `${formatCount(lookup.data.candidates.length)} matches`
                        : 'No matches',
                      error: 'Search failed',
                    })}
                  >
                    Search
                  </Button>
                  {library?.onSearchLibrary && (
                    <Button
                      type="button"
                      disabled={changingMatch}
                      onClick={library.onSearchLibrary}
                    >
                      Search library tracks
                    </Button>
                  )}
                </div>
              </form>
              {catalog.failureMessage && (
                <Notice tone="danger">{catalog.failureMessage}</Notice>
              )}
              {!lookup.isPending &&
                directWasLatest &&
                latestInteractive.candidates.length === 0 && (
                  <>
                    {!lookup.isSuccess && (
                      <p role="status" className="ds-help">
                        No matches
                      </p>
                    )}
                    {library && latestInteractive.musicBrainzEvidence && (
                      <SpotifyMusicBrainzEvidenceLink
                        trackId={library.track.id}
                        evidence={latestInteractive.musicBrainzEvidence}
                        onNavigate={onClose}
                      />
                    )}
                  </>
                )}
            </Section>
          )}
          {search.isPending && <Skeleton height={48} />}
          {search.isError && (
            <Notice
              tone="danger"
              action={
                <ReadButton size="xs" read={() => saved.refetch()}>
                  Retry
                </ReadButton>
              }
            >
              Could not load the saved Spotify search.
            </Notice>
          )}
          {library &&
            search.data?.latestJobMusicBrainzEvidence &&
            search.data.latestJobMusicBrainzEvidence.snapshotId !==
              search.data.musicBrainzEvidence?.snapshotId && (
              <Section>
                <SpotifyMusicBrainzEvidenceLink
                  trackId={library.track.id}
                  evidence={search.data.latestJobMusicBrainzEvidence}
                  label="Latest Spotify search MusicBrainz evidence"
                  onNavigate={onClose}
                />
              </Section>
            )}
          {lookup.isPending ? (
            <Skeleton height={48} />
          ) : job?.acceptedTrackId ? (
            <SpotifyTrackSearchResult job={job} />
          ) : confirmation ? (
            <SpotifyTrackSearchConfirmation
              candidate={confirmation.candidate}
              failure={accept.error}
              pending={accept.isPending}
              onConfirm={() => {
                if (
                  !client.isMutating({
                    mutationKey: acceptanceKey,
                    exact: true,
                  })
                )
                  accept.mutate(confirmation)
              }}
              onChooseAnother={() => setChosen(null)}
              onClose={onClose}
              linksRecording={library !== null}
            />
          ) : savedResults.length > 0 ? (
            savedResults.map(
              (
                { receipt, searchedAt, candidates, musicBrainzEvidence },
                index,
              ) => (
                <Section
                  key={searchReceiptId(receipt)}
                  title={
                    searchMode === 'edit-query' &&
                    lookup.data?.searchId === searchReceiptId(receipt)
                      ? 'Spotify results'
                      : formatItemCount(candidates.length, MATCHES)
                  }
                  note={
                    index > 0 ||
                    ('jobId' in receipt && receipt.jobId !== job?.jobId)
                      ? formatDateTime(searchedAt)
                      : undefined
                  }
                >
                  {library && musicBrainzEvidence && (
                    <SpotifyMusicBrainzEvidenceLink
                      trackId={library.track.id}
                      evidence={musicBrainzEvidence}
                      onNavigate={onClose}
                    />
                  )}
                  <SpotifyTrackSearchCandidates
                    candidates={candidates}
                    disabled={searchActive}
                    onSelect={(candidate) => {
                      accept.reset()
                      setChosen({ ...receipt, candidate })
                    }}
                  />
                </Section>
              ),
            )
          ) : (
            search.isSuccess &&
            (!directWasLatest || searchActive) && (
              <Section>
                {job ? (
                  <SpotifyTrackSearchJobCell job={job} />
                ) : (
                  <p>No saved Spotify search.</p>
                )}
              </Section>
            )
          )}
        </div>
      </div>
    </dialog>
  )
}
