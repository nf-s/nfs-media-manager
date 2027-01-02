import { and, eq, inArray, lte, or, sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { catalogScopeCondition } from './catalog-scope'
import { albumArtistRows, firstAlbumArtistRows } from './album-artist-credits'
import { albumAddedDate, firstAlbumScrobbleDates } from './album-added-dates'
import { memberScope, type CatalogScopeQuery } from '@repo/schemas/catalog'
import {
  albumBrowseFields,
  albumEditionLabels,
  filmBrowseFields,
  trackBrowseFields,
  BrowseCountSchema,
  BrowseFieldSchema,
  BrowseFacetQuerySchema,
  browseFilterFieldLabel,
  LIBRARY_PLAYLIST_FILTER_FIELD,
  PLAYLIST_FOLDER_FILTER_FIELD,
  compareBrowseFacets,
  formatTagLevelsParam,
  isTagPresenceField,
  suggestsTagPresence,
  type BrowseFacetQuery,
  type BrowseField,
  type BrowseFilter,
  type BrowseRange,
  type TagLevel,
  type TagLevels,
} from '@repo/schemas/browse'
import { parseMusicalKey } from '@repo/schemas/musical-keys'
import {
  AlbumQuerySchema,
  FilmQuerySchema,
  type AlbumQuery,
  type FilmQuery,
} from '@repo/schemas/media'
import { RatingsRankingRequestSchema } from '@repo/schemas/ratings-explorer'
import {
  TrackQuerySchema,
  TrackSourceSchema,
  trackSourceLabels,
  trackSpotifyMatchLabels,
  type TrackQuery,
} from '@repo/schemas/tracks'
import {
  defaultListeningPeriod,
  listeningHistogramEdges,
  type ListeningHistogram,
  type ListeningPeriod,
} from '@repo/schemas/listening'
import { PersonRoleSchema } from '@repo/schemas/common'
import { formatTagName } from '@repo/schemas/tags'
import { rangeCondition, timestampRangeCondition } from '@/lib/browse-range'
import { eligibleTrackBrowseSourceCondition } from './browse-track-source-filter'
import {
  albumBrowseSourceEligibility,
  filmBrowseSourceEligibility,
} from './browse-source-sql'
import { db } from '@/lib/db'
import { measureRequestPhase, setRequestBrowseProfile } from '@/lib/request-log'
import { ServerError } from '@/lib/error'
import {
  canReadDatabaseWithoutCache,
  createDatabaseReadCache,
} from '@/lib/database-read-cache'
import { checksumJson } from '@/lib/media-utils'
import { providerDisplayNames, providerWordMatch } from './provider-names'
import {
  mediaItem,
  album,
  film,
  libraryTrack,
  mediaCredit,
  trackFacetBlockingDirty,
  trackFacetTitleDelta,
} from '@/schemas/db'
import { listLoadedScrapePlugins } from '@/plugins/registry'
import { normalizedTagSql, normalizeTagName } from './tag-state'
import {
  tagAncestorKeys,
  tagAncestorRows,
  visibleSubtagCounts,
} from './tag-hierarchy'
import { inLibraryPlaylist } from './library-playlist-entries'
import { playlistFolderFilterMembers } from './playlist-folder-members'
import { publicPlaylistBrowseRows } from './public-playlist-browse'
import {
  ratingsBrowseMembership,
  ratingsBrowsePositions,
  ratingsBrowseResults,
  readRatingsBrowsePage,
  type RatingsBrowsePageRow,
} from './ratings-explorer'
import {
  createBrowseListening,
  listeningRuleProfile,
  type BrowseListening,
} from './browse-listening'
import {
  albumIdsWithTag,
  albumsWithEnoughTags,
  albumArtistTagFacetKeys,
  artistTagFacetKeys,
  artistTagLabels,
  mediaIdsWithArtistTag,
  matchingTagNames,
  inTagSet,
  tagListLabels,
  tagPresenceIds,
  trackIdsWithTag,
} from './music-tags'
import {
  belongsToLibraryAlbum,
  manyLastfmTrackSources,
  redundantLastfmTrackIds,
  redundantLastfmTrackIdsForMaintenance,
  trackIdsWithProvider,
  trackTitleVisibility,
} from './track-values'
import {
  isTrackFactNumberField,
  verifiedTrackKeyIds,
  verifiedTrackNumberIds,
} from './track-facts'
import {
  currentRecordingOrder,
  readRecordingBrowseOrder,
  recordingBrowseOrderRows,
  recordingCount,
  recordingDates,
  recordingGroupProjection,
  recordingGroupValue,
  recordingListening,
  recordingMemberships,
  recordingRepresentatives,
  recordingTitleTargets,
  recordingVersionMembers,
  refreshRecordingBrowseOrder,
  RecordingGroupPositionRowsSchema,
  RecordingGroupRowsSchema,
  type RecordingGroup,
  type RecordingGroupRow,
  type RecordingOrderMaintenanceSource,
} from './recording-groups'
import {
  type MediaType,
  trackSortAlbum,
  trackReleaseColumns,
  albumPlaylistRows,
  albumIsEdition,
  valueExpression,
  numericExpression,
  numericOrderRowFields,
  browseOrderRows,
  browseSortExpression,
  firstTrackArtist,
  firstTrackArtistRows,
  trackNaturalOrder,
  textElements,
  textRows,
} from './browse-expressions'
import {
  browseSearchLiveRows,
  browseSearchLiveTable,
  storedBrowseSearch,
  storedBrowseSearchIds,
  storedBrowseSearchMatch,
} from './browse-search-values'

const playlistLibraries = {
  album: 'albums',
  film: 'films',
  track: 'tracks',
} as const

/**
 * PL-18: the item has a listed entry in the library playlist, as one hashed
 * set of IDs tested on `id`. For Tracks that is the table the sort order
 * walks, as for the Provider filter (see trackTagMatch).
 */
function libraryPlaylistMatch(mediaType: MediaType, value: string, id: SQL) {
  return inLibraryPlaylist(playlistLibraries[mediaType], value, id)
}

/** The current track row is not a Last.fm row that another listed row repeats. */
const nonredundantTrack = sql`not exists (
  ${redundantLastfmTrackIds(sql`${mediaItem.id}`)})`
export const nonredundantTrackRow = sql`(${mediaItem.sourceLabel} is distinct from 'lastfm' or ${nonredundantTrack})`

/** The current media item is not archived; Browse lists the archived only when asked. */
export const unarchivedMedia = sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`

/** The current media item is not an edition: Browse lists an edition under the first album of its record. */
export const notAlbumEdition = sql`not exists (select 1 from ${album} edition
      where edition.media_item_id = ${mediaItem.id}
        and edition.edition_of_id is not null)`

/** Cohort reads visit the whole scope. The non-null album key can be hashed once. */
export const notRatingAlbumEdition = sql`${mediaItem.id} not in (
  select media_item_id from ${album} where edition_of_id is not null
)`

/**
 * PL-02: Browse of the library at the In library scope can list `id`: the
 * scope's membership test and, for Tracks, the library track row Browse joins
 * and the rule that hides repeated Last.fm rows. The archived and edition
 * switches list the rest.
 */
export function listedInLibraryBrowse(mediaType: MediaType, id: SQL) {
  const scope = catalogScopeCondition(
    sql`${mediaItem.id}`,
    sql`${mediaItem.inLibrary}`,
    { libraryScope: 'library' },
    mediaType === 'track' ? 'track' : undefined,
  )
  return mediaType === 'track'
    ? sql`exists (select 1 from ${mediaItem}
        join ${libraryTrack} on ${libraryTrack.mediaItemId} = ${mediaItem.id}
        where ${mediaItem.id} = ${id} and ${mediaItem.mediaType} = ${mediaType}
          and ${scope} and ${nonredundantTrackRow})`
    : sql`exists (select 1 from ${mediaItem}
        where ${mediaItem.id} = ${id} and ${mediaItem.mediaType} = ${mediaType}
          and ${scope})`
}

const countCache = createDatabaseReadCache<number>({
  maxEntries: 128,
  maxValueBytes: 64,
})
const GroupedCountsSchema = BrowseCountSchema.pick({
  totalCount: true,
  unfilteredCount: true,
}).required()
const groupedCountsCache = createDatabaseReadCache<
  z.infer<typeof GroupedCountsSchema>
>({
  maxEntries: 128,
  maxValueBytes: 128,
})
const recordingPageCache = createDatabaseReadCache<RecordingGroupRow[]>({
  maxEntries: 32,
  maxValueBytes: 32 * 1024,
})
const facetCache = createDatabaseReadCache<{
  rows: FacetRow[]
  published: boolean
}>({
  maxEntries: 4,
  maxValueBytes: 512 * 1024,
})
const histogramCache = createDatabaseReadCache<number[]>({
  maxEntries: 64,
  maxValueBytes: 256,
})
const dialect = new PgDialect()

function readBrowseTotal<T>(
  query: BrowseQuery,
  predicate: SQL,
  cache: (key: string, load: () => Promise<T>) => Promise<T>,
  load: () => Promise<T>,
) {
  // Rolling rules bind the current instant and can change without a write.
  if (
    'listening' in query &&
    query.listening?.rules.some(({ period }) => period.kind === 'rolling')
  ) {
    return load()
  }
  return cache(checksumJson(dialect.sqlToQuery(predicate)), load)
}

type ShownItemOptions = {
  readableOrder?: boolean
  withPositions?: boolean
}

type BrowsePosition = {
  id: string
  position: number
  recordingGroup?: RecordingGroup
  listeningScrobbles?: number
}

const TrackPageRowSchema = z.object({
  id: z.string(),
  listeningScrobbles: z.number().int().nonnegative().nullable(),
})
const TrackPageRowsSchema = z.array(TrackPageRowSchema)
const TrackRankRowsSchema = z.array(
  TrackPageRowSchema.extend({ rank: z.number().int().positive() }),
)
const trackRankSortFields = new Set([
  'title',
  'artist',
  'album',
  'playlist',
  'genre',
  'trackTag',
  'albumTag',
  'artistTag',
  'releaseDate',
  'dateAdded',
  'durationSec',
  'bpm',
])
const boundedTrackPageSortFields = new Set([
  'artist',
  'album',
  'releaseDate',
  'durationSec',
])
const trackArtistProbeLimit = 1024

/** The one-based histogram bar of a count: how many edges are at or below it. */
function listeningBar(value: SQL, edges: readonly number[]) {
  return sql<number>`width_bucket(${value}, array[${sql.join(
    edges.map((edge) => sql`${edge}::int`),
    sql`, `,
  )}])::int`
}

const HistogramRowsSchema = z.array(
  z.object({
    bar: z.number().int().positive(),
    count: z.number().int().nonnegative(),
  }),
)

function listeningHistogramCounts(edges: readonly number[], rows: unknown) {
  const bars = new Map(
    HistogramRowsSchema.parse(rows).map((row) => [row.bar, row.count]),
  )
  return edges.map((_, index) => bars.get(index + 1) ?? 0)
}

export type BrowseQueryOptions = {
  conditions?: SQL[]
  folderPath?: readonly string[]
  listeningHistogram?: boolean
  sort?: { field: BrowseField; expression: SQL; missingFirst?: boolean }
  includeLastfmSourceRows?: boolean
  preferStoredRecordingTotal?: boolean
}

export async function listBrowseFields(
  mediaType: MediaType,
): Promise<BrowseField[]> {
  // Tracks are not scraped, so no provider adds fields to them.
  if (mediaType === 'track') return [...trackBrowseFields]
  const base = mediaType === 'album' ? albumBrowseFields : filmBrowseFields
  const plugins = await listLoadedScrapePlugins()
  const extra = plugins
    .filter((plugin) => plugin.manifest.mediaTypes.includes(mediaType))
    .flatMap((plugin) => plugin.manifest.browseFields ?? [])
    .map((field) => BrowseFieldSchema.parse(field))
  return [...base, ...extra]
}

/**
 * TTAG-13: tracks whose own tags in Browse include the tag or one of its
 * visible subtags. The tag set resolves to IDs once and the rows are a hashed
 * set, never probed once per track. Test it on the table the sort order walks
 * (`media_item` for Title, `library_track` otherwise): PostgreSQL charges the
 * hash build to every rescan of a scan that carries it, so on the other table
 * it materialises the matches and compares them with every row walked.
 */
function trackTagMatch(value: string, trackId: SQL): SQL {
  return sql`coalesce(${trackId} in (
    select tt.media_item_id from track_tag tt
    where tt.in_browse and tt.tag_id in (
      select t.id from tag t where t.media_type = 'album'
        and ${normalizedTagSql(sql`t.name`)} in (${matchingTagNames(normalizeTagName(value), 'album')})
    )
  ), false)`
}

/**
 * TTAG-20 to TTAG-25: a Tags filter at a location, as one hashed set of IDs
 * tested on the table the sort order walks (see trackTagMatch). The album
 * Tags filter tested album IDs on library_track: on a Title page the planner
 * then nested-looped every walked track with the materialised tracks.
 */
function tagLocationMatch(
  value: string,
  levels: TagLevels | undefined,
  trackId: SQL,
): SQL {
  return sql`coalesce(${trackId} in (${trackIdsWithTag(normalizeTagName(value), levels)}), false)`
}

/**
 * Tracks a provider knows, as one hashed set of IDs tested on the table the
 * sort order walks (see trackTagMatch).
 */
function trackProviderMatch(value: string, trackId: SQL): SQL {
  return sql`coalesce(${trackId} in (${trackIdsWithProvider(value)}), false)`
}

/**
 * Has track tags: TTAG-03 keeps library_track.has_own_tags, true while the
 * track has a visible tag of its own in Browse. `tagged` tests it.
 */
function hasTrackTagsMatch(value: string, tagged: SQL): SQL {
  const answer = value.toLowerCase()
  if (answer === 'yes') return tagged
  if (answer === 'no') return sql`not ${tagged}`
  return sql`false`
}

/**
 * Has track tags on a Title page: a hashed set of the tagged tracks tested on
 * the walked media_item, as trackTagMatch. A test of the joined
 * library_track column read 1.5 times the blocks of an unfiltered page.
 */
function titlePageHasTrackTags(value: string): SQL {
  return hasTrackTagsMatch(
    value,
    sql`coalesce(${mediaItem.id} in (
      select lt.media_item_id from library_track lt where lt.has_own_tags
    ), false)`,
  )
}

/**
 * TAGP-16: Has tags, Has album tags and Has artist tags, as one hashed set of
 * the items with a visible tag in the field's sense, tested on the table the
 * sort order walks (see trackTagMatch). Undefined for any other field.
 */
function tagPresenceMatch(
  key: string,
  value: string,
  mediaType: MediaType,
  tagLevels: TagLevels | undefined,
  id: SQL,
): SQL | undefined {
  const ids = tagPresenceIds(mediaType, key, tagLevels)
  return ids ? hasTrackTagsMatch(value, inTagSet(id, ids)) : undefined
}

export function matchesValue(
  key: string,
  value: string,
  mediaType: MediaType,
  tagLevels?: TagLevels,
): SQL {
  const match = sql`lower(${value}::text)`
  if (key === LIBRARY_PLAYLIST_FILTER_FIELD)
    return libraryPlaylistMatch(
      mediaType,
      value,
      mediaType === 'track'
        ? sql`${libraryTrack.mediaItemId}`
        : sql`${mediaItem.id}`,
    )
  if (key === 'title') return sql`lower(${mediaItem.title}) = ${match}`
  if (mediaType === 'track' && key === 'source') {
    const source = TrackSourceSchema.options.find(
      (source) =>
        trackSourceLabels[source].toLowerCase() === value.toLowerCase(),
    )
    switch (source) {
      case 'album':
        return belongsToLibraryAlbum(mediaItem.id)
      case 'lastfm':
        return sql`exists (select 1 from lastfm_track_source s where s.track_media_item_id = ${mediaItem.id})`
      case 'spotify':
      case 'spotify-liked':
        return sql`exists (select 1 from playlist_item pi join playlist p on p.id = pi.playlist_id
          where pi.media_item_id = ${mediaItem.id} and p.source = ${source})`
      case 'spotify-search':
        return sql`coalesce(${mediaItem.metadata} ? 'spotifyTrackSearch', false)`
      case undefined:
        return sql`false`
    }
  }
  if (mediaType === 'track' && key === 'hasTrackTags')
    return hasTrackTagsMatch(
      value,
      sql`coalesce(${libraryTrack.hasOwnTags}, false)`,
    )
  const presence = tagPresenceMatch(
    key,
    value,
    mediaType,
    tagLevels,
    mediaType === 'track'
      ? sql`${libraryTrack.mediaItemId}`
      : sql`${mediaItem.id}`,
  )
  if (presence) return presence
  if (mediaType === 'album' && key === 'edition') {
    const label = value.toLowerCase()
    if (label === albumEditionLabels.edition.toLowerCase())
      return albumIsEdition
    if (label === albumEditionLabels.notEdition.toLowerCase())
      return sql`not ${albumIsEdition}`
    return sql`false`
  }
  if (mediaType === 'track' && key === 'musicalKey') {
    const ids = verifiedTrackKeyIds(value)
    return ids ? sql`${mediaItem.id} in (${ids})` : sql`false`
  }
  if (mediaType === 'album' && key === 'artist')
    return sql`exists (select 1 from (${albumArtistRows()}) album_credit where lower(name) = ${match})`
  if (['artist', 'director', 'actor', 'writer'].includes(key)) {
    return sql`exists (select 1 from media_credit c join artist a on a.id = c.artist_id where c.media_item_id = ${mediaItem.id} and c.role = ${key} and lower(a.name) = ${match})`
  }
  if ((mediaType === 'album' || mediaType === 'track') && key === 'artistTag')
    return sql`${mediaType === 'track' ? libraryTrack.mediaItemId : mediaItem.id} in (${mediaIdsWithArtistTag(normalizeTagName(value))})`
  if (mediaType === 'track' && key === 'trackTag')
    return trackTagMatch(value, sql`${libraryTrack.mediaItemId}`)
  if (mediaType === 'track' && key === 'provider')
    return trackProviderMatch(value, sql`${libraryTrack.mediaItemId}`)
  if (mediaType === 'track' && (key === 'genre' || key === 'albumTag'))
    return tagLocationMatch(
      value,
      key === 'albumTag' ? ['album'] : tagLevels,
      sql`${libraryTrack.mediaItemId}`,
    )
  if (mediaType === 'album' && (key === 'genre' || key === 'albumTag'))
    return sql`coalesce(${mediaItem.id} in (${albumIdsWithTag(normalizeTagName(value), key === 'albumTag' ? ['album'] : tagLevels)}), false)`
  if (key === 'genre' || key === 'keyword' || key === 'albumTag') {
    // Resolve merged names once for this library, not once per media/tag pair.
    const name = normalizeTagName(value)
    // A track is matched on the tags of its library album.
    const tagged =
      mediaType === 'track'
        ? sql`${libraryTrack.albumMediaItemId}`
        : sql`${mediaItem.id}`
    const tagType = mediaType === 'track' ? 'album' : mediaType
    const releaseMatch = sql`coalesce(${tagged} in (
      select mt.media_item_id from media_item_tag mt join tag t on t.id = mt.tag_id
      where t.media_type = ${tagType} and ${normalizedTagSql(sql`t.name`)} in (
        ${matchingTagNames(name, tagType)}
      )
    ), false)`
    if (key !== 'albumTag' && (mediaType === 'album' || mediaType === 'track'))
      return sql`(${releaseMatch} or (${matchesValue('artistTag', value, mediaType)}
        and (${tagged} is null or ${tagged} not in (${albumsWithEnoughTags()}))))`
    return releaseMatch
  }
  if (mediaType === 'album' && key === 'playlist')
    return sql`coalesce(${mediaItem.id} in (
      select id from (${albumPlaylistRows(sql`lower(p.name) = ${match}`)}) memberships
      union all select id from (${publicPlaylistBrowseRows(mediaType, sql`lower(p.name) = ${match}`)}) public_memberships
    ), false)`
  if (mediaType === 'track' && key === 'playlist')
    return sql`${mediaItem.id} in (
      select pi.media_item_id from playlist_item pi join playlist p on p.id = pi.playlist_id
      where pi.media_item_id is not null and p.kind = 'playlist' and lower(p.name) = ${match}
      union all select id from (${publicPlaylistBrowseRows(mediaType, sql`lower(p.name) = ${match}`)}) public_memberships
    )`
  if (key === 'playlist' || key === 'collection')
    return sql`exists (select 1 from playlist_item pi join playlist p on p.id = pi.playlist_id where pi.media_item_id = ${mediaItem.id} and p.kind = ${key} and lower(p.name) = ${match})`
  if (key === 'provider')
    return sql`exists (select 1 from provider_reference r where r.media_item_id = ${mediaItem.id} and lower(r.provider) = ${match})`
  return sql`exists (select 1 from ${textElements(valueExpression(key, mediaType))} filter_value(value) where lower(filter_value.value) = ${match})`
}

function browseFieldConditions(
  mediaType: MediaType,
  filters: BrowseFilter[],
  ranges: BrowseRange[],
  fields: ReadonlyMap<string, BrowseField>,
  extraMatch?: (filter: BrowseFilter) => SQL | undefined,
  tagLevels?: TagLevels,
) {
  const conditions: SQL[] = []
  const any: SQL[] = []
  for (const filter of filters) {
    const extra = extraMatch?.(filter)
    if (
      filter.field !== LIBRARY_PLAYLIST_FILTER_FIELD &&
      !(filter.field === PLAYLIST_FOLDER_FILTER_FIELD && extra) &&
      fields.get(filter.field)?.type !== 'text'
    )
      throw new ServerError({ statusCode: 422, message: 'Unknown text filter' })
    const match =
      extra ?? matchesValue(filter.field, filter.value, mediaType, tagLevels)
    if (filter.mode === 'exclude') conditions.push(sql`not (${match})`)
    else if (filter.mode === 'required') conditions.push(match)
    else any.push(match)
  }
  if (any.length) conditions.push(sql`(${sql.join(any, sql` or `)})`)
  for (const range of ranges) {
    const field = fields.get(range.field)
    if (!field || field.type === 'text' || range.field === 'listeningScrobbles')
      throw new ServerError({
        statusCode: 422,
        message: 'Unknown numeric filter',
      })
    if (mediaType === 'track' && isTrackFactNumberField(range.field)) {
      // Read the indexed facts once instead of probing them for every track.
      const within = sql`${mediaItem.id} in (${verifiedTrackNumberIds(
        range.field,
        (value) => rangeCondition({ ...range, includeMissing: false }, value),
      )})`
      conditions.push(
        range.includeMissing
          ? sql`(${within} or ${mediaItem.id} not in (${verifiedTrackNumberIds(range.field)}))`
          : within,
      )
      continue
    }
    const timestamp =
      range.field === 'releaseDate' && mediaType !== 'track'
        ? sql`${mediaItem.releaseDate}`
        : range.field === 'dateAdded' && mediaType === 'track'
          ? sql`${libraryTrack.dateAdded}`
          : undefined
    conditions.push(
      timestamp
        ? timestampRangeCondition(range, timestamp)
        : rangeCondition(range, numericExpression(range.field, mediaType)),
    )
  }
  return conditions
}

/** Apply ordinary and source-evidence filters as one set of Browse predicates. */
export function trackBrowseFieldConditions(
  filters: BrowseFilter[],
  ranges: BrowseRange[],
  fields: BrowseField[],
  extraMatch: (filter: BrowseFilter) => SQL | undefined,
) {
  return browseFieldConditions(
    'track',
    filters,
    ranges,
    new Map(fields.map((field) => [field.key, field])),
    extraMatch,
  )
}

function browseSearchWords(query: BrowseQuery) {
  return new Set(query.q?.split(/\s+/).filter(Boolean))
}

/** The fields a Browse search word is matched against. */
export function browseTextSearchFields(
  mediaType: MediaType,
  fields: readonly BrowseField[],
) {
  // Album tags and artist tags together cover the default music Tags field.
  return fields.filter(
    (field) =>
      field.type === 'text' &&
      !(
        (mediaType === 'album' || mediaType === 'track') &&
        field.key === 'genre'
      ) &&
      // Keys are short codes such as 1A that ordinary words would match.
      !(mediaType === 'track' && field.key === 'musicalKey') &&
      // A provider is chosen as a filter; its name is not text of a track.
      !(mediaType === 'track' && field.key === 'provider') &&
      // Fixed labels such as "Not an edition" or "No" would match ordinary words.
      !(mediaType === 'album' && field.key === 'edition') &&
      !(mediaType === 'track' && field.key === 'hasTrackTags') &&
      !isTagPresenceField(field.key),
  )
}

export function browseTextSearchIds(
  mediaType: MediaType,
  fields: BrowseField[],
  search: string,
  sharedArtistTags: boolean,
  matchWithinTracks = false,
) {
  const expressions = browseTextSearchFields(mediaType, fields).map((field) => {
    if (field.key === 'artistTag' && mediaType !== 'film') {
      // Match the canonical display labels before expanding media credits.
      const labels = sharedArtistTags
        ? sql`select artist_id, name from browse_artist_tag_labels`
        : artistTagLabels()
      const catalogJoin = matchWithinTracks
        ? sql``
        : sql`join media_item m on m.id = c.media_item_id`
      const catalogPredicate = matchWithinTracks
        ? sql``
        : sql`m.media_type = ${mediaType} and`
      return sql`select c.media_item_id as id from media_credit c
          ${catalogJoin}
          where ${catalogPredicate} c.role = 'artist'
            and c.artist_id in (
              select artist_id from (${labels}) search_labels where name ilike ${search}
            )`
    }
    if (field.key === 'trackTag' && mediaType === 'track')
      return sql`select tt.media_item_id as id from track_tag tt
          where tt.in_browse and tt.tag_id in (
            select t.id from tag t
            where t.media_type = 'album' and not t.hidden and t.name ilike ${search}
          )`
    // An album with several matching tags still contributes each track once.
    if (field.key === 'albumTag' && mediaType === 'track')
      return sql`select m.id from media_item m
          join library_track lt on lt.media_item_id = m.id
          where m.media_type = ${mediaType} and lt.album_media_item_id in (
            select mt.media_item_id from media_item_tag mt join tag t on t.id = mt.tag_id
            where t.media_type = 'album' and not t.hidden and t.name ilike ${search}
          )`
    const rows = sql`select id from (
        ${textRows(field.key, mediaType, { includeArchived: true })}
      ) searchable_values where value ilike ${search}`
    if (mediaType !== 'track' || field.key !== 'spotifyMatch') return rows
    // Source and album-link rows use literal labels that PostgreSQL can
    // check once. Guard the Spotify match CASE with the same fixed labels.
    const labels = Object.values(trackSpotifyMatchLabels).map(
      (label) => sql`${label}::text ilike ${search}`,
    )
    return sql`${rows} and (${sql.join(labels, sql` or `)})`
  })
  return sql.join(expressions, sql` union all `)
}

export function trackBrowseSearchIds(
  search: string,
  sharedArtistTags: boolean,
) {
  return browseTextSearchIds(
    'track',
    trackBrowseFields,
    search,
    sharedArtistTags,
  )
}

// The Last.fm source filter also powers the import matching table and its links.
function requestsLastfmSource(query: BrowseQuery) {
  return query.filters.some(
    (filter) =>
      filter.field === 'source' &&
      filter.mode !== 'exclude' &&
      filter.value.toLowerCase() === trackSourceLabels.lastfm.toLowerCase(),
  )
}

function browseRanks(positions: number[], limitResults?: number) {
  return [...new Set(positions)]
    .filter((position) => position < (limitResults ?? Infinity))
    .map((position) => position + 1)
}

// OFFSET 0 keeps the release lookups keyed by each tied track when the
// planner underestimates the size of the primary sort's boundary.
function trackReleaseLookups(trackId: SQL) {
  return sql`join lateral (select * from ${mediaItem} where ${mediaItem.id} = ${trackId} offset 0)
      ${mediaItem} on true
    join lateral (select * from ${libraryTrack} where ${libraryTrack.mediaItemId} = ${trackId} offset 0)
      ${libraryTrack} on true
    left join lateral (select * from ${mediaItem} where ${mediaItem.id} = ${libraryTrack.albumMediaItemId} offset 0)
      ${trackSortAlbum} on true`
}

function playlistOnlyTrackQuery(query: TrackQuery, histogram = false) {
  // Overlapping playlists can be estimated at one edition, nesting each
  // recording against the whole listening aggregate. Keep the indexed path
  // for a single playlist, where a short list can be cheaper than a set.
  const overlap = query.filters.length > 1
  const rules = query.listening?.rules
  const rollingAbsence =
    rules?.length === 1 &&
    rules[0]?.period.kind === 'rolling' &&
    rules[0].max === 0
  const eligible = histogram
    ? overlap
    : !query.listeningSort &&
      (!query.listening ||
        hasSingleLifetimeCountRule(query) ||
        (overlap && rollingAbsence))
  return (
    eligible &&
    !query.creatorId &&
    !query.q &&
    !query.ranges.length &&
    query.filters.length > 0 &&
    query.filters.every(
      ({ field }) =>
        field === 'playlist' || field === LIBRARY_PLAYLIST_FILTER_FIELD,
    )
  )
}

function hasSingleLifetimeCountRule(query: TrackQuery) {
  const profile = listeningRuleProfile(query.listening)
  return (
    query.sortBy !== 'listeningScrobbles' &&
    profile?.count === 'one' &&
    profile.period === 'all' &&
    profile.threshold === 'count'
  )
}

function groupedTrackBrowse(
  query: TrackQuery,
  where: SQL | undefined,
  visibility: SQL | undefined,
  sort: SQL,
  naturalOrder: SQL[],
  multiwordSearch: boolean,
  searchTables: SQL,
  orderRows: SQL | undefined,
  listening: BrowseListening | undefined,
  countedListening: BrowseListening | undefined,
  defaultScope: boolean,
  versionId?: string,
) {
  const playlistScope = playlistOnlyTrackQuery(query)
  const carryTrackStats = versionId === undefined && playlistScope
  const matches = db
    .select({
      id: mediaItem.id,
      ...(carryTrackStats
        ? {
            dateAdded: sql`${libraryTrack.dateAdded}`.as('date_added'),
            scrobbles: sql`${libraryTrack.scrobbleCount}`.as('scrobbles'),
            lastListenedAt: sql`${libraryTrack.lastListenedAt}`.as(
              'last_listened_at',
            ),
          }
        : {}),
    })
    .from(mediaItem)
    .innerJoin(libraryTrack, eq(libraryTrack.mediaItemId, mediaItem.id))
    .where(
      versionId !== undefined
        ? and(
            where,
            visibility,
            sql`${mediaItem.id} in (select id from recording_version_tracks)`,
          )
        : and(where, visibility),
    )
  const memberships = sql`with ${searchTables}${recordingMemberships(matches, {
    creatorId: query.creatorId,
    libraryScope: query.libraryScope,
    versionId,
  })}`
  const groupRanges = query.ranges.flatMap((range) => {
    const value = recordingGroupValue(range.field)
    if (!value) return []
    return rangeCondition(
      range,
      range.field === 'scrobbles'
        ? value
        : sql`extract(epoch from ${value}) * 1000`,
    )
  })
  const groupKey = sql`g.group_key`
  const collectPlayedGroups =
    multiwordSearch && !query.creatorId && versionId === undefined
  const groupConditions = (requested?: BrowseListening) =>
    and(
      ...groupRanges,
      requested?.condition('recording', groupKey, collectPlayedGroups),
    )
  const groupJoins = (
    requested?: BrowseListening,
    members?: SQL,
    bounded?: SQL,
  ) => {
    const source = requested?.source('recording', members)
    const unbounded = bounded && requested?.source('recording')
    if (source && unbounded)
      return sql`left join (
        select * from ${source} where ${bounded}
        union all select * from ${unbounded} where not ${bounded}
      ) listening_counts on listening_counts.id = ${groupKey}`
    return source
      ? sql`left join ${source} on listening_counts.id = ${groupKey}`
      : sql``
  }
  const groupCondition = groupConditions(listening)
  const groupPredicate = groupCondition ? sql`where ${groupCondition}` : sql``
  const groupListening = groupJoins(listening)
  const countedGroupCondition = groupConditions(countedListening)
  const countedGroupListening = groupJoins(countedListening)
  const canProbeMatchingNames =
    !query.creatorId &&
    versionId === undefined &&
    Boolean(query.q || query.filters.some((chip) => chip.mode !== 'exclude'))
  // Use the same candidate bound as the live title/peer lookup. A narrow
  // edition set can read its linked names without scanning unrelated history.
  const probeMatchingNames = (requested?: BrowseListening) =>
    groupJoins(
      requested,
      sql`recording_members`,
      sql`(select bounded from recording_title_scope)`,
    )
  const genreScope = query.filters.every(({ field }) => field === 'genre')
  const numericChipScope =
    !query.listeningSort &&
    hasSingleLifetimeCountRule(query) &&
    (playlistScope ||
      query.filters.every(
        ({ field }) => field === 'genre' || field === 'albumTag',
      ))
  const probeScopedListening =
    canProbeMatchingNames &&
    query.filters.length > 0 &&
    (genreScope || numericChipScope)
  const liveLifetimeListening = probeScopedListening
    ? probeMatchingNames(listening)
    : groupListening
  const liveCountedListening = probeScopedListening
    ? probeMatchingNames(countedListening)
    : countedGroupListening
  const listeningValue = sql`${listening?.sort ?? sql`null::int`} as listening_scrobbles`
  // Period counts are added up over every matching track of a group.
  const members = sql`${memberships}, ${recordingVersionMembers}`
  const scoped = listening ? members : memberships
  // Matching a broad playlist already reads library_track. Carry the
  // singleton statistics through that scan instead of probing each ID.
  const representatives = carryTrackStats
    ? recordingRepresentatives(undefined, {
        singletons: sql`select m.id as group_key, 1 as version_count,
      m.date_added, m.id, m.scrobbles, m.last_listened_at
      from recording_matches m
      where not exists (select 1 from recording_group_members g where g.id = m.id)`,
      })
    : recordingRepresentatives()
  const groupStats = sql`${representatives}, ${recordingListening}`
  const grouped = sql`${scoped}, ${groupStats}`
  const hasListeningRange = query.ranges.some(
    (range) => range.field === 'scrobbles' || range.field === 'lastListenedAt',
  )
  const rangeStats = hasListeningRange
    ? groupStats
    : sql`${representatives}, ${recordingDates}`
  const rangeMemberships = groupRanges.length
    ? sql`${members}, ${rangeStats}`
    : members
  const rangeGroups = groupRanges.length
    ? hasListeningRange
      ? sql`recording_stats`
      : sql`recording_dates`
    : sql`(select distinct group_key from recording_members)`
  // The period count is a group value too; rows carry it as a column.
  const listeningSorted =
    query.sortBy === 'listeningScrobbles' ? listening?.sort : undefined
  const dynamicLifetimeOrder = query.sortBy === 'scrobbles' && !!listening
  // A displayed period total does not affect lifetime order. When filtering
  // only by presence or absence, use the same exact predicate as the count.
  const deferPeriodCounts =
    dynamicLifetimeOrder &&
    !!listening?.sort &&
    !countedListening?.source('recording')
  const lifetimeCondition = deferPeriodCounts
    ? countedGroupCondition
    : groupCondition
  const lifetimePredicate = lifetimeCondition
    ? sql`where ${lifetimeCondition}`
    : sql``
  const groupSort = recordingGroupValue(query.sortBy) ?? listeningSorted
  const rowSort = listeningSorted
    ? sql`g.listening_scrobbles`
    : (groupSort ?? sql`g.primary_value`)
  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`
  const primaryOrdering = (primary: SQL) =>
    sql`${primary} ${direction} nulls last`
  const ordering = (primary: SQL) =>
    sql.join(
      [primaryOrdering(primary), ...naturalOrder, sql`${mediaItem.id}`],
      sql`, `,
    )
  const trackColumns = sql`
    join ${libraryTrack} on ${libraryTrack.mediaItemId} = ${mediaItem.id}
    left join ${mediaItem} as ${trackSortAlbum} on ${trackSortAlbum.id} = ${libraryTrack.albumMediaItemId}`
  const orderRowsJoin = orderRows
    ? sql`left join (${orderRows}) field_order on field_order.media_item_id = ${mediaItem.id}`
    : sql``
  // Resolve release order only for rows that can reach the page. Keep every
  // tie at the boundary so page and position reads use the same total order.
  function groupRows(
    bound: number | undefined,
    listeningJoin = groupListening,
    periodPage = false,
  ) {
    const columns = groupSort ? sql`` : sql`, ${sort} as primary_value`
    const sortJoins = groupSort
      ? sql``
      : sql`join ${mediaItem} on ${mediaItem.id} = g.id ${trackColumns} ${orderRowsJoin}`
    const releaseJoins = periodPage
      ? trackReleaseLookups(sql`g.id`)
      : sql`join ${mediaItem} on ${mediaItem.id} = g.id ${trackColumns}`
    return sql`from (
      select g.*, ${listeningValue}${columns}
      from recording_stats g
      ${listeningJoin} ${sortJoins} ${groupPredicate}
      order by ${primaryOrdering(groupSort ?? sort)}
      ${bound === undefined ? sql`` : sql`fetch first (${bound}) rows with ties`}
    ) g ${releaseJoins}`
  }

  function lifetimeRows(
    ranks: number[] | { first: number; last: number },
    scope = grouped,
    listeningJoin = groupListening,
    predicate = lifetimePredicate,
  ) {
    const last = Array.isArray(ranks) ? Math.max(...ranks) : ranks.last
    const primary = primaryOrdering(sql`g.scrobbles`)
    const ordinalRange = Array.isArray(ranks)
      ? inArray(sql`ordinal`, ranks)
      : sql`ordinal = ${ranks.first}`
    const primaryRange = Array.isArray(ranks)
      ? sql`first_rank in (select first_rank from primary_recordings where ${ordinalRange})`
      : sql`first_rank >= (select first_rank from primary_recordings where ${ordinalRange})`
    const requested = Array.isArray(ranks)
      ? inArray(sql`rank`, ranks)
      : sql`rank between ${ranks.first} and ${last}`
    // Only resolve release order in primary tie sets that can overlap the
    // requested ranks. In particular, a deep page skips earlier tie sets.
    const ranked = sql`${scope}, primary_recordings as materialized (
      select g.*, ${deferPeriodCounts ? sql`null::int as listening_scrobbles` : listeningValue},
        rank() over (order by ${primary}) as first_rank,
        row_number() over (order by ${primary}) as ordinal
      from recording_stats g
      ${deferPeriodCounts ? sql`` : listeningJoin} ${predicate}
      order by ${primary} fetch first (${last}) rows with ties
    ), ranked_recordings as (
      select g.*, first_rank + row_number() over (
        partition by first_rank
        order by ${sql.join([...naturalOrder, sql`${mediaItem.id}`], sql`, `)}
      ) - 1 as rank
      from (select * from primary_recordings where ${primaryRange}) g
      ${trackReleaseLookups(sql`g.id`)}
    )`
    if (!deferPeriodCounts)
      return sql`${ranked}
        select ${recordingGroupProjection}, g.listening_scrobbles, g.rank::int
        from ranked_recordings g where ${requested} order by g.rank`
    return projectSelectedListening(
      ranked,
      sql`select * from ranked_recordings where ${requested}`,
    )
  }
  const offset = (query.page - 1) * query.size
  const useStoredScope =
    defaultScope &&
    !query.q &&
    !query.filters.length &&
    !query.ranges.length &&
    !query.creatorId &&
    !('tag' in query && query.tag) &&
    !('includeArchived' in query && query.includeArchived === 'true') &&
    versionId === undefined
  const useStoredOrder =
    useStoredScope && query.sortBy === 'scrobbles' && !listening
  const useStoredMembership = useStoredScope && dynamicLifetimeOrder
  // These chips only narrow default membership. A required playlist can skip
  // the visibility test because a Last.fm placeholder in a playlist is visible.
  const useFilteredMembership =
    defaultScope &&
    (visibility !== undefined || playlistScope) &&
    !query.ranges.length &&
    !query.creatorId &&
    !('includeArchived' in query && query.includeArchived === 'true') &&
    versionId === undefined &&
    Boolean(query.q || query.filters.length) &&
    (genreScope || numericChipScope)
  function filteredMembers(withStats = false) {
    // The page already joins library_track to match editions. Carry the
    // singleton statistics through that join rather than looking each up again.
    const candidateColumns = withStats
      ? sql`, ${libraryTrack.dateAdded} as date_added, ${libraryTrack.scrobbleCount} as scrobbles,
          ${libraryTrack.lastListenedAt} as last_listened_at`
      : sql``
    return sql`with ${searchTables}
    recording_candidates as materialized (
      select ${mediaItem.id}${candidateColumns}
      from ${mediaItem}
      join ${libraryTrack} on ${libraryTrack.mediaItemId} = ${mediaItem.id}
      where ${where ?? sql`true`}
    ),
    recording_matches as materialized (
      select candidate.*, published.recording_id
      from recording_candidates candidate
      join (
        select id, null::text as recording_id from recording_browse_order where version_count = 1
        union all select track_id, recording_id from recording_browse_order_member
      ) published using (id)
    ),
    recording_group_members as materialized (
      select id, recording_id as group_key from recording_matches where recording_id is not null
    ),
    recording_members as materialized (
      select id, coalesce(recording_id, id) as group_key from recording_matches
    )${numericChipScope && probeScopedListening ? sql`, ${recordingTitleTargets}` : sql``}`
  }
  function filteredGroupEligibility(listeningJoin: SQL, condition: SQL) {
    return sql`from (select distinct group_key from recording_members) g
      ${listeningJoin} where ${condition}`
  }
  const filteredRepresentatives = recordingRepresentatives(undefined, {
    singletons: sql`select id as group_key, 1 as version_count, date_added,
      id, scrobbles, last_listened_at from recording_matches where recording_id is null`,
  })
  const storedRank =
    query.direction === 'asc' ? sql`g.ascending_rank` : sql`g.descending_rank`
  // A singleton needs no side row. All listening eligibility still reads
  // linked events, so rolling windows and partly imported history stay exact.
  const storedMemberships = sql`with recording_members as not materialized (
    select id, id as group_key from recording_browse_order where version_count = 1
    union all
    select track_id, recording_id from recording_browse_order_member
  )`
  const storedGroups = sql`(select o.*, o.id as group_key from recording_browse_order o)`

  function projectSelectedListening(prefix: SQL, selected: SQL) {
    return sql`${prefix}, selected_recordings as materialized (${selected}),
      selected_members as materialized (
        select m.id, m.group_key from recording_members m
        join selected_recordings s using (group_key)
      )
      select ${recordingGroupProjection}, ${listeningValue}, g.rank::int
      from selected_recordings g ${groupJoins(listening, sql`selected_members`)}
      order by g.rank`
  }

  function boundedPresencePage({
    offset,
    limit,
  }: {
    offset: number
    limit: number
  }) {
    const needed = offset + limit
    const rules = query.listening?.rules ?? []
    const single = rules.length === 1
    const rule = rules[0]
    if (
      single &&
      (rule?.period.kind !== 'rolling' || rule.max !== 0 || listening?.sort)
    )
      return
    const maximumProbe = 1024
    if (needed > maximumProbe / 2 || !countedGroupCondition) return
    // Keep presence tests correlated to one stored rank and its members.
    const presence = countedListening?.prefixPresenceCondition(
      (period) => sql`exists (
        select 1 from (
          select g.id as id where g.version_count = 1
          union all
          select track_id from recording_browse_order_member
          where recording_id = g.id and g.version_count > 1
        ) member
        join lastfm_track_link listening_link on listening_link.track_media_item_id = member.id
        join lastfm_scrobble using (username, artist_key, track_key)
        where ${period}
        offset 0
      )`,
    )
    if (!presence) return

    const sampleSize = 32
    const probe = single
      ? Math.max(sampleSize, Math.ceil(needed * 1.75))
      : Math.max(256, Math.min(maximumProbe, needed * 5))
    // A sparse sample goes straight to the exact ranked read. The sample
    // only decides how much work to try before that fallback.
    const probeLimit =
      single && probe > sampleSize
        ? sql`case when (
            select count(*) from (
              select g.* from ${storedGroups} g order by ${storedRank} limit ${sampleSize}
            ) g where ${presence}
          ) >= ${sampleSize / 4} then ${probe} else 0 end`
        : sql`${probe}`
    const pageLimit = sql`order by rank limit ${limit} offset ${offset}`
    const prefix = sql`${storedMemberships},
      eligible_prefix as materialized (
        select g.*, ${storedRank} as rank
        from (
          select g.* from ${storedGroups} g
          order by ${storedRank} limit ${probeLimit}
        ) g where ${presence} order by ${storedRank} limit ${needed}
      ),
      prefix_filled as materialized (
        select count(*) = ${needed} as filled from eligible_prefix
      ),
      eligible_library as materialized (
        select g.*, ${storedRank} as rank
        from ${storedGroups} g ${countedGroupListening}
        where not (select filled from prefix_filled) and ${countedGroupCondition}
        ${single ? pageLimit : sql``}
      )`
    // Preserve the ranked fallback for one predicate. For several, form the
    // eligible set before applying the limit so listening totals are read once.
    const selected = sql`
      (select * from eligible_prefix where (select filled from prefix_filled)
        ${pageLimit})
      union all
      (select * from eligible_library ${single ? sql`` : pageLimit})`
    return listening?.sort
      ? projectSelectedListening(prefix, selected)
      : sql`${prefix}
        select ${recordingGroupProjection}, null::int as listening_scrobbles, g.rank::int
        from (${selected}) g order by g.rank`
  }

  function storedLifetimeRows(
    page: { offset: number; limit: number } | number[],
  ) {
    const positions = Array.isArray(page)
    if (!positions) {
      const bounded = boundedPresencePage(page)
      if (bounded) return bounded
    }
    // Dynamic eligibility leaves gaps in published ranks.
    const denseRank = positions && !!lifetimeCondition
    const rank = denseRank
      ? sql`row_number() over (order by ${storedRank})`
      : storedRank
    const condition =
      lifetimeCondition ??
      (positions
        ? inArray(storedRank, page)
        : sql`${storedRank} > ${page.offset}::bigint
          and ${storedRank} <= ${page.offset + page.limit}::bigint`)
    const limit = !lifetimeCondition
      ? sql``
      : positions
        ? sql`limit ${Math.max(...page)}`
        : sql`limit ${page.limit} offset ${page.offset}`
    const ranked = sql`select g.*, ${rank} as rank,
      ${deferPeriodCounts ? sql`null::int as listening_scrobbles` : listeningValue}
      from ${storedGroups} g ${deferPeriodCounts ? sql`` : groupListening}
      where ${condition} order by ${storedRank} ${limit}`
    const selected = denseRank
      ? sql`select * from (${ranked}) ranked where ${inArray(sql`rank`, page)}`
      : ranked
    if (deferPeriodCounts)
      return projectSelectedListening(storedMemberships, selected)
    return sql`${storedMemberships}
      select ${recordingGroupProjection}, g.listening_scrobbles, g.rank::int
      from (${selected}) g order by g.rank`
  }

  function completeOrder() {
    const ties = trackNaturalOrder('scrobbles', {
      artist: sql`artist_order.name`,
      position: sql`position_order.position`,
    })
    const ascending = sql.join(
      [sql`g.scrobbles asc nulls last`, ...ties, sql`${mediaItem.id}`],
      sql`, `,
    )
    const descending = sql.join(
      [sql`g.scrobbles desc nulls last`, ...ties, sql`${mediaItem.id}`],
      sql`, `,
    )
    return {
      prefix: sql`${grouped},
      published_members as (
        insert into recording_browse_order_member (track_id, recording_id)
        select m.id, r.id from recording_group_members m
        join recording_group_representatives r using (group_key)
        where r.version_count > 1
      ),
      order_tracks as materialized (
        select g.*, lt.album_media_item_id, coalesce(lt.album_media_item_id, g.id) as credit_id
        from recording_stats g join library_track lt on lt.media_item_id = g.id
      ),
      artist_order as (
        ${firstTrackArtistRows(sql`select distinct credit_id from order_tracks`)}
      ),
      position_order as (
        select g.id, min(t.position) as position from order_tracks g
        join track t on t.track_media_item_id = g.id and t.album_media_item_id = g.album_media_item_id
        group by g.id
      )`,
      rows: sql`select g.id, g.version_count, g.scrobbles, g.last_listened_at, g.date_added,
        row_number() over (order by ${ascending})::int,
        row_number() over (order by ${descending})::int
      from order_tracks g join ${mediaItem} on ${mediaItem.id} = g.id ${trackColumns}
      left join artist_order on artist_order.media_item_id = g.credit_id
      left join position_order on position_order.id = g.id`,
    }
  }

  const storedListeningCount = countedGroupCondition
    ? sql`${storedMemberships} select count(*)::int from ${storedGroups} g
        ${countedGroupListening} where ${countedGroupCondition}`
    : undefined
  // With only listening rules, both toolbar counts have identical membership
  // before the listening test. A miss must reconstruct the groups only once.
  async function readLibraryListeningCounts() {
    const cached = await readRecordingBrowseOrder(
      undefined,
      storedListeningCount,
    )
    if (cached?.total_count != null && cached.filtered_count != null)
      return {
        totalCount: cached.filtered_count,
        unfilteredCount: cached.total_count,
      }
    const statement = sql`${members}
      select (select count(*)::int from ${rangeGroups} g ${countedGroupListening}
        where ${countedGroupCondition}) as "totalCount",
        (${recordingCount}) as "unfilteredCount"`
    return readBrowseTotal(query, statement, groupedCountsCache, async () =>
      GroupedCountsSchema.parse((await db.execute(statement)).rows[0]),
    )
  }

  async function readCount(preferStoredTotal = false) {
    // The frontend strips sort controls from count requests.
    if (
      useStoredScope &&
      (preferStoredTotal ||
        useStoredOrder ||
        useStoredMembership ||
        countedListening)
    ) {
      const cached = await readRecordingBrowseOrder(
        undefined,
        storedListeningCount,
      )
      const total = storedListeningCount
        ? cached?.filtered_count
        : cached?.total_count
      if (total != null)
        return Math.min(total, query.limitResults ?? Number.MAX_SAFE_INTEGER)
    }
    if (useFilteredMembership && countedListening && countedGroupCondition) {
      const cached = await readRecordingBrowseOrder(
        undefined,
        sql`${filteredMembers()}
          select count(*)::int ${filteredGroupEligibility(
            numericChipScope ? liveCountedListening : countedGroupListening,
            countedGroupCondition,
          )}`,
      )
      if (cached?.filtered_count != null)
        return Math.min(
          cached.filtered_count,
          query.limitResults ?? Number.MAX_SAFE_INTEGER,
        )
    }
    const counted = countedGroupCondition
      ? sql`${rangeMemberships} select count(*)::int as value from ${rangeGroups} g
        ${liveCountedListening}
        where ${countedGroupCondition}`
      : sql`${memberships} ${recordingCount}`
    const total = await readBrowseTotal(
      query,
      counted,
      countCache,
      async () => {
        if (useFilteredMembership && !countedGroupCondition) {
          // Only track membership can change this total. A current order
          // already identifies which matching tracks share a recording.
          const cached = await readRecordingBrowseOrder(
            undefined,
            sql`${filteredMembers()}
              select count(distinct coalesce(recording_id, id))::int
              from recording_matches`,
          )
          if (cached?.filtered_count != null) return cached.filtered_count
        }
        const { rows } = await db.execute(counted)
        return z
          .object({ value: z.number().int().nonnegative() })
          .parse(rows[0]).value
      },
    )
    return Math.min(total, query.limitResults ?? Number.MAX_SAFE_INTEGER)
  }

  async function readPage(limit: number) {
    let rows: RecordingGroupRow[] | undefined
    if ((useStoredOrder || useStoredMembership) && limit > 0) {
      const selected = useStoredMembership
        ? storedLifetimeRows({ offset, limit })
        : recordingBrowseOrderRows(
            storedRank,
            sql`${storedRank} > ${offset}::bigint and ${storedRank} <= ${offset + limit}::bigint`,
          )
      const cached = await readRecordingBrowseOrder(selected)
      const stored =
        cached && cached.total_count !== null
          ? cached.rows
          : cached?.can_refresh
            ? await refreshRecordingBrowseOrder(completeOrder(), selected)
            : undefined
      if (stored) rows = RecordingGroupRowsSchema.parse(stored)
    }
    if (useFilteredMembership && dynamicLifetimeOrder && limit > 0) {
      const ranks = { first: offset + 1, last: offset + limit }
      const published = sql`${filteredMembers(true)}, ${filteredRepresentatives}, ${recordingListening}`
      // Form the same eligibility set as the exact count. Joining the
      // estimated numeric range to stats can cause a repeated full scan.
      const selected =
        numericChipScope && lifetimeCondition
          ? lifetimeRows(
              ranks,
              sql`${published}, eligible_recordings as materialized (
              select g.group_key ${filteredGroupEligibility(liveLifetimeListening, lifetimeCondition)}
            )`,
              sql``,
              sql`where coalesce(g.group_key in (select group_key from eligible_recordings), false)`,
            )
          : lifetimeRows(ranks, published)
      const cached = await readRecordingBrowseOrder(selected)
      if (cached?.total_count != null) rows = cached.rows
    }
    // Count the linked names of selective first-page matches. Reuse the title
    // lookup bound to keep name preaggregation for broad filters.
    const candidatePeriodPage =
      offset === 0 && Boolean(listeningSorted) && canProbeMatchingNames
    const pageListening = candidatePeriodPage
      ? probeMatchingNames(listening)
      : groupListening
    const page = dynamicLifetimeOrder
      ? lifetimeRows(
          { first: offset + 1, last: offset + limit },
          grouped,
          liveLifetimeListening,
        )
      : sql`${grouped}
      select ${recordingGroupProjection}, g.listening_scrobbles
      ${groupRows(offset + limit, pageListening, candidatePeriodPage)}
      order by ${ordering(rowSort)} limit ${limit} offset ${offset}`
    const read = async () =>
      RecordingGroupRowsSchema.parse((await db.execute(page)).rows)
    rows ??=
      dynamicLifetimeOrder &&
      (query.listening?.rules.some(({ period }) => period.kind === 'rolling') ||
        query.listeningSort?.kind === 'rolling')
        ? await read()
        : await recordingPageCache(checksumJson(dialect.sqlToQuery(page)), read)
    const items = rows.slice(0, query.size)
    return {
      ids: items.map((row) => row.id),
      listeningScrobbles: listening?.sort
        ? new Map(items.map((row) => [row.id, row.listening_scrobbles ?? 0]))
        : undefined,
      recordingGroups: new Map(items.map((row) => [row.id, row])),
      hasMore: rows.length > query.size,
    }
  }

  async function readPositions(positions: number[]): Promise<BrowsePosition[]> {
    const ranks = browseRanks(positions, query.limitResults)
    if (!ranks.length) return []
    const deepest = Math.max(...ranks)
    const cached =
      useStoredOrder || useStoredMembership
        ? await readRecordingBrowseOrder(
            useStoredMembership
              ? storedLifetimeRows(ranks)
              : recordingBrowseOrderRows(
                  storedRank,
                  inArray(storedRank, ranks),
                ),
          )
        : undefined
    const rows =
      cached && cached.total_count !== null
        ? cached.rows
        : RecordingGroupPositionRowsSchema.parse(
            (
              await db.execute(
                dynamicLifetimeOrder
                  ? lifetimeRows(ranks, grouped, liveLifetimeListening)
                  : sql`${grouped}, ranked as (
      select ${recordingGroupProjection}, g.listening_scrobbles,
        row_number() over (order by ${ordering(rowSort)}) as rank
      ${groupRows(deepest)}
    ) select id, version_count, scrobbles, last_listened_at, date_added,
        listening_scrobbles, rank::int
      from ranked where rank <= ${deepest} and ${inArray(sql`rank`, ranks)} order by rank`,
              )
            ).rows,
          )
    return rows.map(({ rank, listening_scrobbles, ...recordingGroup }) => ({
      id: recordingGroup.id,
      position: rank - 1,
      recordingGroup,
      ...(listening?.sort
        ? { listeningScrobbles: listening_scrobbles ?? 0 }
        : {}),
    }))
  }

  async function readVersions(id: string) {
    const targetMembers = sql`target_recording_members`
    const target = sql`(select group_key from recording_members where id = ${id})`
    const scopedVersions = sql`${countedGroupCondition ? rangeMemberships : members},
      target_recording_members as materialized (
        select id, group_key from recording_members where group_key = ${target}
      )`
    const eligibleGroups = countedGroupCondition
      ? sql`, eligible as (
          select g.group_key from ${rangeGroups} g
          ${groupJoins(countedListening, targetMembers)}
          where g.group_key = ${target} and ${countedGroupCondition}
        )`
      : sql``
    // Versions are tracks, so they carry and sort by their own counts.
    const versionSource = listening?.sort
      ? listening.source('track', targetMembers)
      : undefined
    const versionListening = versionSource
      ? sql`left join ${versionSource} on listening_counts.id = m.id`
      : sql``
    const { rows } = await db.execute(sql`${scopedVersions}${eligibleGroups}
    select m.id, ${listeningValue} from ${targetMembers} m
    ${countedGroupCondition ? sql`join eligible on eligible.group_key = m.group_key` : sql``}
    join ${mediaItem} on ${mediaItem.id} = m.id ${trackColumns} ${orderRowsJoin} ${versionListening}
    order by ${ordering(sort)} limit ${query.size + 1} offset ${offset}`)
    const versions = z
      .array(
        z.object({
          id: z.string(),
          listening_scrobbles: z.number().int().nonnegative().nullable(),
        }),
      )
      .parse(rows)
      .slice(0, query.size)
    return {
      ids: versions.map((row) => row.id),
      listeningScrobbles: listening?.sort
        ? new Map(versions.map((row) => [row.id, row.listening_scrobbles ?? 0]))
        : undefined,
      hasMore: rows.length > query.size,
    }
  }

  /** Recording groups per bar of the sort period's count, in one read. */
  async function readHistogram(value: SQL, edges: readonly number[]) {
    const counted = sql`${rangeMemberships} select ${listeningBar(value, edges)} as bar,
      count(*)::int as count from ${rangeGroups} g ${groupListening} ${groupPredicate}
      group by bar`
    return histogramCache(checksumJson(dialect.sqlToQuery(counted)), async () =>
      listeningHistogramCounts(edges, (await db.execute(counted)).rows),
    )
  }
  const listeningSort = listening?.sort
  function shownItems({ readableOrder, withPositions }: ShownItemOptions = {}) {
    const limit = query.limitResults
    if (withPositions)
      return sql`${grouped}
        select g.id, row_number() over (order by ${ordering(rowSort)}) as rank
        ${groupRows(limit)}
        order by rank ${limit === undefined ? sql`` : sql`limit ${limit}`}`
    const items =
      limit === undefined
        ? sql`select g.id from recording_stats g ${groupListening} ${groupPredicate}`
        : sql`select g.id ${groupRows(limit)}
            order by ${ordering(rowSort)} limit ${limit}`
    if (!readableOrder || !useStoredScope) return sql`${grouped} ${items}`

    // A folder embeds this view in a larger statement. Check freshness in
    // that same snapshot and keep the listening test and result cap live.
    // Keep the published scan separate so a broad presence rule doesn't
    // look up each played recording again through the primary key.
    return sql`with current_order as (${currentRecordingOrder})
      select id from (${storedMemberships}, recording_stats as (select * from ${storedGroups} g offset 0)
        ${items}) published where (select total_count from current_order) is not null
      union all
      select id from (${grouped} ${items}) live where (select total_count from current_order) is null`
  }

  return {
    offset,
    readCount,
    readLibraryListeningCounts:
      useStoredScope && countedGroupCondition
        ? readLibraryListeningCounts
        : undefined,
    readPage,
    readPositions,
    readVersions,
    shownItems,
    refreshStoredOrder: useStoredOrder
      ? async (source: RecordingOrderMaintenanceSource) =>
          (await refreshRecordingBrowseOrder(
            completeOrder(),
            undefined,
            source,
          )) !== undefined
      : undefined,
    readHistogram: listeningSort
      ? (edges: readonly number[]) => readHistogram(listeningSort, edges)
      : undefined,
  }
}

async function browseQueries(
  mediaType: MediaType,
  query: AlbumQuery | FilmQuery | TrackQuery,
  options: BrowseQueryOptions = {},
  versionId?: string,
) {
  if (query.eligibleOnly === 'true' && mediaType === 'film')
    return baseBrowseQueries(
      mediaType,
      query,
      {
        ...options,
        conditions: [
          ...(options.conditions ?? []),
          sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
          await filmBrowseSourceEligibility(sql`${mediaItem.id}`),
        ],
      },
      versionId,
    )
  if (query.eligibleOnly === 'true' && mediaType === 'album')
    return baseBrowseQueries(
      mediaType,
      query,
      {
        ...options,
        conditions: [
          ...(options.conditions ?? []),
          sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
          await albumBrowseSourceEligibility(
            sql`${mediaItem.id}`,
            sql`${mediaItem.title}`,
            query,
          ),
        ],
      },
      versionId,
    )
  if (
    query.eligibleOnly === 'true' &&
    mediaType === 'track' &&
    versionId === undefined
  )
    return baseBrowseQueries(mediaType, query, {
      ...options,
      conditions: [
        ...(options.conditions ?? []),
        await eligibleTrackBrowseSourceCondition(sql`${mediaItem.id}`),
      ],
    })
  return baseBrowseQueries(mediaType, query, options, versionId)
}

function browseScopeConditions(
  mediaType: MediaType,
  query: BrowseQuery,
  scope: CatalogScopeQuery = query,
  excludeAlbumEditions = notAlbumEdition,
) {
  const conditions = [
    eq(mediaItem.mediaType, mediaType),
    catalogScopeCondition(
      sql`${mediaItem.id}`,
      sql`${mediaItem.inLibrary}`,
      scope,
      mediaType === 'track' ? 'track' : undefined,
    ),
  ]
  if (!('includeArchived' in query) || query.includeArchived !== 'true')
    conditions.push(unarchivedMedia)
  // An edition is listed under the first album of its record unless asked
  // for, as rows or by an Edition filter.
  if (
    mediaType === 'album' &&
    (!('editions' in query) || query.editions !== 'true') &&
    !query.filters.some((filter) => filter.field === 'edition')
  )
    conditions.push(excludeAlbumEditions)
  return conditions
}

async function baseBrowseQueries(
  mediaType: MediaType,
  query: AlbumQuery | FilmQuery | TrackQuery,
  options: BrowseQueryOptions = {},
  versionId?: string,
) {
  const fields = await listBrowseFields(mediaType)
  const listeningFilter = 'listening' in query ? query.listening : undefined
  const listeningPeriod =
    'listeningSort' in query ? query.listeningSort : undefined
  if (
    mediaType === 'film' &&
    (listeningFilter ||
      listeningPeriod ||
      query.sortBy === 'listeningScrobbles')
  )
    throw new ServerError({
      statusCode: 422,
      message: 'Listening controls are not available for films',
    })
  const now = new Date()
  const listening =
    mediaType === 'film'
      ? undefined
      : createBrowseListening(
          listeningFilter,
          listeningPeriod ??
            (query.sortBy === 'listeningScrobbles'
              ? defaultListeningPeriod
              : undefined),
          now,
        )
  // Only listening rules affect the total. Keep sort periods out of its read.
  const countedListening = listening?.sort
    ? createBrowseListening(listeningFilter, undefined, now)
    : listening
  if (listening?.sort)
    fields.push({
      key: 'listeningScrobbles',
      label: 'Scrobbles in period',
      type: 'number',
      filterable: false,
    })
  if (options.sort) fields.push(options.sort.field)
  const byKey = new Map(fields.map((field) => [field.key, field]))
  const sortField = byKey.get(query.sortBy)
  if (!sortField)
    throw new ServerError({ statusCode: 422, message: 'Unknown sort field' })
  const groupedTrackQuery =
    mediaType === 'track' && 'groupRecordings' in query && query.groupRecordings
      ? query
      : undefined
  const conditions = browseScopeConditions(mediaType, query)
  // A playlist member already has a library identity.
  const hideRedundant =
    mediaType === 'track' &&
    !options.includeLastfmSourceRows &&
    !requestsLastfmSource(query) &&
    !query.filters.some(
      (chip) => chip.field === 'playlist' && chip.mode === 'required',
    )
  const visibleTrack = hideRedundant
    ? sql`(${mediaItem.sourceLabel} is distinct from 'lastfm' or
    ${mediaItem.id} not in (${redundantLastfmTrackIds()}))`
    : undefined
  let creatorCredit: SQL | undefined
  if (query.creatorId) {
    const role = 'creatorRole' in query ? query.creatorRole : undefined
    const roles =
      mediaType === 'film'
        ? role
          ? [role]
          : PersonRoleSchema.options
        : ['artist']
    const credit = sql`exists (select 1 from ${mediaCredit} where ${and(
      eq(mediaCredit.mediaItemId, mediaItem.id),
      eq(mediaCredit.artistId, query.creatorId),
      inArray(mediaCredit.role, roles),
    )})`
    creatorCredit =
      mediaType === 'album' && !memberScope(query)
        ? sql`(${credit} or exists (select 1 from catalog_observation o
          where o.subject_kind = 'artist' and o.subject_id = ${query.creatorId}
          and o.operation = 'artist-albums' and o.media_item_id = ${mediaItem.id}))`
        : mediaType === 'film'
          ? sql`(${credit} or exists (select 1 from catalog_observation o
            where o.subject_kind = 'film' and o.subject_id = ${mediaItem.id}
            and o.target_kind = 'person' and o.target_id = ${query.creatorId}
            ${role ? sql`and o.relationship_role = ${role}` : sql``}))`
          : credit
    conditions.push(creatorCredit)
  }
  conditions.push(...(options.conditions ?? []))
  const filters = [...query.filters]
  const folderMembers = await playlistFolderFilterMembers(
    playlistLibraries[mediaType],
    filters,
    options.folderPath,
  )
  const tagLevels = 'tagLevels' in query ? query.tagLevels : undefined
  if ('tag' in query && query.tag)
    filters.push({ field: 'genre', value: query.tag, mode: 'required' })
  if ('sourceKind' in query && query.sourceKind)
    conditions.push(eq(film.sourceKind, query.sourceKind))
  const filterRanges = groupedTrackQuery
    ? query.ranges.filter((range) => !recordingGroupValue(range.field))
    : query.ranges
  // Every word must appear in at least one text field; words may match
  // different fields.
  const music = mediaType === 'album' || mediaType === 'track'
  const words = browseSearchWords(query)
  // A library search of a media type whose reader is enabled reads stored
  // rows (docs: stored Browse search rows).
  const stored = words.size
    ? await storedBrowseSearch(
        db,
        mediaType,
        query,
        browseTextSearchFields(mediaType, fields),
      )
    : undefined
  const multiwordSearch = music && words.size > 1
  const sharedArtistTags = multiwordSearch && !stored
  // The one table a statement's search words share, by name and body.
  const searchTable = stored?.marked
    ? {
        name: browseSearchLiveTable,
        rows: browseSearchLiveRows(stored.mediaType),
      }
    : sharedArtistTags
      ? { name: 'browse_artist_tag_labels', rows: artistTagLabels() }
      : undefined
  const database = searchTable
    ? db.with(db.$with(searchTable.name, {}).as(searchTable.rows))
    : db
  const searchPatterns = [...words].map(
    (word) => `%${word.replace(/[\\%_]/g, '\\$&')}%`,
  )
  const searchConditions = searchPatterns.map((search) =>
    stored
      ? storedBrowseSearchMatch(stored, search, sql`${mediaItem.id}`)
      : sql`${mediaItem.id} in (${browseTextSearchIds(mediaType, fields, search, sharedArtistTags)})`,
  )
  const folderSubject =
    mediaType === 'track' && sortField.key !== 'title'
      ? sql`${libraryTrack.mediaItemId}`
      : sql`${mediaItem.id}`
  const fieldConditions = (
    extraMatch?: (filter: BrowseFilter) => SQL | undefined,
  ) =>
    browseFieldConditions(
      mediaType,
      filters,
      filterRanges,
      byKey,
      (filter) => {
        if (filter.field === PLAYLIST_FOLDER_FILTER_FIELD) {
          const members = folderMembers.get(filter.value)
          if (members)
            return sql`coalesce(${folderSubject} in (${members}), false)`
        }
        return extraMatch?.(filter)
      },
      tagLevels,
    )
  const whereWithFilters = (
    extraMatch?: (filter: BrowseFilter) => SQL | undefined,
    searches = searchConditions,
  ) => and(...conditions, ...fieldConditions(extraMatch), ...searches)
  const releaseDateRanges = filterRanges.filter(
    ({ field }) => field === 'releaseDate',
  )
  const albumTagCandidates =
    mediaType === 'album' &&
    !tagLevels &&
    releaseDateRanges.length &&
    filters.some(({ field }) => field === 'genre')
      ? db
          .select({ id: mediaItem.id })
          .from(mediaItem)
          .where(
            and(
              eq(mediaItem.mediaType, 'album'),
              query.libraryScope === 'all'
                ? undefined
                : eq(mediaItem.inLibrary, query.libraryScope !== 'outside'),
              ...browseFieldConditions(mediaType, [], releaseDateRanges, byKey),
            ),
          )
          .getSQL()
      : undefined
  const groupedPlaylistOnly =
    groupedTrackQuery &&
    versionId === undefined &&
    playlistOnlyTrackQuery(groupedTrackQuery, options.listeningHistogram)
  const matches = fieldConditions((filter) => {
    if (albumTagCandidates && filter.field === 'genre')
      return sql`coalesce(${mediaItem.id} in (${albumIdsWithTag(normalizeTagName(filter.value), undefined, albumTagCandidates)}), false)`
    // A broad playlist can match most of the library. Grouped pages and
    // tempo order need a set so they don't probe each member by ID.
    if (
      filter.field === 'playlist' &&
      (groupedPlaylistOnly ||
        (mediaType === 'track' && sortField.key === 'bpm'))
    )
      return sql`coalesce(${mediaItem.id} in (
        select pi.media_item_id from playlist p
        join playlist_item pi on pi.playlist_id = p.id
        where p.kind = 'playlist' and lower(p.name) = lower(${filter.value}::text)
        union all select id from (${publicPlaylistBrowseRows('track', sql`lower(p.name) = lower(${filter.value}::text)`)}) public_memberships
      ), false)`
    // A Title page walks media_item in title order; see trackTagMatch.
    if (
      filter.field === LIBRARY_PLAYLIST_FILTER_FIELD &&
      mediaType === 'track' &&
      (groupedPlaylistOnly || sortField.key === 'title')
    )
      return libraryPlaylistMatch(mediaType, filter.value, sql`${mediaItem.id}`)
    if (mediaType !== 'track' || sortField.key !== 'title') return
    if (filter.field === 'trackTag')
      return trackTagMatch(filter.value, sql`${mediaItem.id}`)
    if (filter.field === 'provider')
      return trackProviderMatch(filter.value, sql`${mediaItem.id}`)
    if (filter.field === 'hasTrackTags')
      return titlePageHasTrackTags(filter.value)
    if (isTagPresenceField(filter.field))
      return tagPresenceMatch(
        filter.field,
        filter.value,
        mediaType,
        tagLevels,
        sql`${mediaItem.id}`,
      )
    if (filter.field === 'genre' || filter.field === 'albumTag')
      return tagLocationMatch(
        filter.value,
        filter.field === 'albumTag' ? ['album'] : tagLevels,
        sql`${mediaItem.id}`,
      )
  })
  const where = and(...conditions, ...matches, ...searchConditions)
  const orderRows =
    versionId || (mediaType === 'track' && query.creatorId)
      ? undefined
      : browseOrderRows(mediaType, sortField.key, tagLevels)
  const sort =
    sortField.key === 'listeningScrobbles' && listening?.sort
      ? listening.sort
      : options.sort?.field.key === sortField.key
        ? options.sort.expression
        : orderRows
          ? numericOrderRowFields.has(sortField.key)
            ? sql`field_order.name`
            : sql`lower(field_order.name)`
          : browseSortExpression(sortField, mediaType, tagLevels)
  const naturalOrder =
    mediaType === 'track' ? trackNaturalOrder(sortField.key) : []
  if (groupedTrackQuery)
    return groupedTrackBrowse(
      groupedTrackQuery,
      where,
      visibleTrack,
      sort,
      naturalOrder,
      multiwordSearch,
      // Grouped statements are written out, so they attach it by hand.
      searchTable
        ? sql`${sql.identifier(searchTable.name)} as (${searchTable.rows}), `
        : sql``,
      orderRows,
      listening,
      countedListening,
      !options.conditions?.length &&
        !options.includeLastfmSourceRows &&
        !options.sort &&
        memberScope(query, 'track'),
      versionId,
    )
  const order = fieldOrder(sort, sortField.key, query.direction, options.sort)
  // Library tracks always have a subtype row, also required by loadTracks.
  // The inner join lets their date ordering use an index before pagination.
  // Other libraries do not read track columns.
  const trackJoin =
    mediaType === 'track'
      ? eq(libraryTrack.mediaItemId, mediaItem.id)
      : sql`false`
  const listeningJoin = sql`listening_counts.id = ${mediaItem.id}`
  const listeningSubject = mediaType === 'track' ? 'track' : 'album'
  const itemConditions = (requested?: BrowseListening) =>
    and(where, requested?.condition(listeningSubject, sql`${mediaItem.id}`))
  // An ordered Added page can stop at its limit. For creator scopes, keep
  // the cheap indexed credit test before probes of redundant Last.fm rows.
  // PostgreSQL can otherwise test those probes before joining artist credits.
  const creatorTrackScope = mediaType === 'track' && !!creatorCredit
  const scopedTrackVisibility = hideRedundant
    ? creatorTrackScope
      ? sql`case when ${mediaItem.sourceLabel} is distinct from 'lastfm' then true
          when ${creatorCredit} then ${nonredundantTrack}
          else false end`
      : nonredundantTrackRow
    : undefined
  const addedTrackVisibility =
    query.sortBy === 'dateAdded' && query.direction === 'desc'
      ? scopedTrackVisibility
      : visibleTrack
  const titleTrackVisibility =
    hideRedundant && query.sortBy === 'title' && !creatorTrackScope
      ? trackTitleVisibility
      : undefined
  const pageMembership = itemConditions(listening)
  const pageWhere = and(
    pageMembership,
    titleTrackVisibility ??
      (creatorTrackScope
        ? scopedTrackVisibility
        : query.filters.length
          ? visibleTrack
          : addedTrackVisibility),
  )
  const pageSource = listening?.source(listeningSubject)
  // A stored text search can identify a short list before checking visibility.
  // Test those tracks' own Last.fm sources instead of deriving the global set.
  const countWhere = and(
    itemConditions(countedListening),
    creatorTrackScope
      ? scopedTrackVisibility
      : stored && hideRedundant
        ? trackTitleVisibility
        : visibleTrack,
  )
  const countSource = countedListening?.source(listeningSubject)
  const canReadAlbumRangeCounts =
    mediaType === 'album' &&
    !options.conditions?.length &&
    !query.creatorId &&
    !countedListening &&
    !('tag' in query && query.tag) &&
    filters.every(({ field }) => field === 'genre' || field === 'albumTag') &&
    !searchConditions.length &&
    filterRanges.length > 0 &&
    filterRanges.every(({ field }) => field === 'releaseDate')
  // Both toolbar totals can use one scan and one snapshot. The combined list
  // only needs the matching total and can keep the timestamp in its WHERE.
  const albumRangeCounts = canReadAlbumRangeCounts
    ? () => {
        const totals = db
          .select({
            totalCount: sql<number>`count(*) filter (where ${and(...matches)})::int`,
            unfilteredCount: sql<number>`count(*)::int`,
          })
          .from(mediaItem)
          .where(and(...conditions))
        return readBrowseTotal(
          query,
          totals.getSQL(),
          groupedCountsCache,
          async () => {
            const [counts] = await totals
            return counts ?? { totalCount: 0, unfilteredCount: 0 }
          },
        )
      }
    : undefined
  const base = ({
    rank = sql<number>`0`,
    ordinal,
    primary,
    releaseColumns = false,
  }: {
    rank?: SQL<number>
    ordinal?: SQL<number>
    primary?: SQL
    releaseColumns?: boolean
  } = {}) => {
    const query = database
      .select({
        ...(releaseColumns ? trackReleaseColumns : { id: mediaItem.id }),
        listeningScrobbles: sql<
          number | null
        >`${listening?.sort ?? sql`null`}`.as('listening_scrobbles'),
        ...(ordinal ? { ordinal: ordinal.as('ordinal') } : {}),
        ...(primary ? { primary: primary.as('primary_value') } : {}),
        rank: rank.as('rank'),
      })
      .from(mediaItem)
      .leftJoin(album, eq(album.mediaItemId, mediaItem.id))
      .leftJoin(film, eq(film.mediaItemId, mediaItem.id))
    const tracks =
      mediaType === 'track'
        ? query
            .innerJoin(libraryTrack, trackJoin)
            .leftJoin(
              trackSortAlbum,
              eq(trackSortAlbum.id, libraryTrack.albumMediaItemId),
            )
        : query.leftJoin(libraryTrack, trackJoin)
    const sorted = orderRows
      ? tracks.leftJoin(
          sql`(${orderRows}) field_order`,
          sql`field_order.media_item_id = ${mediaItem.id}`,
        )
      : tracks
    return pageSource ? sorted.leftJoin(pageSource, listeningJoin) : sorted
  }
  // Cache the raw count by the actual predicate, including caller SQL options.
  // Page, ordering and result caps do not change membership; IDs stay uncached.
  async function readCount() {
    const total = await readBrowseTotal(
      query,
      sql`${countSource ?? sql``} ${countWhere}`,
      countCache,
      async () => {
        if (canReadAlbumRangeCounts) {
          const [row] = await db
            .select({ value: sql<number>`count(*)::int` })
            .from(mediaItem)
            .where(countWhere)
          return row?.value ?? 0
        }
        const query = database
          .select({ value: sql<number>`count(*)::int` })
          .from(mediaItem)
          .leftJoin(album, eq(album.mediaItemId, mediaItem.id))
          .leftJoin(film, eq(film.mediaItemId, mediaItem.id))
        const tracks =
          mediaType === 'track'
            ? query.innerJoin(libraryTrack, trackJoin)
            : query.leftJoin(libraryTrack, trackJoin)
        const rows = await (
          countSource ? tracks.leftJoin(countSource, listeningJoin) : tracks
        ).where(countWhere)
        return rows[0]?.value ?? 0
      },
    )
    return Math.min(total, query.limitResults ?? Number.MAX_SAFE_INTEGER)
  }
  const offset = (query.page - 1) * query.size
  const useTrackRanks =
    mediaType === 'track' &&
    (trackRankSortFields.has(sortField.key) ||
      (sortField.key === 'scrobbles' && query.direction === 'asc')) &&
    options.sort?.field.key !== sortField.key

  async function readTrackRanks(
    ranks: number[] | { first: number; last: number },
    firstArtistTagWhere?: SQL,
    visibility = visibleTrack,
  ) {
    const last = Array.isArray(ranks) ? Math.max(...ranks) : ranks.last
    const requested = Array.isArray(ranks)
      ? sql`= any(${sql.param(ranks)}::bigint[])`
      : sql`between ${ranks.first}::bigint and ${last}::bigint`
    const primaryRanks = Array.isArray(ranks)
      ? sql`in (select rank from primary_tracks where ordinal ${requested})`
      : sql`between (select rank from primary_tracks where ordinal = ${ranks.first}::bigint)
          and ${last}::bigint`
    const prefix = (condition: SQL | undefined) =>
      sql`(${base({
        rank: sql<number>`rank() over (order by ${order})`,
        ordinal: sql<number>`row_number() over (order by ${order})`,
      })
        .where(firstArtistTagWhere ?? and(itemConditions(listening), condition))
        .orderBy(order)} fetch first (${last}) rows with ties)`
    // With many source names, visibility checks can stop with the title
    // index. With few names, table scans and a compact visibility set can
    // read fewer pages at the end of a deep result.
    const primaryTracks = titleTrackVisibility
      ? sql`with title_scope as materialized (select ${manyLastfmTrackSources} as many)
        select * from ${prefix(visibility)} sparse
          where not (select many from title_scope)
        union all
        select * from ${prefix(scopedTrackVisibility)} dense
          where (select many from title_scope)`
      : prefix(visibility)
    const releaseJoins = firstArtistTagWhere
      ? trackReleaseLookups(sql`p.id`)
      : sql`join ${mediaItem} on ${mediaItem.id} = p.id
        join ${libraryTrack} on ${libraryTrack.mediaItemId} = p.id
        left join ${mediaItem} as ${trackSortAlbum}
          on ${trackSortAlbum.id} = ${libraryTrack.albumMediaItemId}`
    // Walk the primary order without resolving the release order of skipped
    // rows. Every row tied with a requested rank must be available, including
    // ties before the first requested rank and after the last one.
    const result = await db.execute(sql`with primary_tracks as materialized (
        ${primaryTracks}
      ), selected_tracks as materialized (
        select id, listening_scrobbles, rank as first_rank from primary_tracks
        where rank ${primaryRanks}
      ), ranked_tracks as (
        select p.id, p.listening_scrobbles,
          p.first_rank + row_number() over (
            partition by p.first_rank
            order by ${sql.join([...naturalOrder, sql`${mediaItem.id}`], sql`, `)}
          ) - 1 as rank
        from selected_tracks p
        ${releaseJoins}
      )
      select id, listening_scrobbles as "listeningScrobbles", rank::int
      from ranked_tracks where rank ${requested} order by rank`)
    return TrackRankRowsSchema.parse(result.rows)
  }

  async function readFirstTrackFieldPage(limit: number, addedSearch?: SQL) {
    // Bound release-order lookups by the primary page and include every row
    // tied at its boundary before resolving the stable natural order.
    const primaryOrder = (value: SQL) =>
      fieldOrder(value, query.sortBy, query.direction)
    const primary = primaryOrder(sql`primary_value`)
    const artistMatches =
      query.sortBy === 'artist'
        ? base({ releaseColumns: true }).where(pageWhere)
        : undefined
    // Resolve word matches once before walking the Added order.
    const addedMatches =
      addedSearch &&
      base({ primary: sort, releaseColumns: true }).where(addedSearch)
    // Probe credits for a small result. Join them as a set for broad matches.
    const boundedArtistProbes = sql`(select bounded from artist_sort_scope)`
    const prefix = artistMatches
      ? sql`select * from (
          select p.*, ${firstTrackArtist(sql`p.id`)} as primary_value
          from matching_tracks p where ${boundedArtistProbes}
          union all
          select p.*, a.name as primary_value
          from matching_tracks p
          left join (${firstTrackArtistRows(sql`select id as credit_id from matching_tracks`)}) a
            on a.media_item_id = p.id
          where not ${boundedArtistProbes}
        ) artist_matches order by ${primary}`
      : addedMatches
        ? sql`select * from matching_tracks order by ${primary}`
        : base({ primary: sort, releaseColumns: true })
            .where(pageWhere)
            .orderBy(primary)
    const releaseOrder = trackNaturalOrder(query.sortBy, undefined, {
      id: sql`p.id`,
      title: sql`p.title`,
      releaseDate: sql`p.release_date`,
      albumId: sql`p.album_media_item_id`,
      albumName: sql`p.album_name`,
      spotifyAlbumId: sql`p.spotify_album_id`,
    })
    const ordering = sql.join(
      [primaryOrder(sql`p.primary_value`), ...releaseOrder, sql`p.id`],
      sql`, `,
    )
    const matches = artistMatches
      ? sql`matching_tracks as materialized (${artistMatches}), artist_sort_scope as materialized (
          select count(*) <= ${trackArtistProbeLimit} as bounded
          from (select 1 from matching_tracks limit ${trackArtistProbeLimit + 1}) probe
        ), `
      : addedMatches
        ? sql`matching_tracks as materialized (${addedMatches}), `
        : sql``
    const result =
      await db.execute(sql`with ${matches}page_tracks as materialized (
        ${prefix} fetch first (${limit}) rows with ties
      )
      select p.id, p.listening_scrobbles as "listeningScrobbles"
      from page_tracks p
      left join ${mediaItem} as ${trackSortAlbum}
        on ${trackSortAlbum.id} = p.album_media_item_id
      order by ${ordering} limit ${limit}`)
    return TrackPageRowsSchema.parse(result.rows)
  }

  async function readFirstAlbumPage(limit: number) {
    const byArtist = query.sortBy === 'artist'
    const sort = byArtist
      ? sql`first_artist.name`
      : albumAddedDate(sql`first_listen.first`)
    const order = fieldOrder(sort, query.sortBy, query.direction)
    const candidates = sql`candidates`
    const join = byArtist
      ? sql`left join (${firstAlbumArtistRows(candidates)}) first_artist
          on first_artist.media_item_id = candidate.id`
      : sql`left join ${album} on ${album.mediaItemId} = candidate.id
          left join (${firstAlbumScrobbleDates(candidates)}) first_listen
            on first_listen.album_media_item_id = ${album.mediaItemId}`
    const result = await db.execute(sql`
      with ${candidates} as materialized (${base().where(pageWhere)})
      select candidate.id, candidate.listening_scrobbles as "listeningScrobbles"
      from ${candidates} candidate
      ${join}
      order by ${order}, candidate.id
      limit ${limit}`)
    return TrackPageRowsSchema.parse(result.rows)
  }

  async function readPage(limit: number) {
    // For the smaller library scope, indexed first-listen probes are cheaper
    // than aggregating dates. The broader scopes also include the catalog.
    const firstAlbumPage =
      mediaType === 'album' &&
      offset === 0 &&
      (query.sortBy === 'artist' ||
        (query.sortBy === 'dateAdded' && !memberScope(query))) &&
      options.sort?.field.key !== query.sortBy
    const firstAddedSearchPage =
      mediaType === 'track' &&
      offset === 0 &&
      query.sortBy === 'dateAdded' &&
      useTrackRanks &&
      !creatorTrackScope &&
      !query.filters.length &&
      !query.ranges.length &&
      !listening &&
      searchPatterns.length > 1
    const firstAddedSearchWhere = firstAddedSearchPage
      ? and(
          // The page's media_item predicate already limits these IDs to tracks.
          whereWithFilters(undefined, [
            sql`${mediaItem.id} in (
              ${sql.join(
                searchPatterns.map(
                  (search) =>
                    sql`(${stored ? storedBrowseSearchIds(stored, search) : browseTextSearchIds('track', fields, search, sharedArtistTags, true)})`,
                ),
                sql` intersect `,
              )}
            )`,
          ]),
          addedTrackVisibility,
        )
      : undefined
    // Hash positive artist tag memberships on the table the date index
    // walks, as for Track tags. Using = any(array(...)) can drive the page
    // from the whole artist membership list instead of the Added order.
    // Resolve release order only for dates that touch the requested ranks.
    const firstArtistTagPage =
      mediaType === 'track' &&
      offset === 0 &&
      query.sortBy === 'dateAdded' &&
      query.direction === 'desc' &&
      useTrackRanks &&
      query.filters.some(
        (chip) =>
          chip.field === 'trackTag' ||
          chip.field === 'hasTrackTags' ||
          isTagPresenceField(chip.field) ||
          chip.field === 'genre' ||
          chip.field === 'albumTag' ||
          chip.field === 'provider' ||
          chip.field === LIBRARY_PLAYLIST_FILTER_FIELD ||
          chip.field === PLAYLIST_FOLDER_FILTER_FIELD ||
          (chip.field === 'artistTag' && chip.mode !== 'exclude'),
      )
    const firstArtistTagWhere = firstArtistTagPage
      ? and(
          whereWithFilters((chip) =>
            chip.field === 'artistTag' && chip.mode !== 'exclude'
              ? sql`coalesce(${libraryTrack.mediaItemId} in (
                  ${mediaIdsWithArtistTag(normalizeTagName(chip.value))}
                ), false)`
              : undefined,
          ),
          listening?.condition(listeningSubject, sql`${mediaItem.id}`),
          addedTrackVisibility,
        )
      : undefined
    // Keep index order and categorical sorts with potentially library-wide
    // ties on the direct limit path.
    const firstFilteredFieldPage =
      mediaType === 'track' &&
      offset === 0 &&
      !creatorTrackScope &&
      options.sort?.field.key !== query.sortBy &&
      (query.q || query.filters.length || query.ranges.length) &&
      boundedTrackPageSortFields.has(query.sortBy)
    const rows =
      useTrackRanks && limit > 0 && (firstArtistTagWhere || offset >= 3 * limit)
        ? await readTrackRanks(
            { first: offset + 1, last: offset + limit },
            firstArtistTagWhere,
            creatorTrackScope ? scopedTrackVisibility : visibleTrack,
          )
        : (firstFilteredFieldPage || firstAddedSearchWhere) && limit > 0
          ? await readFirstTrackFieldPage(limit, firstAddedSearchWhere)
          : firstAlbumPage
            ? await readFirstAlbumPage(limit)
            : await base()
                .where(pageWhere)
                .orderBy(order, ...naturalOrder, mediaItem.id)
                .limit(limit)
                .offset(offset)
    const items = rows.slice(0, query.size)
    return {
      ids: items.map((row) => row.id),
      listeningScrobbles: listening?.sort
        ? new Map(items.map((row) => [row.id, row.listeningScrobbles ?? 0]))
        : undefined,
      recordingGroups: undefined,
      hasMore: rows.length > query.size,
    }
  }
  function resultRank() {
    const ordering = sql.join(
      [order, ...naturalOrder, sql`${mediaItem.id}`],
      sql`, `,
    )
    return sql<number>`row_number() over (order by ${ordering})`
  }
  /**
   * The IDs at the given zero-based positions of the ordered result. One pass
   * numbers the rows as far as the deepest position, where a page for each
   * position would order the result again every time.
   */
  async function readPositions(positions: number[]): Promise<BrowsePosition[]> {
    const ranks = browseRanks(positions, query.limitResults)
    if (!ranks.length) return []
    const deepest = Math.max(...ranks)
    if (useTrackRanks && deepest >= 4 * ranks.length)
      return (await readTrackRanks(ranks)).map((row) => ({
        id: row.id,
        position: row.rank - 1,
        ...(listening?.sort
          ? { listeningScrobbles: row.listeningScrobbles ?? 0 }
          : {}),
      }))
    const ranked = base({ rank: resultRank() }).where(pageWhere).as('ranked')
    const rows = await database
      .select({
        id: ranked.id,
        rank: sql<number>`${ranked.rank}::int`,
        listeningScrobbles: ranked.listeningScrobbles,
      })
      .from(ranked)
      .where(
        and(
          // Compared uncast, the upper bound lets PostgreSQL stop numbering
          // at the deepest rank.
          lte(ranked.rank, deepest),
          inArray(ranked.rank, ranks),
        ),
      )
    return rows.map((row) => ({
      id: row.id,
      position: row.rank - 1,
      ...(listening?.sort
        ? { listeningScrobbles: row.listeningScrobbles ?? 0 }
        : {}),
    }))
  }
  /** Items per bar of the sort period's count, in one aggregate read. */
  async function readHistogram(edges: readonly number[]) {
    const items = base().where(pageWhere).as('histogram_items')
    return histogramCache(
      checksumJson([
        edges,
        dialect.sqlToQuery(sql`${pageSource ?? sql``} ${pageWhere}`),
      ]),
      async () =>
        listeningHistogramCounts(
          edges,
          await database
            .select({
              bar: listeningBar(sql`${items.listeningScrobbles}`, edges),
              count: sql<number>`count(*)::int`,
            })
            .from(items)
            // By position: the bar's edges are separate parameters each time.
            .groupBy(sql`1`),
        ),
    )
  }

  /**
   * The items the page shows, optionally numbered in Browse order and
   * cut to the first `limitResults` as the page cuts them.
   */
  function shownItems({ withPositions }: ShownItemOptions = {}) {
    const items = base({
      rank: withPositions ? resultRank() : undefined,
    }).where(pageWhere)
    return query.limitResults === undefined
      ? items
      : items
          .orderBy(order, ...naturalOrder, mediaItem.id)
          .limit(query.limitResults)
  }

  function ratingsExpressions(includeSort: boolean) {
    const matches = base({ primary: includeSort ? sort : undefined }).where(
      pageWhere,
    )
    return {
      join: sql`left join (${matches}) ratings_browse_matches
        on ratings_browse_matches.id = ${mediaItem.id}`,
      matches: sql`ratings_browse_matches.id is not null`,
      sort: includeSort ? sql`ratings_browse_matches.primary_value` : sql`null`,
    }
  }
  return {
    offset,
    readCount,
    albumRangeCounts,
    readLibraryListeningCounts: undefined,
    readPage,
    readPositions,
    readVersions: undefined,
    refreshStoredOrder: undefined,
    readHistogram: listening?.sort ? readHistogram : undefined,
    ratingsExpressions,
    shownItems,
  }
}

/** Warm only an order that a Browse page has previously requested. */
export async function refreshRecordingBrowseOrderForMaintenance(
  source: RecordingOrderMaintenanceSource = 'scheduled',
) {
  const grouped = await browseQueries(
    'track',
    TrackQuerySchema.parse({ groupRecordings: true, sortBy: 'scrobbles' }),
  )
  return (await grouped.refreshStoredOrder?.(source)) ?? false
}

type BrowseQuery = AlbumQuery | FilmQuery | TrackQuery

/** Keep display filters out of the population used to normalize scores. */
export async function ratingsBrowseExpressions(
  library: 'album' | 'film',
  params: Record<string, string>,
  {
    scopeOnly = false,
    sort = false,
    folderPath,
  }: {
    scopeOnly?: boolean
    sort?: boolean
    folderPath?: readonly string[]
  } = {},
): Promise<{ reference: SQL; join: SQL; matches: SQL; sort: SQL }> {
  const schema = library === 'album' ? AlbumQuerySchema : FilmQuerySchema
  const parsed = schema.safeParse(params)
  if (!parsed.success)
    throw new ServerError({
      statusCode: 422,
      message: 'Invalid Ratings Browse query.',
      data: { issues: parsed.error.issues },
    })
  const query = parsed.data
  const filtered =
    unfilteredBrowseQuery(query) ||
    query.tag ||
    query.discoverySources ||
    ('sourceKind' in query && query.sourceKind)
  const reference = sql.join(
    browseScopeConditions(
      library,
      query,
      { libraryScope: query.libraryScope },
      sort || filtered ? notAlbumEdition : notRatingAlbumEdition,
    ),
    sql` and `,
  )
  if (scopeOnly || (!sort && !filtered))
    return { reference, join: sql``, matches: sql`true`, sort: sql`null` }

  const browse = await browseQueries(
    library,
    {
      ...query,
      sortBy: sort ? query.sortBy : 'title',
      listeningSort:
        sort && query.sortBy === 'listeningScrobbles'
          ? query.listeningSort
          : undefined,
    },
    { folderPath },
  )
  if ('ratingsExpressions' in browse)
    return { reference, ...browse.ratingsExpressions(sort) }
  throw new ServerError({ message: 'Invalid Ratings Browse library.' })
}

export function ratingsRequest(mediaType: MediaType, query: BrowseQuery) {
  if (mediaType === 'track' || !('ratings' in query) || !query.ratings) return
  const browse = Object.fromEntries(
    Object.entries(query).flatMap(
      ([key, value]: [string, unknown]): [string, string][] => {
        if (
          key === 'ratings' ||
          key === 'page' ||
          key === 'size' ||
          value === undefined
        )
          return []
        if (key === 'tagLevels' && 'tagLevels' in query) {
          const levels = formatTagLevelsParam(query.tagLevels)
          return levels ? [[key, levels]] : []
        }
        return [
          [
            key,
            typeof value === 'object' ? JSON.stringify(value) : String(value),
          ],
        ]
      },
    ),
  )
  const request = RatingsRankingRequestSchema.safeParse({
    ...query.ratings,
    library: mediaType,
    browse,
    direction: query.direction,
    sort: query.sortBy,
  })
  if (!request.success)
    throw new ServerError({
      statusCode: 422,
      message: 'Invalid Ratings Browse query.',
      data: { issues: request.error.issues },
    })
  return request.data
}

async function ratingsPageListening(
  mediaType: MediaType,
  query: BrowseQuery,
  ids: string[],
) {
  if (mediaType !== 'album' || !ids.length) return
  const listeningSort =
    'listeningSort' in query ? query.listeningSort : undefined
  const period =
    listeningSort ??
    (query.sortBy === 'listeningScrobbles' ? defaultListeningPeriod : undefined)
  const listening = createBrowseListening(undefined, period)
  const source = listening?.source('album')
  if (!source || !listening?.sort) return
  const { rows } =
    await db.execute(sql`select id, ${listening.sort} as "listeningScrobbles"
    from ${source} where id = any(${sql.param(ids)}::text[])`)
  return new Map(
    TrackPageRowsSchema.parse(rows).map((row) => [
      row.id,
      row.listeningScrobbles ?? 0,
    ]),
  )
}

async function queryRatingsPage(
  request: NonNullable<ReturnType<typeof ratingsRequest>>,
  query: BrowseQuery,
) {
  const offset = (query.page - 1) * query.size
  const { ids, rows, total } = await ratingsBrowseResults(request, {
    offset,
    limit: query.size,
  })
  return {
    ids,
    ratings: new Map(rows.map((row) => [row.id, row])),
    listeningScrobbles: await ratingsPageListening(request.library, query, ids),
    hasMore: offset + query.size < total,
    totalCount: total,
  }
}

function recordBrowseShape(query: BrowseQuery) {
  const grouped = 'groupRecordings' in query && query.groupRecordings === true
  const hasListeningFilter =
    'listening' in query && query.listening !== undefined
  const hasListeningColumn =
    'listeningSort' in query && query.listeningSort !== undefined
  const playSort =
    query.sortBy === 'scrobbles' || query.sortBy === 'listeningScrobbles'
      ? query.sortBy
      : undefined
  const termCount = browseSearchWords(query).size
  setRequestBrowseProfile({
    searchTerms:
      termCount === 0 ? undefined : termCount === 1 ? 'one' : 'multiple',
    playSort,
    grouped,
    depth: query.page === 1 ? 'first' : query.page <= 4 ? 'near' : 'deep',
    listening: hasListeningFilter || hasListeningColumn,
    listeningRules:
      grouped && 'listening' in query
        ? listeningRuleProfile(query.listening)
        : undefined,
    listeningUse: hasListeningFilter
      ? hasListeningColumn
        ? 'both'
        : 'filter'
      : hasListeningColumn
        ? 'column'
        : undefined,
    filtered: Boolean(
      query.q || query.filters.length || query.ranges.length || query.creatorId,
    ),
    creatorScoped: Boolean(query.creatorId),
    sortField: query.sortBy,
    ratingsDisplay:
      'ratings' in query && query.ratings
        ? query.ratings.adjustedSort
          ? 'adjusted'
          : 'native'
        : undefined,
    filterFields: query.filters.map((chip) => chip.field),
    // The location only changes Tags filters and the Tags sort.
    tagLevels:
      'tagLevels' in query &&
      (query.sortBy === 'genre' ||
        query.filters.some((chip) => chip.field === 'genre'))
        ? (query.tagLevels?.join(',') ?? 'auto')
        : undefined,
    rangeFields: query.ranges.map((range) => range.field),
    sort:
      query.sortBy === 'dateAdded'
        ? 'added'
        : query.sortBy === 'title'
          ? 'title'
          : playSort
            ? 'plays'
            : 'other',
  })
}

export async function queryBrowseIds(
  mediaType: MediaType,
  query: BrowseQuery,
  options: BrowseQueryOptions = {},
) {
  if (mediaType === 'track') recordBrowseShape(query)
  const ratings = ratingsRequest(mediaType, query)
  if (ratings) {
    const {
      ids,
      ratings: rows,
      listeningScrobbles,
      totalCount,
    } = await measureRequestPhase('ids', () => queryRatingsPage(ratings, query))
    return {
      ids,
      ratings: rows,
      listeningScrobbles,
      recordingGroups: undefined,
      totalCount,
      pageCount: Math.ceil(totalCount / query.size),
    }
  }
  const { offset, readCount, readPage } = await browseQueries(
    mediaType,
    query,
    options,
  )
  const totalCount = await measureRequestPhase('count', () =>
    readCount(mediaType === 'track'),
  )
  const { ids, listeningScrobbles, recordingGroups } =
    await measureRequestPhase('ids', async () =>
      readPage(Math.min(query.size, Math.max(0, totalCount - offset))),
    )
  return {
    ids,
    listeningScrobbles,
    recordingGroups,
    totalCount,
    pageCount: Math.ceil(totalCount / query.size),
  }
}

/** Ordinary Browse reads one extra ID to determine whether there is another page. */
export async function queryBrowsePageIds(
  mediaType: MediaType,
  query: BrowseQuery,
  options: BrowseQueryOptions = {},
): Promise<{
  ids: string[]
  ratings?: ReadonlyMap<string, RatingsBrowsePageRow>
  listeningScrobbles?: ReadonlyMap<string, number>
  recordingGroups?: ReadonlyMap<string, RecordingGroup>
  hasMore: boolean
}> {
  recordBrowseShape(query)
  const ratings = ratingsRequest(mediaType, query)
  if (ratings) {
    const { rows, hasMore } = await readRatingsBrowsePage(
      ratings,
      (query.page - 1) * query.size,
      query.size,
    )
    const ids = rows.map(({ id }) => id)
    return {
      ids,
      ratings: new Map(rows.map((row) => [row.id, row])),
      listeningScrobbles: await ratingsPageListening(
        ratings.library,
        query,
        ids,
      ),
      hasMore,
    }
  }
  const { offset, readPage } = await browseQueries(mediaType, query, options)
  const remaining =
    query.limitResults === undefined
      ? query.size + 1
      : Math.max(0, query.limitResults - offset)
  if (!remaining)
    return {
      ids: [],
      listeningScrobbles: undefined,
      recordingGroups: undefined,
      hasMore: false,
    }
  return readPage(Math.min(query.size + 1, remaining))
}

/**
 * The IDs of a browse query in its order from the first row, at most `limit`
 * and within its result cap, in one page read.
 */
export async function queryBrowseSelectionIds(
  mediaType: MediaType,
  query: BrowseQuery,
  limit: number,
  libraryOnly = false,
  options: BrowseQueryOptions = {},
) {
  const size = Math.min(limit, query.limitResults ?? limit)
  const ratings = ratingsRequest(mediaType, query)
  if (ratings)
    return (
      await ratingsBrowseResults(ratings, {
        offset: 0,
        limit: size,
        idsOnly: true,
        libraryOnly,
      })
    ).ids
  const { readPage } = await browseQueries(
    mediaType,
    {
      ...query,
      libraryScope: libraryOnly ? 'library' : query.libraryScope,
      page: 1,
      size,
    },
    options,
  )
  return (await readPage(size)).ids
}

/** Bounded pages of release rows from the current recording's filtered membership. */
export async function queryTrackRecordingVersions(
  id: string,
  query: TrackQuery,
) {
  const { readVersions } = await browseQueries(
    'track',
    { ...query, groupRecordings: true },
    undefined,
    id,
  )
  return readVersions
    ? readVersions(id)
    : { ids: [], listeningScrobbles: undefined, hasMore: false }
}

/**
 * How many items of a browse query fall in each bar of the period's count.
 * The query's own listening rules, page, sort and result cap are left out;
 * every other filter stays. Grouped tracks count recording groups.
 */
export async function queryListeningHistogram(
  mediaType: 'album' | 'track',
  query: AlbumQuery | TrackQuery,
  period: ListeningPeriod,
): Promise<ListeningHistogram> {
  const edges = listeningHistogramEdges[mediaType]
  const histogramQuery = {
    ...query,
    listening: undefined,
    listeningSort: period,
    sortBy: 'listeningScrobbles',
    limitResults: undefined,
    page: 1,
  }
  const ratings = ratingsRequest(mediaType, {
    ...histogramQuery,
    sortBy: 'title',
  })
  const membership = ratings
    ? await ratingsBrowseMembership(ratings)
    : undefined
  const { readHistogram } = await browseQueries(mediaType, histogramQuery, {
    listeningHistogram: true,
    conditions: membership
      ? [sql`${mediaItem.id} in (${membership})`]
      : undefined,
  })
  if (!readHistogram)
    throw new ServerError({ statusCode: 422, message: 'Choose a period' })
  return { edges: [...edges], counts: await readHistogram(edges) }
}

/**
 * TAGP-12: the IDs of the items a Browse query shows (`select id from …`),
 * for one statement that aggregates or filters them: the membership cut to
 * the first `limitResults` in the results order and, with a Ratings
 * configuration, the Ratings results (Hide without a score, the histogram
 * ranges and the limit in the real sort order). Grouped Tracks show
 * recording groups, which this does not read.
 */
export async function queryBrowseShownItems(
  mediaType: MediaType,
  query: BrowseQuery,
): Promise<SQL> {
  const ratings = ratingsRequest(mediaType, query)
  const membership = ratings
    ? await ratingsBrowseMembership(ratings)
    : undefined
  // The Ratings membership already applies the limit in its own order.
  const browse = await browseQueries(
    mediaType,
    membership ? { ...query, limitResults: undefined, sortBy: 'title' } : query,
    membership
      ? { conditions: [sql`${mediaItem.id} in (${membership})`] }
      : undefined,
  )
  if (!('ratingsExpressions' in browse))
    throw new ServerError({
      statusCode: 422,
      message: 'Tags of grouped recordings are not counted',
    })
  return sql`select shown_items.id from (${browse.shownItems()}) shown_items`
}

/** IDs the saved view gives the folder, including grouped recordings and any result cap. */
export async function queryBrowsePlaylistViewItems(
  mediaType: MediaType,
  query: BrowseQuery,
  folderPath: readonly string[],
  readableOrder = false,
): Promise<SQL> {
  const ratings = ratingsRequest(mediaType, query)
  if (ratings) return ratingsBrowseMembership(ratings, folderPath)
  const browse = await browseQueries(mediaType, query, { folderPath })
  return sql`select shown_items.id from (${browse.shownItems({ readableOrder })}) shown_items`
}

/** The complete saved view, with one-based positions in Browse order. */
export async function queryOrderedPlaylistViewItems(
  mediaType: 'album' | 'track',
  query: BrowseQuery,
) {
  const ratings = ratingsRequest(mediaType, query)
  if (ratings) return ratingsBrowsePositions(ratings)
  const browse = await browseQueries(mediaType, query)
  return sql`select id, rank as position from (${browse.shownItems({ withPositions: true })}) shown_items`
}

/** The IDs at arbitrary positions of a browse query's order, in one read. */
export async function queryBrowsePositions(
  mediaType: MediaType,
  query: BrowseQuery,
  positions: number[],
): Promise<BrowsePosition[]> {
  const ratings = ratingsRequest(mediaType, query)
  if (ratings) {
    if (!positions.length) return []
    const result = await ratingsBrowseResults(ratings, {
      offset: 0,
      limit: positions.length,
      positions,
      idsOnly: true,
    })
    return result.ids.flatMap((id, index) => {
      const position = result.positions[index]
      return position === undefined ? [] : [{ id, position }]
    })
  }
  const { readPositions } = await browseQueries(mediaType, query)
  return readPositions(positions)
}

export async function queryBrowseCount(
  mediaType: MediaType,
  query: BrowseQuery,
  options: BrowseQueryOptions = {},
) {
  const ratings = ratingsRequest(mediaType, { ...query, sortBy: 'score' })
  if (ratings) {
    const { total } = await ratingsBrowseResults(ratings, {
      offset: 0,
      limit: 0,
      idsOnly: true,
    })
    return { totalCount: total }
  }
  const { readCount } = await browseQueries(mediaType, query, options)
  return { totalCount: await readCount(options.preferStoredRecordingTotal) }
}

/**
 * The query Clear filters leaves on a Browse page, or null when nothing is
 * filtered. The archived toggle and navigation scopes such as a tag stay.
 */
function unfilteredBrowseQuery<Query extends BrowseQuery>(
  query: Query,
): Query | null {
  const filtered =
    Boolean(query.q) ||
    query.eligibleOnly === 'true' ||
    query.filters.length > 0 ||
    query.ranges.length > 0 ||
    query.creatorId !== undefined ||
    ('listening' in query && query.listening !== undefined)
  if (!filtered) return null
  return {
    ...query,
    eligibleOnly: undefined,
    q: undefined,
    filters: [],
    ranges: [],
    limitResults: undefined,
    creatorId: undefined,
    creatorRole: undefined,
    listening: undefined,
  }
}

/** The filtered count and, for "N of M", the count without the page's filters. */
export async function queryBrowseCounts(
  mediaType: MediaType,
  query: BrowseQuery,
  libraryOnly = false,
) {
  recordBrowseShape(query)
  const ratings = ratingsRequest(
    mediaType,
    libraryOnly && query.limitResults !== undefined
      ? query
      : { ...query, sortBy: 'score' },
  )
  if (ratings) {
    const { total, libraryTotal, unscored, memberTotal } =
      await measureRequestPhase('count', () =>
        ratingsBrowseResults(ratings, {
          offset: 0,
          limit: 0,
          idsOnly: true,
          libraryOnly,
        }),
      )
    return {
      totalCount: memberTotal ?? total,
      unfilteredCount: libraryTotal,
      unscored,
    }
  }
  const matchingQuery: BrowseQuery = libraryOnly
    ? { ...query, libraryScope: 'library' }
    : query
  const unfiltered = unfilteredBrowseQuery(matchingQuery)
  const { totalCount, unfilteredCount } = await measureRequestPhase(
    'count',
    async () => {
      const filtered = await browseQueries(mediaType, {
        ...matchingQuery,
        limitResults: undefined,
      })
      if (filtered.readLibraryListeningCounts)
        return filtered.readLibraryListeningCounts()
      if ('albumRangeCounts' in filtered && filtered.albumRangeCounts)
        return filtered.albumRangeCounts()
      const [totalCount, scope] = await Promise.all([
        filtered.readCount(),
        unfiltered
          ? queryBrowseCount(mediaType, unfiltered, {
              includeLastfmSourceRows:
                mediaType === 'track' && requestsLastfmSource(query),
              preferStoredRecordingTotal: true,
            })
          : undefined,
      ])
      return { totalCount, unfilteredCount: scope?.totalCount ?? totalCount }
    },
  )
  return {
    totalCount: Math.min(totalCount, query.limitResults ?? totalCount),
    unfilteredCount,
  }
}

function fieldOrder(
  value: SQL,
  key: string,
  direction: TrackQuery['direction'],
  override?: BrowseQueryOptions['sort'],
) {
  // Titles are required. Native descending null order permits a backward title index scan.
  const missingFirst =
    override?.field.key === key
      ? override.missingFirst
      : key === 'title' && direction === 'desc'
  return sql`${value} ${direction === 'desc' ? sql`desc` : sql`asc`} ${missingFirst ? sql`nulls first` : sql`nulls last`}`
}

/** Ordering for an ordinary track field over media_item, library_track and track_sort_album. */
export function trackBrowseOrder(
  sortBy: string,
  direction: TrackQuery['direction'],
) {
  const field = trackBrowseFields.find((entry) => entry.key === sortBy)
  if (!field) return
  return [
    fieldOrder(browseSortExpression(field, 'track'), sortBy, direction),
    ...trackNaturalOrder(sortBy),
    sql`${mediaItem.id}`,
  ]
}

const FacetRowSchema = z.object({
  field: z.string(),
  value: z.string(),
  count: z.coerce.number().int().positive(),
})
type FacetRow = z.infer<typeof FacetRowSchema> & { subtags?: number }
const CachedFacetsSchema = z.object({
  ready: z.boolean(),
  rows: z.array(FacetRowSchema),
  skip_foreground_refresh: z.boolean().optional(),
  title_overlay_ready: z.boolean().optional(),
  published: z.boolean().optional(),
})
const musicTagFacetFields = ['genre', 'albumTag', 'artistTag']
const tagFacetFields = [...musicTagFacetFields, 'trackTag', 'keyword']

const releaseTagFacetKeys = sql`select t.id as tag_id, ${normalizedTagSql(sql`t.name`)} as value
  from tag t where t.media_type = 'album' and not t.hidden
  union all select tag_id, ancestor_key from (${tagAncestorRows('album')}) ancestors`

function albumTagFacetRows(
  key: string,
  tagLevels: TagLevels | undefined,
  includeArchived: boolean | undefined,
  scope: CatalogScopeQuery,
) {
  const visible = sql`media_item.media_type = 'album'
    ${includeArchived ? sql`` : sql`and media_item.metadata->>'legacyHidden' is distinct from 'true'`}
    and ${catalogScopeCondition(sql`media_item.id`, sql`media_item.in_library`, scope)}`
  const release = sql`select media_item.id, labels.value from media_item
    join media_item_tag mt on mt.media_item_id = media_item.id
    join browse_release_facet_keys labels on labels.tag_id = mt.tag_id
    where ${visible}`
  if (key === 'albumTag') return release
  const artist = sql`select media_item.id, labels.value from media_item
    join media_credit c on c.media_item_id = media_item.id and c.role = 'artist'
    join browse_artist_facet_keys labels on labels.artist_id = c.artist_id
    where ${visible}`
  if (key === 'artistTag') return artist
  if (tagLevels) {
    // TTAG-23: an album is under a track tag when a library track has it.
    const rows: SQL[] = []
    if (tagLevels.includes('track'))
      rows.push(sql`select media_item.id, labels.value from media_item
        join library_track lt on lt.album_media_item_id = media_item.id
        join track_tag tt on tt.media_item_id = lt.media_item_id and tt.in_browse
        join browse_release_facet_keys labels on labels.tag_id = tt.tag_id
        where ${visible}`)
    if (tagLevels.includes('album')) rows.push(release)
    if (tagLevels.includes('artist')) rows.push(artist)
    return sql.join(rows, sql` union all `)
  }
  return sql`${release} union all ${artist}
    and media_item.id not in (${albumsWithEnoughTags()})`
}

function releaseFacetKeysSource(matches?: SQL) {
  const condition = matches ? sql`where ${matches}` : sql``
  return sql`browse_release_facet_keys as materialized (
    select tag_id, value from (${releaseTagFacetKeys}) keys ${condition}
  )`
}

function musicFacetSources(artistKeys: SQL, matches?: SQL) {
  return [
    sql`browse_artist_facet_keys as materialized (
      ${artistKeys}
    )`,
    releaseFacetKeysSource(matches),
  ]
}

/** Count Album artist labels by the sets of profiles their editions share. */
function albumMusicFacetSources(scope: SQL, matches: SQL | undefined) {
  const projected = tagListLabels(sql`select distinct list_id, tags
    from browse_album_facet_profiles`)
  return [
    releaseFacetKeysSource(matches),
    sql`browse_album_facet_members as materialized (
      select m.id from media_item m where m.media_type = 'album' and ${scope}
    )`,
    sql`browse_album_facet_credits as materialized (
      select c.media_item_id, c.artist_id from media_credit c
      join browse_album_facet_members m on m.id = c.media_item_id
      where c.role = 'artist'
    )`,
    sql`browse_album_facet_profiles as materialized (
      select s.artist_id, p.normalized_data->'tags' as tags,
        dense_rank() over (order by p.normalized_data->'tags') as list_id
      from artist_provider_current_state s
      join artist_provider_snapshot p on p.id = s.latest_snapshot_id
      where s.artist_id in (select artist_id from browse_album_facet_credits)
        and jsonb_typeof(p.normalized_data->'tags') = 'array'
        and p.normalized_data->'tags' <> '[]'::jsonb
    )`,
    sql`browse_album_facet_lists as materialized (
      with projected as materialized (${projected})
      select list_id, value from (
        select artist_id as list_id, name_key as value from projected
        union
        select p.artist_id, a.ancestor_key from projected p
        join (${tagAncestorKeys('album')}) a on a.descendant_key = p.name_key
      ) labels ${matches ? sql`where ${matches}` : sql``}
    )`,
    sql`browse_album_facet_member_lists as materialized (
      select c.media_item_id as id, array_agg(distinct list_id order by list_id) as list_ids
      from browse_album_facet_credits c join browse_album_facet_profiles p using (artist_id)
      group by c.media_item_id
    )`,
    sql`browse_album_facet_member_sets as materialized (
      select id, list_ids, dense_rank() over (order by list_ids) as set_id
      from browse_album_facet_member_lists
    )`,
    sql`browse_album_facet_set_labels as materialized (
      select distinct sets.set_id, labels.value
      from (select distinct set_id, list_ids from browse_album_facet_member_sets) sets
      cross join lateral unnest(sets.list_ids) list(list_id)
      join browse_album_facet_lists labels using (list_id)
    )`,
    sql`browse_album_facet_release as materialized (
      select distinct m.id, labels.value from browse_album_facet_members m
      join media_item_tag mt on mt.media_item_id = m.id
      join browse_release_facet_keys labels using (tag_id)
    )`,
    sql`browse_album_facet_sparse_sets as materialized (
      select id, set_id from browse_album_facet_member_sets s
      where not exists (select 1 from (
        ${albumsWithEnoughTags(sql`select id from browse_album_facet_members`)}
      ) dense where dense.media_item_id = s.id)
    )`,
  ]
}

function albumMusicFacetCounts(
  field: BrowseField,
  query: BrowseFacetQuery,
  limit: number | undefined,
) {
  const weighted = (members: SQL) => sql`select labels.value, members.weight
    from browse_album_facet_set_labels labels
    join (select set_id, count(*) as weight from ${members} group by set_id) members using (set_id)`
  const releases = sql`select value, count(*) as weight from browse_album_facet_release group by value`
  const artistMembers = sql`browse_album_facet_member_sets`
  const genreMembers = query.tagLevels
    ? artistMembers
    : sql`browse_album_facet_sparse_sets`
  let contributions = releases
  if (field.key === 'artistTag') contributions = weighted(artistMembers)
  if (
    field.key === 'genre' &&
    (!query.tagLevels || query.tagLevels.includes('artist'))
  ) {
    contributions = weighted(genreMembers)
    if (!query.tagLevels || query.tagLevels.includes('album'))
      contributions = sql`${releases}
        union all ${contributions}
        -- An inherited label already on the same edition (including an
        -- ancestor) contributes only once to Genres.
        union all select r.value, -count(*) as weight
        from browse_album_facet_release r
        join ${genreMembers} s using (id)
        join browse_album_facet_set_labels labels on labels.set_id = s.set_id
          and labels.value = r.value
        group by r.value`
  }
  const matches = facetValueMatches(field, query)
  return sql`(select ${field.key}::text as field, value, sum(weight)::int as count
    from (${contributions}) counts
    where value is not null and value <> '' ${matches ? sql`and ${matches}` : sql``}
    group by value ${facetOrder(query, limit)})`
}

// A track's own tags in Browse, each with its visible ancestors.
const trackTagFacetRows = sql`select tt.media_item_id as id, labels.value from track_tag tt
  join browse_release_facet_keys labels on labels.tag_id = tt.tag_id
  join media_item on media_item.id = tt.media_item_id
  where tt.in_browse and media_item.metadata->>'legacyHidden' is distinct from 'true'`

/**
 * Tag counts for Tracks: Album tags, Artist tags and Tags, each a count of
 * tracks. With `ownTags`, Tags also counts at Auto (TTAG-21: a track's own
 * tags, plus the album's and artists' tags of tracks without tags of their
 * own, and of every track for a value no verified Sonovault tag rolls up to)
 * and at each combination of levels (TTAG-29).
 */
function trackMusicFacetSources(
  includeLastfmSourceRows?: boolean,
  ownTags = false,
  scope: CatalogScopeQuery = {},
  includeOwnCounts = false,
  compactArtistProfiles = false,
) {
  const visibility = includeLastfmSourceRows
    ? sql``
    : sql`and m.id not in (select id from redundant_lastfm_tracks)`
  const inheritedValue = ownTags
    ? sql`label.id not in (select label_id from browse_track_sonovault_values)`
    : sql`true`
  const artistIds = compactArtistProfiles
    ? sql`distinct p.profile_id order by p.profile_id`
    : sql`c.artist_id order by c.artist_id`
  const artistId = compactArtistProfiles ? sql`p.profile_id` : sql`c.artist_id`
  const artistProfileJoin = compactArtistProfiles
    ? sql`
        left join browse_track_artist_profiles p on p.artist_id = c.artist_id`
    : sql``
  const artistTagMap = compactArtistProfiles
    ? // Each profile points to its slice of one integer array. Resolving
      // repeated credit sets can then read the labels without JSON conversion.
      sql`with profiles as materialized (
        select distinct profile_id, tag_values from browse_track_artist_profiles
      ), ends as (
        select profile_id, sum(cardinality(tag_values)) over (order by profile_id)::int as last
        from profiles
      )
      select (
        select array_agg(label_id order by profile_id)
        from profiles cross join lateral unnest(tag_values) labels(label_id)
      ) as labels, (
        select array_prepend(0, array_agg(last order by profile_id)) from ends
      ) as offsets`
    : sql`select jsonb_object_agg(artist_id, tag_values) as labels
      from (
        select artist_id, array_agg(distinct label_id) as tag_values
        from browse_artist_facet_keys join browse_track_facet_labels using (value)
        group by artist_id
      ) artist_tags`
  const creditedTagValues = compactArtistProfiles
    ? sql`unnest(tags.labels[tags.offsets[credit.artist_id] + 1:tags.offsets[credit.artist_id + 1]])`
    : sql`jsonb_array_elements_text(tags.labels -> credit.artist_id)`
  const sources = [
    sql`browse_track_facet_labels as materialized (
      select value, row_number() over ()::int as label_id
      from (select value from browse_artist_facet_keys union select value from browse_release_facet_keys) labels
    )`,
    // Identical sets of visible artist tags contribute the same counts.
    // Combine them before resolving the tag union for each credit set.
    ...(compactArtistProfiles
      ? [
          sql`browse_track_artist_profiles as materialized (
            select artist_id, dense_rank() over (order by tag_values)::int as profile_id, tag_values
            from (
              select artist_id, array_agg(distinct label_id order by label_id) as tag_values
              from browse_artist_facet_keys join browse_track_facet_labels using (value)
              group by artist_id
            ) profiles
          )`,
        ]
      : []),
    sql`browse_track_facet_members as materialized (
        select m.id, lt.album_media_item_id as album_id,
          ${ownTags ? sql`lt.has_own_tags` : sql`false`} as has_own,
          array_agg(${artistIds}) filter (where ${artistId} is not null) as artist_ids
        from media_item m join library_track lt on lt.media_item_id = m.id
        left join media_credit c on c.media_item_id = m.id and c.role = 'artist'${artistProfileJoin}
        where m.media_type = 'track' and m.metadata->>'legacyHidden' is distinct from 'true' ${visibility}
          and ${catalogScopeCondition(sql`m.id`, sql`m.in_library`, scope, 'track')}
          and (exists (select 1 from browse_artist_facet_keys)
            or exists (select 1 from browse_release_facet_keys))
        group by m.id, lt.album_media_item_id, lt.has_own_tags
    )`,
    sql`browse_track_facet_tags_by_artist as (
      ${artistTagMap}
    )`,
    // Resolve labels for each credit set separately so a diverse catalog does
    // not sort one large relation of every credit and each of its artist tags.
    sql`browse_track_facet_artist_sets as materialized (
      select artist_ids, dense_rank() over (order by tag_values) as artist_group, tag_values
      from (
        select credits.artist_ids, array(
          select distinct label.value::int
          from unnest(credits.artist_ids) credit(artist_id)
          cross join lateral ${creditedTagValues} label(value)
          order by label.value::int
        ) as tag_values
        from (select distinct artist_ids from browse_track_facet_members) credits
        cross join browse_track_facet_tags_by_artist tags
      ) credited_tags
    )`,
    sql`browse_track_facet_artist_values as (
      select artist_group, min(tag_values) as tag_values
      from browse_track_facet_artist_sets group by artist_group
    )`,
    sql`browse_track_facet_album_values as materialized (
      select mt.media_item_id as album_id, array_agg(distinct label_id) as tag_values
      from media_item_tag mt join browse_release_facet_keys labels on labels.tag_id = mt.tag_id
      join browse_track_facet_labels using (value)
      group by mt.media_item_id
    )`,
    sql`browse_track_facet_tracks as materialized (
      select m.id, m.album_id, a.artist_group, m.has_own
      from browse_track_facet_members m
      left join browse_track_facet_artist_sets a using (artist_ids)
    )`,
    sql`browse_track_dense_albums as materialized (${albumsWithEnoughTags()})`,
    sql`browse_track_facet_groups as materialized (
      select t.album_id, t.artist_group, t.has_own, dense.media_item_id is null as sparse,
        count(*) as weight
      from browse_track_facet_tracks t
      left join browse_track_dense_albums dense on dense.media_item_id = t.album_id
      group by t.album_id, t.artist_group, t.has_own, (dense.media_item_id is null)
    )`,
    ...(ownTags
      ? [
          sql`browse_track_sonovault_values as materialized (
        select distinct label_id from track_tag tt
        join browse_release_facet_keys labels on labels.tag_id = tt.tag_id
        join browse_track_facet_labels using (value)
        where tt.in_browse and tt.sonovault
      )`,
        ]
      : []),
    // Roll up artist weights before expanding labels. Check the overlap only
    // for the album's labels, which keeps the union of both levels exact.
    sql`browse_track_facet_artist_weights as (
      select artist_group, sum(weight) as weight,
        sum(weight) filter (where sparse) as sparse_weight,
        sum(weight) filter (where sparse and not has_own) as sparse_without_own
      from browse_track_facet_groups where artist_group is not null group by artist_group
    )`,
    sql`browse_track_facet_artist_counts as (
      select label.id as label_id, sum(g.weight) as artist_tag,
        sum(case when ${inheritedValue} then g.sparse_weight else g.sparse_without_own end) as inherited
      from browse_track_facet_artist_weights g join browse_track_facet_artist_values a using (artist_group)
      cross join lateral unnest(a.tag_values) label(id)
      group by label.id
    )`,
    sql`browse_track_facet_album_counts as (
      select label.id as label_id, sum(g.weight) as album_tag,
        sum(g.weight) filter (where label.id = any(a.tag_values)) as overlap,
        sum(g.weight) filter (where not g.has_own or ${inheritedValue}) as inherited,
        sum(g.weight) filter (where g.sparse and (not g.has_own or ${inheritedValue})
          and label.id = any(a.tag_values)) as inherited_overlap
      from browse_track_facet_groups g join browse_track_facet_album_values album using (album_id)
      left join browse_track_facet_artist_values a using (artist_group)
      cross join lateral unnest(album.tag_values) label(id)
      group by label.id
    )`,
    sql`browse_track_group_counts as (
      select label_id, album.album_tag, artist.artist_tag,
        coalesce(album.album_tag, 0) + coalesce(artist.artist_tag, 0) - coalesce(album.overlap, 0) as either,
        coalesce(album.inherited, 0) + coalesce(artist.inherited, 0) - coalesce(album.inherited_overlap, 0) as inherited
      from browse_track_facet_album_counts album full join browse_track_facet_artist_counts artist using (label_id)
    )`,
  ]
  if (!ownTags)
    return [
      ...sources,
      sql`browse_track_facet_counts as materialized (
        select value, album_tag, artist_tag, nullif(inherited, 0) as genre
        from browse_track_group_counts join browse_track_facet_labels using (label_id)
      )`,
    ]
  return [
    ...sources,
    // Keep the narrow membership keys with the deduplicated own tags. The
    // overlap query can join label arrays without sorting them by track ID.
    sql`browse_track_own_facet_rows as (
      select t.album_id, t.artist_group, label_id from track_tag tt
      join browse_release_facet_keys labels on labels.tag_id = tt.tag_id
      join browse_track_facet_labels using (value)
      join browse_track_facet_tracks t on t.id = tt.media_item_id
      where tt.in_browse group by tt.media_item_id, label_id, t.album_id, t.artist_group
    )`,
    // Each own tag value with how many of those tracks lack it at the album
    // or artist level of their group. Also count overlap with inherited
    // tags at Auto using the same join.
    sql`browse_track_own_counts as materialized (
      select own.label_id, count(*) as own,
        count(*) filter (where not matched.album_tag) as without_album,
        count(*) filter (where not matched.artist_tag) as without_artist,
        count(*) filter (where not (matched.album_tag or matched.artist_tag)) as without_either,
        count(*) filter (where (matched.album_tag or (matched.artist_tag and dense.media_item_id is null))
          and own.label_id not in (select label_id from browse_track_sonovault_values)) as inherited_overlap
      from browse_track_own_facet_rows own
      left join browse_track_facet_album_values album using (album_id)
      left join browse_track_facet_artist_values artist using (artist_group)
      left join browse_track_dense_albums dense on dense.media_item_id = own.album_id
      cross join lateral (select coalesce(own.label_id = any(album.tag_values), false) as album_tag,
        coalesce(own.label_id = any(artist.tag_values), false) as artist_tag) matched
      group by own.label_id
    )`,
    // A group with the value at a ticked album or artist level counts all its
    // tracks; otherwise only its tracks that carry the value themselves.
    sql`browse_track_facet_counts as materialized (
      select labels.value, g.album_tag, g.artist_tag,
        nullif(coalesce(g.inherited, 0) + coalesce(o.own, 0) - coalesce(o.inherited_overlap, 0), 0) as genre,
        nullif(coalesce(g.album_tag, 0) + coalesce(o.without_album, 0), 0) as track_album,
        nullif(coalesce(g.artist_tag, 0) + coalesce(o.without_artist, 0), 0) as track_artist,
        g.either as album_artist,
        nullif(coalesce(g.either, 0) + coalesce(o.without_either, 0), 0) as all_levels${includeOwnCounts ? sql`, o.own as track_tag` : sql``}
      from browse_track_group_counts g
      full join browse_track_own_counts o using (label_id)
      join browse_track_facet_labels labels using (label_id)
    )`,
  ]
}

/** The level of a location with one level. */
function singleTagLevel(levels: TagLevels | undefined) {
  const [level, ...others] = levels ?? []
  return others.length ? undefined : level
}

/** The Tracks vocabulary field holding the counts of one tag level. */
const tagLevelFacetFields = {
  track: 'trackTag',
  album: 'albumTag',
  artist: 'artistTag',
} as const

/** The counts column of Tags at a location; Track alone is `trackTag`'s. */
function tagLocationCountColumn(levels: readonly TagLevel[] | undefined) {
  switch (levels?.join(',')) {
    case undefined:
      return 'genre'
    case 'album':
      return 'album_tag'
    case 'artist':
      return 'artist_tag'
    case 'track,album':
      return 'track_album'
    case 'track,artist':
      return 'track_artist'
    case 'album,artist':
      return 'album_artist'
    default:
      return 'all_levels'
  }
}

/** Stored Tracks vocabulary fields of Tags at each combination of levels. */
const tagLevelCombinations: (readonly TagLevel[])[] = [
  ['track', 'album'],
  ['track', 'artist'],
  ['album', 'artist'],
  ['track', 'album', 'artist'],
]
function tagCombinationFacetField(levels: readonly TagLevel[]) {
  return `genre:${levels.join(',')}`
}

/** Stored Tracks vocabulary fields of Has tags at each location (TAGP-16). */
const tagPresenceLocations: TagLevel[][] = [
  ['track'],
  ['album'],
  ['artist'],
  ...tagLevelCombinations.map((levels) => [...levels]),
]
function tagPresenceFacetField(levels: readonly TagLevel[]) {
  return `hasTags:${levels.join(',')}`
}

function trackMusicFacetRows(
  field: BrowseField,
  query: BrowseFacetQuery,
  limit: number | undefined,
  useOwnCount = false,
) {
  // Tags at one level counts what that level's own field counts.
  const count = sql.raw(
    useOwnCount
      ? 'track_tag'
      : field.key === 'albumTag'
        ? 'album_tag'
        : field.key === 'artistTag'
          ? 'artist_tag'
          : tagLocationCountColumn(query.tagLevels),
  )
  const matches = facetValueMatches(field, query)
  return sql`(select ${field.key}::text as field, value, ${count}::int as count
    from browse_track_facet_counts
    where ${count} is not null and value is not null and value <> ''
      ${matches ? sql`and ${matches}` : sql``}
    ${facetOrder(query, limit)})`
}

function isBroadFacetQuery(query: BrowseFacetQuery) {
  return (query.q ?? '').split(/\s+/).every((word) => word.length < 3)
}

function redundantTrackFacetSource(
  query: BrowseFacetQuery,
  standardScope: boolean,
) {
  // Standard autocomplete can consume the full visibility set even when the
  // search is selective. Leave field-specific reads on their selective path.
  const denseSets = standardScope || isBroadFacetQuery(query)
  return sql`redundant_lastfm_tracks as materialized (${redundantLastfmTrackIds(undefined, { denseSets })})`
}
type BrowseFacetOptions = {
  includeLastfmSourceRows?: boolean
  fields?: BrowseField[]
  /** Albums and Films: count archived items, as the list does with Include archived. */
  includeArchived?: boolean
  allowPublished?: boolean
}

export async function listBrowseFacets(
  mediaType: MediaType,
  input: Partial<BrowseFacetQuery> = {},
  options: BrowseFacetOptions = {},
) {
  return (await browseFacetResult(mediaType, input, options)).options
}

export async function browseFacetResult(
  mediaType: MediaType,
  input: Partial<BrowseFacetQuery>,
  options: BrowseFacetOptions,
) {
  const query = BrowseFacetQuerySchema.parse(input)
  const available = options.fields ?? (await listBrowseFields(mediaType))
  const fields = available
    .filter((field) => field.type === 'text' && field.filterable)
    .map((field) =>
      field.key === 'playlist' || field.key === 'collection'
        ? { ...field, label: browseFilterFieldLabel(field.key, available) }
        : field,
    )
  const providerNames = fields.some((field) => field.key === 'provider')
    ? await providerDisplayNames()
    : new Map<string, string>()
  const { rows, published } = await measureRequestPhase('facets', () =>
    facetCache(
      JSON.stringify([mediaType, fields, query, options, [...providerNames]]),
      () => queryBrowseFacets(mediaType, fields, query, options, providerNames),
    ),
  )
  const suggestions = rows
    .map((row) => ({
      ...row,
      // A tag value is its normalized name and a provider value its ID; the
      // label shows the display name.
      label: `${fields.find((field) => field.key === row.field)?.label ?? row.field}: ${
        tagFacetFields.includes(row.field)
          ? formatTagName(row.value)
          : row.field === 'provider'
            ? (providerNames.get(row.value) ?? row.value)
            : row.value
      }`,
    }))
    .sort(compareBrowseFacets)
  return { options: suggestions, published }
}

function facetValueMatches(
  field: BrowseField,
  query: BrowseFacetQuery,
  providerNames?: ReadonlyMap<string, string>,
  value = sql`value`,
) {
  // A key is suggested in whichever notation it is typed.
  const key = field.key === 'musicalKey' ? parseMusicalKey(query.q ?? '') : null
  if (key) return sql`${value} = ${key}`
  const words = (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const matches = words
    .filter(
      (word) =>
        field.key === 'title' ||
        !`${field.label}:`.toLowerCase().includes(word),
    )
    .map((word) => {
      const matches = sql`${value} ilike ${`%${word.replace(/[\\%_]/g, '\\$&')}%`}`
      return field.key === 'provider' && providerNames
        ? providerWordMatch(value, word, matches, providerNames)
        : matches
    })
  return and(...matches)
}

// Limit each field independently so common values never crowd out other fields.
function facetOrder(query: BrowseFacetQuery, limit: number | undefined) {
  return limit === undefined
    ? sql``
    : sql`order by case when lower(value) = ${query.q?.toLowerCase() ?? ''} then 0 else 1 end,
      count desc, value asc limit ${limit}`
}

export function browseFacetRows(
  field: BrowseField,
  source: SQL,
  query: BrowseFacetQuery,
  limit: number | undefined,
  visibility = sql``,
  counting:
    | 'distinctItems'
    | 'uniqueRows'
    | 'deduplicateRows' = 'distinctItems',
  providerNames?: ReadonlyMap<string, string>,
) {
  const search = facetValueMatches(field, query, providerNames)
  const values = sql`from (${source}) values_for_field
    where value is not null and value <> '' ${search ? sql`and ${search}` : sql``} ${visibility}`
  // Music tag rows can overlap through several source tags or credits. Let
  // PostgreSQL deduplicate those item/value pairs before grouping by value.
  const distinctValues =
    counting === 'deduplicateRows'
      ? sql`from (select distinct value, id ${values}) distinct_items`
      : values
  const count =
    counting === 'distinctItems' ? sql`count(distinct id)` : sql`count(*)`
  return sql`(select ${field.key}::text as field, value, ${count}::int as count
    ${distinctValues}
    group by value
    ${facetOrder(query, limit)})`
}

function browseFacetQuery(
  mediaType: MediaType,
  fields: BrowseField[],
  query: BrowseFacetQuery,
  options: {
    includeLastfmSourceRows?: boolean
    includeArchived?: boolean
    fields?: BrowseField[]
    trackVisibility?: SQL
  },
  completeVocabulary = false,
  providerNames?: ReadonlyMap<string, string>,
) {
  const limit = completeVocabulary
    ? undefined
    : facetFieldLimit(query, fields.length)
  const music = mediaType === 'album' || mediaType === 'track'
  const sources: SQL[] = []
  if (mediaType === 'track' && !options.includeLastfmSourceRows) {
    const standardScope = !options.fields && !options.includeArchived
    sources.push(
      options.trackVisibility ??
        redundantTrackFacetSource(query, standardScope),
    )
  }
  const musicFields = music
    ? fields.filter((field) => musicTagFacetFields.includes(field.key))
    : []
  const trackTagFields =
    mediaType === 'track'
      ? fields.filter((field) => field.key === 'trackTag')
      : []
  const countOwnTrackTags =
    !singleTagLevel(query.tagLevels) &&
    musicFields.some((field) => field.key === 'genre')
  // The membership query applies the catalogue scope before grouping credits.
  // Equivalent artist tag sets and own-tag counts work in each live scope.
  const compactArtistProfiles =
    mediaType === 'track' &&
    !completeVocabulary &&
    !options.includeLastfmSourceRows &&
    !options.fields
  // The live Auto and multi-level counts already deduplicate each track's
  // own tags. Reuse those counts instead of joining the catalogue again.
  const reuseOwnTrackTags =
    compactArtistProfiles && countOwnTrackTags && trackTagFields.length > 0
  // Restrict expansion to labels wanted by any of the requested tag fields.
  const matchConditions = [...musicFields, ...trackTagFields].map((field) =>
    facetValueMatches(field, query),
  )
  const matches = or(
    ...matchConditions.map((condition) => condition ?? sql`true`),
  )
  const groupAlbumTags =
    mediaType === 'album' &&
    memberScope(query) &&
    musicFields.length > 0 &&
    !query.tagLevels?.includes('track') &&
    (isBroadFacetQuery(query) || matchConditions.some((match) => !match))
  if (mediaType === 'track' && (musicFields.length || trackTagFields.length)) {
    if (musicFields.length) {
      const condition = matches ? sql`where ${matches}` : sql``
      const artistKeys = sql`select artist_id, value from (${artistTagFacetKeys()}) keys ${condition}`
      sources.push(...musicFacetSources(artistKeys, matches))
      sources.push(
        ...trackMusicFacetSources(
          options.includeLastfmSourceRows,
          countOwnTrackTags,
          query,
          reuseOwnTrackTags,
          compactArtistProfiles,
        ),
      )
    } else sources.push(releaseFacetKeysSource(matches))
  } else if (mediaType === 'album' && musicFields.length) {
    const scope = catalogScopeCondition(sql`m.id`, sql`m.in_library`, query)
    const artistScope = options.includeArchived
      ? scope
      : sql`${scope} and m.metadata->>'legacyHidden' is distinct from 'true'`
    // Wide catalogue scans can match enough distinct profile lists for the
    // grouping and re-expansion to cost more than reading the profiles directly.
    const groupArtistProfiles =
      memberScope(query) &&
      !isBroadFacetQuery(query) &&
      matchConditions.every(Boolean)
    sources.push(
      ...(groupAlbumTags
        ? albumMusicFacetSources(artistScope, matches)
        : musicFacetSources(
            albumArtistTagFacetKeys(matches, artistScope, groupArtistProfiles),
            matches,
          )),
    )
  }
  const queries = fields.map((field) => {
    if (!completeVocabulary && unsuggestedTagPresence(field, query))
      return noFacetRows(field)
    const musicTagFacet = music && musicTagFacetFields.includes(field.key)
    if (groupAlbumTags && musicTagFacet)
      return albumMusicFacetCounts(field, query, limit)
    const trackLevels =
      mediaType === 'track' && field.key === 'genre'
        ? query.tagLevels
        : undefined
    if (
      mediaType === 'track' &&
      musicTagFacet &&
      singleTagLevel(trackLevels) !== 'track'
    )
      return trackMusicFacetRows(field, query, limit)
    const trackTagFacet =
      mediaType === 'track' &&
      (field.key === 'trackTag' || singleTagLevel(trackLevels) === 'track')
    if (trackTagFacet && reuseOwnTrackTags)
      return trackMusicFacetRows(field, query, limit, true)
    const storedSource =
      musicTagFacet && !trackTagFacet
        ? albumTagFacetRows(
            field.key,
            query.tagLevels,
            options.includeArchived,
            query,
          )
        : trackTagFacet
          ? sql`${trackTagFacetRows} and ${catalogScopeCondition(sql`media_item.id`, sql`media_item.in_library`, query, 'track')}`
          : textRows(field.key, mediaType, {
              includeArchived: options.includeArchived,
              normalizeTags: true,
              rollUpTags: true,
              scope: query,
              tagLevels: query.tagLevels,
            })
    // The stored vocabulary is invalidated by playlist_item changes. Public
    // snapshots and their resolved identities can change without that table.
    const publicSource =
      music && field.key === 'playlist' && !completeVocabulary
        ? publicPlaylistBrowseRows(
            mediaType,
            facetValueMatches(field, query, undefined, sql`p.name`),
          )
        : undefined
    const source = publicSource
      ? sql`${storedSource} union all select media_item.id, member.value
        from (${publicSource}) member join media_item on media_item.id = member.id
        where media_item.media_type = ${mediaType}
          ${options.includeArchived ? sql`` : sql`and media_item.metadata->>'legacyHidden' is distinct from 'true'`}
          and ${catalogScopeCondition(sql`media_item.id`, sql`media_item.in_library`, query, mediaType === 'track' ? 'track' : undefined)}`
      : storedSource
    // Choosing the Last.fm source explicitly includes its retained source rows.
    const visibility =
      mediaType !== 'track' || options.includeLastfmSourceRows
        ? sql``
        : field.key === 'source'
          ? sql`and (value = ${trackSourceLabels.lastfm} or id not in (select id from redundant_lastfm_tracks))`
          : sql`and id not in (select id from redundant_lastfm_tracks)`
    const uniqueValuePerItem =
      field.key === 'title' ||
      isTagPresenceField(field.key) ||
      (mediaType === 'track'
        ? ['album', 'albumLink', 'hasTrackTags', 'spotifyMatch'].includes(
            field.key,
          )
        : ['source', 'edition'].includes(field.key) ||
          (mediaType === 'film' && field.key === 'identification'))
    return browseFacetRows(
      field,
      source,
      query,
      limit,
      options.includeLastfmSourceRows && mediaType === 'track'
        ? sql`and id in (select media_item_id from library_track)`
        : visibility,
      musicTagFacet ||
        trackTagFacet ||
        (mediaType === 'album' && field.key === 'playlist') ||
        (compactArtistProfiles &&
          isBroadFacetQuery(query) &&
          !uniqueValuePerItem)
        ? 'deduplicateRows'
        : uniqueValuePerItem
          ? 'uniqueRows'
          : 'distinctItems',
      providerNames,
    )
  })
  // The stored vocabulary also holds Has tags at each location.
  const hasTags = fields.find((field) => field.key === 'hasTags')
  if (completeVocabulary && mediaType === 'track' && hasTags)
    for (const levels of tagPresenceLocations)
      queries.push(
        browseFacetRows(
          { ...hasTags, key: tagPresenceFacetField(levels) },
          textRows('hasTags', 'track', { scope: query, tagLevels: levels }),
          query,
          limit,
          sql`and id not in (select id from redundant_lastfm_tracks)`,
          'uniqueRows',
        ),
      )
  // The stored vocabulary also holds Tags at each combination of levels.
  if (
    completeVocabulary &&
    mediaType === 'track' &&
    fields.some((field) => field.key === 'genre')
  )
    for (const levels of tagLevelCombinations) {
      const count = sql.raw(tagLocationCountColumn(levels))
      queries.push(sql`(select ${tagCombinationFacetField(levels)}::text as field,
        value, ${count}::int as count from browse_track_facet_counts
        where ${count} is not null and value is not null and value <> '')`)
    }
  const withSources = sources.length
    ? sql`with ${sql.join(sources, sql`, `)}`
    : sql``
  return sql`${withSources} ${sql.join(queries, sql` union all `)}`
}

/** TAGP-16: a tag presence field the typed text does not name. */
function unsuggestedTagPresence(field: BrowseField, query: BrowseFacetQuery) {
  return (
    isTagPresenceField(field.key) &&
    !suggestsTagPresence(
      field.label,
      (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean),
    )
  )
}

function noFacetRows(field: BrowseField) {
  return sql`(select ${field.key}::text as field, ''::text as value, 0 as count where false)`
}

function facetFieldLimit(query: BrowseFacetQuery, fieldCount: number) {
  return Math.min(
    query.limitPerField,
    Math.max(1, Math.floor(1000 / fieldCount)),
  )
}

function facetVocabularyBuild(
  library: MediaType,
  fields: BrowseField[],
  trackVisibility?: SQL,
) {
  // Store the exact order as a rank so long labels need no B-tree text key.
  return sql`select field,
  row_number() over (partition by field order by count desc, value asc) as rank, value, count
  from (${browseFacetQuery(library, fields, BrowseFacetQuerySchema.parse({}), { trackVisibility }, true)}) facet`
}

function facetVocabulary(library: MediaType, fields: BrowseField[]) {
  const build = facetVocabularyBuild(library, fields)
  const checksum = checksumJson(dialect.sqlToQuery(build))
  // Earlier Workers do not consume the title journal when they publish.
  const version = library === 'track' ? `title-overlay:${checksum}` : checksum
  return {
    library,
    build,
    // Readers must share the database role and counting rules of the builder.
    builder: sql`current_user || ':' || ${version}::text`,
    dirty: sql.raw(`${library}_facet_dirty`),
    state: sql.raw(`${library}_facet_state`),
    value: sql.raw(`${library}_facet_value`),
    ready: sql.raw(`ready_${library}_facet_vocabulary`),
    lock: `:${library}_facet_vocabulary`,
  }
}

type FacetVocabulary = ReturnType<typeof facetVocabulary>
const trackVocabularyFields = trackBrowseFields.filter(
  (field) => field.type === 'text' && field.filterable,
)
const trackFacetVocabulary = facetVocabulary('track', trackVocabularyFields)
const maxTrackTitleFacetDelta = 128
const trackTagVocabularyFields = [...musicTagFacetFields, 'trackTag']
const trackMaintenanceVisibility = sql`redundant_lastfm_tracks as materialized (
  select id from pg_temp.track_facet_visibility
)`
// Each statement owns distinct fields. Keeping Tags together also preserves
// the vocabulary for every combination of tag locations.
const trackMaintenanceFacetBuilds = [
  trackVocabularyFields.filter((field) =>
    trackTagVocabularyFields.includes(field.key),
  ),
  trackVocabularyFields.filter((field) => field.key === 'provider'),
  trackVocabularyFields.filter(
    (field) =>
      field.key !== 'provider' && !trackTagVocabularyFields.includes(field.key),
  ),
].map((fields) =>
  facetVocabularyBuild('track', fields, trackMaintenanceVisibility),
)

function mediaFacetVocabulary(
  library: 'album' | 'film',
  fields: BrowseField[],
) {
  // Providers can share a key. Its counts are stored once, while each field
  // descriptor still applies its own label and limit when read.
  const distinctFields = [
    ...new Map(fields.map((field) => [field.key, field])).values(),
  ]
  return facetVocabulary(library, distinctFields)
}

function compatibleFacetVocabulary({ state, builder }: FacetVocabulary) {
  return sql`exists (
    select 1 from ${state} where singleton and ready and builder = ${builder}
  )`
}

function canOverlayTrackTitleFacets(vocabulary: FacetVocabulary) {
  // An album can be linked after a journaled title edit starts.
  return sql`${compatibleFacetVocabulary(vocabulary)}
    and not exists (select 1 from ${trackFacetBlockingDirty})
    and (
      with pending as materialized (
        select media_item_id from ${trackFacetTitleDelta} limit ${maxTrackTitleFacetDelta + 1}
      )
      select case when (select count(*) from pending) between 1 and ${maxTrackTitleFacetDelta}
        then not exists (
          select 1 from (select distinct media_item_id from pending) edited
          where exists (
            select 1 from album a where a.media_item_id = edited.media_item_id offset 0
          )
        ) else false end
    )`
}

function readTrackTitleFacetOverlay(
  field: BrowseField,
  query: BrowseFacetQuery,
  limit: number,
  vocabulary: SQL,
) {
  const text = query.q?.toLowerCase() ?? ''
  const matches = facetValueMatches(field, query)
  const wanted = matches ? sql`and ${matches}` : sql``
  // Keep the saved ranking for unaffected titles. Check exact matches
  // separately so a typed title does not require sorting the whole field.
  const exact = text
    ? sql`union all select value, count from (
        select value, count from ${vocabulary} v
        where field = 'title' ${wanted}
          and md5(lower(value)) = md5(${text}::text) and lower(value) = ${text}
          and not exists (select 1 from changes c where c.value = v.value)
        order by rank limit ${limit}
      ) exact`
    : sql``
  return sql`(with changes as materialized (
    select value, sum(shift)::int as shift from ${trackFacetTitleDelta}
    where true ${wanted}
    group by value having sum(shift) <> 0
  ), changed as (
    select c.value, coalesce((select count from ${vocabulary} v
      where field = 'title' and md5(v.value) = md5(c.value) and v.value = c.value), 0) + c.shift as count
    from changes c
  ), unchanged as (
    select value, count from (
      select value, count from ${vocabulary} v
      where field = 'title' ${wanted} and lower(value) <> ${text}
        and not exists (select 1 from changes c where c.value = v.value)
      order by rank limit ${limit}
    ) ranked
    ${exact}
  )
  select 'title'::text as field, value, count
  from (select * from changed union all select * from unchanged) candidates
  where count > 0 ${facetOrder(query, limit)})`
}

/**
 * Album fields whose suggestions are counted live when a Tag location is set;
 * the Tracks vocabulary stores them at every location.
 */
function liveTagLocationField(library: MediaType, key: string) {
  return library === 'album' && (key === 'genre' || key === 'hasTags')
}

// Snapshots change independently of the stored vocabulary. Recount only
// matching snapshot names, including same-name imports in the same read.
// The published vocabulary can predate an edit to one of those imports.
function readPlaylistFacetOverlay(
  library: 'album' | 'track',
  field: BrowseField,
  query: BrowseFacetQuery,
  limit: number,
  ranked: (restriction: SQL) => SQL,
) {
  const names = facetValueMatches(field, query, undefined, sql`p.name`)
  const imported =
    library === 'album'
      ? albumPlaylistRows(sql`p.name = n.value`)
      : sql`select pi.media_item_id as id from playlist p
          join playlist_item pi on pi.playlist_id = p.id
          where p.kind = 'playlist' and p.name = n.value`
  const unchanged = ranked(
    sql`and value not in (select value from snapshot_names)`,
  )
  return sql`(with snapshot_members as materialized (
    ${publicPlaylistBrowseRows(library, names)}
  ), snapshot_names as materialized (
    select distinct value from snapshot_members where value <> ''
  ), changed as (
    select member.value, count(distinct member.id)::int as count
    from (
      select id, value from snapshot_members where value <> ''
      union all
      select i.id, n.value from snapshot_names n
        cross join lateral (${imported} offset 0) i
    ) member join media_item on media_item.id = member.id
    where exists (select 1 from snapshot_names) and media_item.media_type = ${library}
      and media_item.in_library and ${unarchivedMedia}
      ${library === 'track' ? sql`and ${nonredundantTrackRow}` : sql``}
    group by member.value
  )
  select * from (
    select 'playlist'::text as field, value, count from changed
    union all ${unchanged}
  ) candidates ${facetOrder(query, limit)})`
}

function readFacetVocabularyQuery(
  vocabulary: FacetVocabulary,
  fields: BrowseField[],
  query: BrowseFacetQuery,
  providerNames: ReadonlyMap<string, string>,
  mode: 'current' | 'titleOverlay' | 'published' = 'current',
) {
  const useTitleOverlay = mode === 'titleOverlay'
  const { state, value, dirty, ready } = vocabulary
  const limit = facetFieldLimit(query, fields.length)
  // A request that already sees an active lease or a maintenance-only state
  // can skip the foreground claim. The live query still reads current rows.
  const skipForegroundRefresh =
    vocabulary.library === 'album' && isBroadFacetQuery(query)
      ? sql`, case when ready then false else exists (
        select 1 from ${state} where singleton
        and (maintenance_only or retry_after > statement_timestamp())
      ) end as skip_foreground_refresh`
      : sql``
  const titleOverlayReady =
    vocabulary.library === 'track' && mode === 'current'
      ? sql`, case when ready then false
          else ${canOverlayTrackTitleFacets(vocabulary)} end as title_overlay_ready`
      : sql``
  const generationReady = useTitleOverlay
    ? canOverlayTrackTitleFacets(vocabulary)
    : mode === 'published'
      ? compatibleFacetVocabulary(vocabulary)
      : sql`${compatibleFacetVocabulary(vocabulary)} and not exists (select 1 from ${dirty})`
  const published =
    mode === 'published'
      ? sql`, ready and exists (select 1 from ${dirty}) as published`
      : sql``
  const facets = fields.map((field) => {
    if (unsuggestedTagPresence(field, query)) return noFacetRows(field)
    if (useTitleOverlay && field.key === 'title')
      return readTrackTitleFacetOverlay(field, query, limit, value)
    // Album tag locations change only Tags and Has tags. Count those live
    // when a location is selected, using the limit of the full suggestion list.
    if (liveTagLocationField(vocabulary.library, field.key) && query.tagLevels)
      return sql`(${browseFacetQuery(vocabulary.library, [field], { ...query, limitPerField: limit }, {})})`
    const priority = query.q
      ? sql`case when lower(value) = ${query.q.toLowerCase()} then 0 else 1 end, `
      : sql``
    const matches = facetValueMatches(field, query, providerNames)
    // TTAG-29: Tags at a location reads the counts stored for it.
    const levels =
      vocabulary.library === 'track' && field.key === 'genre'
        ? query.tagLevels
        : undefined
    const single = singleTagLevel(levels)
    const presenceLevels =
      vocabulary.library === 'track' && field.key === 'hasTags'
        ? query.tagLevels
        : undefined
    const stored = presenceLevels
      ? tagPresenceFacetField(presenceLevels)
      : !levels
        ? field.key
        : single
          ? tagLevelFacetFields[single]
          : tagCombinationFacetField(levels)
    const ranked = (
      restriction = sql``,
    ) => sql`(select ${field.key}::text as field, value, count from ${value}
      where field = ${stored}
        ${matches ? sql`and ${matches}` : sql``} ${restriction}
      order by ${priority}rank limit ${limit})`
    if (vocabulary.library !== 'film' && field.key === 'playlist')
      return readPlaylistFacetOverlay(
        vocabulary.library,
        field,
        query,
        limit,
        ranked,
      )
    return ranked()
  })
  return sql`with ${ready} as materialized (
      select ${generationReady} as ready
    )
    select ready, case when ready
      then coalesce((select jsonb_agg(facet) from (${sql.join(facets, sql` union all `)}) facet), '[]'::jsonb)
      else '[]'::jsonb end as rows ${skipForegroundRefresh} ${titleOverlayReady} ${published}
    from ${ready}`
}

const foregroundFacetBudget = 5_000
const trackLiveFacetBudget = 20_000
const trackMaintenanceFacetBudget = 360_000
const trackMaintenanceFacetStatementBudget = 110_000
// A failed Tracks rebuild keeps its lease past the next five-minute tick.
// Publishing a generation releases the lease on the ordinary short retry.
const trackMaintenanceFacetLeaseSeconds = 900
const FacetClaimSchema = z.object({ lease: z.string() })
const FacetRefreshErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
})

function facetRefreshError(error: unknown) {
  const cause = error instanceof Error ? (error.cause ?? error) : error
  const parsed = FacetRefreshErrorSchema.safeParse(cause)
  if (parsed.success) return parsed.data
}

async function claimFacetRefresh(
  { library, state, dirty, builder }: FacetVocabulary,
  maintenance: boolean,
) {
  const stale = sql`(not ${state}.ready or ${state}.builder <> ${builder}
    or exists (select 1 from ${dirty}))`
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local lock_timeout = '100ms'`)
    const result = await tx.execute(
      maintenance
        ? sql`update ${state}
          set retry_after = statement_timestamp() + make_interval(secs =>
            ${library === 'track' ? trackMaintenanceFacetLeaseSeconds : 120})
          where singleton and retry_after <= statement_timestamp() and ${stale}
          returning retry_after::text as lease, maintenance_only`
        : sql`insert into ${state} (singleton, builder, retry_after)
          select true, ${builder}, statement_timestamp() + interval '30 seconds'
          where not exists (select 1 from ${state}
            where singleton and (maintenance_only or retry_after > statement_timestamp()))
          on conflict (singleton) do update set retry_after = excluded.retry_after
          where not ${state}.maintenance_only
            and ${state}.retry_after <= statement_timestamp()
            and ${stale}
          returning retry_after::text as lease`,
    )
    const row = result.rows[0]
    return row ? FacetClaimSchema.parse(row).lease : undefined
  })
}

async function deferFacetRefreshToMaintenance(state: SQL, lease: string) {
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '100ms'`)
      await tx.execute(sql`update ${state}
        set maintenance_only = true, retry_after = clock_timestamp()
        where singleton and retry_after = ${lease}::timestamptz`)
    })
  } catch (error) {
    if (!canReadDatabaseWithoutCache(error)) throw error
  }
}

async function refreshFacetVocabulary(
  vocabulary: FacetVocabulary,
  maintenance = false,
): Promise<boolean> {
  const { library, state, dirty, value, build, builder, lock } = vocabulary
  const expired = new Error('Facet refresh exceeded its budget')
  let lease: string | undefined
  try {
    lease = await claimFacetRefresh(vocabulary, maintenance)
    if (!lease) return false
    const claimed = sql`singleton and retry_after = ${lease}::timestamptz`
    const started = performance.now()
    const scheduledTracks = maintenance && library === 'track'
    const budget = scheduledTracks
      ? trackMaintenanceFacetBudget
      : maintenance
        ? 60_000
        : foregroundFacetBudget
    const deadline = started + budget
    return await db.transaction(
      async (tx) => {
        const guard =
          await tx.execute(sql`select set_config('lock_timeout', '100ms', true),
        set_config('jit', 'off', true),
        pg_try_advisory_xact_lock(hashtextextended(current_schema() || ${lock}, 0))
          and exists (select 1 from ${state} where ${claimed}) as ready`)
        if (!z.object({ ready: z.boolean() }).parse(guard.rows[0]).ready)
          return false

        async function executeWithinBudget(statement: SQL) {
          const remaining = Math.floor(deadline - performance.now())
          if (remaining <= 0) throw expired
          const timeout = scheduledTracks
            ? Math.min(remaining, trackMaintenanceFacetStatementBudget)
            : remaining
          await tx.execute(
            sql`select set_config('statement_timeout', ${`${timeout}ms`}, true)`,
          )
          await tx.execute(statement)
        }

        const compactTitles =
          scheduledTracks &&
          z
            .object({ eligible: z.boolean() })
            .parse(
              (
                await tx.execute(
                  sql`select ${canOverlayTrackTitleFacets(vocabulary)} as eligible`,
                )
              ).rows[0],
            ).eligible
        // Claim visible markers before the build so concurrent writers skip them.
        // Later commits still leave their own markers to invalidate this snapshot.
        await executeWithinBudget(sql`delete from ${dirty} where transaction_id in (
        select transaction_id from ${dirty} for update skip locked)`)
        if (compactTitles) {
          await executeWithinBudget(sql`create temporary table pg_temp.track_facet_repaired_titles
            on commit drop as
            with changes as (
              select value, sum(shift)::int as shift from ${trackFacetTitleDelta}
              group by value having sum(shift) <> 0
            ), repaired as (
              select coalesce(v.value, c.value) as value,
                coalesce(v.count, 0) + coalesce(c.shift, 0) as count
              from (select value, count from ${value} where field = 'title') v
              full join changes c using (value)
            )
            select value, count, row_number() over (order by count desc, value asc) as rank
            from repaired where count > 0`)
          await executeWithinBudget(
            sql`delete from ${value} where field = 'title'`,
          )
          await executeWithinBudget(sql`insert into ${value} (field, rank, value, count)
            select 'title', rank, value, count from pg_temp.track_facet_repaired_titles`)
        }
        // A publication consumes only the journal entries visible to its
        // repeatable-read snapshot, including when it rebuilds every field.
        if (library === 'track') {
          await executeWithinBudget(sql`delete from ${trackFacetBlockingDirty} where transaction_id in (
            select transaction_id from ${trackFacetBlockingDirty} for update skip locked)`)
          await executeWithinBudget(sql`delete from ${trackFacetTitleDelta}`)
        }
        if (!compactTitles) {
          // The scheduled batches share visibility from this same snapshot.
          if (scheduledTracks)
            await executeWithinBudget(sql`create temporary table pg_temp.track_facet_visibility
              on commit drop as ${redundantLastfmTrackIdsForMaintenance()}`)
          await executeWithinBudget(sql`delete from ${value}`)
          for (const batch of scheduledTracks
            ? trackMaintenanceFacetBuilds
            : [build])
            await executeWithinBudget(
              sql`insert into ${value} (field, rank, value, count) ${batch}`,
            )
        }
        const tookTooLong = performance.now() - started >= foregroundFacetBudget
        await executeWithinBudget(sql`update ${state} set ready = true,
        builder = ${builder}, retry_after = clock_timestamp() + interval '5 seconds',
        maintenance_only = maintenance_only or ${tookTooLong}
        where ${claimed}`)
        return true
      },
      { isolationLevel: 'repeatable read' },
    )
  } catch (error) {
    const failure = facetRefreshError(error)
    if (
      !maintenance &&
      lease &&
      (error === expired ||
        (failure?.code === '57014' &&
          failure.message.includes('statement timeout')))
    )
      await deferFacetRefreshToMaintenance(state, lease)
    // The optional claim column may be absent during a rolling upgrade.
    if (
      error === expired ||
      (!lease && failure?.code === '42703') ||
      canReadDatabaseWithoutCache(error)
    )
      return false
    throw error
  }
}

/** Refresh an already requested vocabulary outside the foreground latency budget. */
export async function refreshTrackFacetVocabularyForMaintenance(): Promise<boolean> {
  return refreshFacetVocabulary(trackFacetVocabulary, true)
}

export async function refreshAlbumFacetVocabularyForMaintenance(): Promise<boolean> {
  const fields = (await listBrowseFields('album')).filter(
    (field) => field.type === 'text' && field.filterable,
  )
  return refreshFacetVocabulary(mediaFacetVocabulary('album', fields), true)
}

export async function refreshFilmFacetVocabularyForMaintenance(): Promise<boolean> {
  const fields = (await listBrowseFields('film')).filter(
    (field) => field.type === 'text' && field.filterable,
  )
  return refreshFacetVocabulary(mediaFacetVocabulary('film', fields), true)
}

async function executeFacetQuery(
  statement: SQL,
  skipCompilation: boolean,
  liveTracks = false,
) {
  if (!skipCompilation) return db.execute(statement)
  return db.transaction(
    async (tx) => {
      await tx.execute(
        liveTracks
          ? sql`select set_config('jit', 'off', true),
            set_config('statement_timeout', least(${trackLiveFacetBudget},
              nullif((select setting::int from pg_settings where name = 'statement_timeout'), 0))::text, true)`
          : sql`set local jit = off`,
      )
      return tx.execute(statement)
    },
    { accessMode: 'read only' },
  )
}

async function readFacetsFromVocabulary(
  vocabulary: FacetVocabulary,
  fields: BrowseField[],
  query: BrowseFacetQuery,
  providerNames: ReadonlyMap<string, string>,
  allowPublished: boolean,
) {
  const statement = readFacetVocabularyQuery(
    vocabulary,
    fields,
    query,
    providerNames,
  )
  const broad = isBroadFacetQuery(query)
  // The vocabulary read embeds live Tags SQL when an Album location is set.
  // Its plan can compile even when the snapshot check skips that branch.
  const liveAlbumTags =
    vocabulary.library === 'album' && Boolean(query.tagLevels)
  const read = async () =>
    CachedFacetsSchema.parse(
      (await executeFacetQuery(statement, liveAlbumTags)).rows[0],
    )
  try {
    const result = await measureRequestPhase('facetRead', read)
    if (result.ready) return result
    // The scheduled Film build owns the write work. A cold or dirty
    // suggestion can answer from the current Film rows immediately.
    if (vocabulary.library === 'film') return
    if (result.title_overlay_ready) {
      const overlay = await measureRequestPhase('facetTitleOverlay', async () =>
        CachedFacetsSchema.parse(
          (
            await executeFacetQuery(
              readFacetVocabularyQuery(
                vocabulary,
                fields,
                query,
                providerNames,
                'titleOverlay',
              ),
              true,
            )
          ).rows[0],
        ),
      )
      // Recheck the generation and journal in the same snapshot as the rows.
      if (overlay.ready) return overlay
      // Maintenance can publish between the eligibility check and overlay read.
      const published = await measureRequestPhase('facetRead', read)
      if (published.ready) return published
    }
    // A dirty generation remains available during the scheduler's atomic
    // replacement. Check compatibility and read its rows in one snapshot.
    if (allowPublished && vocabulary.library === 'track') {
      const saved = await measureRequestPhase('facetRead', async () =>
        CachedFacetsSchema.parse(
          (
            await executeFacetQuery(
              readFacetVocabularyQuery(
                vocabulary,
                fields,
                query,
                providerNames,
                'published',
              ),
              true,
            )
          ).rows[0],
        ),
      )
      if (saved.ready) return saved
    }
    // Selective queries can use indexed live rows until a broad query builds the vocabulary.
    if (
      broad &&
      !result.skip_foreground_refresh &&
      (await measureRequestPhase('facetBuild', () =>
        refreshFacetVocabulary(vocabulary),
      ))
    ) {
      const refreshed = await measureRequestPhase('facetRead', read)
      if (refreshed.ready) return refreshed
    }
  } catch (error) {
    if (!canReadDatabaseWithoutCache(error)) throw error
  }
}

async function queryBrowseFacets(
  mediaType: MediaType,
  fields: BrowseField[],
  query: BrowseFacetQuery,
  options: BrowseFacetOptions,
  providerNames: ReadonlyMap<string, string>,
) {
  if (!fields.length) return { rows: [], published: false }
  const vocabulary =
    !options.includeArchived &&
    !options.fields &&
    memberScope(query, mediaType === 'track' ? 'track' : undefined)
      ? mediaType === 'track' && !options.includeLastfmSourceRows
        ? trackFacetVocabulary
        : mediaType !== 'track'
          ? mediaFacetVocabulary(mediaType, fields)
          : undefined
      : undefined
  const cached = vocabulary
    ? await readFacetsFromVocabulary(
        vocabulary,
        fields,
        query,
        providerNames,
        options.allowPublished === true,
      )
    : undefined
  const rows =
    cached?.rows ??
    (await measureRequestPhase('facetLive', async () => {
      const statement = browseFacetQuery(
        mediaType,
        fields,
        query,
        options,
        false,
        providerNames,
      )
      // Album requests across the standard fields can compile costly tag and
      // playlist branches even when some fields have selective terms.
      const broad = isBroadFacetQuery(query)
      const liveTracks =
        mediaType === 'track' &&
        !options.fields &&
        !options.includeLastfmSourceRows
      const skipCompilation =
        (mediaType === 'album' && (broad || !options.fields)) ||
        (mediaType === 'film' && broad && !options.fields) ||
        liveTracks
      try {
        const result = await executeFacetQuery(
          statement,
          skipCompilation,
          liveTracks,
        )
        return z.array(FacetRowSchema).parse(result.rows)
      } catch (error) {
        const failure = facetRefreshError(error)
        if (
          liveTracks &&
          failure?.code === '57014' &&
          failure.message.includes('statement timeout')
        )
          throw new ServerError({
            statusCode: 503,
            message: 'Track suggestions took too long',
            cause: error,
          })
        throw error
      }
    }))
  // A tag with subtags is counted over all of them; say how many there are.
  const subtags = await visibleSubtagCounts(
    mediaType === 'track' ? 'album' : mediaType,
    [
      ...new Set(
        rows
          .filter((row) => tagFacetFields.includes(row.field))
          .map((row) => row.value),
      ),
    ],
  )
  const withSubtags = rows.map((row) => {
    const count = tagFacetFields.includes(row.field)
      ? subtags.get(row.value)
      : undefined
    return count === undefined ? row : { ...row, subtags: count }
  })
  return { rows: withSubtags, published: cached?.published === true }
}
