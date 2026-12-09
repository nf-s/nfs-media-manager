'use client'

import type { HTMLAttributes, ReactNode } from 'react'
import { ListRow, RowTitle, RowValue } from '@repo/ui/components/ds/list-row'
import { ItemThumb } from './browse-items'
import { DetailLink } from './detail-link'

type SubscriptionIdentity = {
  kind: 'subscription' | 'mix'
  id: string
  title: string
}

/** The item's title, opening its detail. */
export function SubscriptionTitleLink({
  item,
  className,
}: {
  item: SubscriptionIdentity
  className?: string
}) {
  return (
    <DetailLink
      kind={item.kind}
      id={item.id}
      className={className}
      title={item.title}
    >
      {item.title}
    </DetailLink>
  )
}

/**
 * The list row of Subscriptions and Mixes Browse. Every list of videos,
 * episodes or mixes renders through it, wherever it appears: Browse and
 * Search.
 */
export function SubscriptionListRow({
  item,
  by,
  play,
  tags,
  published,
  duration,
  views,
  selected,
  playing,
  index,
  rowProps,
}: {
  item: SubscriptionIdentity & {
    artworkUrl: string | null
    /** Fit square artwork, such as a podcast's, inside the frame. */
    contain?: boolean
  }
  by: ReactNode
  play?: ReactNode
  tags?: ReactNode
  published: string
  duration: string
  /** Views of a video; mixes have no Views column. */
  views?: string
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
      selected={selected}
      playing={playing}
      thumb={
        <ItemThumb
          kind={item.kind === 'mix' ? 'album' : 'video'}
          src={item.artworkUrl}
          title={item.title}
          target={{ kind: item.kind, id: item.id }}
          contain={item.contain}
        />
      }
      title={
        <RowTitle>
          <SubscriptionTitleLink item={item} />
        </RowTitle>
      }
      by={by}
      play={<span>{play}</span>}
      tags={tags}
      meta={
        <>
          <RowValue kind="date">{published}</RowValue>
          <RowValue kind="num">{duration}</RowValue>
          {views !== undefined && <RowValue kind="num">{views}</RowValue>}
        </>
      }
    />
  )
}
