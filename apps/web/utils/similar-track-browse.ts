import {
  canonicalBrowseKey,
  compareBrowseFacets,
  formatBrowseFilterValue,
  isTagBrowseField,
  isTagPresenceField,
  LIBRARY_PLAYLIST_FILTER_FIELD,
  trackBrowseFields,
  yesOrNo,
  type BrowseField,
  type BrowseFilter,
  type BrowseValues,
  type TagLevels,
} from '@repo/schemas/browse'
import {
  defaultListeningPeriod,
  listeningPeriodBounds,
  type ListeningPeriod,
} from '@repo/schemas/listening'
import { parseMusicalKey } from '@repo/schemas/musical-keys'
import {
  spotifyTrackUri,
  type LibraryTrackSource,
} from '@repo/schemas/playback-items'
import { normalizeTagName } from '@repo/schemas/tags'
import type { TrackPlaybackSimilar } from '@repo/schemas/track-playlist-additions'
import type {
  PlaylistProvider,
  SoundchartsPlaylistEntry,
} from '@repo/schemas/soundcharts'
import {
  SimilarProviderSchema,
  isLastfmSimilarItem,
  similarItemKey,
  tidalSuggestionTitle,
  type SimilarItem as Recommendation,
  type PlaylistBrowseItem,
  type SimilarMatchCandidate,
} from '@repo/schemas/tidal'
import {
  getTrackBrowseValues,
  TrackQuerySchema,
  type TrackListItem,
} from '@repo/schemas/tracks'
import { z } from 'zod'
import { initialSortDirection, textValues } from './browse-items'
import { playedSpotifyTrackId } from './playback-catalog'
import type { FilterSuggestion } from './browse-suggestions'
import { readLibraryScope } from './library-scope'
import { sortTableRows } from './secondary-table'
import { exploreEvidenceMatches, type ExploreEvidence } from './similar-explore'
import { parseTrackFilters } from './track-browse'

export type PublicPlaylistBrowseItem = PlaylistBrowseItem & {
  playlistDateAdded?: string | null
  occurrence?: SoundchartsPlaylistEntry
  occurrenceProvider?: PlaylistProvider
  sourceResponseId?: string
  sourceJobId?: string
}
export type SimilarBrowseItem = Recommendation | PublicPlaylistBrowseItem
type SimilarItem = SimilarBrowseItem

export type SimilarBrowseRow = {
  item: SimilarItem
  track: TrackListItem
  detailId?: string
  /** Where each list placed the track, on Explore's merged rows. */
  explore?: ExploreEvidence
}

const similarMatchOriginSchema = z.object({
  similarMatchSeed: z.string().min(1).max(500),
  similarMatchSource: SimilarProviderSchema,
  similarMatchKey: z.string().min(1).max(1000),
})

/** The recommendation behind a track opened from either provider's list. */
export function similarMatchOriginView(seedId: string, item: SimilarItem) {
  if (!item.matchReview || 'playlistEntryKey' in item) return undefined
  return {
    similarMatchSeed: seedId,
    similarMatchSource: isLastfmSimilarItem(item) ? 'lastfm' : 'tidal',
    similarMatchKey: similarItemKey(item),
  }
}

export function readSimilarMatchOrigin(params: URLSearchParams) {
  return similarMatchOriginSchema.safeParse({
    similarMatchSeed: params.get('similarMatchSeed'),
    similarMatchSource: params.get('similarMatchSource'),
    similarMatchKey: params.get('similarMatchKey'),
  }).data
}

export function hasUnresolvedSimilarMatches(item: SimilarItem) {
  const review = item.matchReview
  return Boolean(review && !review.decision && review.candidates.length > 1)
}

export function occurrenceSpotifyId(item: SimilarItem) {
  const occurrence = 'playlistEntryKey' in item ? item.occurrence : undefined
  const spotifyId = occurrence?.spotifyId
  return !occurrence?.unavailableReason && spotifyTrackUri(spotifyId)
    ? spotifyId
    : undefined
}

function unavailableOccurrenceSpotifyId(item: SimilarItem) {
  const occurrence = 'playlistEntryKey' in item ? item.occurrence : undefined
  return occurrence?.unavailableReason
    ? (occurrence.spotifyId ?? undefined)
    : undefined
}

export function similarCandidatePlaybackTrack(
  candidate: SimilarMatchCandidate,
): LibraryTrackSource {
  return {
    id: candidate.id,
    title: candidate.title,
    artists: candidate.artist ? [candidate.artist] : [],
    album: null,
    albumName: candidate.albumName,
    artworkUrl: candidate.artworkUrl,
    spotifyTrackId: candidate.spotifyTrackId,
  }
}

/** A different edition used for playback must carry its own recording and release identity. */
export function similarPlaybackTrack({
  item,
  track,
  detailId,
}: SimilarBrowseRow): LibraryTrackSource {
  const nativeId = occurrenceSpotifyId(item)
  if (nativeId && 'playlistEntryKey' in item) {
    const albumId = item.occurrence?.spotifyAlbumId
    const linkedAlbum =
      albumId && albumId === item.track?.spotifyAlbumId ? track.album : null
    return {
      ...track,
      id: item.track?.spotifyTrackId === nativeId ? detailId : undefined,
      album: linkedAlbum,
      spotifyTrackId: nativeId,
      spotifyAlbumId: albumId,
    }
  }
  const review = item.matchReview
  if (
    review &&
    !review.decision &&
    'playlistEntryKey' in item &&
    !spotifyTrackUri(track.spotifyTrackId)
  )
    return { ...track, id: detailId }
  if (review && (review.decision || !spotifyTrackUri(track.spotifyTrackId))) {
    const unavailableId = unavailableOccurrenceSpotifyId(item)
    const available = review.candidates.filter(
      (candidate) =>
        candidate.spotifyTrackId !== unavailableId &&
        spotifyTrackUri(candidate.spotifyTrackId) &&
        (!review.decision || review.decision.trackIds.includes(candidate.id)),
    )
    const edition =
      available.find(({ id }) => id === review.targetId) ?? available[0]
    if (edition)
      return edition.id === detailId &&
        edition.spotifyTrackId === track.spotifyTrackId
        ? { ...track, id: detailId }
        : similarCandidatePlaybackTrack(edition)
  }
  // A manual recommendation match can play a different release from the
  // mapped track. Its playback identity belongs to the chosen Spotify track.
  if (
    isLastfmSimilarItem(item) &&
    item.spotifySource === 'manual' &&
    item.spotify
  ) {
    const chosen = item.spotify
    return {
      title: chosen.title,
      artists: chosen.artists,
      album: null,
      albumName: chosen.albumName,
      artworkUrl: chosen.artworkUrl,
      spotifyTrackId: chosen.spotifyId,
      spotifyAlbumId: chosen.spotifyAlbumId,
    }
  }
  return { ...track, id: detailId }
}

/**
 * What a Similar row's Add to playlist sends with its Spotify playlist
 * addition: the Spotify recording its Play uses and, for a TIDAL or Last.fm
 * suggestion, the list row it came from, so the server can confirm the
 * recording from that stored list. Pass the row with the detail ID it acts on.
 */
export function similarTrackPlayback(
  seedId: string,
  row: SimilarBrowseRow,
): { spotifyTrackId?: string; similar?: TrackPlaybackSimilar } {
  const { item } = row
  const spotifyTrackId = playedSpotifyTrackId(similarPlaybackTrack(row))
  const similar: TrackPlaybackSimilar | undefined =
    'playlistEntryKey' in item || row.explore?.playlistTracks !== undefined
      ? undefined
      : isLastfmSimilarItem(item)
        ? { source: 'lastfm', seedId, key: item.lastfmPath }
        : { source: 'tidal', seedId, key: item.tidalId }
  return {
    ...(spotifyTrackId && { spotifyTrackId }),
    ...(similar && { similar }),
  }
}

/** Last.fm's similarity score of a Last.fm suggestion (SIMILAR-09). */
export const similarMatchField: BrowseField = {
  key: 'similarMatch',
  label: 'Match',
  type: 'number',
  format: 'percent',
  filterable: false,
}

/** How many sources name an Explore track; its pills show where (SIMILAR-21). */
export const similarEvidenceField: BrowseField = {
  key: 'similarEvidence',
  label: 'Evidence',
  type: 'number',
  filterable: false,
}

/** Numbers end-align; Evidence sorts by count but shows pills, so it starts. */
export function browseColumnAlign(field: BrowseField) {
  return field.type === 'number' && field.key !== similarEvidenceField.key
    ? 'end'
    : undefined
}

/** How many lists name an Explore track (SIMILAR-21). */
export const similarLinksField: BrowseField = {
  key: 'similarLinks',
  label: 'Links',
  type: 'number',
  filterable: false,
}

/** The genres a suggestion's provider or library match supplied. */
export function similarGenres(item: SimilarItem): string[] {
  return isLastfmSimilarItem(item) ? [] : item.genres
}

export function similarBrowseRow(item: SimilarItem): SimilarBrowseRow {
  const lastfm = isLastfmSimilarItem(item)
  const { track: stored, library, spotify } = item
  const tidal = lastfm ? null : item
  const musicbrainz =
    lastfm && item.musicbrainz?.status === 'matched' ? item.musicbrainz : null
  const detailId =
    stored?.id ??
    library?.id ??
    (tidal && !tidal.hiddenLibraryMatch ? tidal.catalogMediaItemId : undefined)
  const occurrence = 'playlistEntryKey' in item ? item.occurrence : undefined
  const artistCredits = stored?.artistCredits ?? []
  // The owner's choice for a Last.fm suggestion plays in place of the catalog
  // track it maps to by name; the list sends it only when it wins.
  const chosen = lastfm && item.spotifySource === 'manual' ? spotify : null
  const unavailableId = unavailableOccurrenceSpotifyId(item)
  const spotifyTrackId =
    [
      occurrenceSpotifyId(item),
      chosen?.spotifyId,
      stored?.spotifyTrackId,
      library?.spotifyId,
      spotify?.spotifyId,
    ].find((id) => id != null && id !== unavailableId) ?? null
  const links = new Map(
    (stored?.links ?? []).map((link) => [link.provider, link]),
  )
  if (lastfm)
    links.set('lastfm', { provider: 'lastfm', label: 'Last.fm', url: item.url })
  else if (!('playlistEntryKey' in item))
    links.set('tidal', { provider: 'tidal', label: 'TIDAL', url: item.url })
  if (spotify && !links.has('spotify'))
    links.set('spotify', {
      provider: 'spotify',
      label: 'Spotify',
      url: spotify.url,
    })

  return {
    item,
    detailId,
    track: {
      id:
        detailId ??
        `similar:${lastfm ? 'lastfm' : 'tidal'}:${similarItemKey(item)}`,
      mediaType: 'track',
      inLibrary: stored?.inLibrary ?? Boolean(library),
      title:
        occurrence?.title ??
        stored?.title ??
        library?.title ??
        (tidal ? tidalSuggestionTitle(tidal) : item.title),
      artists:
        occurrence?.artist || occurrence?.artists?.length
          ? item.artists
          : artistCredits.length
            ? artistCredits.map(({ name }) => name)
            : item.artists,
      artistCredits,
      artworkUrl:
        occurrence?.artworkUrl ??
        stored?.artworkUrl ??
        library?.artworkUrl ??
        spotify?.artworkUrl ??
        ('playlistEntryKey' in item ? item.artworkUrl : null),
      album: stored?.album ?? library?.album ?? null,
      albumName:
        occurrence?.album ??
        stored?.albumName ??
        library?.albumName ??
        spotify?.albumName ??
        tidal?.linkedAlbums?.[0]?.title ??
        null,
      albumLinkStrategy: stored?.albumLinkStrategy ?? null,
      albumTags: stored?.albumTags?.length
        ? stored.albumTags
        : tidal?.genreSource === 'track-album'
          ? tidal.genres
          : [],
      artistTags: stored?.artistTags?.length
        ? stored.artistTags
        : tidal?.genreSource === 'artist'
          ? tidal.genres
          : [],
      trackTags: stored?.trackTags?.length
        ? stored.trackTags
        : tidal?.genreSource === 'library'
          ? tidal.genres
          : [],
      bpm: stored?.bpm ?? null,
      musicalKey: stored?.musicalKey ?? null,
      lastfmListeners: stored?.lastfmListeners ?? null,
      lastfmScrobbles: stored?.lastfmScrobbles ?? null,
      dateAdded:
        'playlistEntryKey' in item
          ? (item.playlistDateAdded ?? null)
          : (stored?.dateAdded ?? null),
      releaseDate:
        stored?.releaseDate ??
        tidal?.releaseDate ??
        tidal?.linkedAlbums?.[0]?.releaseDate ??
        null,
      durationSec:
        occurrence?.durationSec ??
        stored?.durationSec ??
        item.durationSec ??
        spotify?.durationSec ??
        null,
      scrobbles: stored?.scrobbles ?? 0,
      lastListenedAt: stored?.lastListenedAt ?? null,
      playlists: stored?.playlists ?? [],
      sources: stored?.sources ?? [],
      spotifyTrackId,
      ...('playlistEntryKey' in item
        ? {
            playbackSpotifyTrackId:
              item.playbackSpotifyTrackId === unavailableId
                ? undefined
                : item.playbackSpotifyTrackId,
          }
        : {}),
      spotifyAlbumId: chosen
        ? chosen.spotifyAlbumId
        : (stored?.spotifyAlbumId ?? spotify?.spotifyAlbumId ?? null),
      spotifyMatch: stored?.spotifyMatch ?? 'unmatched',
      spotifyUrl:
        chosen?.url ??
        stored?.spotifyUrl ??
        (spotifyTrackId === spotify?.spotifyId
          ? spotify.url
          : spotifyTrackId
            ? `https://open.spotify.com/track/${spotifyTrackId}`
            : null),
      providers: [
        ...new Set([
          ...(stored?.providers ?? []),
          ...links.keys(),
          ...(spotifyTrackId ? ['spotify'] : []),
        ]),
      ],
      links: [...links.values()],
      isrc: stored?.isrc ?? tidal?.code ?? musicbrainz?.isrc ?? null,
    },
  }
}

export function similarBrowseRows(items: readonly SimilarItem[]) {
  return items.map(similarBrowseRow)
}

function tagLevelValues(values: BrowseValues, levels: TagLevels) {
  return levels.flatMap((level) => textValues(values[`${level}Tag`]))
}

/** Browse values include provider genres when the recording has no display tags. */
export function getSimilarBrowseValues(
  row: SimilarBrowseRow,
  tagLevels?: TagLevels,
): BrowseValues {
  const values = getTrackBrowseValues(row.track)
  const tags = textValues(values.genre)
  return {
    ...values,
    genre: tagLevels
      ? tagLevelValues(values, tagLevels)
      : tags.length
        ? tags
        : similarGenres(row.item),
    // Has tags follows the Tag location, without the provider genres.
    ...(tagLevels
      ? { hasTags: yesOrNo(tagLevelValues(values, tagLevels).length > 0) }
      : {}),
    [LIBRARY_PLAYLIST_FILTER_FIELD]: row.item.track?.libraryPlaylistIds ?? [],
    ...(isLastfmSimilarItem(row.item)
      ? { [similarMatchField.key]: row.item.match }
      : {}),
    ...(row.explore
      ? {
          [similarEvidenceField.key]:
            row.explore.playlistTracks ?? row.explore.sources,
          [similarLinksField.key]: row.explore.links,
        }
      : {}),
  }
}

const fields = new Map(
  [
    ...trackBrowseFields,
    similarMatchField,
    similarEvidenceField,
    similarLinksField,
  ].map((field) => [field.key, field]),
)
const searchFields = trackBrowseFields.filter(
  ({ type, key }) =>
    type === 'text' &&
    !['musicalKey', 'provider', 'hasTrackTags'].includes(key) &&
    !isTagPresenceField(key),
)

function tagNames(row: SimilarBrowseRow, name: string) {
  const names = row.item.track?.tagFilterNames
  const key = normalizeTagName(name)
  return names && Object.hasOwn(names, key) ? names[key] : undefined
}

function matchesFilter(
  filter: BrowseFilter,
  values: BrowseValues,
  row: SimilarBrowseRow,
) {
  if (filter.field === LIBRARY_PLAYLIST_FILTER_FIELD)
    return textValues(values[filter.field]).includes(filter.value)
  const names = textValues(values[filter.field])
  if (isTagBrowseField(filter.field)) {
    const expected = normalizeTagName(filter.value)
    return names.some(
      (name) =>
        normalizeTagName(name) === expected ||
        tagNames(row, name)?.matches.includes(expected),
    )
  }
  const expected =
    filter.field === 'musicalKey'
      ? parseMusicalKey(filter.value)?.toLowerCase()
      : filter.value.toLowerCase()
  return names.some((value) => value.toLowerCase() === expected)
}

function withinLibraryScope(
  rows: readonly SimilarBrowseRow[],
  params: URLSearchParams,
) {
  const { sources, scope, mode, selection } = readLibraryScope(params, 'track')
  const selectedScope = params.has('libraryScope') ? scope : 'all'
  const creatorId = TrackQuerySchema.shape.creatorId.safeParse(
    params.get('creatorId') ?? undefined,
  ).data
  return rows.filter(({ track, item }) => {
    if (creatorId && !track.artistCredits?.some(({ id }) => id === creatorId))
      return false
    const member = Boolean(track.inLibrary)
    if (selectedScope === 'library' && !member) return false
    if (selectedScope === 'outside' && member) return false
    if (
      !sources.length ||
      (!selection && (member || selectedScope === 'library'))
    )
      return true
    const operations = new Set([
      'similar',
      ...(item.track?.discoverySources ?? []),
    ])
    return mode === 'all'
      ? sources.every((source) => operations.has(source))
      : sources.some((source) => operations.has(source)) ===
          (mode !== 'exclude')
  })
}

function boundNumber(value: BrowseValues[string] | undefined) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function sortValue(
  key: string,
  values: BrowseValues,
  track: TrackListItem,
  tagLevels?: TagLevels,
) {
  const value = values[key]
  if (key === 'album')
    return (
      (track.album?.title.trim() || track.albumName?.trim())?.toLowerCase() ||
      null
    )
  if (typeof value === 'number') return boundNumber(value)
  if (typeof value === 'string') return value.toLowerCase()
  if (key === 'artist') return textValues(value)[0]?.toLowerCase() ?? null
  // Auto sorts by the first own tag, then inherited tags if it has none.
  const tags = key === 'genre' && !tagLevels ? textValues(values.trackTag) : []
  return (
    (tags.length ? tags : textValues(value))
      .map((name) => name.toLowerCase())
      .sort()[0] ?? null
  )
}

function searchWords(text: string) {
  return text.toLowerCase().split(/\s+/u).filter(Boolean)
}

function listeningCount(
  rows: readonly SimilarBrowseRow[],
  period: ListeningPeriod,
  now: Date,
) {
  if (period.kind === 'all') return rows.map(({ track }) => track.scrobbles)
  const bounds = listeningPeriodBounds(period, now)
  const from = bounds.from?.getTime() ?? Number.NEGATIVE_INFINITY
  const to = bounds.to?.getTime() ?? Number.POSITIVE_INFINITY
  return rows.map(
    ({ item }) =>
      (item.track?.listeningTimes ?? []).filter(
        (time) => time >= from && (bounds.inclusiveTo ? time <= to : time < to),
      ).length,
  )
}

export function similarBrowseListeningCounts(
  rows: readonly SimilarBrowseRow[],
  period: ListeningPeriod,
) {
  return listeningCount(rows, period, new Date())
}

export function filterSimilarBrowseRows(
  rows: readonly SimilarBrowseRow[],
  params: URLSearchParams,
) {
  const tagLevels = TrackQuerySchema.shape.tagLevels.safeParse(
    params.get('tagLevels') ?? undefined,
  ).data
  const ranges =
    TrackQuerySchema.shape.ranges.safeParse(params.get('ranges')).data ?? []
  const filters = parseTrackFilters(params.get('filters')).filter(
    ({ field }) =>
      field === LIBRARY_PLAYLIST_FILTER_FIELD ||
      fields.get(field)?.type === 'text',
  )
  const any = filters.filter(({ mode }) => mode === 'any' || mode === undefined)
  const required = filters.filter(({ mode }) => mode === 'required')
  const excluded = filters.filter(({ mode }) => mode === 'exclude')
  const listening = TrackQuerySchema.shape.listening.safeParse(
    params.get('listening'),
  ).data
  const words = searchWords(params.get('q') ?? '')
  const sortBy = canonicalBrowseKey(params.get('sortBy') ?? 'recommendation')
  const listeningSort =
    TrackQuerySchema.shape.listeningSort.safeParse(params.get('listeningSort'))
      .data ??
    (sortBy === 'listeningScrobbles' ? defaultListeningPeriod : undefined)
  const direction =
    TrackQuerySchema.shape.direction.safeParse(params.get('direction')).data ??
    (sortBy === 'recommendation'
      ? 'asc'
      : initialSortDirection(fields.get(sortBy)))
  const withinScope = withinLibraryScope(rows, params).filter(
    ({ explore }) => !explore || exploreEvidenceMatches(explore, params),
  )
  const scoped =
    params.get('multipleMatches') === 'true'
      ? withinScope.filter(({ item }) => hasUnresolvedSimilarMatches(item))
      : withinScope
  const now = new Date()
  const rules =
    listening?.rules.map(({ period, min, max }) => ({
      counts: listeningCount(scoped, period, now),
      min,
      max,
    })) ?? []
  const sortedCounts = listeningSort
    ? listeningCount(scoped, listeningSort, now)
    : undefined
  const result = scoped.flatMap((entry, index) => {
    const listeningScrobbles = sortedCounts?.[index]
    const row =
      listeningScrobbles === undefined
        ? entry
        : {
            ...entry,
            track: { ...entry.track, listeningScrobbles },
          }
    const values = getSimilarBrowseValues(row, tagLevels)
    const searchable = words.length
      ? searchFields
          .flatMap(({ key }) => textValues(values[key]))
          .map((value) => value.toLowerCase())
      : []
    if (
      !words.every((word) => searchable.some((value) => value.includes(word)))
    )
      return []
    if (any.length && !any.some((filter) => matchesFilter(filter, values, row)))
      return []
    if (!required.every((filter) => matchesFilter(filter, values, row)))
      return []
    if (excluded.some((filter) => matchesFilter(filter, values, row))) return []
    if (
      !ranges.every(({ field, min, max, includeMissing }) => {
        if (!fields.has(field) || fields.get(field)?.type === 'text')
          return true
        const value = boundNumber(values[field])
        return value === null
          ? includeMissing
          : (min === undefined || value >= min) &&
              (max === undefined || value <= max)
      })
    )
      return []
    if (rules.length) {
      const matches = rules.map(({ counts, min, max }) => {
        const count = counts[index] ?? 0
        return (
          (min === undefined || count >= min) &&
          (max === undefined || count <= max)
        )
      })
      if (
        listening?.match === 'any'
          ? !matches.some(Boolean)
          : !matches.every(Boolean)
      )
        return []
    }
    return [{ row, value: sortValue(sortBy, values, row.track, tagLevels) }]
  })
  const sorted =
    fields.has(sortBy) || sortBy === 'listeningScrobbles'
      ? sortTableRows(
          result,
          { key: sortBy, direction },
          (entry) => entry.value,
        )
      : sortBy === 'recommendation' && direction === 'desc'
        ? result.reverse()
        : result
  const limit = TrackQuerySchema.shape.limitResults.safeParse(
    params.get('limitResults') ?? undefined,
  ).data
  return sorted.slice(0, limit ?? sorted.length).map(({ row }) => row)
}

export function similarBrowseTitleMatches(
  rows: readonly SimilarBrowseRow[],
  filters: readonly BrowseFilter[],
  params: URLSearchParams,
) {
  const titles = new Set(filters.map((filter) => filter.value))
  return withinLibraryScope(rows, params).flatMap(({ detailId, track }) =>
    detailId && titles.has(track.title) ? [track] : [],
  )
}

export function similarBrowseFacets(
  rows: readonly SimilarBrowseRow[],
  draft: string,
  params: URLSearchParams,
): FilterSuggestion[] {
  const tagLevels = TrackQuerySchema.shape.tagLevels.safeParse(
    params.get('tagLevels') ?? undefined,
  ).data
  const values = withinLibraryScope(rows, params).map((row) => ({
    row,
    values: getSimilarBrowseValues(row, tagLevels),
  }))
  const words = searchWords(draft)
  return trackBrowseFields
    .flatMap((field) => {
      if (field.type !== 'text' || !field.filterable) return []
      const key = field.key === 'musicalKey' ? parseMusicalKey(draft) : null
      const matches = words.filter(
        (word) =>
          field.key === 'title' || !field.label.toLowerCase().includes(word),
      )
      const counts = new Map<string, number>()
      const subtags = new Map<string, Set<string>>()
      for (const entry of values) {
        const names = new Set<string>()
        for (const name of textValues(entry.values[field.key])) {
          if (!isTagBrowseField(field.key)) {
            names.add(name)
            continue
          }
          const tag = normalizeTagName(name)
          names.add(tag)
          for (const parent of tagNames(entry.row, name)?.suggestedParents ??
            []) {
            names.add(parent)
            const children = subtags.get(parent) ?? new Set<string>()
            children.add(tag)
            subtags.set(parent, children)
          }
        }
        for (const name of names) {
          if (
            !name ||
            (key
              ? key !== name
              : !matches.every((word) => name.toLowerCase().includes(word)))
          )
            continue
          counts.set(name, (counts.get(name) ?? 0) + 1)
        }
      }
      return [...counts]
        .map(([value, count]) => ({
          field: field.key,
          value,
          count,
          ...(subtags.has(value) ? { subtags: subtags.get(value)?.size } : {}),
          label: `${field.label}: ${formatBrowseFilterValue(field.key, value)}`,
        }))
        .sort(compareBrowseFacets)
        .slice(0, 25)
    })
    .sort(compareBrowseFacets)
}
