'use client'

import { invalidatePublicPlaylistRows } from '@/utils/library-playlists'
import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Layers, Pause, Play, X } from 'lucide-react'
import {
  SimilarMatchPlanSchema,
  SimilarMatchRequestSchema,
  SimilarMatchResultSchema,
  SimilarMatchUndoSchema,
  isLastfmSimilarItem,
  similarItemKey,
  tidalSuggestionTitle,
  type SimilarMatchCandidate,
  type SimilarMatchRequest,
  type SimilarMatchReview,
  type SimilarMatchUndo,
} from '@repo/schemas/tidal'
import { KeyValues, Section } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { BrowseActions } from '@repo/ui/components/ds/play'
import { Select } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { toast } from '@repo/ui/components/ui/sonner'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { providerLabel } from '@/utils/field-provenance'
import {
  libraryTrackPlayable,
  type PlayableItem,
  type PlaybackSource,
} from '@/utils/playback'
import { providerLogoUrl } from '@/utils/provider-logos'
import {
  occurrenceSpotifyId,
  similarBrowseRow,
  similarCandidatePlaybackTrack,
  similarPlaybackTrack,
  type SimilarBrowseItem as SimilarItem,
} from '@/utils/similar-track-browse'
import { lastfmSimilarKey, similarKey } from '@/utils/tidal-similar'
import { formatTrackDuration } from '@/utils/track-browse'
import { useTrackPlayback } from './detail-play'
import { errorMessage, invalidateScrobbleLinks } from './lastfm-sync'
import { MediaThumb } from './media-artwork'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

type EditionPlaybackSource = (track: PlayableItem) => PlaybackSource
type ActionProps = {
  seedId: string
  item: SimilarItem
  playbackSource?: EditionPlaybackSource
}

const libraryEntries = { one: 'library entry', other: 'library entries' }
const scrobbles = { one: 'scrobble', other: 'scrobbles' }
const distinctEvents = {
  one: 'distinct listening event',
  other: 'distinct listening events',
}
const versions = { one: 'version', other: 'versions' }

function recommendationTitle(item: SimilarItem) {
  if ('playlistEntryKey' in item && item.occurrence?.title)
    return item.occurrence.title
  return isLastfmSimilarItem(item) ? item.title : tidalSuggestionTitle(item)
}

function editionLabel(candidate: SimilarMatchCandidate) {
  return candidate.albumName ?? candidate.title
}

function editionFacts(candidate: SimilarMatchCandidate) {
  return [
    candidate.releaseDate?.slice(0, 4),
    candidate.durationSec === null
      ? null
      : formatTrackDuration(candidate.durationSec),
    formatItemCount(candidate.scrobbles, scrobbles),
  ]
    .filter(Boolean)
    .join(' · ')
}

function ReviewPlayback({
  item,
  review,
}: {
  item: SimilarItem
  review: SimilarMatchReview
}) {
  const playable = libraryTrackPlayable(
    similarPlaybackTrack(similarBrowseRow(item)),
  )
  if (playable && occurrenceSpotifyId(item))
    return (
      <>
        Play uses <strong>{playable.title}</strong> from the Spotify playlist.
      </>
    )
  if (
    playable &&
    !playable.trackId &&
    isLastfmSimilarItem(item) &&
    item.spotifySource === 'manual'
  )
    return (
      <>
        Play uses <strong>{playable.title}</strong>
        {playable.albumTitle && (
          <>
            {' '}
            from <strong>{playable.albumTitle}</strong>
          </>
        )}
        {' on Spotify.'}
      </>
    )
  const current = review.candidates.find(({ id }) => id === review.targetId)
  const label = playable
    ? playable.albumTitle || playable.title
    : current && editionLabel(current)
  return label ? (
    <>
      {playable ? 'Play uses ' : 'Library match is '}
      <strong>{label}</strong>
      {review.decision ? '.' : ' until you choose a match.'}
    </>
  ) : null
}

/** Review the editions behind the Similar row's current library match. */
export function SimilarTrackMatchReviewAction(props: ActionProps) {
  const { item } = props
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const review = item.matchReview
  if (!review || (!review.decision && review.candidates.length < 2)) return null

  const title = recommendationTitle(item)
  const label = review.decision
    ? `Review verified match for ${title}`
    : `Multiple matches for ${title}: ${formatItemCount(review.candidates.length, libraryEntries)}`
  const Icon = review.decision ? Check : Layers
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        size="xs"
        variant="ghost"
        aria-label={label}
        aria-haspopup="dialog"
        title={label}
        onClick={(event) => {
          event.stopPropagation()
          setOpen(true)
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ')
            event.stopPropagation()
        }}
      >
        <Icon className="ds-i" data-size="sm" aria-hidden="true" />
        {review.decision ? 'Matched' : formatCount(review.candidates.length)}
      </Button>
      {open && (
        <MatchDialog
          {...props}
          review={review}
          trigger={trigger}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function MatchEvidence({
  item,
  review,
}: {
  item: SimilarItem
  review: SimilarMatchReview
}) {
  const lastfm = isLastfmSimilarItem(item)
  const source =
    'playlistEntryKey' in item
      ? providerLabel(item.occurrenceProvider ?? 'soundcharts')
      : lastfm
        ? 'Last.fm'
        : 'TIDAL'
  const sharedIsrc = review.candidates[0]?.isrc
  const candidatesShareIsrc =
    sharedIsrc && review.candidates.every((entry) => entry.isrc === sharedIsrc)
  const evidence = {
    'tidal-id': `TIDAL ID ${review.value}`,
    isrc: `ISRC ${review.value}`,
    'lastfm-scrobble': `Scrobbled as ${review.value}`,
    'track-name': `Artist and title · ${review.value}`,
    'version-group': 'Recording versions',
  }[review.basis]
  const details = [
    source,
    item.durationSec === null ? null : formatTrackDuration(item.durationSec),
    evidence,
    lastfm && candidatesShareIsrc ? `Library ISRC ${sharedIsrc}` : null,
    !lastfm && review.basis !== 'isrc' && item.code
      ? `ISRC ${item.code}`
      : null,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <div className="dtl-identity">
      <div className="dtl-similar-match-identity">
        <ProviderMark
          name={source}
          src={
            'playlistEntryKey' in item
              ? undefined
              : providerLogoUrl(lastfm ? 'lastfm' : 'tidal')
          }
          hidden
        />
        <strong>{recommendationTitle(item)}</strong>
        <span>{item.artists.join(', ')}</span>
      </div>
      <small className="ds-muted">{details}</small>
    </div>
  )
}

function EditionPlay({
  candidate,
  playbackSource,
}: {
  candidate: SimilarMatchCandidate
  playbackSource?: EditionPlaybackSource
}) {
  const playback = useTrackPlayback(similarCandidatePlaybackTrack(candidate))
  const playable = playback.item
  const label = `${playback.playing ? 'Pause' : 'Play'} ${candidate.title} from ${editionLabel(candidate)}`
  return (
    <BrowseActions place="row">
      <Button
        type="button"
        icon
        size="xs"
        aria-label={label}
        aria-pressed={playback.playing}
        title={playable ? label : playback.reason}
        disabled={!playable || playback.buttons.playDisabled}
        feedback={playback.buttons.playFeedback}
        onClick={() => {
          if (playable && playbackSource)
            playback.play(() => playbackSource(playable))
          else playback.play()
        }}
      >
        {playback.playing ? (
          <Pause className="ds-i" data-size="sm" data-fill aria-hidden />
        ) : (
          <Play className="ds-i" data-size="sm" data-fill aria-hidden />
        )}
      </Button>
    </BrowseActions>
  )
}

function MatchCandidate({
  candidate,
  checked,
  disabled,
  onCheck,
  verified,
  playbackSource,
}: {
  candidate: SimilarMatchCandidate
  checked: boolean
  disabled: boolean
  onCheck: (checked: boolean) => void
  verified: boolean
  playbackSource?: EditionPlaybackSource
}) {
  const checkboxId = useId()
  const hint = [
    candidate.preferred ? 'Preferred library version' : null,
    verified ? 'Verified match' : null,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <div className="dtl-similar-match-candidate">
      <input
        type="checkbox"
        className="ds-check"
        id={checkboxId}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onCheck(event.target.checked)}
      />
      <MediaThumb kind="track" src={candidate.artworkUrl} />
      <label htmlFor={checkboxId} className="dtl-identity">
        <strong>{editionLabel(candidate)}</strong>
        <span>
          {[candidate.title, candidate.artist].filter(Boolean).join(' · ')}
        </span>
        <small className="ds-muted">{editionFacts(candidate)}</small>
        {hint && <small className="ds-muted">{hint}</small>}
      </label>
      <EditionPlay candidate={candidate} playbackSource={playbackSource} />
    </div>
  )
}

function MatchDialog({
  seedId,
  item,
  review,
  playbackSource,
  trigger,
  onClose,
}: ActionProps & {
  review: SimilarMatchReview
  trigger: RefObject<HTMLButtonElement | null>
  onClose: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLElement>(null)
  const titleId = useId()
  const { decision, candidates, targetId } = review
  const [checked, setChecked] = useState(() => new Set(decision?.trackIds))
  const [keepId, setKeepId] = useState<string | null>(null)
  const provider =
    'playlistEntryKey' in item
      ? 'soundcharts'
      : isLastfmSimilarItem(item)
        ? 'lastfm'
        : 'tidal'
  const key = similarItemKey(item)
  const path = `/api/v1/tracks/${encodeURIComponent(seedId)}/similar/match`
  const expectedChangeId = decision?.changeId ?? null
  const selected = candidates.filter((candidate) => checked.has(candidate.id))
  const chosen = selected.find((candidate) => candidate.id === keepId)
  const trackIds = selected.map((candidate) => candidate.id)
  const verifiedMerge = (decision?.trackIds.length ?? 0) > 1
  const mergeTarget = !verifiedMerge && selected.length > 1 ? chosen : null
  const singleTarget = selected.length === 1 ? selected[0] : null
  const plan = useQuery({
    queryKey: [
      'tracks',
      'similar-match-plan',
      seedId,
      provider,
      key,
      expectedChangeId,
      mergeTarget?.id,
      trackIds,
    ],
    enabled: Boolean(mergeTarget),
    staleTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, `${path}/plan`, SimilarMatchPlanSchema, {
        method: 'POST',
        body: JSON.stringify(
          SimilarMatchRequestSchema.parse({
            source: provider,
            key,
            targetId: mergeTarget?.id,
            trackIds,
            expectedChangeId,
          }),
        ),
        signal,
      }),
  })
  const write = useMutation({
    retry: false,
    mutationFn: (input: SimilarMatchRequest | SimilarMatchUndo) => {
      const saving = 'targetId' in input
      const body = saving
        ? SimilarMatchRequestSchema.parse(input)
        : SimilarMatchUndoSchema.parse(input)
      return fetchApiData(
        apiBaseUrl,
        saving ? path : `${path}/undo`,
        SimilarMatchResultSchema,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      )
    },
    onSuccess: async (_result, input) => {
      await invalidateScrobbleLinks(client)
      if (provider === 'soundcharts')
        await invalidatePublicPlaylistRows(client, seedId)
      if ('targetId' in input) {
        const kept = candidates.find(
          (candidate) => candidate.id === input.targetId,
        )
        toast.success(
          input.trackIds.length > 1
            ? `${formatCount(input.trackIds.length)} entries merged and matched to ${recommendationTitle(item)}`
            : kept
              ? `Matched ${recommendationTitle(item)} to ${editionLabel(kept)}`
              : 'Match saved',
        )
      } else toast.success(verifiedMerge ? 'Merge undone' : 'Match undone')
      onClose()
    },
    onError: async (error) => {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('statusCode' in error)
      )
        return
      if (error.statusCode !== 409 && error.statusCode !== 404) return
      if (provider === 'soundcharts')
        await invalidatePublicPlaylistRows(client, seedId)
      else
        await client.invalidateQueries({
          queryKey:
            provider === 'lastfm'
              ? lastfmSimilarKey(seedId)
              : similarKey('track', seedId),
        })
      setKeepId(null)
    },
  })

  useEffect(() => {
    const element = dialog.current
    const origin = trigger.current
    if (!element?.open) element?.showModal()
    return () => {
      element?.close()
      if (origin?.isConnected) origin.focus({ preventScroll: true })
    }
  }, [trigger])

  const title = verifiedMerge
    ? 'Verified match'
    : mergeTarget
      ? 'Merge library entries'
      : 'Review matches'
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    if (dialog.current) dialog.current.scrollTop = 0
  }, [title])

  function save(id: string) {
    if (!write.isPending)
      write.mutate({
        source: provider,
        key,
        targetId: id,
        trackIds,
        expectedChangeId,
      })
  }

  function undo() {
    if (expectedChangeId && !write.isPending)
      write.mutate({ source: provider, key, expectedChangeId })
  }

  const checkedCount = selected.length
  const changePending = write.isPending
  const saving = write.variables && 'targetId' in write.variables
  const mergeReady = plan.isSuccess && !plan.isFetching
  const separate = candidates.length - checkedCount

  return (
    <dialog
      className="dtl-dialog dtl-similar-match"
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!changePending) onClose()
      }}
      onClick={(event) => {
        event.stopPropagation()
        if (!changePending && event.target === event.currentTarget) onClose()
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="dtl-dialog-inner">
        <div className="ds-inspector-bar">
          <div className="ds-crumbs">
            <b ref={heading} id={titleId} tabIndex={-1}>
              {title}
            </b>
          </div>
          <Button
            type="button"
            variant="ghost"
            icon
            aria-label="Close dialog"
            onClick={onClose}
            disabled={changePending}
          >
            <X className="ds-i" aria-hidden="true" />
          </Button>
        </div>
        <div className="dtl-dialog-body" data-touch="">
          {verifiedMerge && decision ? (
            <>
              <MatchEvidence item={item} review={review} />
              <VerifiedMerge
                candidates={candidates}
                decision={decision}
                mergedScrobbles={decision.scrobbles ?? item.track?.scrobbles}
              />
            </>
          ) : mergeTarget ? (
            <>
              <p>
                Match <strong>{recommendationTitle(item)}</strong> by{' '}
                {item.artists.join(', ')} to the merged recording.
              </p>
              <Section title="Selected entries">
                {selected.map((entry) => (
                  <div key={entry.id} className="dtl-identity">
                    <strong>{editionLabel(entry)}</strong>
                    <small className="ds-muted">{editionFacts(entry)}</small>
                  </div>
                ))}
              </Section>
              <Section title="Result" busy={plan.isFetching}>
                <KeyValues
                  items={[
                    {
                      label: 'Keep entry',
                      value: (
                        <Select
                          aria-label="Keep entry"
                          value={mergeTarget.id}
                          disabled={changePending}
                          onChange={(event) => {
                            write.reset()
                            setKeepId(event.target.value)
                          }}
                        >
                          {selected.map((entry) => (
                            <option key={entry.id} value={entry.id}>
                              {editionLabel(entry)}
                            </option>
                          ))}
                        </Select>
                      ),
                    },
                    { label: 'Library recordings', value: '1' },
                    {
                      label: 'Versions',
                      value: formatItemCount(checkedCount - 1, versions),
                    },
                    {
                      label: 'Scrobbles',
                      value: mergeReady
                        ? formatItemCount(plan.data.scrobbles, distinctEvents)
                        : plan.isError
                          ? 'Unavailable'
                          : 'Calculating…',
                    },
                    ...(separate
                      ? [
                          {
                            label: 'Unselected entries',
                            value: `${formatCount(separate)} kept separate`,
                          },
                        ]
                      : []),
                  ]}
                />
                {plan.isError && (
                  <Notice
                    tone="danger"
                    action={
                      <ReadButton size="xs" read={() => plan.refetch()}>
                        Retry
                      </ReadButton>
                    }
                  >
                    {errorMessage(plan.error, 'Could not prepare this merge.')}
                  </Notice>
                )}
              </Section>
            </>
          ) : (
            <>
              <MatchEvidence item={item} review={review} />
              <Section title="Library matches">
                <p>
                  {review.basis === 'isrc' &&
                  candidates.every((entry) => entry.isrc === review.value)
                    ? `All ${formatCount(candidates.length)} entries share this ISRC. `
                    : null}
                  <ReviewPlayback item={item} review={review} />
                </p>
                <div role="group" aria-label="Library entries">
                  {candidates.map((candidate) => (
                    <MatchCandidate
                      key={candidate.id}
                      candidate={candidate}
                      checked={checked.has(candidate.id)}
                      disabled={changePending}
                      verified={decision?.targetId === candidate.id}
                      playbackSource={playbackSource}
                      onCheck={(include) => {
                        write.reset()
                        const next = new Set(checked)
                        if (include) next.add(candidate.id)
                        else next.delete(candidate.id)
                        setChecked(next)
                      }}
                    />
                  ))}
                </div>
              </Section>
              <small className="ds-muted">
                Choose one entry to match, or select several to merge.
              </small>
            </>
          )}
          {write.isError && (
            <Notice tone="danger">
              {errorMessage(write.error, 'Could not update the match.')}
            </Notice>
          )}
          <div className="ds-actions dtl-similar-match-actions">
            {verifiedMerge ? (
              <>
                {expectedChangeId && (
                  <Button
                    type="button"
                    onClick={undo}
                    disabled={changePending}
                    feedback={
                      changePending
                        ? { phase: 'pending', label: 'Undoing…' }
                        : undefined
                    }
                  >
                    Undo merge
                  </Button>
                )}
                <Button
                  type="button"
                  variant="primary"
                  onClick={onClose}
                  disabled={changePending}
                >
                  Done
                </Button>
              </>
            ) : mergeTarget ? (
              <>
                <Button
                  type="button"
                  disabled={changePending}
                  onClick={() => {
                    write.reset()
                    setKeepId(null)
                  }}
                >
                  Back
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => save(mergeTarget.id)}
                  disabled={changePending || !mergeReady}
                  feedback={
                    changePending
                      ? { phase: 'pending', label: 'Merging…' }
                      : undefined
                  }
                >
                  Merge {formatCount(checkedCount)} entries and match
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  onClick={onClose}
                  disabled={changePending}
                >
                  Cancel
                </Button>
                {expectedChangeId && (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={undo}
                    disabled={changePending}
                    feedback={
                      changePending && !saving
                        ? { phase: 'pending', label: 'Undoing…' }
                        : undefined
                    }
                  >
                    Undo match
                  </Button>
                )}
                <Button
                  type="button"
                  variant="primary"
                  disabled={changePending || checkedCount === 0}
                  onClick={() => {
                    if (singleTarget) save(singleTarget.id)
                    else
                      setKeepId(
                        (
                          selected.find((entry) => entry.id === targetId) ??
                          selected.find((entry) => entry.preferred) ??
                          selected[0]
                        )?.id ?? null,
                      )
                  }}
                  feedback={
                    changePending && saving
                      ? { phase: 'pending', label: 'Matching…' }
                      : undefined
                  }
                >
                  {checkedCount > 1
                    ? `Review merge (${formatCount(checkedCount)})`
                    : 'Match this entry'}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </dialog>
  )
}

function VerifiedMerge({
  candidates,
  decision,
  mergedScrobbles,
}: {
  candidates: SimilarMatchCandidate[]
  decision: NonNullable<SimilarMatchReview['decision']>
  mergedScrobbles: number | undefined
}) {
  const joined = new Set(decision.trackIds)
  const keep = candidates.find(
    (candidate) => candidate.id === decision.targetId,
  )
  const members = candidates.filter((candidate) => joined.has(candidate.id))
  const separate = candidates.filter((candidate) => !joined.has(candidate.id))
  const count = mergedScrobbles ?? keep?.scrobbles
  return (
    <Section title="Merged recording">
      <KeyValues
        items={[
          {
            label: 'Kept entry',
            value: keep ? editionLabel(keep) : 'Unavailable',
          },
          {
            label: 'Entries merged',
            value: members.map(editionLabel).join(' · '),
          },
          {
            label: 'Scrobbles',
            value: count === undefined ? 'Unavailable' : formatCount(count),
          },
          ...(separate.length
            ? [
                {
                  label: 'Kept separate',
                  value: separate.map(editionLabel).join(' · '),
                },
              ]
            : []),
        ]}
      />
    </Section>
  )
}
