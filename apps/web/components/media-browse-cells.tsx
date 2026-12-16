'use client'

import { albumDisplayArtists } from '@repo/schemas/album-artist-credits'
import {
  albumBrowseFields,
  filmBrowseFields,
  formatBrowseValue,
  getBrowseValues,
  type BrowseField,
  type BrowseFilter,
  type BrowseValues,
} from '@repo/schemas/browse'
import type { AlbumListItem, FilmListItem } from '@repo/schemas/media'
import type { ReactNode } from 'react'
import {
  EmptyValue,
  Pill,
  PillLabel,
  Pills,
  Rating,
  RatingButton,
} from '@repo/ui/components/ds/pill'
import { formatPartialDate, formatRuntime } from '@repo/ui/lib/format'
import { browseFilterTitle, type BrowseFilterHref } from '@/utils/browse-items'
import {
  getProviderRating,
  ratingDescription,
  ratingScore,
  ratingSource,
  type ProviderRating,
} from '@/utils/provider-ratings'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { useProviderDisplayName } from '@/hooks/useProviderDisplayName'
import { BrowseTagBadges } from './browse-controls'
import { CollectionLinks } from './collection-links'
import { CreatorLinks } from './creator-links'
import { DetailLink } from './detail-link'

/**
 * The table values and card and row meta of Albums and Films Browse. Every
 * list of albums or films shows its values through these, wherever it
 * appears.
 */
export type MediaBrowseItem = AlbumListItem | FilmListItem

/** The one rating a card shows when the grid is not sorted by another. */
export const mediaHeadlineRatingKey = {
  album: 'ratingRymValue',
  film: 'ratingImdbValue',
}

/** Default table columns, in the design library's one order. */
export const defaultAlbumColumns = [
  'title',
  'artist',
  'releaseDate',
  'dateAdded',
  'trackCount',
  'scrobbles',
  'ratingRymValue',
  'genre',
]
export const defaultFilmColumns = [
  'title',
  'director',
  'releaseDate',
  'runtimeMinutes',
  'watched',
  'dateAdded',
  'ratingImdbValue',
  'ratingMetascore',
  'ratingRt',
  'genre',
]
/** Columns of pills absorb spare width, so they come last. */
export const mediaPillColumns = new Set([
  'genre',
  'albumTag',
  'artistTag',
  'playlist',
  'collection',
])

/** A column's header: ratings use their short source. */
export function mediaColumnLabel(field: BrowseField) {
  return field.rating ? ratingSource(field.rating, field.label) : field.label
}

/** A column's default width in the Albums and Films table. */
export function mediaColumnWidth(field: BrowseField) {
  if (field.key === 'title') return 280
  if (mediaPillColumns.has(field.key)) return 220
  if (field.type === 'text') return 180
  return field.rating ? 84 : 110
}

export function isMissingBrowseValue(value: BrowseValues[string] | undefined) {
  return (
    value === null ||
    value === undefined ||
    value === '' ||
    (Array.isArray(value) && value.length === 0)
  )
}

/** An album's artists, a film's directors, or the credits of another role. */
export function mediaCreatorCredits(
  item: MediaBrowseItem,
  role: string = item.mediaType === 'album' ? 'artist' : 'director',
) {
  return item.mediaType === 'album' && role === 'artist'
    ? albumDisplayArtists(item)
    : item.credits.filter((credit) => credit.role === role)
}

/** The creators a card or row shows under the title; nothing without any. */
export function MediaCreatorLinks({
  item,
  role = item.mediaType === 'album' ? 'artist' : 'director',
  filterHref,
}: {
  item: MediaBrowseItem
  role?: string
  filterHref?: BrowseFilterHref
}) {
  const credits = mediaCreatorCredits(item, role)
  return credits.length ? (
    <CreatorLinks
      creators={credits}
      kind={role === 'artist' ? 'artist' : 'person'}
      fallbackHref={
        filterHref ? (value) => filterHref({ field: role, value }) : undefined
      }
    />
  ) : null
}

function RatingEvidence({
  item,
  rating,
  children,
}: {
  item: MediaBrowseItem
  rating: ProviderRating
  children: ReactNode
}) {
  const description = ratingDescription(rating)
  return (
    <RatingButton
      asChild
      title={description}
      aria-label={description + ' Opens its field evidence.'}
    >
      <DetailLink
        kind={item.mediaType}
        id={item.id}
        view={{
          fieldsExpanded: 'true',
          provenanceField: 'browse.' + rating.key,
        }}
        onKeyDown={(event) => {
          if (event.key !== ' ') return
          event.preventDefault()
          if (!event.repeat) event.currentTarget.click()
        }}
      >
        {children}
      </DetailLink>
    </RatingButton>
  )
}

/** A rating as a card or row shows it: the source and its score. */
export function MediaRating({
  item,
  field,
  sorted = false,
  openEvidence = false,
}: {
  item: MediaBrowseItem
  field: BrowseField
  sorted?: boolean
  openEvidence?: boolean
}) {
  if (!field.rating) return null
  const rating = getProviderRating(field, getBrowseValues(item))
  const score = (
    <Rating
      source={ratingSource(field.rating, field.label)}
      value={rating ? ratingScore(rating) : null}
      sorted={sorted}
      title={openEvidence ? undefined : field.label}
    />
  )
  return openEvidence && rating ? (
    <RatingEvidence item={item} rating={rating}>
      {score}
    </RatingEvidence>
  ) : (
    score
  )
}

/** The rating a card shows by default: RYM for an album, IMDb for a film. */
export function MediaHeadlineRating({ item }: { item: MediaBrowseItem }) {
  const field = (
    item.mediaType === 'album' ? albumBrowseFields : filmBrowseFields
  ).find((field) => field.key === mediaHeadlineRatingKey[item.mediaType])
  return field ? <MediaRating item={item} field={field} /> : null
}

function MediaFilterValues({
  field,
  values,
  onFilter,
  filterHref,
}: {
  field: BrowseField
  values: string[]
  onFilter: (filter: BrowseFilter) => void
  filterHref?: BrowseFilterHref
}) {
  // A Provider value is an ID; the cell names it as the filter chip does.
  const providerName = useProviderDisplayName(field.key === 'provider')
  const shown = (value: string) =>
    field.key === 'provider' ? providerName(value) : value
  const linkProps = (value: string) =>
    filterHref
      ? workspaceTabLinkProps(
          filterHref({ field: field.key, value }),
          shown(value),
        )
      : undefined
  const onlyValue = values.length === 1 ? values[0] : undefined
  if (onlyValue !== undefined)
    return (
      <button
        {...linkProps(onlyValue)}
        type="button"
        className="browse-open"
        onClick={() => onFilter({ field: field.key, value: onlyValue })}
        title={browseFilterTitle(field, shown(onlyValue))}
      >
        {shown(onlyValue)}
      </button>
    )
  return (
    <Pills max={2} label={field.label}>
      {values.map((value) => (
        <Pill asChild key={value}>
          <button
            {...linkProps(value)}
            type="button"
            onClick={() => onFilter({ field: field.key, value })}
            title={browseFilterTitle(field, shown(value))}
          >
            <PillLabel>{shown(value)}</PillLabel>
          </button>
        </Pill>
      ))}
    </Pills>
  )
}

/** One table cell of Albums or Films Browse, other than the title. */
export function MediaBrowseValue({
  item,
  field,
  openEvidence = false,
  onFilter,
  filterHref,
}: {
  item: MediaBrowseItem
  field: BrowseField
  openEvidence?: boolean
  onFilter: (filter: BrowseFilter) => void
  filterHref?: BrowseFilterHref
}) {
  if (field.key === 'collection')
    return (
      <CollectionLinks
        item={item}
        mediaType={item.mediaType}
        filterHref={filterHref}
      />
    )
  if (field.key === 'releaseDate' && item.releaseDate)
    return formatPartialDate(item.releaseDate)
  const values = getBrowseValues(item)
  const value = values[field.key]
  if (['artist', 'director', 'actor', 'writer'].includes(field.key))
    return mediaCreatorCredits(item, field.key).length ? (
      <MediaCreatorLinks item={item} role={field.key} filterHref={filterHref} />
    ) : (
      <EmptyValue />
    )
  if (['genre', 'albumTag', 'artistTag'].includes(field.key)) {
    const tags =
      field.key === 'genre'
        ? item.tags.map((tag) => tag.name)
        : Array.isArray(value)
          ? value
          : []
    const artistTags =
      field.key === 'genre' && item.mediaType === 'album'
        ? item.artistTags
        : undefined
    return tags.length || artistTags?.length ? (
      <BrowseTagBadges
        field={field.key}
        tags={tags}
        artistTags={artistTags}
        onFilter={onFilter}
        filterHref={filterHref}
        max={2}
      />
    ) : (
      <EmptyValue />
    )
  }
  if (value === undefined || isMissingBrowseValue(value)) return <EmptyValue />
  if (field.rating && typeof value === 'number') {
    const rating = getProviderRating(field, values)
    if (!rating) return <EmptyValue />
    const score = <span className="ds-mono">{ratingScore(rating)}</span>
    return openEvidence ? (
      <RatingEvidence item={item} rating={rating}>
        {score}
      </RatingEvidence>
    ) : (
      score
    )
  }
  if (field.type === 'text' && field.filterable && field.key !== 'title')
    return (
      <MediaFilterValues
        field={field}
        values={
          Array.isArray(value)
            ? value
            : typeof value === 'string'
              ? [value]
              : []
        }
        onFilter={onFilter}
        filterHref={filterHref}
      />
    )
  if (field.key === 'runtimeMinutes' && typeof value === 'number')
    return formatRuntime(value)
  return formatBrowseValue(field, value)
}
