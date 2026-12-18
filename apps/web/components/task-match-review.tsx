'use client'

import { useState, useDeferredValue, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import {
  MatchAvailabilityResultSchema,
  ReviewTargetsPageSchema,
  type NeedsMatchPage,
} from '@repo/schemas/find-match'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Notice } from '@repo/ui/components/ds/feedback'
import { fetchApiData } from '@/utils/api'
import { trackDetailOptions } from '@/utils/detail-queries'
import { useConfig } from './providers'
import { DetailLink } from './detail-link'
import { MoreRows } from './browse-items'
import { ConfirmAction } from './confirm-action'
import { changeTrackScrobbleMatch } from './track-merge'
import { useLastfmLinkUpdate } from './lastfm-link-controls'
import { SpotifyTrackSearchReview } from './spotify-track-search'
import { TidalTrackMatchReviewDialog } from './tidal-track-match'
import { SonovaultCandidateReviewDialog } from './sonovault-track-candidates'

type TaskRow = NeedsMatchPage['items'][number]
type Review = NonNullable<TaskRow['review']>

function RecordingReview({
  row,
  onClose,
  onPendingChange,
}: {
  row: TaskRow
  onClose: () => void
  onPendingChange?: (pending: boolean) => void
}) {
  const { apiBaseUrl } = useConfig()
  const track = useQuery(trackDetailOptions(apiBaseUrl, row.id))
  if (!track.data)
    return track.isError ? (
      <Button onClick={() => void track.refetch()}>Retry loading track</Button>
    ) : (
      <span role="status">Loading track…</span>
    )
  if (row.provider === 'spotify')
    return createPortal(
      <SpotifyTrackSearchReview
        track={track.data}
        searchMode="review-results"
        onClose={onClose}
        onMatched={onClose}
        onPendingChange={onPendingChange}
      />,
      document.body,
    )
  if (row.provider === 'tidal')
    return createPortal(
      <TidalTrackMatchReviewDialog
        track={track.data}
        onClose={onClose}
        onPendingChange={onPendingChange}
      />,
      document.body,
    )
  return createPortal(
    <SonovaultCandidateReviewDialog
      track={track.data}
      onClose={onClose}
      onPendingChange={onPendingChange}
    />,
    document.body,
  )
}

export function TaskMatchReview({
  row,
  review,
  onClose,
  onPendingChange,
  onNestedPendingChange,
}: {
  row: TaskRow
  review: Review
  onClose: () => void
  onPendingChange?: (pending: boolean) => void
  onNestedPendingChange?: (pending: boolean) => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const q = useDeferredValue(text.trim())
  const target = review.target
  const results = useInfiniteQuery({
    queryKey: ['match-targets', target, q],
    initialPageParam: 1,
    enabled: Boolean(target && q),
    queryFn: ({ signal, pageParam }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/find-match/targets?' +
          new URLSearchParams({
            target: target ?? '',
            q,
            page: String(pageParam),
            size: '10',
          }),
        ReviewTargetsPageSchema,
        { signal },
      ),
    getNextPageParam: (last) =>
      last.page < last.pageCount ? last.page + 1 : undefined,
  })
  function finish() {
    for (const key of [
      'jobs',
      'tracks',
      'track',
      'playlists',
      'collections',
      'collection',
      'history',
      'albums',
      'films',
      'film',
      'people',
      'person',
      'mixes',
      'artist',
      'artists',
    ])
      void client.invalidateQueries({ queryKey: [key] })
    if (active.current) onClose()
  }
  const albumLink = useLastfmLinkUpdate()
  const choose = useMutation({
    retry: false,
    mutationFn: async (targetId: string) => {
      if (
        row.step === 'scrobble-album-link' &&
        row.identity.title &&
        row.identity.credits[0]
      ) {
        await albumLink.mutateAsync({
          action: 'link',
          albumId: targetId,
          artistName: row.identity.credits[0],
          albumName: row.identity.title,
        })
      } else if (review.scrobble) {
        await changeTrackScrobbleMatch(apiBaseUrl, row.id, targetId, {
          ...review.scrobble,
          artistName: null,
          trackName: null,
        })
      } else {
        await fetchApiData(
          apiBaseUrl,
          '/api/v1/find-match/choose',
          MatchAvailabilityResultSchema,
          {
            method: 'POST',
            body: JSON.stringify({
              id: row.id,
              revision: review.revision,
              targetId,
            }),
          },
        )
      }
    },
    onSuccess: finish,
  })
  useEffect(() => {
    onPendingChange?.(choose.isPending)
  }, [choose.isPending, onPendingChange])
  function action(id: string, name: string) {
    return (
      <ConfirmAction
        disabled={choose.isPending}
        question={`Match ${row.identity.title} to ${name}?`}
        confirmLabel="Choose"
        onConfirm={() => choose.mutate(id)}
      >
        Choose
      </ConfirmAction>
    )
  }
  return (
    <>
      {review.sourceName && <strong>{review.sourceName}</strong>}
      <p>{row.reason ?? row.outcome}</p>
      {[
        'spotify-track-search',
        'tidal-track-match',
        'sonovault-track',
      ].includes(row.step) &&
        (open ? (
          <RecordingReview
            row={row}
            onClose={finish}
            onPendingChange={onNestedPendingChange}
          />
        ) : (
          <Button onClick={() => setOpen(true)}>Review saved results</Button>
        ))}
      {review.candidates.length > 0 && (
        <ol>
          {review.candidates.map((candidate) => {
            const label = [
              candidate.title,
              candidate.credits.join(', '),
              candidate.year,
              candidate.externalId,
            ]
              .filter(Boolean)
              .join(' · ')
            const id = candidate.externalId
            return (
              <li key={candidate.rank}>
                {id && (target || review.scrobble) ? (
                  <DetailLink
                    kind={target ?? 'track'}
                    id={id}
                    onClick={onClose}
                  >
                    {label}
                  </DetailLink>
                ) : (
                  label
                )}
                <div className="ds-muted">{candidate.reason}</div>
                {id && (target || review.scrobble) && action(id, label)}
              </li>
            )
          })}
        </ol>
      )}
      {target && (
        <>
          <label>
            Search saved{' '}
            {
              {
                album: 'albums',
                artist: 'artists',
                person: 'people',
                collection: 'collections',
                film: 'films',
              }[target]
            }
            <Input
              value={text}
              maxLength={200}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          {q && results.isPending && <span role="status">Searching…</span>}
          {q && results.isError && (
            <Button
              onClick={() =>
                void (results.isFetchNextPageError
                  ? results.fetchNextPage()
                  : results.refetch())
              }
            >
              Retry search
            </Button>
          )}
          {q && results.data && (
            <>
              {results.data.pages[0]?.totalCount === 0 && <p>No results.</p>}
              {results.data.pages
                .flatMap((page) => page.items)
                .map(({ id, identity }) => {
                  const name = [
                    identity.title,
                    identity.credits.join(', '),
                    identity.year,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                  return (
                    <div className="ds-actions" key={id}>
                      <DetailLink kind={target} id={id} onClick={onClose}>
                        {name}
                      </DetailLink>
                      {action(id, name)}
                    </div>
                  )
                })}
              {results.hasNextPage && !results.isError && (
                <MoreRows
                  count={1}
                  loading={results.isFetching}
                  onVisible={() => void results.fetchNextPage()}
                />
              )}
            </>
          )}
        </>
      )}
      {choose.isError && <Notice tone="danger">{choose.error.message}</Notice>}
    </>
  )
}
