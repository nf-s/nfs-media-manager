'use client'

import type { HTMLAttributes, ReactNode } from 'react'
import type { BrowseField, BrowseFilter } from '@repo/schemas/browse'
import {
  getSubscriptionBrowseValues,
  subscriptionLibraryOf,
  subscriptionTypeLabels,
  type SubscriptionItem,
} from '@repo/schemas/subscriptions'
import { Card, CardTitle } from '@repo/ui/components/ds/card'
import { ListRow, RowTitle, RowValue } from '@repo/ui/components/ds/list-row'
import { EmptyValue, Pill, PillLabel, Pills } from '@repo/ui/components/ds/pill'
import {
  browseFilterTitle,
  formatFieldValue,
  textValues,
  type BrowseFilterHref,
} from '@/utils/browse-items'
import {
  formatCompactSubscriptionCount,
  formatSubscriptionDuration,
  formatSubscriptionPublished,
  subscriptionLibraryPages,
} from '@/utils/subscriptions'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { BrowseTagBadges } from './browse-controls'
import { ItemArt, ItemThumb } from './browse-items'
import { DetailLink } from './detail-link'
import { MixArtistPills } from './mix-artist-pills'

type SubscriptionIdentity = {
  kind: 'subscription' | 'mix'
  id: string
  title: string
}

type SubscriptionArtIdentity = SubscriptionIdentity & {
  artworkUrl: string | null
  /** Fit square artwork, such as a podcast's, inside the frame. */
  contain?: boolean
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
  item: SubscriptionArtIdentity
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
      thumb={<SubscriptionThumb item={item} />}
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

function SubscriptionThumb({ item }: { item: SubscriptionArtIdentity }) {
  return (
    <ItemThumb
      kind={item.kind === 'mix' ? 'album' : 'video'}
      src={item.artworkUrl}
      title={item.title}
      target={{ kind: item.kind, id: item.id }}
      contain={item.contain}
    />
  )
}

/** The grid card of Subscriptions and Mixes Browse. */
export function SubscriptionCard({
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
  item: SubscriptionArtIdentity
  /** The length badge on the artwork. */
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
  return (
    <Card
      data-item-index={index}
      selected={selected}
      playing={playing}
      art={
        <ItemArt
          kind={item.kind === 'mix' ? 'album' : 'video'}
          src={item.artworkUrl}
          title={item.title}
          target={{ kind: item.kind, id: item.id }}
          contain={item.contain}
          overlay={play}
          badge={badge}
        />
      }
      title={
        <CardTitle>
          <SubscriptionTitleLink item={item} />
        </CardTitle>
      }
      by={by}
      meta={meta}
      tags={tags}
    />
  )
}

/** The identity cell of the table: artwork, title, then the play group. */
export function SubscriptionTableTitle({
  item,
  play,
}: {
  item: SubscriptionArtIdentity
  play: ReactNode
}) {
  return (
    <span className="ds-cell-id">
      <SubscriptionThumb item={item} />
      <SubscriptionTitleLink item={item} className="ds-cell-title" />
      {play}
    </span>
  )
}

/** The item's channel, podcast or show, opening its detail. */
export function SubscriptionSourceLink({ item }: { item: SubscriptionItem }) {
  return (
    <DetailLink
      kind={
        subscriptionLibraryPages[subscriptionLibraryOf(item.type)].sourceKind
      }
      id={item.sourceId}
    >
      {item.sourceTitle}
    </DetailLink>
  )
}

export function SubscriptionBrowseTags({
  item,
  onFilter,
  filterHref,
}: {
  item: SubscriptionItem
  onFilter: (filter: BrowseFilter) => void
  filterHref?: BrowseFilterHref
}) {
  return (
    <BrowseTagBadges
      tags={item.tags}
      onFilter={onFilter}
      filterHref={filterHref}
      max={2}
      storedNames
    />
  )
}

/** The card meta: the published date, then the sorted value or the views. */
export function SubscriptionCardMeta({
  item,
  sorted,
  compact = false,
}: {
  item: SubscriptionItem
  /** The sorted value, when the card does not already show it. */
  sorted?: string | null
  compact?: boolean
}) {
  return (
    <>
      <span>
        {formatSubscriptionPublished(item.publishedAt, item.publishedPrecision)}
      </span>
      {!compact && (
        <span>
          {sorted ??
            (item.type === 'youtube'
              ? item.viewCount === null
                ? 'Views hidden'
                : `${formatCompactSubscriptionCount(item.viewCount)} views`
              : subscriptionTypeLabels[item.type])}
        </span>
      )}
    </>
  )
}

/** A column's default width in the Subscriptions and Mixes table. */
export function subscriptionColumnWidth(field: BrowseField) {
  if (field.key === 'title') return 340
  if (field.key === 'source' || field.key === 'artist') return 200
  if (field.key === 'genre') return 220
  return field.type === 'text' ? 100 : 110
}

/** A table cell's text, also its tooltip. */
export function subscriptionCellText(
  item: SubscriptionItem,
  field: BrowseField,
) {
  if (field.key === 'publishedAt')
    return formatSubscriptionPublished(
      item.publishedAt,
      item.publishedPrecision,
    )
  if (field.key === 'durationSec') return formatSubscriptionDuration(item)
  return formatFieldValue(field, getSubscriptionBrowseValues(item)[field.key])
}

/** One table cell of Subscriptions or Mixes Browse, other than the title. */
export function SubscriptionBrowseValue({
  item,
  field,
  onFilter,
  filterHref,
}: {
  item: SubscriptionItem
  field: BrowseField
  onFilter: (filter: BrowseFilter) => void
  filterHref?: BrowseFilterHref
}) {
  if (field.key === 'source') return <SubscriptionSourceLink item={item} />
  if (field.key === 'genre')
    return item.tags.length ? (
      <SubscriptionBrowseTags
        item={item}
        onFilter={onFilter}
        filterHref={filterHref}
      />
    ) : (
      <EmptyValue />
    )
  if (field.key === 'artist' && 'artists' in item)
    return item.artists.length ? (
      <MixArtistPills item={item} compact />
    ) : (
      <EmptyValue />
    )
  const value = getSubscriptionBrowseValues(item)[field.key]
  if (field.type === 'text' && field.filterable) {
    const values = textValues(value)
    if (!values.length) return <EmptyValue />
    return (
      <Pills max={2} label={field.label}>
        {values.map((value) => (
          <Pill asChild key={value}>
            <button
              {...(filterHref
                ? workspaceTabLinkProps(
                    filterHref({ field: field.key, value }),
                    value,
                  )
                : undefined)}
              type="button"
              title={browseFilterTitle(field, value)}
              onClick={() => onFilter({ field: field.key, value })}
            >
              <PillLabel>{value}</PillLabel>
            </button>
          </Pill>
        ))}
      </Pills>
    )
  }
  return subscriptionCellText(item, field)
}
