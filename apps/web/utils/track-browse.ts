import {
  BrowsePageSliceSchema,
  sameBrowseFilter,
  trackBrowseFields,
  type BrowseFilter,
  type BrowseField,
} from '@repo/schemas/browse'
import { trackMatchDiagnosticFields } from '@repo/schemas/match-diagnostics'
import {
  TrackListItemSchema,
  TrackQuerySchema,
  type TrackListItem,
  type TrackScrobbleLinkStrategy,
} from '@repo/schemas/tracks'
import { formatTrackLength } from '@repo/ui/lib/format'
import { fetchApiData } from './api'
import { orderFields } from './browse-items'
import type { CreatorBrowseScope } from './creator-browse'
import type { TitleSuggestion } from './browse-suggestions'

/** Column, picker and sort order: identity, creator, parent, properties, dates, counts, pills. */
export const trackFieldOrder = [
  'title',
  'artist',
  'album',
  'albumLink',
  'source',
  'spotifyMatch',
  'provider',
  'hasTags',
  'hasTrackTags',
  'hasAlbumTags',
  'hasArtistTags',
  'durationSec',
  'bpm',
  'musicalKey',
  'releaseDate',
  'dateAdded',
  'lastListenedAt',
  'scrobbles',
  'lastfmListeners',
  'lastfmScrobbles',
  'playlist',
  'genre',
  'trackTag',
  'albumTag',
  'artistTag',
]

export const orderedTrackBrowseFields = orderFields(
  trackBrowseFields,
  trackFieldOrder,
)

export const orderedTrackMatchBrowseFields = orderFields(
  trackMatchDiagnosticFields,
  trackFieldOrder,
)

export const TrackBrowsePageSchema = BrowsePageSliceSchema(TrackListItemSchema)

/** Keep the page's membership, including its explicit choice of recording groups. */
export function mostPlayedTrackParams(
  params: URLSearchParams,
  sortBy: 'scrobbles' | 'listeningScrobbles' = 'scrobbles',
) {
  const top = new URLSearchParams(params)
  top.set('sortBy', sortBy)
  top.set('direction', 'desc')
  top.set('page', '1')
  top.set('size', '1')
  return top
}

/** Only for whole sets. A row without a count has no meter. */
export function maximumTrackScrobbles<T>(
  rows: readonly T[],
  count: (row: T) => number | null | undefined,
) {
  let maximum: number | undefined
  for (const row of rows) {
    const plays = count(row)
    if (plays != null && (maximum === undefined || plays > maximum))
      maximum = plays
  }
  return maximum
}

export function loadTrackTitleMatches(
  apiBaseUrl: string,
  filters: BrowseFilter[],
  creator: CreatorBrowseScope | undefined,
  signal: AbortSignal,
  catalogParams?: Readonly<Record<string, string>>,
) {
  const params = new URLSearchParams({
    page: '1',
    size: '100',
    filters: JSON.stringify(filters),
    sortBy: 'title',
    direction: 'asc',
    ...creator,
    ...catalogParams,
  })
  return fetchApiData(
    apiBaseUrl,
    `/api/v1/tracks/browse-page?${params}`,
    TrackBrowsePageSchema,
    { signal },
  )
}

export function trackColumnWidth(field: BrowseField) {
  return field.key === 'title' ? 280 : field.type === 'text' ? 180 : 110
}

export const defaultTrackColumns = [
  'title',
  'artist',
  'album',
  'durationSec',
  'dateAdded',
  'scrobbles',
  'playlist',
  'genre',
]

export function trackGroupingEnabled(sortBy: string, override: string | null) {
  if (override === 'true' || override === 'false') return override === 'true'
  return sortBy === 'scrobbles' || sortBy === 'lastListenedAt'
}

export const trackScrobbleRuleLabels: Record<
  TrackScrobbleLinkStrategy,
  string
> = {
  exact: 'Exact match',
  normalized: 'Ignoring accents and punctuation',
  version: 'Ignoring version notes',
  album: 'Same album',
  manual: 'Manually matched',
  record: 'Another version of this track',
}

export function parseTrackFilters(value: string | null): BrowseFilter[] {
  const result = TrackQuerySchema.shape.filters.safeParse(value)
  return result.success ? result.data : []
}

/** Playlist filters intersect: each added playlist is required. */
export function trackFilter(filter: BrowseFilter): BrowseFilter {
  return filter.field === 'playlist' && filter.mode === undefined
    ? { ...filter, mode: 'required' }
    : filter
}

export function withTrackFilter(
  filters: BrowseFilter[],
  filter: BrowseFilter,
): BrowseFilter[] {
  return filters.some((item) => sameBrowseFilter(item, filter))
    ? filters
    : [...filters, trackFilter(filter)]
}

export function tracksHref(filters: BrowseFilter[]) {
  return filters.length
    ? `/tracks?${new URLSearchParams({ filters: JSON.stringify(filters) })}`
    : '/tracks'
}

export function albumHref(albumId: string) {
  return `/albums/${encodeURIComponent(albumId)}`
}

/** `4:05`, or an en dash when the length is unknown. */
export function formatTrackDuration(seconds: number | null) {
  return formatTrackLength(seconds === null ? null : seconds * 1000)
}

export function trackTitleSuggestions(
  items: Pick<TrackListItem, 'id' | 'title' | 'artists'>[],
): TitleSuggestion[] {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    label: item.artists.length
      ? `${item.title} · ${item.artists.join(', ')}`
      : item.title,
  }))
}
