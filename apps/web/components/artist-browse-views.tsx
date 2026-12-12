'use client'

import type { HTMLAttributes, ReactNode } from 'react'
import type { ArtistSummary } from '@repo/schemas/creators'
import { ListRow, RowTitle, RowValue } from '@repo/ui/components/ds/list-row'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { Sparkline } from '@repo/ui/components/ds/trend-chart'
import { formatCount } from '@repo/ui/lib/format'
import { ItemThumb } from './browse-items'
import { DetailLink } from './detail-link'

/** The artist's name, opening its detail. */
export function ArtistTitleLink({
  artist,
  className,
}: {
  artist: Pick<ArtistSummary, 'id' | 'name'>
  className?: string
}) {
  return (
    <DetailLink
      kind="artist"
      id={artist.id}
      className={className}
      title={artist.name}
    >
      {artist.name}
    </DetailLink>
  )
}

/**
 * The list row of Artists Browse. Every list of artists renders through it,
 * wherever it appears: Browse and Search.
 */
export function ArtistListRow({
  artist,
  meter,
  by,
  play,
  tags,
  selected,
  index,
  rowProps,
}: {
  artist: Pick<ArtistSummary, 'id' | 'name' | 'artworkUrl' | 'albumCount'> &
    Partial<Pick<ArtistSummary, 'scrobbleCount' | 'listeningMonths'>>
  meter?: ReactNode
  by: ReactNode
  /** The row's controls; Artists Browse has its provider links here. */
  play?: ReactNode
  tags?: ReactNode
  selected?: boolean
  index?: number
  /** Attributes of the row itself, such as a keyboard highlight's id. */
  rowProps?: Omit<HTMLAttributes<HTMLDivElement>, 'title'>
}) {
  return (
    <ListRow
      {...rowProps}
      data-item-index={index}
      selected={selected}
      thumb={
        <ItemThumb
          kind="artist"
          src={artist.artworkUrl}
          title={artist.name}
          target={{ kind: 'artist', id: artist.id }}
        />
      }
      title={
        <RowTitle>
          <ArtistTitleLink artist={artist} />
        </RowTitle>
      }
      by={by}
      play={<span>{play}</span>}
      tags={tags}
      meta={
        <>
          <RowValue kind="num">{formatCount(artist.albumCount)}</RowValue>
          <RowValue kind="num" meter={meter}>
            {artist.scrobbleCount === undefined ? (
              <EmptyValue />
            ) : (
              formatCount(artist.scrobbleCount)
            )}
          </RowValue>
          <RowValue kind="spark">
            {artist.listeningMonths && (
              <Sparkline
                values={artist.listeningMonths}
                label={`Scrobbles for ${artist.name}, all time`}
              />
            )}
          </RowValue>
        </>
      }
    />
  )
}
