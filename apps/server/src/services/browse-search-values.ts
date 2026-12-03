import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { BrowseField } from '@repo/schemas/browse'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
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
export const BrowseSearchMediaTypeSchema = z.enum(['album'])
export type BrowseSearchMediaType = z.infer<typeof BrowseSearchMediaTypeSchema>
export const browseSearchMediaTypes = BrowseSearchMediaTypeSchema.options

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

const fieldKeys: Record<
  BrowseSearchMediaType,
  (key: string) => string | undefined
> = { album: albumFieldKey }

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
}

/**
 * Whether a Browse search reads stored rows, and which: a search of a covered
 * media type in the library scope (both library branches of
 * `catalogScopeCondition` require `in_library`, and only library items have
 * rows) whose searched fields, as `browseTextSearchFields` (browse.ts) keeps
 * them, all have stored rows. Undefined otherwise: the search then reads
 * `browseTextSearchIds`. The only place that chooses between the two.
 */
export function storedBrowseSearch(
  mediaType: string,
  query: Pick<CatalogScopeQuery, 'libraryScope'>,
  searched: readonly BrowseField[],
): StoredBrowseSearch | undefined {
  const covered = BrowseSearchMediaTypeSchema.safeParse(mediaType)
  if (!covered.success || (query.libraryScope ?? 'library') !== 'library')
    return undefined
  const keys = browseSearchFieldKeys(covered.data, searched)
  return keys && { mediaType: covered.data, keys }
}

/** The CTE that holds the derived rows of marked items for one statement. */
export const browseSearchLiveTable = 'browse_search_live'

/**
 * The body of the `browseSearchLiveTable` CTE: the derived rows of every
 * marked item, the only rows a search derives live. A statement attaches it
 * once and every search word reads it.
 */
export function browseSearchLiveRows(mediaType: BrowseSearchMediaType): SQL {
  return sql`select id, field, value from (${browseSearchValueRows(
    mediaType,
    sql`select media_item_id from browse_search_dirty`,
  )}) live_rows`
}

/**
 * Each media type as a literal, so that the planner can prove the partial
 * trigram index on its stored values applies whatever plan it chooses.
 */
const storedMediaTypes: Record<BrowseSearchMediaType, SQL> = {
  album: sql`'album'`,
}

/**
 * The library items with a value of one of the searched fields matching
 * `pattern` (an `ilike` pattern): stored rows of unmarked items, and the
 * derived rows of marked items from the `browseSearchLiveTable` CTE. The
 * live side is behind a test of whether any mark exists, which PostgreSQL
 * evaluates once, so with no mark it never reads the CTE and derives nothing.
 * Its matches are collected once into an array: a plan that reads this set
 * again for each outer row then reads only the matches, not the CTE.
 */
export function storedBrowseSearchIds(
  search: StoredBrowseSearch,
  pattern: string,
): SQL {
  const keys = sql`${sql.param(search.keys)}::text[]`
  return sql`select s.media_item_id from browse_search_value s
      where s.media_type = ${storedMediaTypes[search.mediaType]} and s.field = any(${keys})
        and s.value ilike ${pattern}
        and not exists (select 1 from browse_search_dirty d where d.media_item_id = s.media_item_id)
    union all
    select unnest(array(select l.id from ${sql.identifier(browseSearchLiveTable)} l
        where l.field = any(${keys}) and l.value ilike ${pattern}))
      where exists (select 1 from browse_search_dirty)`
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

/**
 * An album's rows by field, for the library albums in `itemsTable`. Archived
 * albums are searched, so they have rows. Each row source starts from the
 * items, so a few IDs read only their own credits, tags, memberships and the
 * profiles of their credited artists.
 */
function albumValueRows(): SQL[] {
  const scoped = { includeArchived: true, items }
  const field = (key: string, rows: SQL) =>
    sql`select id, ${key}::text as field, value from (${rows}) ${sql.identifier(`${key}_values`)}`
  const own = (key: string) => field(key, textRows(key, 'album', scoped))
  // As browseTextSearchIds: the canonical display labels of the profiles of
  // the artists credited as artist.
  const artistTags = sql`select c.media_item_id as id, labels.name as value
    from (${artistTagLabels(creditedArtistProfiles(items), 'page')}) labels
    join media_credit c on c.artist_id = labels.artist_id and c.role = 'artist'
    where c.media_item_id = ${items}`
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

const valueRows: Record<BrowseSearchMediaType, () => SQL[]> = {
  album: albumValueRows,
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
