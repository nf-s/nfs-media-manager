'use client'

import type { HTMLAttributes, ReactNode } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  sameBrowseFilter,
  type BrowseField,
  type BrowseFilter,
} from '@repo/schemas/browse'
import { parseAlbumBrowseFiltersParam } from '@repo/schemas/media'
import type { TrackListItem } from '@repo/schemas/tracks'
import { browseFilterHref, type BrowseFilterHref } from '@/utils/browse-items'
import { TrackArtistLinks } from './creator-links'
import {
  TrackBrowseAlbum,
  TrackBrowseTags,
  TrackBrowseValue,
} from './track-browse-cells'
import {
  TrackCard,
  TrackListRow,
  TrackTableTitle,
  type TrackTableCover,
} from './track-browse-views'
import { formatCount } from '@repo/ui/lib/format'
import { formatTrackDuration } from '@/utils/track-browse'

/**
 * How a track's values filter: Tracks Browse adds the filter to its own
 * results; a list inside a detail adds it to the Browse page behind the
 * detail, or opens the library's Browse page with it.
 */
export type TrackBrowseFiltering = {
  onFilter: (filter: BrowseFilter, keepOpen?: boolean) => void
  filterHref?: BrowseFilterHref
}

/**
 * The filtering of a list inside a detail, as a media detail filters: on
 * `path`'s Browse page, `addFilter` adds the filter to it (the page keeps
 * the detail open), or the page opens again with its filters and this one;
 * elsewhere, `path`'s Browse page opens with the filter alone.
 */
export function useDetailListFiltering(
  path: string,
  addFilter?: (filter: BrowseFilter) => void,
): Required<TrackBrowseFiltering> {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const onBrowse = pathname === path
  const filterHref: BrowseFilterHref = (filter) => {
    if (!onBrowse) return browseFilterHref(path, [filter])
    // Any Browse page's filters, which are plain Browse filters as in Albums.
    const current = parseAlbumBrowseFiltersParam(searchParams.get('filters'))
    return browseFilterHref(
      `${path}?${searchParams}`,
      current.some((item) => sameBrowseFilter(item, filter))
        ? current
        : [...current, filter],
    )
  }
  return {
    filterHref,
    onFilter(filter) {
      if (onBrowse && addFilter) addFilter(filter)
      else router.push(filterHref(filter))
    },
  }
}

type TrackBrowseItemProps = TrackBrowseFiltering & {
  track: TrackListItem
  /** The play group: Play, Add to queue and More. */
  play: ReactNode
  /** Controls after the title, such as the release versions toggle. */
  titleActions?: ReactNode
  selected?: boolean
  index?: number
  /**
   * A playlist entry's position, shown before the artists. The entry's list
   * row also shows the release year, which the card shows already.
   */
  position?: number
  /** A reason the playlist could not send this entry. */
  byline?: ReactNode
  /**
   * A playlist entry in a compact card or row, which hides the duration:
   * the duration follows in the byline, as the entry list showed it.
   */
  durationInByline?: boolean
}

/** ` · 3:45` after a compact playlist entry's byline. */
function BylineDuration({
  track,
  shown,
}: {
  track: TrackListItem
  shown?: boolean
}) {
  return shown ? <> · {formatTrackDuration(track.durationSec)}</> : null
}

/** `#12 · ` before a playlist entry's artists. */
function PositionPrefix({ position }: { position?: number }) {
  return position === undefined ? null : <>#{formatCount(position)} · </>
}

/** The Tracks Browse card: artists, the year and duration, and the tags. */
export function TrackBrowseCard({
  track,
  play,
  titleActions,
  compact,
  sortedValue,
  meter,
  selected,
  index,
  position,
  byline,
  durationInByline,
  onFilter,
  filterHref,
}: TrackBrowseItemProps & {
  compact: boolean
  /** The sorted value, in place of the duration. */
  sortedValue?: string | null
  meter?: ReactNode
}) {
  return (
    <TrackCard
      track={track}
      match={{ track }}
      index={index}
      selected={selected}
      compact={compact}
      titleActions={titleActions}
      artists={
        byline ?? (
          <>
            <PositionPrefix position={position} />
            <TrackArtistLinks
              track={track}
              fallbackHref={
                filterHref
                  ? (value) => filterHref({ field: 'artist', value })
                  : undefined
              }
            />
            <BylineDuration track={track} shown={durationInByline} />
          </>
        )
      }
      play={play}
      sortedValue={sortedValue}
      meter={meter}
      tags={
        <TrackBrowseTags
          track={track}
          onFilter={onFilter}
          filterHref={filterHref}
        />
      }
    />
  )
}

/** The artists and album under a track's title in a list row. */
export function TrackBrowseByline({
  track,
  filterHref,
}: {
  track: TrackListItem
  filterHref?: BrowseFilterHref
}) {
  return (
    <>
      <TrackArtistLinks
        track={track}
        fallbackHref={
          filterHref
            ? (value) => filterHref({ field: 'artist', value })
            : undefined
        }
      />
      {(track.album ||
        track.albumName ||
        track.spotifyAlbumId ||
        track.spotifyTrackId) && (
        <>
          {' '}
          · <TrackBrowseAlbum track={track} filterHref={filterHref} />
        </>
      )}
    </>
  )
}

/** The Tracks Browse list row: artists and album, tags, and the values. */
export function TrackBrowseRow({
  track,
  maxScrobbles,
  play,
  titleActions,
  selected,
  index,
  action,
  rowProps,
  position,
  byline,
  durationInByline,
  onFilter,
  filterHref,
}: TrackBrowseItemProps & {
  maxScrobbles?: number
  /** A trailing action, such as a selection checkbox. */
  action?: ReactNode
  rowProps?: Omit<HTMLAttributes<HTMLDivElement>, 'title'>
}) {
  return (
    <TrackListRow
      track={track}
      match={{ track }}
      maxScrobbles={maxScrobbles}
      index={index}
      selected={selected}
      titleActions={titleActions}
      by={
        byline ?? (
          <>
            <PositionPrefix position={position} />
            <TrackBrowseByline track={track} filterHref={filterHref} />
            {position !== undefined && track.releaseDate && (
              <> · {track.releaseDate.slice(0, 4)}</>
            )}
            <BylineDuration track={track} shown={durationInByline} />
          </>
        )
      }
      play={play}
      tags={
        <TrackBrowseTags
          track={track}
          onFilter={onFilter}
          filterHref={filterHref}
        />
      }
      action={action}
      rowProps={rowProps}
    />
  )
}

/** One cell of the Tracks Browse table: the title cell, or a field's value. */
export function TrackBrowseCell({
  track,
  cover,
  field,
  play,
  titleActions,
  onFilter,
  filterHref,
}: Omit<TrackBrowseItemProps, 'selected' | 'index'> & {
  field: BrowseField
  cover?: TrackTableCover
}) {
  return field.key === 'title' ? (
    <TrackTableTitle
      track={track}
      cover={cover}
      match={{ track }}
      titleActions={titleActions}
      play={play}
    />
  ) : (
    <TrackBrowseValue
      track={track}
      field={field}
      onFilter={onFilter}
      filterHref={filterHref}
    />
  )
}
