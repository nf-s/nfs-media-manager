'use client'

import { useState, useDeferredValue } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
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
}: {
  row: TaskRow
  onClose: () => void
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
    return (
      <SpotifyTrackSearchReview
        track={track.data}
        searchMode="review-results"
        onClose={onClose}
        onMatched={onClose}
      />
    )
  if (row.provider === 'tidal')
    return <TidalTrackMatchReviewDialog track={track.data} onClose={onClose} />
  return <SonovaultCandidateReviewDialog track={track.data} onClose={onClose} />
}

export function TaskMatchReview({
  row,
  review,
  onClose,
}: {
  row: TaskRow
  review: Review
  onClose: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [page, setPage] = useState(1)
  const q = useDeferredValue(text.trim())
  const target = review.target
  const results = useQuery({
    queryKey: ['match-targets', target, q, page],
    enabled: Boolean(target && q),
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/find-match/targets?' +
          new URLSearchParams({
            target: target ?? '',
            q,
            page: String(page),
            size: '10',
          }),
        ReviewTargetsPageSchema,
        { signal },
      ),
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
    onClose()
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
          <RecordingReview row={row} onClose={finish} />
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
              onChange={(event) => {
                setText(event.target.value)
                setPage(1)
              }}
            />
          </label>
          {q && results.isPending && <span role="status">Searching…</span>}
          {q && results.isError && (
            <Button onClick={() => void results.refetch()}>Retry search</Button>
          )}
          {q && results.data && (
            <>
              {results.data.totalCount === 0 && <p>No results.</p>}
              {results.data.items.map(({ id, identity }) => {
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
              {results.data.pageCount > 1 && (
                <div className="ds-actions">
                  <Button
                    disabled={page === 1}
                    onClick={() => setPage(page - 1)}
                  >
                    Previous
                  </Button>
                  <Button
                    disabled={page >= results.data.pageCount}
                    onClick={() => setPage(page + 1)}
                  >
                    Next
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
      {choose.isError && <Notice tone="danger">{choose.error.message}</Notice>}
    </>
  )
}
