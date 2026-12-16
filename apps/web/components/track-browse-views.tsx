'use client'

import type { HTMLAttributes, ReactNode } from 'react'
import { ThumbSlot } from '@repo/ui/components/ds/artwork'
import { Card, CardTitle } from '@repo/ui/components/ds/card'
import {
  ListHead,
  ListRow,
  RowTitle,
  RowValue,
} from '@repo/ui/components/ds/list-row'
import { EMPTY_VALUE, formatCount, formatDate } from '@repo/ui/lib/format'
import { formatTrackDuration } from '@/utils/track-browse'
import { usePhoneWidth } from '@/hooks/useGridDensity'
import {
  useTrackRowMatch,
  type TrackMatchTarget,
} from './track-spotify-match-action'
import { ItemArt, ItemThumb } from './browse-items'
import { DetailLink } from './detail-link'
import { scrobbleMeter } from './listening-meters'
import { MediaArt, MediaThumb } from './media-artwork'

type TrackIdentity = {
  id?: string
  title: string
  artworkUrl: string | null
  detailView?: Record<string, string>
}

type TrackViewProps = {
  track: TrackIdentity
  titleActions?: ReactNode
  play: ReactNode
  match?: TrackMatchTarget
}

function trackTitle(track: TrackIdentity, className?: string) {
  return track.id ? (
    <DetailLink
      kind="track"
      id={track.id}
      view={track.detailView}
      className={className}
      title={track.title}
    >
      {track.title}
    </DetailLink>
  ) : (
    // Focus reveals the row actions even when the provider has no local detail link.
    <span className={className} title={track.title} tabIndex={0}>
      {track.title}
    </span>
  )
}

function trackThumb(track: TrackIdentity) {
  return track.id ? (
    <ItemThumb
      kind="track"
      src={track.artworkUrl}
      title={track.title}
      target={{ kind: 'track', id: track.id, view: track.detailView }}
    />
  ) : (
    <MediaThumb kind="track" src={track.artworkUrl} />
  )
}

/** Album tracklists can omit the thumbnail or reserve its place. */
export type TrackTableCover = 'slot' | 'none'

export function TrackTableTitle({
  track,
  cover,
  titleActions,
  play,
  match,
  disclosure,
  subtitle,
}: TrackViewProps & {
  cover?: TrackTableCover
  disclosure?: ReactNode
  subtitle?: ReactNode
}) {
  const actions = useTrackRowMatch(match, usePhoneWidth(), play)
  return (
    <span className="ds-cell-id">
      {disclosure}
      {cover === 'slot' ? (
        <ThumbSlot />
      ) : cover === 'none' ? null : (
        trackThumb(track)
      )}
      {subtitle ? (
        <span className="ds-cell-two">
          {trackTitle(track, 'ds-cell-title')}
          <span className="ds-cell-sub ds-truncate">{subtitle}</span>
        </span>
      ) : (
        trackTitle(track, 'ds-cell-title')
      )}
      {actions.icon}
      {titleActions}
      {actions.play}
    </span>
  )
}

/** The List header; `tags` names what rows show in the tag area. */
export function TrackListHead({ tags = 'Tags' }: { tags?: string }) {
  return (
    <ListHead
      title="Track"
      tags={tags}
      action
      meta={
        <>
          <RowValue kind="num">Duration</RowValue>
          <RowValue kind="num">Scrobbles</RowValue>
          <RowValue kind="date">Added</RowValue>
        </>
      }
    />
  )
}

export function TrackListRow({
  track,
  maxScrobbles,
  titleActions,
  play,
  match,
  by,
  tags,
  selected,
  index,
  action,
  rowProps,
}: TrackViewProps & {
  track: TrackIdentity & {
    durationSec: number | null
    scrobbles?: number
    dateAdded?: string | null
  }
  maxScrobbles?: number
  by: ReactNode
  tags: ReactNode
  selected?: boolean
  index?: number
  /** A trailing action, such as a selection checkbox. */
  action?: ReactNode
  /** Attributes of the row itself, such as a keyboard highlight's id. */
  rowProps?: Omit<HTMLAttributes<HTMLDivElement>, 'title'>
}) {
  const actions = useTrackRowMatch(match, usePhoneWidth(), play)
  return (
    <ListRow
      {...rowProps}
      data-item-index={index}
      selected={selected}
      thumb={trackThumb(track)}
      title={
        <span className="ds-cell-id gap-[var(--ds-1)]">
          <RowTitle>{trackTitle(track)}</RowTitle>
          {actions.icon}
          {titleActions}
        </span>
      }
      by={by}
      play={actions.play}
      tags={tags}
      meta={
        <>
          <RowValue kind="num">
            {formatTrackDuration(track.durationSec)}
          </RowValue>
          <RowValue
            kind="num"
            meter={scrobbleMeter(track.scrobbles, maxScrobbles)}
          >
            {track.scrobbles === undefined
              ? EMPTY_VALUE
              : formatCount(track.scrobbles)}
          </RowValue>
          <RowValue kind="date">{formatDate(track.dateAdded)}</RowValue>
        </>
      }
      action={action}
    />
  )
}

export function TrackCard({
  track,
  titleActions,
  play,
  match,
  artists,
  tags,
  compact,
  status,
  sortedValue,
  meter,
  selected,
  index,
}: TrackViewProps & {
  track: TrackIdentity & {
    releaseDate: string | null
    durationSec: number | null
  }
  artists: ReactNode
  tags: ReactNode
  compact: boolean
  status?: ReactNode
  sortedValue?: string | null
  meter?: ReactNode
  selected?: boolean
  index?: number
}) {
  const actions = useTrackRowMatch(match, false, play)
  return (
    <Card
      data-item-index={index}
      selected={selected}
      art={
        track.id ? (
          <ItemArt
            kind="track"
            src={track.artworkUrl}
            title={track.title}
            target={{ kind: 'track', id: track.id, view: track.detailView }}
            overlay={actions.play}
          />
        ) : (
          <MediaArt
            kind="track"
            src={track.artworkUrl}
            overlay={actions.play}
          />
        )
      }
      title={
        <span className="ds-cell-id gap-[var(--ds-1)]">
          <CardTitle>{trackTitle(track)}</CardTitle>
          {actions.icon}
          {titleActions}
        </span>
      }
      by={artists}
      meta={
        <>
          <span className={status ? 'ds-truncate' : undefined}>
            {track.releaseDate?.slice(0, 4) ?? EMPTY_VALUE}
          </span>
          {status}
          {!compact && (
            <span>{sortedValue ?? formatTrackDuration(track.durationSec)}</span>
          )}
        </>
      }
      meter={compact || !sortedValue ? undefined : meter}
      tags={compact ? undefined : tags}
    />
  )
}
