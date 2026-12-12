'use client'

import type { HTMLAttributes, ReactNode } from 'react'
import { Card, CardTitle } from '@repo/ui/components/ds/card'
import { ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { BrowseActions } from '@repo/ui/components/ds/play'
import type { DetailTarget } from '@/utils/detail-inspector'
import { DetailLink } from './detail-link'
import { MediaArt, MediaThumb } from './media-artwork'
import { libraryItemMore } from './item-more'
import type { MediaBrowseItem } from './media-browse-cells'
import { AlbumInlinePlayButton, TilePlayControls } from './play-controls'

/**
 * The card, list row and table title cell of Albums and Films Browse. Every
 * list of albums or films renders through these, wherever it appears: Browse,
 * a detail's list, Similar and Search.
 */
type MediaIdentity = {
  kind: 'album' | 'film'
  /** The item's detail; an item without one shows its name only. */
  id?: string
  title: string
  artworkUrl: string | null | undefined
  /**
   * The detail the title and artwork open in place of the item's own, such
   * as a series member without a saved album.
   */
  detail?: {
    kind: DetailTarget['kind']
    id: string
    view?: Record<string, string>
  }
}

/** The detail an item's title and artwork open, if it has one. */
function mediaDetail(item: MediaIdentity): MediaIdentity['detail'] {
  return item.detail ?? (item.id ? { kind: item.kind, id: item.id } : undefined)
}

export function MediaTitleLink({
  item,
  className,
}: {
  item: MediaIdentity
  className?: string
}) {
  const detail = mediaDetail(item)
  return detail ? (
    <DetailLink
      kind={detail.kind}
      id={detail.id}
      view={detail.view}
      className={className}
      title={item.title}
    >
      {item.title}
    </DetailLink>
  ) : (
    // Focus reveals the row actions even when the item has no detail.
    <span className={className} title={item.title} tabIndex={0}>
      {item.title}
    </span>
  )
}

export function MediaThumbLink({
  item,
  size,
}: {
  item: MediaIdentity
  size?: number
}) {
  const thumb = (
    <MediaThumb kind={item.kind} src={item.artworkUrl ?? null} size={size} />
  )
  const detail = mediaDetail(item)
  return detail ? (
    <DetailLink
      kind={detail.kind}
      id={detail.id}
      view={detail.view}
      className="browse-thumb-link"
      workspaceLabel={item.title}
      tabIndex={-1}
      aria-hidden="true"
    >
      {thumb}
    </DetailLink>
  ) : (
    thumb
  )
}

/** Standard actions for an embedded album or film without a playback sequence. */
export function mediaPlayGroup(item: MediaBrowseItem, place: 'tile' | 'row') {
  if (item.mediaType === 'film') {
    const more = libraryItemMore('films', item)
    return more ? <BrowseActions place={place}>{more}</BrowseActions> : null
  }
  const Controls = place === 'tile' ? TilePlayControls : AlbumInlinePlayButton
  return <Controls album={item} more={libraryItemMore('albums', item)} />
}

export function MediaCard({
  item,
  badge,
  titleAction,
  play,
  by,
  meta,
  meter,
  tags,
  selected,
  playing,
  index,
}: {
  item: MediaIdentity
  /** One small state badge on the artwork. */
  badge?: string
  titleAction?: ReactNode
  /** The play group over the artwork. */
  play: ReactNode
  by: ReactNode
  meta: ReactNode
  meter?: ReactNode
  tags?: ReactNode
  selected?: boolean
  playing?: boolean
  index?: number
}) {
  const detail = mediaDetail(item)
  const title = (
    <CardTitle>
      <MediaTitleLink item={item} />
    </CardTitle>
  )
  return (
    <Card
      data-item-index={index}
      data-selected={selected}
      selected={selected}
      playing={playing}
      art={
        <MediaArt
          kind={item.kind}
          src={item.artworkUrl ?? null}
          badge={badge}
          overlay={play}
        >
          {detail
            ? (image) => (
                <DetailLink
                  kind={detail.kind}
                  id={detail.id}
                  view={detail.view}
                  className="browse-art-link"
                  workspaceLabel={item.title}
                  tabIndex={-1}
                  aria-hidden="true"
                >
                  {image}
                </DetailLink>
              )
            : undefined}
        </MediaArt>
      }
      title={
        titleAction ? (
          <span className="ds-cell-id">
            {title}
            {titleAction}
          </span>
        ) : (
          title
        )
      }
      by={by}
      meta={meta}
      meter={meter}
      tags={tags}
    />
  )
}

export function MediaListRow({
  item,
  play,
  by,
  tags,
  meta,
  action,
  selected,
  playing,
  index,
  rowProps,
}: {
  item: MediaIdentity
  play: ReactNode
  by: ReactNode
  tags?: ReactNode
  meta?: ReactNode
  action?: ReactNode
  selected?: boolean
  playing?: boolean
  index?: number
  /** Attributes of the row itself, such as a keyboard highlight's id. */
  rowProps?: Omit<HTMLAttributes<HTMLDivElement>, 'title'>
}) {
  return (
    <ListRow
      {...rowProps}
      data-item-index={index}
      data-selected={selected}
      selected={selected}
      playing={playing}
      thumb={<MediaThumbLink item={item} size={40} />}
      title={
        <RowTitle>
          <MediaTitleLink item={item} />
        </RowTitle>
      }
      by={by}
      play={<span>{play}</span>}
      tags={tags}
      meta={meta}
      action={action}
    />
  )
}

/** The identity cell of the table: artwork, title, notes, then the play group. */
export function MediaTableTitle({
  item,
  notes,
  play,
}: {
  item: MediaIdentity
  notes?: ReactNode
  play: ReactNode
}) {
  return (
    <span className="ds-cell-id">
      <MediaThumbLink item={item} />
      <MediaTitleLink item={item} className="ds-cell-title" />
      {notes}
      {play}
    </span>
  )
}
