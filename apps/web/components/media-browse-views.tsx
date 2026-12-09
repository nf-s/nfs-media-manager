'use client'

import type { HTMLAttributes, ReactNode } from 'react'
import { Card, CardTitle } from '@repo/ui/components/ds/card'
import { ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { DetailLink } from './detail-link'
import { MediaArt, MediaThumb } from './media-artwork'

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
}

export function MediaTitleLink({
  item,
  className,
}: {
  item: MediaIdentity
  className?: string
}) {
  return item.id ? (
    <DetailLink
      kind={item.kind}
      id={item.id}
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
  return item.id ? (
    <DetailLink
      kind={item.kind}
      id={item.id}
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

export function MediaCard({
  item,
  badge,
  play,
  by,
  meta,
  tags,
  selected,
  playing,
  index,
}: {
  item: MediaIdentity
  /** One small state badge on the artwork. */
  badge?: string
  /** The play group over the artwork. */
  play: ReactNode
  by: ReactNode
  meta: ReactNode
  tags?: ReactNode
  selected?: boolean
  playing?: boolean
  index?: number
}) {
  const { id } = item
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
          {id
            ? (image) => (
                <DetailLink
                  kind={item.kind}
                  id={id}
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
        <CardTitle>
          <MediaTitleLink item={item} />
        </CardTitle>
      }
      by={by}
      meta={meta}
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
