import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { BrowseField } from '@repo/schemas/browse'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
import type { db } from '@/lib/db'
import { albumPlaylistRows, textElements, textRows } from './browse-expressions'
import { artistTagLabels, creditedArtistProfiles } from './music-tags'

/**
 * The searchable text of a library item (docs: stored Browse search rows):
 * one `(id, field, value)` row per distinct non-empty value of every text
 * field a Browse search word is matched against, as `browseTextSearchIds`
 * (browse.ts) matches it. This is the only definition of an item's stored
 * search rows: the render writes it, the drift check compares with it and a
 * search derives it live for marked items.
 */

/** The media types whose library items have stored search rows. */
export const BrowseSearchMediaTypeSchema = z.enum(['album', 'track'])
export type BrowseSearchMediaType = z.infer<typeof BrowseSearchMediaTypeSchema>
export const browseSearchMediaTypes = BrowseSearchMediaTypeSchema.options

/**
 * The media types whose Browse searches read the stored rows. The others are
 * rendered and checked, but their searches read `browseTextSearchIds`.
 */
const storedSearchReaders: ReadonlySet<BrowseSearchMediaType> = new Set([
  'album',
  'track',
])

/**
 * Every key under `media_item.metadata->'browse'` is stored as this prefix
 * and the key, whichever plugins the rendering process has loaded, so a
 * browse key never shares a stored field with a built-in field.
 */
const browseKeyPrefix = 'browse:'

/**
 * Album fields whose values are read by a `textRows` branch of their own (or
 * by the artist tag branch of `browseTextSearchIds`), stored under the key.
 */
const albumOwnFields = new Set([
  'title',
  'artist',
  'albumTag',
  'artistTag',
  'playlist',
  'collection',
  'source',
  'provider',
])
/** `textRows` reads `keyword` of an album as its album tags. */
const albumFieldAliases: ReadonlyMap<string, string> = new Map([
  ['keyword', 'albumTag'],
])
/**
 * Album keys `textRows` and `valueExpression` read from somewhere other than
 * the browse key of the same name, with no stored rows. A search on one of
 * them cannot be answered from stored rows.
 */
const albumUnstoredKeys = new Set([
  'summary',
  'director',
  'actor',
  'writer',
  'watched',
  'identification',
  'genre',
  'edition',
  'hasTags',
  'hasAlbumTags',
  'hasArtistTags',
  'ratingMetacriticValue',
  'ratingMetacriticVotes',
])

function albumFieldKey(key: string): string | undefined {
  if (albumOwnFields.has(key)) return key
  const alias = albumFieldAliases.get(key)
  if (alias) return alias
  if (albumUnstoredKeys.has(key)) return undefined
  return browseKeyPrefix + key
}

/**
 * The track fields a search reads, as `browseTextSearchFields` keeps them,
 * each stored under its key. Tracks have no browse keys.
 */
const trackFields = new Set([
  'title',
  'artist',
  'album',
  'playlist',
  'trackTag',
  'albumTag',
  'artistTag',
  'source',
  'spotifyMatch',
  'albumLink',
])

function trackFieldKey(key: string): string | undefined {
  return trackFields.has(key) ? key : undefined
}

const fieldKeys: Record<
  BrowseSearchMediaType,
  (key: string) => string | undefined
> = { album: albumFieldKey, track: trackFieldKey }

/**
 * The stored `field` keys a search reads for `searched`, the fields
 * `browseTextSearchFields` (browse.ts) keeps for the request. Undefined when
 * one of them has no stored rows; such a search reads `browseTextSearchIds`.
 */
export function browseSearchFieldKeys(
  mediaType: BrowseSearchMediaType,
  searched: readonly BrowseField[],
): string[] | undefined {
  const keys = new Set<string>()
  for (const field of searched) {
    const key = fieldKeys[mediaType](field.key)
    if (key === undefined) return undefined
    keys.add(key)
  }
  return [...keys]
}

/** What a Browse search reads its stored rows with. */
export type StoredBrowseSearch = {
  mediaType: BrowseSearchMediaType
  /** The stored `field` keys of the searched fields. */
  keys: string[]
  /**
   * Whether library items of the type were marked when the request began:
   * their rows are then derived live, in the `browseSearchLiveTable` CTE.
   */
  marked: boolean
}

/**
 * At most this many marks of library items of the searched type are derived
 * live; with more, a search reads `browseTextSearchIds`, so a bulk write is
 * never slower to search than before stored rows. Each marked track added
 * about 54 blocks to a two-word search of 40,000 synthetic tracks, which met
 * the per-field search's 90,000 at about 1,300 marks; the cap is half that.
 */
export const browseSearchMarkCap = 650

/** A database handle that can run a statement. */
type Reader = Pick<typeof db, 'execute'>

const MarkCountSchema = z.object({ marks: z.number().int().nonnegative() })

// A direct join costs less than per-Album index lookups on modest queues.
const albumSearchQueueSampleLimit = 8_192

/** Small queues can be read directly. Large ones probe the mark index for
 * library albums so unrelated Track marks never fill the derivation's ID array.
 */
function albumSearchMarks(): SQL {
  // OFFSET keeps the large-queue branch on indexed lookups for the candidate albums.
  return sql`with large_queue as materialized (
      select count(*) = ${albumSearchQueueSampleLimit} as large
      from (select 1 from browse_search_dirty limit ${albumSearchQueueSampleLimit}) sampled_marks
    )
    select d.media_item_id from browse_search_dirty d
    join media_item m on m.id = d.media_item_id
    where not (select large from large_queue) and m.media_type = 'album' and m.in_library
    union all
    select d.media_item_id from media_item m
    cross join lateral (
      select media_item_id from browse_search_dirty where media_item_id = m.id offset 0
    ) d
    where (select large from large_queue) and m.media_type = 'album' and m.in_library`
}

/**
 * The marks of library items of the type, counted up to `cap + 1`. A repeated
 * mark of one item counts again, which only moves the choice to the per-field
 * search sooner.
 */
async function countMarks(
  database: Reader,
  mediaType: BrowseSearchMediaType,
  cap: number,
) {
  const marks =
    mediaType === 'album'
      ? sql`select 1 from (${albumSearchMarks()}) album_marks`
      : sql`select 1 from browse_search_dirty d
          join media_item m on m.id = d.media_item_id
          where m.media_type = ${storedMediaTypes[mediaType]} and m.in_library`
  const result = await database.execute(sql`select count(*)::int as marks from (
      ${marks} limit ${cap + 1}
    ) marked`)
  return MarkCountSchema.parse(result.rows[0]).marks
}

/**
 * Whether a Browse search reads stored rows, and how: a search of a covered
 * media type whose reader is enabled (`storedSearchReaders`) in the library
 * scope (both library branches of `catalogScopeCondition` require
 * `in_library`, and only library items have rows) whose searched fields, as
 * `browseTextSearchFields` (browse.ts) keeps them, all have stored rows, and
 * with at most `cap` marks of its type. Undefined otherwise: the search then
 * reads `browseTextSearchIds`. The only place that chooses between the two,
 * and the only place that counts marks: one request reads one shape in all
 * its statements.
 */
export async function storedBrowseSearch(
  database: Reader,
  mediaType: string,
  query: Pick<CatalogScopeQuery, 'libraryScope'>,
  searched: readonly BrowseField[],
  cap = browseSearchMarkCap,
): Promise<StoredBrowseSearch | undefined> {
  const covered = BrowseSearchMediaTypeSchema.safeParse(mediaType)
  if (
    !covered.success ||
    !storedSearchReaders.has(covered.data) ||
    (query.libraryScope ?? 'library') !== 'library'
  )
    return undefined
  const keys = browseSearchFieldKeys(covered.data, searched)
  if (!keys) return undefined
  const marks = await countMarks(database, covered.data, cap)
  if (marks > cap) return undefined
  return { mediaType: covered.data, keys, marked: marks > 0 }
}

/** The CTE that holds the derived rows of marked items for one statement. */
export const browseSearchLiveTable = 'browse_search_live'

/**
 * The body of the `browseSearchLiveTable` CTE: the derived rows of every
 * marked item, the only rows a search derives live. A statement of a marked
 * search attaches it once and every search word reads it.
 */
export function browseSearchLiveRows(mediaType: BrowseSearchMediaType): SQL {
  return sql`select id, field, value from (${browseSearchValueRows(
    mediaType,
    mediaType === 'album'
      ? albumSearchMarks()
      : sql`select media_item_id from browse_search_dirty`,
  )}) live_rows`
}

/**
 * Each media type as a literal, so that the planner can prove the partial
 * trigram index on its stored values applies whatever plan it chooses.
 */
const storedMediaTypes: Record<BrowseSearchMediaType, SQL> = {
  album: sql`'album'`,
  track: sql`'track'`,
}

/**
 * The items with a stored value of one of the searched fields matching
 * `pattern` (an `ilike` pattern). For a marked search, only unmarked items:
 * a marked item's rows may be out of date.
 */
function storedMatches(search: StoredBrowseSearch, pattern: string): SQL {
  const unmarked = search.marked
    ? sql`and not exists (select 1 from browse_search_dirty d where d.media_item_id = s.media_item_id)`
    : sql``
  return sql`select s.media_item_id from browse_search_value s
    where s.media_type = ${storedMediaTypes[search.mediaType]}
      and s.field = any(${sql.param(search.keys)}::text[])
      and s.value ilike ${pattern} ${unmarked}`
}

/**
 * The marked items whose derived rows from the `browseSearchLiveTable` CTE
 * match, collected once into an array: a plan that reads this set again for
 * each outer row then reads only the matches, not the CTE.
 */
function liveMatches(search: StoredBrowseSearch, pattern: string): SQL {
  return sql`select unnest(array(select l.id from ${sql.identifier(browseSearchLiveTable)} l
    where l.field = any(${sql.param(search.keys)}::text[]) and l.value ilike ${pattern}))`
}

/**
 * The library items matching `pattern` (an `ilike` pattern) in one of the
 * searched fields, as a set: the stored matches, and for a marked search
 * those of the marked items' derived rows.
 */
export function storedBrowseSearchIds(
  search: StoredBrowseSearch,
  pattern: string,
): SQL {
  return search.marked
    ? sql`${storedMatches(search, pattern)} union all ${liveMatches(search, pattern)}`
    : storedMatches(search, pattern)
}

/**
 * Whether the item `id` matches `pattern` in one of the searched fields.
 * With no marks the stored matches are one relation, which PostgreSQL
 * estimates from its statistics. With marks, the stored and live matches are
 * two sets tested in turn: in one set, as a union, PostgreSQL cannot
 * estimate the distinct items and took 200, so a broad word probed every
 * match by ID (134,478 blocks for a count that read 15,248 as two sets, with
 * 200 of 40,000 synthetic tracks marked, on PostgreSQL 17 and 18 alike).
 */
export function storedBrowseSearchMatch(
  search: StoredBrowseSearch,
  pattern: string,
  id: SQL,
): SQL {
  if (!search.marked) return sql`${id} in (${storedMatches(search, pattern)})`
  return sql`(${id} in (${storedMatches(search, pattern)})
    or ${id} in (${liveMatches(search, pattern)}))`
}

/** The CTE of the items whose rows are derived: library items of the type. */
const itemsTable = sql.identifier('browse_search_items')
/** The items, compared as `id = items`: an array lets each row source read its indexes for them. */
const items = sql`any(array(select id from ${itemsTable}))`
/**
 * At most this many items read their tracks' playlist entries one track at a
 * time. More read every membership once as a hashed set: a few thousand
 * albums with many tracks each made hundreds of thousands of index lookups.
 */
const fewItems = 500
/** True when there are more items than `fewItems`; PostgreSQL tests it once. */
const manyItems = sql`((select count(*) from ${itemsTable}) > ${fewItems})`

/** The rows `(id, value)` of one field, as `(id, field, value)`. */
const field = (key: string, rows: SQL) =>
  sql`select id, ${key}::text as field, value from (${rows}) ${sql.identifier(`${key}_values`)}`

/**
 * As browseTextSearchIds: the canonical display labels of the profiles of the
 * artists credited as artist on the items, projected only for those artists.
 */
const creditedArtistTagRows = sql`select c.media_item_id as id, labels.name as value
    from (${artistTagLabels(creditedArtistProfiles(items), 'page')}) labels
    join media_credit c on c.artist_id = labels.artist_id and c.role = 'artist'
    where c.media_item_id = ${items}`

/**
 * An album's rows by field, for the library albums in `itemsTable`. Archived
 * albums are searched, so they have rows. Each row source starts from the
 * items, so a few IDs read only their own credits, tags, memberships and the
 * profiles of their credited artists.
 */
function albumValueRows(): SQL[] {
  const scoped = { includeArchived: true, items }
  const own = (key: string) => field(key, textRows(key, 'album', scoped))
  const artistTags = creditedArtistTagRows
  // textRows('playlist') joins these rows to their albums for its item test,
  // which the items, already albums, make redundant. Read alone, they need no
  // join without an index. Only one of the two forms runs.
  const playlists = sql`select few.id, few.value
      from (${albumPlaylistRows(sql`true`, items)}) few where not ${manyItems}
    union all
    select every_album.id, every_album.value from (${albumPlaylistRows()}) every_album
      where ${manyItems}
        and coalesce(every_album.id in (select id from ${itemsTable}), false)`
  // Every browse key, as storedBrowseField and textElements read one.
  const browseValues = sql`select media_item.id, ${browseKeyPrefix} || entry.key as field, v.value
    from media_item
    cross join lateral jsonb_each(case when jsonb_typeof(media_item.metadata->'browse') = 'object'
      then media_item.metadata->'browse' else '{}'::jsonb end) entry(key, value)
    cross join lateral ${textElements(sql`entry.value`)} v(value)
    where media_item.id = ${items}`
  return [
    own('title'),
    own('artist'),
    own('albumTag'),
    field('artistTag', artistTags),
    field('playlist', playlists),
    own('collection'),
    own('source'),
    own('provider'),
    browseValues,
  ]
}

/**
 * A track's rows by field, for the library tracks in `itemsTable`, as the
 * search branches of `browseTextSearchIds` match them. Archived tracks are
 * searched, so they have rows. Fixed labels are stored as their text.
 */
function trackValueRows(): SQL[] {
  const scoped = { includeArchived: true, items }
  const own = (key: string) => field(key, textRows(key, 'track', scoped))
  // As browseTextSearchIds: a track's own Browse tags that are visible album
  // tags; a tag of another media type is not searched.
  const trackTags = sql`select tt.media_item_id as id, t.name as value
    from track_tag tt join tag t on t.id = tt.tag_id
    where tt.in_browse and tt.media_item_id = ${items}
      and t.media_type = 'album' and not t.hidden`
  return [
    own('title'),
    own('artist'),
    own('album'),
    own('playlist'),
    field('trackTag', trackTags),
    own('albumTag'),
    field('artistTag', creditedArtistTagRows),
    own('source'),
    own('spotifyMatch'),
    own('albumLink'),
  ]
}

const valueRows: Record<BrowseSearchMediaType, () => SQL[]> = {
  album: albumValueRows,
  track: trackValueRows,
}

/**
 * The search rows `(id, field, value)` of the library items of `mediaType`
 * among `ids`, a select of one column of item IDs: one row per distinct
 * non-empty value. Items of another type or outside the library have none.
 */
export function browseSearchValueRows(
  mediaType: BrowseSearchMediaType,
  ids: SQL,
): SQL {
  return sql`with ${itemsTable} as materialized (
      select m.id from media_item m
      where m.id = any(array(${ids})) and m.media_type = ${mediaType} and m.in_library
    )
    select distinct id, field, value
    from (${sql.join(valueRows[mediaType](), sql` union all `)}) item_values
    where value <> ''`
}
