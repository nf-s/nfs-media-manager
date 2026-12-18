'use client'

import { ReadButton } from '@/components/read-button'
import { useEffect, useId, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Job } from '@repo/schemas/job'
import { ExternalLink } from 'lucide-react'
import {
  AlbumCandidatePreviewInputSchema,
  AlbumCandidatePreviewSchema,
  MatchAvailabilityResultSchema,
  StoredMatchCandidateSchema,
  type AlbumCandidatePreviewInput,
  type MatchAvailability,
  type UnresolvedMatch,
  MatchSearchInputSchema,
  MatchSearchResultSchema,
  UnresolvedMatchListSchema,
  type MatchCandidate,
  type MatchKind,
} from '@repo/schemas/find-match'
import type { MatchChoice } from '@repo/schemas/match-decisions'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { fetchApiData } from '@/utils/api'
import { errorMessage } from './lastfm-sync'
import { DetailLink } from './detail-link'
import { MediaThumb } from './media-artwork'
import { useConfig } from './providers'
import { ConfirmAction } from './confirm-action'
import { formatItemCount, formatTrackLength } from '@repo/ui/lib/format'

export type MatchScope = { kind: MatchKind; id: string }

/** What a source row's Find match receives from the Sources list. */
export type FindMatchContext = {
  canRefresh: boolean
  lookup?: UnresolvedMatch
  canSearch?: boolean
  enterIdentifier?: () => void
  /** Candidates an ambiguous lookup kept, listed without a new search. */
  stored: MatchCandidate[]
  /** Where `stored` came from: a job's kept candidates, or a stored list. */
  storedOrigin?:
    | { origin: 'job-candidates'; jobId: string }
    | { origin: 'stored-candidates' }
  /** The item's own search text, when known before a search. */
  query?: string
  cancel: () => void
  /** Called after a candidate is stored, to show the row's history. */
  chosen: () => void
  onJob?: (job: Job) => void
  onPendingChange?: (pending: boolean) => void
}

type FindMatchChoice = { job?: Job; refreshError?: string }

/** How a listed candidate was chosen, as a request that stores it says. */
export function matchChoice(
  candidate: MatchCandidate,
  from: NonNullable<FindMatchContext['storedOrigin']> | { query: string },
): MatchChoice {
  const listed = {
    title: candidate.title.slice(0, 1000),
    credits: candidate.subtitle ? [candidate.subtitle.slice(0, 500)] : [],
    releaseDate: candidate.releaseDate?.slice(0, 40) ?? null,
  }
  if (!('query' in from)) return { ...from, candidate: listed }
  const query = from.query.trim().slice(0, 200)
  return {
    origin: 'search',
    ...(query ? { query } : {}),
    candidate: listed,
  }
}

/**
 * The providers whose latest lookup for the item found no match or several.
 * Keyed under jobs so it reloads when a refresh is queued or finishes.
 */
export function useUnresolvedMatches(
  scope: MatchScope | undefined,
  enabled: boolean,
  jobId?: string,
) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: [
      'jobs',
      'find-match-unresolved',
      scope?.kind,
      scope?.id,
      ...(jobId ? [jobId] : []),
    ],
    enabled: Boolean(scope) && enabled,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/find-match/unresolved?${new URLSearchParams(scope ? { kind: scope.kind, id: scope.id, ...(jobId ? { jobId } : {}) } : {})}`,
        UnresolvedMatchListSchema,
        { signal },
      ),
  })
}

export function MatchAvailabilityAction({
  input,
  onSaved,
  disabled,
  onPendingChange,
}: {
  input: MatchAvailability
  onSaved?: () => void
  disabled?: boolean
  onPendingChange?: (pending: boolean) => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const reopen = input.action === 'restore-automatic'
  const change = useMutation({
    retry: false,
    mutationFn: () =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/find-match/availability',
        MatchAvailabilityResultSchema,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
  useEffect(() => {
    onPendingChange?.(change.isPending)
  }, [change.isPending, onPendingChange])
  return (
    <>
      <ConfirmAction
        size="xs"
        question={reopen ? 'Reopen this match?' : 'No match at this provider?'}
        details={
          reopen
            ? 'Allow lookups again.'
            : 'Skip this item at this provider until you reopen it in Matches → Decisions.'
        }
        disabled={disabled || change.isPending || change.isSuccess}
        feedback={mutationFeedback(change, {
          pending: 'Saving…',
          success: reopen ? 'Reopened' : 'Saved',
          error: 'Could not save',
        })}
        confirmLabel={reopen ? 'Reopen' : 'No match'}
        onConfirm={() => change.mutate(undefined, { onSuccess: onSaved })}
      >
        {reopen ? 'Reopen' : 'No match at this provider'}
      </ConfirmAction>
      {change.isError && (
        <Notice tone="danger">
          {errorMessage(change.error, 'Could not save the decision.')}
        </Notice>
      )}
    </>
  )
}

/** The year of a provider date such as `2020`, `2020-05` or `2020-05-01`. */
export function candidateYear(value: string | null) {
  return value && /^\d{4}/.test(value) ? value.slice(0, 4) : null
}

/**
 * The search field's text: what the owner typed, else the search asked for,
 * else the query the last search used, else the item's own text. The search
 * asked for comes before any result, so the field never shows another query
 * while that search runs or after it fails.
 */
export function searchFieldValue(
  text: string | null,
  request: { q?: string } | null,
  resultQuery: string | undefined,
  itemQuery: string | undefined,
) {
  return text ?? request?.q ?? resultQuery ?? itemQuery ?? ''
}

/**
 * Searches one provider for an item, in place in its source row, and stores
 * the candidate the owner chooses.
 */
export function FindMatch({
  scope,
  provider,
  label,
  context,
  chooseUnavailable,
  onRead,
  onChoose,
  choosePending = 'Saving ID…',
}: {
  scope: MatchScope
  provider: string
  label: string
  context: FindMatchContext
  /** Why a candidate cannot be chosen now. */
  chooseUnavailable?: string
  onRead?: () => void
  onChoose: (
    candidate: MatchCandidate,
    match: MatchChoice,
  ) => Promise<FindMatchChoice | void>
  choosePending?: string
}) {
  const { apiBaseUrl } = useConfig()
  const inputId = useId()
  const client = useQueryClient()
  const lookup =
    context.lookup?.outcome === 'suggested' ? undefined : context.lookup
  const preview = useMutation({
    retry: false,
    mutationFn: (input: AlbumCandidatePreviewInput) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/find-match/preview',
        AlbumCandidatePreviewSchema,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      ),
  })
  const [text, setText] = useState<string | null>(null)
  const stored = context.stored
  // The search asked for: none while stored candidates are listed, the
  // item's own text when `q` is absent, or what the owner typed.
  const [request, setRequest] = useState<{ q?: string } | null>(
    stored.length || lookup || context.canSearch === false ? null : {},
  )
  const search = useQuery({
    queryKey: [
      'find-match',
      scope.kind,
      scope.id,
      provider,
      request?.q ?? null,
    ],
    enabled: request !== null,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      const result = await fetchApiData(
        apiBaseUrl,
        '/api/v1/find-match/search',
        MatchSearchResultSchema,
        {
          method: 'POST',
          signal,
          body: JSON.stringify(
            MatchSearchInputSchema.parse({
              kind: scope.kind,
              id: scope.id,
              provider,
              ...(request?.q ? { q: request.q } : {}),
            }),
          ),
        },
      )
      onRead?.()
      return result
    },
  })
  const choose = useMutation({
    retry: false,
    mutationFn: ({
      candidate,
      match,
    }: {
      candidate: MatchCandidate
      match: MatchChoice
    }) => onChoose(candidate, match),
    onSuccess: (result) => {
      if (result?.refreshError) return
      if (result?.job) context.onJob?.(result.job)
      context.chosen()
      if (lookup) void client.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
  const { onPendingChange } = context
  useEffect(() => {
    onPendingChange?.(choose.isPending)
  }, [choose.isPending, onPendingChange])
  const value = searchFieldValue(
    text,
    request,
    search.data?.query,
    context.query,
  )
  const items = request === null ? stored : (search.data?.items ?? [])
  const listedBy = (candidate: MatchCandidate) =>
    matchChoice(
      candidate,
      request && search.data
        ? { query: search.data.query }
        : (context.storedOrigin ?? { origin: 'stored-candidates' }),
    )
  const searching = search.isFetching
  const busy = searching || choose.isPending || preview.isPending
  return (
    <div className="data-stack">
      {lookup && <p className="ds-muted">{lookup.reason ?? lookup.outcome}</p>}
      {context.canSearch !== false && (
        <form
          className="data-identifier"
          onSubmit={(event) => {
            event.preventDefault()
            const q = value.trim().slice(0, 200)
            if (!q || busy) return
            choose.reset()
            preview.reset()
            if (request?.q === q) void search.refetch()
            else setRequest({ q })
          }}
        >
          <Label htmlFor={inputId}>Search {label}</Label>
          <Input
            id={inputId}
            value={value}
            maxLength={200}
            disabled={choose.isPending}
            onChange={(event) => setText(event.target.value)}
          />
          <span className="ds-actions">
            <Button
              type="submit"
              disabled={busy || !value.trim()}
              feedback={mutationFeedback(
                {
                  isPending: searching,
                  isError: search.isError,
                  isSuccess: search.isSuccess,
                },
                {
                  pending: 'Searching…',
                  success: search.data?.items.length
                    ? `${search.data.items.length} matches`
                    : 'No matches',
                  error: 'Search failed',
                },
              )}
            >
              {lookup ? 'Search again' : 'Search'}
            </Button>
            <Button
              type="button"
              disabled={choose.isPending}
              onClick={() => {
                if (request && lookup) {
                  setRequest(null)
                  setText(null)
                  preview.reset()
                } else context.cancel()
              }}
            >
              {request && lookup ? 'Saved candidates' : 'Cancel'}
            </Button>
          </span>
        </form>
      )}
      {request && search.isError && !searching && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => search.refetch()}>
              Retry
            </ReadButton>
          }
        >
          {errorMessage(search.error, `Could not search ${label}.`)}
        </Notice>
      )}
      {choose.isError && (
        <Notice tone="danger">
          {errorMessage(choose.error, 'Could not save the ID.')}
        </Notice>
      )}
      {choose.data?.refreshError && choose.variables && (
        <Notice
          tone="attention"
          action={
            <Button
              feedback={{ phase: 'partial', label: 'ID saved · retry refresh' }}
              disabled={busy}
              onClick={() => {
                if (choose.variables) choose.mutate(choose.variables)
              }}
            >
              Retry refresh
            </Button>
          }
        >
          {choose.data.refreshError}
        </Notice>
      )}
      {searching ? (
        <div className="data-stack" role="status" aria-busy="true">
          <span className="sr-only">Searching {label}</span>
          <Skeleton height={48} />
          <Skeleton height={48} />
        </div>
      ) : items.length ? (
        <List compact aria-label={`${label} candidates`}>
          {items.map((candidate) => {
            const saved = StoredMatchCandidateSchema.safeParse(candidate).data
            const reason =
              saved?.reason ??
              (request === null
                ? (lookup?.reason ?? lookup?.outcome)
                : undefined)
            const tracks =
              scope.kind === 'album'
                ? AlbumCandidatePreviewInputSchema.safeParse({
                    albumId: scope.id,
                    provider,
                    referenceType: candidate.referenceType,
                    externalId: candidate.externalId,
                  }).data
                : undefined
            const chosen = choose.variables?.candidate
            const pending =
              choose.isPending &&
              chosen?.externalId === candidate.externalId &&
              chosen.referenceType === candidate.referenceType
            return (
              <ListRow
                key={`${candidate.referenceType}:${candidate.externalId}`}
                thumb={
                  <MediaThumb
                    kind={scope.kind}
                    src={candidate.artworkUrl}
                    size={40}
                  />
                }
                title={
                  <RowTitle>
                    {candidate.catalogMediaItemId ? (
                      <DetailLink
                        kind={scope.kind}
                        id={candidate.catalogMediaItemId}
                        title={candidate.title}
                      >
                        {candidate.title}
                      </DetailLink>
                    ) : (
                      <span title={candidate.title}>{candidate.title}</span>
                    )}
                  </RowTitle>
                }
                by={[
                  candidate.subtitle,
                  candidateYear(candidate.releaseDate),
                  saved?.type,
                  saved?.reason,
                  candidate.current ? 'Current' : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                play={
                  <span className="ds-actions">
                    {candidate.url && (
                      <Button size="xs" variant="ghost" icon asChild>
                        <a
                          href={candidate.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`Open on ${label} (new tab)`}
                          aria-label={`Open ${candidate.title} on ${label} (opens in a new tab)`}
                        >
                          <ExternalLink
                            className="ds-i"
                            data-size="sm"
                            aria-hidden
                          />
                        </a>
                      </Button>
                    )}
                    <ConfirmAction
                      size="xs"
                      confirm={Boolean(reason)}
                      question={`Choose ${candidate.title}?`}
                      details={[
                        candidate.subtitle,
                        candidateYear(candidate.releaseDate),
                        saved?.type,
                        reason,
                        'This identifier skips automatic verification.',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                      confirmLabel="Choose"
                      disabled={
                        busy || candidate.current || Boolean(chooseUnavailable)
                      }
                      title={
                        candidate.current
                          ? 'Stored now'
                          : (chooseUnavailable ?? undefined)
                      }
                      ariaLabel={`Choose ${candidate.title}`}
                      onConfirm={() =>
                        choose.mutate({ candidate, match: listedBy(candidate) })
                      }
                      feedback={
                        pending
                          ? { phase: 'pending', label: choosePending }
                          : choose.isError &&
                              chosen?.externalId === candidate.externalId &&
                              chosen.referenceType === candidate.referenceType
                            ? { phase: 'failed', label: 'Could not save ID' }
                            : undefined
                      }
                    >
                      Choose
                    </ConfirmAction>
                  </span>
                }
              >
                {tracks && (
                  <Button
                    size="xs"
                    variant="link"
                    onClick={() => preview.mutate(tracks)}
                    disabled={busy}
                    aria-label={`Preview tracks for ${candidate.title}`}
                  >
                    Preview tracks
                  </Button>
                )}
              </ListRow>
            )
          })}
        </List>
      ) : null}
      {preview.isPending && <p role="status">Loading tracks…</p>}
      {preview.isError && (
        <Notice tone="danger">
          {errorMessage(preview.error, 'Could not preview tracks.')}
        </Notice>
      )}
      {preview.data && (
        <div className="data-stack">
          <strong>
            {preview.data.title} · {preview.data.artists.join(', ')} ·{' '}
            {formatItemCount(preview.data.trackCount, {
              one: 'track',
              other: 'tracks',
            })}
          </strong>
          <ol>
            {preview.data.tracks.map((track) => (
              <li key={track.position}>
                {track.title} ·{' '}
                {formatTrackLength(
                  track.durationSec === null ? null : track.durationSec * 1000,
                )}
              </li>
            ))}
          </ol>
          <Button size="xs" onClick={() => preview.reset()}>
            Close preview
          </Button>
        </div>
      )}
      {lookup && scope.kind !== 'track' && (
        <div className="ds-actions">
          {context.enterIdentifier ? (
            <Button size="xs" onClick={context.enterIdentifier}>
              Enter identifier
            </Button>
          ) : (
            <Button size="xs" asChild>
              <DetailLink
                kind={scope.kind}
                id={scope.id}
                onClick={context.cancel}
                tab="sources"
                view={{ sourceProvider: provider, sourceMode: 'edit' }}
              >
                Enter identifier
              </DetailLink>
            </Button>
          )}
          <MatchAvailabilityAction
            input={{
              action: 'no-match',
              kind: scope.kind,
              id: scope.id,
              jobId: lookup.jobId,
              provider,
            }}
            disabled={busy}
            onSaved={context.chosen}
            onPendingChange={onPendingChange}
          />
        </div>
      )}
    </div>
  )
}
