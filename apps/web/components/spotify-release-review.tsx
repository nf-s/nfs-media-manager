'use client'

import Link from 'next/link'
import { useId, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { externalIdUrl } from '@repo/schemas/external-id-url'
import type { LibraryChange } from '@repo/schemas/library-changes'
import type {
  SpotifyReleaseCandidate,
  SpotifyReleaseReview,
} from '@repo/schemas/spotify-release-review'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import {
  formatCount,
  formatItemCount,
  formatPartialDate,
} from '@repo/ui/lib/format'
import { detailPageHref } from '@/utils/detail-inspector'
import {
  chooseSpotifyRelease,
  invalidateSpotifyReleaseReviews,
  loadSpotifyReleaseReview,
  spotifyReleaseEvidenceChanged,
  spotifyReleaseReviewKey,
} from '@/utils/spotify-release-review'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import { DetailLink } from './detail-link'
import { errorMessage } from './lastfm-sync'
import { MediaThumb } from './media-artwork'
import { LibraryChangeUndo } from './merge-bar'
import { musicBrainzIdPassStepLabel } from './musicbrainz-local-ids'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

function EvidenceLink({
  kind,
  id,
  sources,
  children,
}: {
  kind: 'album' | 'track'
  id: string
  sources?: boolean
  children: ReactNode
}) {
  return (
    <Link
      href={detailPageHref(
        { kind, id },
        sources ? new URLSearchParams({ tab: 'sources' }) : undefined,
      )}
      target="_blank"
      rel="noopener noreferrer"
      prefetch={false}
    >
      {children}
    </Link>
  )
}

const trackNoun = { one: 'track', other: 'tracks' }
const impactGroups = [
  { inLibrary: true, noun: { one: 'library track', other: 'library tracks' } },
  { inLibrary: false, noun: { one: 'outside track', other: 'outside tracks' } },
]

function ReleaseImpact({ review }: { review: SpotifyReleaseReview }) {
  return (
    <Section title="Affected tracks">
      {impactGroups.map(({ inLibrary, noun }) => {
        const total = inLibrary ? review.libraryTracks : review.outsideTracks
        const tracks = review.tracks.filter(
          (track) => track.inLibrary === inLibrary,
        )
        if (!total) return null
        return (
          <details className="ds-selection-evidence" key={noun.other}>
            <summary>{formatItemCount(total, noun)}</summary>
            <ul>
              {tracks.map(({ id, title, rejected }) => (
                <li key={id}>
                  <EvidenceLink kind="track" id={id}>
                    {title}
                  </EvidenceLink>
                  {rejected && (
                    <>
                      {' '}
                      ·{' '}
                      <EvidenceLink kind="track" id={id} sources>
                        Rejected Spotify match
                      </EvidenceLink>
                    </>
                  )}
                </li>
              ))}
            </ul>
            {tracks.length < total && (
              <small className="ds-muted">
                {tracks.length
                  ? `Showing ${formatCount(tracks.length)} of ${formatCount(total)}`
                  : 'Track links unavailable'}
              </small>
            )}
          </details>
        )
      })}
    </Section>
  )
}

function releaseEvidence(candidate: SpotifyReleaseCandidate) {
  return [
    candidate.manualSpotifyMatch && 'Manually matched to this Spotify release',
    candidate.spotifyObservation && 'Spotify catalog observation',
    candidate.spotifySnapshot && 'Stored Spotify snapshot',
    candidate.spotifyReference &&
      !candidate.musicBrainzRule &&
      'Stored Spotify ID',
    candidate.spotifyUrl && !candidate.copiedUrl && 'Stored Spotify URL',
    candidate.copiedUrl && 'Spotify URL copied from this ID',
  ].filter(Boolean)
}

function ReleaseCandidate({
  candidate,
  current,
  group,
  selected,
  disabled,
  trackId,
  onSelect,
}: {
  candidate: SpotifyReleaseCandidate
  current: boolean
  group: string
  selected: boolean
  disabled: boolean
  trackId?: string
  onSelect: () => void
}) {
  const id = useId()
  const evidence = releaseEvidence(candidate)
  const membership = candidate.hidden
    ? 'Hidden'
    : candidate.inLibrary
      ? 'In library'
      : 'Outside library'
  const musicBrainzUrl = candidate.musicBrainzReleaseId
    ? externalIdUrl({
        service: 'musicbrainz',
        kind: 'release',
        value: candidate.musicBrainzReleaseId,
      })
    : undefined
  const blocked = Boolean(candidate.blocked || candidate.hidden)
  return (
    <div className="dtl-similar-match-candidate">
      <input
        type="radio"
        className="ds-check"
        name={group}
        id={id}
        checked={selected}
        disabled={disabled || blocked}
        aria-describedby={`${id}-evidence`}
        onChange={onSelect}
      />
      <MediaThumb kind="album" src={candidate.artworkUrl} />
      <div className="dtl-identity">
        <label htmlFor={id}>
          {current && 'This album · '}
          <strong>{candidate.title}</strong>
          {candidate.artists.length ? ` · ${candidate.artists.join(', ')}` : ''}
          {candidate.releaseDate
            ? ` · ${formatPartialDate(candidate.releaseDate)}`
            : ''}
        </label>
        <div id={`${id}-evidence`} className="dtl-identity">
          <small className="ds-muted">
            {membership} · {formatItemCount(candidate.trackCount, trackNoun)}
            {trackId
              ? candidate.listsTrack === null
                ? ' · No stored track list'
                : candidate.listsTrack
                  ? ' · Lists this track'
                  : ' · This track is absent'
              : null}
            {candidate.editionOfId && (
              <>
                {' '}
                ·{' '}
                <EvidenceLink kind="album" id={candidate.editionOfId}>
                  Edition
                </EvidenceLink>
              </>
            )}
          </small>
          {candidate.sharedBarcode && (
            <small className="ds-muted">
              Shares a barcode with another match.
            </small>
          )}
          {candidate.strongerEvidence && (
            <small>
              Stronger evidence · Stored Spotify ID and{' '}
              {candidate.spotifySnapshot
                ? 'a Spotify snapshot'
                : 'a Spotify catalog observation'}
              . The other matches rely on MusicBrainz.
            </small>
          )}
          {evidence.length > 0 && <small>{evidence.join(' · ')}</small>}
          {(candidate.musicBrainzRule || musicBrainzUrl) && (
            <small>
              {musicBrainzUrl ? (
                <a
                  href={musicBrainzUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  MusicBrainz source release
                </a>
              ) : (
                'MusicBrainz ID pass'
              )}
              {candidate.musicBrainzRule &&
                ` · ${musicBrainzIdPassStepLabel(candidate.musicBrainzRule)}`}
            </small>
          )}
          {candidate.hidden && (
            <small>Hidden albums cannot be selected here.</small>
          )}
          {candidate.blocked && <small>{candidate.blocked}</small>}
        </div>
        <small className="ds-actions">
          {candidate.keepSeparateChangeId && (
            <Link
              href={`/albums/changes?changeId=${encodeURIComponent(candidate.keepSeparateChangeId)}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Keep separate decision
            </Link>
          )}
          {!candidate.hidden && (
            <EvidenceLink kind="album" id={candidate.id}>
              Open album
            </EvidenceLink>
          )}
          <EvidenceLink kind="album" id={candidate.id} sources>
            {candidate.hidden ? 'Review hidden album' : 'Sources'}
          </EvidenceLink>
        </small>
      </div>
    </div>
  )
}

export function SpotifyReleaseReviewDialog({
  spotifyAlbumId,
  albumId,
  trackId,
  onSaved,
  onClose,
}: {
  spotifyAlbumId: string
  albumId?: string
  trackId?: string
  onSaved: (change: LibraryChange) => void
  onClose: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const group = useId()
  const [choice, setChoice] = useState<{ id: string; revision: string }>()
  const query = useQuery({
    queryKey: spotifyReleaseReviewKey(spotifyAlbumId, trackId),
    queryFn: ({ signal }) =>
      loadSpotifyReleaseReview(apiBaseUrl, spotifyAlbumId, trackId, signal),
    staleTime: 0,
    retry: false,
  })
  const review = query.data
  const save = useMutation({
    mutationFn: (selection: { id: string; revision: string }) =>
      chooseSpotifyRelease(apiBaseUrl, spotifyAlbumId, {
        targetId: selection.id,
        revision: selection.revision,
        trackId,
      }),
    retry: false,
    onSuccess: (change) => {
      onSaved(change)
      onClose()
      void invalidateSpotifyReleaseReviews(client)
    },
    onError: (error) => {
      if (spotifyReleaseEvidenceChanged(error)) {
        setChoice(undefined)
        void invalidateSpotifyReleaseReviews(client)
      }
    },
  })
  const selected =
    review && choice?.revision === review.revision
      ? review.candidates.find(
          ({ id, hidden, blocked }) => id === choice.id && !hidden && !blocked,
        )
      : undefined
  const unavailable = query.isFetching || query.isError || save.isPending
  const previous = review?.candidates.find(
    ({ id }) => id === review.previousTargetId,
  )
  const spotifyUrl = externalIdUrl({
    service: 'spotify',
    kind: 'album',
    value: spotifyAlbumId,
  })
  return (
    <BrowseSelectionDialog
      title="Review Spotify release matches"
      pending={save.isPending}
      onClose={onClose}
    >
      <p>
        Spotify release{' '}
        <a
          className="ds-mono"
          href={spotifyUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          {spotifyAlbumId}
        </a>
      </p>
      {query.isPending && <Skeleton />}
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => query.refetch()}>
              Retry
            </ReadButton>
          }
        >
          {errorMessage(query.error, 'Could not load the release matches.')}
        </Notice>
      )}
      {review && (
        <>
          {review.blocked && <Notice tone="attention">{review.blocked}</Notice>}
          {!review.blocked && (
            <p>
              Choose the album this Spotify release should open.
              {albumId && ' This choice does not add it to your library.'}
            </p>
          )}
          {review.previousTargetId && (
            <p>
              Previous choice{' '}
              <EvidenceLink kind="album" id={review.previousTargetId} sources>
                {previous?.title ?? 'Album Sources'}
              </EvidenceLink>
            </p>
          )}
          <ReleaseImpact review={review} />
          <Section title="Matching albums">
            <div role="radiogroup" aria-label="Album to use">
              {review.candidates.map((candidate) => (
                <ReleaseCandidate
                  key={candidate.id}
                  candidate={candidate}
                  current={candidate.id === albumId}
                  group={group}
                  selected={selected?.id === candidate.id}
                  disabled={unavailable || Boolean(review.blocked)}
                  trackId={trackId}
                  onSelect={() => {
                    save.reset()
                    setChoice({ id: candidate.id, revision: review.revision })
                  }}
                />
              ))}
            </div>
          </Section>
        </>
      )}
      {save.isError && (
        <Notice tone="danger">
          {errorMessage(save.error, 'Could not save the release match.')}
        </Notice>
      )}
      <div className="ds-actions dtl-similar-match-actions">
        <Button
          type="button"
          onClick={onClose}
          variant="ghost"
          disabled={save.isPending}
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="primary"
          disabled={!selected || unavailable || Boolean(review?.blocked)}
          feedback={
            save.isPending ? { phase: 'pending', label: 'Saving…' } : undefined
          }
          onClick={() => {
            if (choice && selected) save.mutate(choice)
          }}
        >
          Use this album
        </Button>
      </div>
    </BrowseSelectionDialog>
  )
}

export function SpotifyReleaseReviewButton({
  label = 'Review matches',
  accessibleLabel,
  onReview,
}: {
  label?: string
  accessibleLabel?: string
  onReview: () => void
}) {
  return (
    <Button
      type="button"
      size="xs"
      aria-haspopup="dialog"
      aria-label={accessibleLabel}
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true })
        onReview()
      }}
    >
      {label}
    </Button>
  )
}

export function SpotifyReleaseReviewAction({
  spotifyAlbumId,
  albumId,
  trackId,
  label,
  onSaved,
}: {
  spotifyAlbumId: string
  albumId?: string
  trackId?: string
  label?: string
  onSaved?: (change: LibraryChange) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <SpotifyReleaseReviewButton
        label={label}
        onReview={() => setOpen(true)}
      />
      {open && (
        <SpotifyReleaseReviewDialog
          spotifyAlbumId={spotifyAlbumId}
          albumId={albumId}
          trackId={trackId}
          onSaved={(change) => onSaved?.(change)}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

export function SpotifyReleaseChangeNotice({
  change,
  changeId = change?.id,
  target,
  onChanged,
  nextStep,
}: {
  change?: LibraryChange
  changeId?: string
  target: { id: string; title: string }
  onChanged?: (change: LibraryChange) => void
  nextStep?: string
}) {
  const [error, setError] = useState<string | null>(null)
  const undo = change && (
    <LibraryChangeUndo
      change={change}
      size="xs"
      onChanged={(next) => {
        setError(null)
        onChanged?.(next)
      }}
      onError={setError}
    />
  )
  return (
    <>
      <Notice
        action={
          <span className="ds-actions">
            {undo}
            {changeId && (
              <Button size="xs" variant="ghost" asChild>
                <Link
                  href={`/albums/changes?changeId=${encodeURIComponent(changeId)}`}
                >
                  History
                </Link>
              </Button>
            )}
          </span>
        }
      >
        {change?.undoneAt
          ? 'Spotify release match undone for '
          : 'Spotify release matched to '}
        <DetailLink kind="album" id={target.id}>
          {target.title}
        </DetailLink>
        .{nextStep && ` ${nextStep}`}
      </Notice>
      {error && <Notice tone="danger">{error}</Notice>}
    </>
  )
}

export function SpotifyReleaseAdditionNotice({
  albumId,
  spotifyAlbumId,
  message,
}: {
  albumId: string
  spotifyAlbumId: string
  message: string
}) {
  const [change, setChange] = useState<LibraryChange>()
  if (change?.target && !change.undoneAt)
    return (
      <SpotifyReleaseChangeNotice
        change={change}
        target={change.target}
        onChanged={setChange}
        nextStep={
          change.target.id === albumId
            ? 'Choose Add to library again to add this album.'
            : 'Open the chosen album to check its library status.'
        }
      />
    )
  return (
    <Notice
      tone="attention"
      action={
        <SpotifyReleaseReviewAction
          spotifyAlbumId={spotifyAlbumId}
          albumId={albumId}
          onSaved={setChange}
        />
      }
    >
      {message}
    </Notice>
  )
}
