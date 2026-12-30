import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import {
  selectedBrowseProviders,
  type TagLevel,
  type TagLevels,
} from '@repo/schemas/browse'
import { BROWSE_SELECTION_MAX } from '@repo/schemas/browse-selection'
import type { AlbumQuery, FilmQuery } from '@repo/schemas/media'
import {
  TagCountsSchema,
  type AlbumTagCountItemIdsQuery,
  type AlbumTagCountItems,
  type AlbumTagCountItemsQuery,
  type AlbumTagCountsQuery,
  type FilmTagCountItemIdsQuery,
  type FilmTagCountItems,
  type FilmTagCountItemsQuery,
  type FilmTagCountsQuery,
  type TagCountColumn,
  type TagCountEvidence,
  type TagCountItemIds,
  type TagCountMatch,
  type TagCountRow,
  type TagCounts,
  type TrackTagCountItemIdsQuery,
  type TrackTagCountItems,
  type TrackTagCountItemsQuery,
  type TrackTagCountsQuery,
} from '@repo/schemas/tag-counts'
import { formatTagName } from '@repo/schemas/tags'
import type { TrackQuery } from '@repo/schemas/tracks'
import { createDatabaseReadCache } from '@/lib/database-read-cache'
import { db } from '@/lib/db'
import { checksumJson } from '@/lib/media-utils'
import { sourceProviderLabel } from '@/lib/source-navigation'
import { listLoadedScrapePlugins } from '@/plugins/registry'
import { mediaItem } from '@/schemas/db'
import {
  queryBrowseCount,
  queryBrowsePageIds,
  queryBrowseSelectionIds,
  queryBrowseShownItems,
  ratingsRequest,
} from './browse'
import { loadAlbums, loadFilms } from './media'
import {
  albumIdsWithTag,
  albumsWithEnoughTags,
  albumsWithTags,
  artistTagProvidersForItems,
  canonicalTagKey,
  filmsWithTags,
  inTagSet,
  selectedArtistLabel,
  matchingTagNames,
  mediaIdsWithArtistTag,
  tagListLabels,
  trackIdsWithTag,
  tracksWithTags,
  type HeldTagSets,
  type TagLocation,
  type TagSelection,
} from './music-tags'
import { readRatingsBrowseShown } from './ratings-explorer'
import { unplacedTagKey } from './tag-hierarchy'
import { normalizedTagSql, normalizeTagName } from './tag-state'
import { loadTracks } from './tracks'

type Library = 'track' | 'album' | 'film'
type TagLibrary = 'album' | 'film'
type LibraryQuery = TrackQuery | AlbumQuery | FilmQuery
type CountsQuery =
  | TrackTagCountsQuery
  | AlbumTagCountsQuery
  | FilmTagCountsQuery
type Cell = { row: TagCountRow; column: TagCountColumn; tag?: string }

const libraryLocations = {
  track: ['track', 'album', 'artist'],
  album: ['album', 'artist'],
  film: [],
} as const satisfies Record<Library, readonly TagLevel[]>

const dialect = new PgDialect()
const tagCountsCache = createDatabaseReadCache<TagCounts>({
  maxEntries: 16,
  maxValueBytes: 2 * 1024 * 1024,
})

function tagLibrary(library: Library): TagLibrary {
  return library === 'film' ? 'film' : 'album'
}

function tagLevelsOf(query: CountsQuery | LibraryQuery) {
  return 'tagLevels' in query ? query.tagLevels : undefined
}

/** A page-sized Browse query of the counts query: the services need one. */
function pagedQuery(query: CountsQuery): LibraryQuery {
  return { ...query, page: 1, size: 100 }
}

function norm(value: SQL) {
  return normalizedTagSql(value)
}

/**
 * Items (of `candidates`) with a selected tag in a column's sense, as one set
 * of IDs. These sets decide With tags and Outside the hierarchy.
 */
function itemsWithTags(
  library: Library,
  location: TagLocation,
  levels: TagLevels | undefined,
  selection: TagSelection,
  candidates: SQL,
  held?: HeldTagSets,
) {
  if (library === 'track')
    return tracksWithTags(location, levels, selection, candidates, held)
  if (library === 'album')
    return albumsWithTags(location, levels, selection, candidates, held)
  return filmsWithTags(selection, candidates)
}

function columnLocation(column: TagCountColumn): TagLocation {
  return column === 'count' ? 'tags' : column
}

/**
 * The items a filter on `name` matches in a column's sense: the Tags filter
 * under the Tag location for the first column, the Track tags, Album tags and
 * Artist tags filters for the others. These are the filters Browse applies.
 */
function tagFilterIds(
  library: Library,
  column: TagCountColumn,
  levels: TagLevels | undefined,
  value: string,
) {
  const name = normalizeTagName(value)
  if (library === 'film')
    return sql`select mt.media_item_id from media_item_tag mt join tag t on t.id = mt.tag_id
      where t.media_type = 'film' and ${norm(sql`t.name`)} in (${matchingTagNames(name, 'film')})`
  if (column === 'artist') return mediaIdsWithArtistTag(name)
  if (library === 'album')
    return albumIdsWithTag(name, column === 'album' ? ['album'] : levels)
  return trackIdsWithTag(
    name,
    column === 'count' ? levels : column === 'track' ? ['track'] : ['album'],
  )
}

/** Whether `id` is behind the number of `cell`, among `candidates`. */
function cellCondition(
  library: Library,
  levels: TagLevels | undefined,
  cell: Cell,
  candidates: SQL,
) {
  const location = columnLocation(cell.column)
  const ids =
    cell.row === 'tag' && cell.tag !== undefined
      ? tagFilterIds(library, cell.column, levels, cell.tag)
      : itemsWithTags(
          library,
          location,
          levels,
          cell.row === 'outside' ? 'unplaced' : 'visible',
          candidates,
        )
  return (id: SQL) => {
    const member = inTagSet(id, ids)
    return cell.row === 'without' ? sql`not ${member}` : member
  }
}

/** A tag row's name and each visible tag above it, for tags of visible names. */
function tagKeys(library: TagLibrary, tagIds: SQL) {
  return sql`select t.id as tag_id, k.key from tag t
    cross join lateral (select ${norm(sql`t.name`)} as name_key) n
    cross join lateral (
      select n.name_key as key
      union select a.ancestor_key from tag_ancestor a
      where a.media_type = ${library} and a.descendant_key = n.name_key
    ) k
    where t.id in (${tagIds}) and t.media_type = ${library} and not t.hidden
      and n.name_key <> '' and n.name_key not in (select key from hidden_keys)
      and k.key not in (select key from hidden_keys)`
}

/**
 * Projected artist labels of `profiles` and each visible tag above them. Each
 * distinct provider tag list is projected once, and each label's keys are
 * read once, before they are given to the artists.
 */
function artistKeyCtes(profiles: SQL) {
  return sql`artist_profiles as materialized (
      select p.artist_id, s.normalized_data->'tags' as tags
      from (${profiles}) p
      join artist_provider_snapshot s on s.id = p.latest_snapshot_id
      where jsonb_typeof(s.normalized_data->'tags') = 'array'
    ),
    artist_lists as materialized (
      select tags, row_number() over () as list_id
      from (select distinct tags from artist_profiles) lists
    ),
    list_labels as materialized (
      select l.artist_id as list_id, l.name, l.name_key
      from (${tagListLabels(sql`select list_id, tags from artist_lists`)}) l
      where l.name_key <> '' and l.name_key not in (select key from hidden_keys)
    ),
    label_keys as materialized (
      select n.name_key, k.key from (select distinct name_key from list_labels) n
      cross join lateral (
        select n.name_key as key
        union select a.ancestor_key from tag_ancestor a
        where a.media_type = 'album' and a.descendant_key = n.name_key
      ) k
      where k.key not in (select key from hidden_keys)
    ),
    list_keys as materialized (
      select distinct l.list_id, k.key from list_labels l join label_keys k using (name_key)
    ),
    list_key_arrays as materialized (
      select list_id, array_agg(key) as keys from list_keys group by list_id
    ),
    artist_list as materialized (
      select distinct p.artist_id, l.list_id from artist_profiles p
      join artist_lists l using (tags)
    ),
    label_names as materialized (
      select name_key as key, min(name) as name from list_labels group by name_key
    )`
}

/** Keys of the tags Sonovault gives some track in Browse, and every tag above them (TTAG-21). */
const spokenKeys = sql`spoken_keys as materialized (
  select distinct k.key from tag t
  cross join lateral (select ${norm(sql`t.name`)} as name_key) n
  cross join lateral (
    select n.name_key as key
    union select a.ancestor_key from tag_ancestor a
    where a.media_type = 'album' and a.descendant_key = n.name_key
  ) k
  where t.id in (select tt.tag_id from track_tag tt where tt.in_browse and tt.sonovault)
    and t.media_type = 'album' and n.name_key not in (select key from hidden_keys)
)`

/**
 * Tracks: per-tag counts over groups of tracks with the same album, own-tags
 * flag and set of artist tag lists, so an album's keys are read once per group
 * and a set's keys once per set. A key a group has from both its album and its
 * artists is taken off once. Own tags are read per track and the overlap with
 * the inherited keys is taken off, so each track counts once per tag.
 * Keep the lists together until their set has a weight. Deduplicating keys
 * within one set avoids materializing every (set, key) pair at once. Look up
 * own-tag overlaps by list ID so that join need not sort whole key arrays.
 */
function trackCountCtes(levels: TagLevels | undefined) {
  const own = sql`select key, count(*) as n from own_keys group by key`
  const albumLevel = !levels || levels.includes('album')
  const artistLevel = !levels || levels.includes('artist')
  const trackLevel = !levels || levels.includes('track')
  // At Auto, artist keys count only for groups whose album has too few tags,
  // and a group with tags of its own inherits only keys Sonovault does not
  // use.
  const sparse = levels ? sql`true` : sql`g.sparse`
  const inherits = levels
    ? sql`true`
    : sql`(not g.own or k.key not in (select key from spoken_keys))`
  const unspoken = levels
    ? sql`true`
    : sql`o.key not in (select key from spoken_keys)`
  const parts: SQL[] = []
  if (trackLevel) parts.push(own)
  if (albumLevel)
    parts.push(sql`select k.key, sum(g.size) as n from group_album_keys k
      join group_flags g using (g) where ${inherits} group by k.key`)
  if (artistLevel)
    parts.push(
      levels
        ? sql`select key, n from set_key_counts`
        : sql`select key, free + case when key in (select key from spoken_keys)
            then 0 else owned end as n from set_key_counts`,
    )
  if (albumLevel && artistLevel)
    parts.push(sql`select key, -sum(size) as n from (
        select distinct k.g, k.key, k.size from inherited_album_keys k
        join ${inSet(sql`k`)}
      ) hits group by key`)
  // An own key may also be on the album and on several artist lists.
  // Subtract it once even when Artist is the only inherited location.
  if (trackLevel && (albumLevel || artistLevel))
    parts.push(
      sql`select key, -count(*) as n from (
        select distinct id, key from (${sql.join(
          [
            ...(albumLevel
              ? [
                  sql`select o.id, o.key from own_keys o join tracks t using (id)
                join group_album_keys a on a.g = t.g and a.key = o.key`,
                ]
              : []),
            ...(artistLevel
              ? [
                  sql`select o.id, o.key from own_keys o join tracks t using (id)
                join group_flags g using (g)
                join set_lists sl on sl.set_id = g.set_id
                where ${sparse} and ((select labels from artist_keys_by_list) -> sl.list_id::text) ? o.key`,
                ]
              : []),
          ],
          sql` union all `,
        )}) o where ${unspoken}
      ) hits group by key`,
    )
  const flags = levels
    ? sql`group_flags as materialized (select g.*, true as sparse from groups g)`
    : sql`dense_albums as materialized (${albumsWithEnoughTags(sql`select album_id from groups`)}),
      group_flags as materialized (
        select g.*, (g.album_id is null
          or g.album_id not in (select media_item_id from dense_albums)) as sparse
        from groups g
      ),
      ${spokenKeys}`
  return sql`track_credits as materialized (
      select distinct c.media_item_id as id, c.artist_id from media_credit c
      where c.role = 'artist' and c.media_item_id in (select id from pool)
    ),
    ${artistKeyCtes(sql`select state.artist_id, state.latest_snapshot_id
      from artist_provider_current_state state
      where state.artist_id in (select artist_id from track_credits)`)},
    ${listSetCtes(sql`select c.id, l.list_id from track_credits c join artist_list l using (artist_id)`)},
    artist_keys_by_list as materialized (
      select jsonb_object_agg(list_id, keys) as labels from list_key_arrays
    ),
    ${artistItemCtes()},
    tracks as materialized (
      select keyed.*, dense_rank() over (order by keyed.album_id, keyed.own, keyed.set_id) as g
      from (
        select lt.media_item_id as id, lt.album_media_item_id as album_id,
          lt.has_own_tags as own, coalesce(i.set_id, 0) as set_id
        from library_track lt left join item_set i on i.id = lt.media_item_id
        where lt.media_item_id in (select id from pool)
      ) keyed
    ),
    groups as materialized (
      select g, album_id, set_id, own, count(*) as size
      from tracks group by g, album_id, set_id, own
    ),
    ${flags},
    album_tags as materialized (
      select mt.media_item_id as album_id, mt.tag_id from media_item_tag mt
      where mt.media_item_id in (select album_id from groups)
    ),
    own_tags as materialized (
      select tt.media_item_id as id, tt.tag_id from track_tag tt
      where tt.in_browse
        and coalesce(tt.media_item_id in (select id from tracks), false)
    ),
    tag_keys as materialized (${tagKeys('album', sql`select tag_id from album_tags union select tag_id from own_tags`)}),
    album_keys as materialized (
      select distinct a.album_id, k.key from album_tags a join tag_keys k using (tag_id)
    ),
    own_keys as materialized (
      select distinct o.id, k.key from own_tags o join tag_keys k using (tag_id)
      where o.id in (select id from tracks where own)
    ),
    group_album_keys as materialized (
      select g.g, k.key from groups g join album_keys k using (album_id)
    ),
    ${
      albumLevel && artistLevel
        ? sql`inherited_album_keys as materialized (
            select g.g, g.set_id, k.key, g.size from group_album_keys k
            join group_flags g using (g) where ${sparse} and ${inherits}
          ),`
        : sql``
    }
    set_sizes as materialized (
      select set_id, sum(size) as size,
        coalesce(sum(size) filter (where ${sparse} and not g.own), 0) as free,
        coalesce(sum(size) filter (where ${sparse} and g.own), 0) as owned
      from group_flags g group by set_id
    ),
    set_key_counts as materialized (
      select k.key, sum(s.size) as n, sum(s.free) as free, sum(s.owned) as owned
      from set_sizes s join set_ids i using (set_id)
      cross join artist_keys_by_list tags
      cross join lateral (
        select distinct key from unnest(i.lists) l(list_id)
        cross join lateral jsonb_array_elements_text(tags.labels -> l.list_id::text) label(key)
      ) k group by k.key
    ),
    first_counts as (
      select key, sum(n)::int as n from (${parts.length ? sql.join(parts, sql` union all `) : own}) parts
      group by key
    ),
    track_counts as (select key, count(*)::int as n from own_keys group by key),
    album_counts as (
      select k.key, sum(g.size)::int as n from group_album_keys k
      join groups g using (g) group by k.key
    ),
    artist_counts as (select key, n::int as n from set_key_counts)`
}

/** Summarize coverage from the same track, album and artist memberships as the tag counts. */
function trackCoverageSummary(levels: TagLevels | undefined) {
  const explicitCoverage = (suffix: 'visible' | 'outside') =>
    sql.join(
      (levels ?? []).map((level) => sql.identifier(`${level}_${suffix}`)),
      sql` or `,
    )
  const visible = levels
    ? explicitCoverage('visible')
    : sql`track_visible or album_visible or (sparse and artist_visible)`
  const outside = levels
    ? explicitCoverage('outside')
    : sql`track_outside or case when track_visible
        then album_outside_unspoken or (sparse and artist_outside_unspoken)
        else album_outside or (sparse and artist_outside) end`
  const coverage = (suffix: 'visible' | 'outside', selected: SQL) =>
    sql`jsonb_build_object('count', count(*) filter (where ${selected})::int,
      ${sql.join(
        libraryLocations.track.map(
          (level) => sql`${level}::text, count(*) filter (
            where ${sql.identifier(`${level}_${suffix}`)})::int`,
        ),
        sql`, `,
      )})`
  const artist = (selection: TagSelection, unspoken = false) =>
    inTagSet(
      sql`p.id`,
      sql`select id from ${sql.identifier(heldArtistItems(selection, unspoken))}`,
    )
  const name = norm(sql`t.name`)
  const sparse = levels
    ? sql`false`
    : sql`t.id is not null and not ${inTagSet(
        sql`t.album_id`,
        sql`select media_item_id from dense_albums`,
      )}`
  return sql`with coverage_tags as materialized (
      select t.id as tag_id,
        ${unplacedTagKey('album', name)} as outside,
        ${levels ? sql`false` : selectedArtistLabel(name, 'unplaced', true)} as outside_unspoken
      from tag t
      where t.media_type = 'album' and not t.hidden and ${name} <> ''
        and ${name} not in (select key from hidden_keys)
        and t.id in (select tag_id from album_tags union select tag_id from own_tags)
    ),
    album_coverage as (
      select a.album_id, bool_or(t.outside) as outside,
        bool_or(t.outside_unspoken) as outside_unspoken
      from album_tags a join coverage_tags t using (tag_id) group by a.album_id
    ),
    covered as materialized (
      select t.own is true as track_visible,
        ${inTagSet(
          sql`p.id`,
          sql`select o.id from own_tags o
          join coverage_tags k using (tag_id) where k.outside`,
        )} as track_outside,
        a.album_id is not null as album_visible,
        a.outside as album_outside, a.outside_unspoken as album_outside_unspoken,
        ${artist('visible')} as artist_visible,
        ${artist('unplaced')} as artist_outside,
        ${levels ? sql`false` : artist('unplaced', true)} as artist_outside_unspoken,
        ${sparse} as sparse
      from pool p left join tracks t using (id)
      left join album_coverage a on a.album_id = t.album_id
    )
    select jsonb_build_object('total', count(*)::int,
      'with', ${coverage('visible', visible)}, 'outside', ${coverage('outside', outside)})
    from covered`
}

/**
 * Joins the rows of `row` (with `set_id`) whose `key` is one of the set's keys,
 * once per list holding it: through each list's keys, so a set's keys are
 * never read whole for a few rows.
 */
function inSet(row: SQL, key: SQL = sql`${row}.key`) {
  return sql`set_lists sl on sl.set_id = ${row}.set_id
    join list_key_arrays lk on lk.list_id = sl.list_id and ${key} = any(lk.keys)`
}

const heldSelections = [
  ['visible', false],
  ['unplaced', false],
  ['unplaced', true],
] as const

function heldArtistItems(selection: TagSelection, unspoken: boolean) {
  return `${selection}${unspoken ? '_unspoken' : ''}_artist_items`
}

/**
 * The items of `item_set` credited to an artist with a selected tag, for each
 * selection the With tags and Outside sets read (HeldTagSets), from the keys
 * of the labels the lists hold.
 */
function artistItemCtes() {
  return sql.join(
    heldSelections.map(([selection, unspoken]) => {
      const name = heldArtistItems(selection, unspoken)
      return sql`${sql.identifier(`${name}_lists`)} as materialized (
          select distinct l.list_id from list_labels l
          where l.name_key in (
            select k.name_key from (select distinct name_key from list_labels) k
            where ${selectedArtistLabel(sql`k.name_key`, selection, unspoken)})
        ),
        ${sql.identifier(name)} as materialized (
          select i.id from item_set i where i.set_id in (
            select s.set_id from set_ids s
            cross join lateral unnest(s.lists) as list(list_id)
            where list.list_id in (select list_id from ${sql.identifier(`${name}_lists`)}))
        )`
    }),
    sql`,
    `,
  )
}

/**
 * Each item's set of artist tag lists (`item_set`: `id`, `set_id`) and each
 * set's lists (`set_lists`), from `itemLists` (`id`, `list_id`). Items whose
 * artists hold the same lists share a set.
 */
function listSetCtes(itemLists: SQL) {
  return sql`item_lists as materialized (
      select i.id, array_agg(distinct i.list_id order by i.list_id) as lists
      from (${itemLists}) i group by i.id
    ),
    set_ids as materialized (
      select lists, row_number() over () as set_id
      from (select distinct lists from item_lists) sets
    ),
    item_set as materialized (
      select i.id, s.set_id from item_lists i join set_ids s using (lists)
    ),
    set_lists as materialized (
      select s.set_id, list.list_id from set_ids s
      cross join lateral unnest(s.lists) as list(list_id)
    )`
}

/**
 * Albums: each album's keys at each location, deduplicated per album. Artist
 * keys are counted per set of tag lists: albums whose artists' profiles hold
 * the same lists share one set, whose keys are read once. A key an album has
 * both from its own rows and from its set is taken off once.
 */
function albumCountCtes(levels: TagLevels | undefined) {
  const trackLevel = levels?.includes('track') ?? false
  const artistLevel = !levels || levels.includes('artist')
  // The per-album keys of the first column besides the artists'.
  const own: SQL[] = !levels
    ? [sql`select id, key from release_keys`]
    : levels.flatMap((level) =>
        level === 'track'
          ? [sql`select id, key from track_keys`]
          : level === 'album'
            ? [sql`select id, key from release_keys`]
            : [],
      )
  // Albums whose artist keys count in the first column: at Auto, those with
  // too few release tags.
  const counted = !levels
    ? sql`i.id not in (select media_item_id from dense_albums)`
    : sql`true`
  const parts: SQL[] = []
  if (own.length)
    parts.push(sql`select key, count(*) as n from first_own group by key`)
  if (artistLevel) parts.push(sql`select key, counted as n from set_key_counts`)
  if (own.length && artistLevel)
    parts.push(sql`select key, -count(*) as n from (
        select distinct o.id, o.key from counted_own o join ${inSet(sql`o`)}
      ) hits group by key`)
  return sql`album_tags as materialized (
      select mt.media_item_id as id, mt.tag_id from media_item_tag mt
      where mt.media_item_id in (select id from pool)
    ),
    track_tags as materialized (
      select lt.album_media_item_id as id, tt.tag_id from library_track lt
      join track_tag tt on tt.media_item_id = lt.media_item_id and tt.in_browse
      where ${trackLevel ? sql`lt.album_media_item_id in (select id from pool)` : sql`false`}
    ),
    tag_keys as materialized (${tagKeys('album', sql`select tag_id from album_tags union select tag_id from track_tags`)}),
    release_keys as materialized (
      select distinct a.id, k.key from album_tags a join tag_keys k using (tag_id)
    ),
    track_keys as materialized (
      select distinct t.id, k.key from track_tags t join tag_keys k using (tag_id)
    ),
    first_own as materialized (
      ${own.length ? sql.join(own, sql` union `) : sql`select null::text as id, null::text as key where false`}
    ),
    pool_credits as materialized (
      select distinct c.media_item_id as id, c.artist_id from media_credit c
      where c.role = 'artist' and c.media_item_id in (select id from pool)
    ),
    ${artistKeyCtes(sql`select state.artist_id, state.latest_snapshot_id
      from artist_provider_current_state state
      where state.artist_id in (select artist_id from pool_credits)`)},
    ${listSetCtes(sql`select c.id, l.list_id from pool_credits c join artist_list l using (artist_id)`)},
    set_keys as materialized (
      select distinct s.set_id, k.key from set_ids s
      cross join lateral unnest(s.lists) as list(list_id)
      join list_keys k using (list_id)
    ),
    ${artistItemCtes()},
    dense_albums as materialized (${albumsWithEnoughTags(sql`select id from pool`)}),
    set_sizes as materialized (
      select i.set_id, count(*) as n, count(*) filter (where ${counted}) as counted
      from item_set i group by i.set_id
    ),
    set_key_counts as materialized (
      select k.key, sum(s.n) as n, sum(s.counted) as counted
      from set_keys k join set_sizes s using (set_id) group by k.key
    ),
    counted_own as materialized (
      select o.id, i.set_id, o.key from first_own o join item_set i using (id)
      where ${counted}
    ),
    first_counts as (
      select key, sum(n)::int as n from (${sql.join(parts, sql` union all `)}) parts
      group by key
    ),
    album_counts as (select key, count(*)::int as n from release_keys group by key),
    artist_counts as (select key, n::int as n from set_key_counts)`
}

function filmCountCtes() {
  return sql`film_tags as materialized (
      select mt.media_item_id as id, mt.tag_id from media_item_tag mt
      where mt.media_item_id in (select id from pool)
    ),
    tag_keys as materialized (${tagKeys('film', sql`select tag_id from film_tags`)}),
    film_keys as materialized (
      select distinct f.id, k.key from film_tags f join tag_keys k using (tag_id)
    ),
    first_counts as (select key, count(*)::int as n from film_keys group by key)`
}

const CountRowsSchema = z.tuple([
  z.object({
    summary: z.object({
      total: z.number().int().nonnegative(),
      with: z.record(z.string(), z.number().int().nonnegative()),
      outside: z.record(z.string(), z.number().int().nonnegative()),
    }),
    tags: z.array(
      z.object({
        key: z.string(),
        name: z.string(),
        parents: z.array(z.string()),
        subtags: z.number().int().nonnegative(),
        count: z.number().int().nonnegative(),
        track: z.number().int().nonnegative(),
        album: z.number().int().nonnegative(),
        artist: z.number().int().nonnegative(),
      }),
    ),
  }),
])

/**
 * TAGP-10 to TAGP-13 in one statement over the items shown: per tag, the
 * first column under the Tags rule and each location's own tags, subtags
 * included; With tags and Outside the hierarchy per column; the listed tags'
 * place in the hierarchy.
 */
function tagCountsStatement(
  library: Library,
  pool: SQL,
  levels: TagLevels | undefined,
  requested: string[],
) {
  const tagType = tagLibrary(library)
  const locations: readonly TagLevel[] = libraryLocations[library]
  const candidates = sql`select id from pool`
  const columns: [string, TagLocation][] = [
    ['count', 'tags'],
    ...locations.map((location): [string, TagLocation] => [location, location]),
  ]
  // The counts already hold each item's artist tag lists and the albums with
  // enough release tags; With tags and Outside read them.
  const held: HeldTagSets | undefined =
    library === 'album'
      ? {
          denseAlbums: sql`select media_item_id from dense_albums`,
          artistItems: (selection, unspoken) =>
            sql`select id from ${sql.identifier(heldArtistItems(selection, unspoken))}`,
        }
      : undefined
  const coverage = (selection: TagSelection) =>
    sql`jsonb_build_object(${sql.join(
      columns.map(
        ([column, location]) =>
          sql`${column}::text, (select count(*)::int from pool p where ${inTagSet(
            sql`p.id`,
            itemsWithTags(
              library,
              location,
              levels,
              selection,
              candidates,
              held,
            ),
          )})`,
      ),
      sql`, `,
    )})`
  const counts =
    library === 'track'
      ? trackCountCtes(levels)
      : library === 'album'
        ? albumCountCtes(levels)
        : filmCountCtes()
  const locationCounts = locations.map((location) =>
    sql.identifier(`${location}_counts`),
  )
  const counted = [sql`select key from first_counts where n > 0`].concat(
    locationCounts.map((counts) => sql`select key from ${counts}`),
  )
  const requestedKeys = requested.length
    ? sql`select k.key from (
        select ${canonicalTagKey(tagType, sql`requested.value`)} as key
        from unnest(${sql.param(requested)}::text[]) requested(value)
      ) r
      cross join lateral (
        select r.key as key
        union select a.ancestor_key from tag_ancestor a
        where a.media_type = ${tagType} and a.descendant_key = r.key
      ) k
      where r.key <> '' and r.key not in (select key from hidden_keys)
        and k.key not in (select key from hidden_keys)`
    : sql`select null::text as key where false`
  const labelNames =
    library === 'film'
      ? sql`null::text`
      : sql`(select n.name from label_names n where n.key = l.key)`
  const locationValue = (location: TagLevel) =>
    locations.includes(location)
      ? sql`coalesce((select c.n from ${sql.identifier(`${location}_counts`)} c where c.key = l.key), 0)`
      : sql`0`
  const summary =
    library === 'track'
      ? trackCoverageSummary(levels)
      : sql`select jsonb_build_object('total', count(*)::int,
          'with', ${coverage('visible')}, 'outside', ${coverage('unplaced')})
        from pool p`
  return sql`with pool as materialized (${pool}),
    hidden_keys as materialized (
      select distinct ${norm(sql`t.name`)} as key from tag t
      where t.media_type = ${tagType} and t.hidden
    ),
    ${counts},
    listed as materialized (
      ${sql.join(counted, sql` union `)} union ${requestedKeys}
    ),
    parent_keys as materialized (
      with recursive up(child, parent) as (
        select p.child_key, p.parent_key from tag_parent p
        where p.media_type = ${tagType} and p.child_key in (select key from listed)
        union
        select up.child, p.parent_key from up
        join tag_parent p on p.media_type = ${tagType} and p.child_key = up.parent
        where up.parent in (select key from hidden_keys)
      )
      select child as key, array_agg(distinct parent order by parent) as parents
      from up where parent not in (select key from hidden_keys) group by child
    ),
    subtag_counts as materialized (
      select a.ancestor_key as key, count(*)::int as n from tag_ancestor a
      where a.media_type = ${tagType} and a.ancestor_key in (select key from listed)
        and a.descendant_key not in (select key from hidden_keys)
      group by a.ancestor_key
    ),
    tag_names as materialized (
      select ${norm(sql`t.name`)} as key, min(t.name) as name from tag t
      where t.media_type = ${tagType} and not t.hidden
        and ${norm(sql`t.name`)} in (select key from listed)
      group by 1
    )
    select (${summary}) as summary,
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', l.key,
        'name', coalesce((select n.name from tag_names n where n.key = l.key), ${labelNames}, l.key),
        'parents', coalesce((select pk.parents from parent_keys pk where pk.key = l.key), '{}'::text[]),
        'subtags', coalesce((select s.n from subtag_counts s where s.key = l.key), 0),
        'count', coalesce((select f.n from first_counts f where f.key = l.key), 0),
        'track', ${locationValue('track')},
        'album', ${locationValue('album')},
        'artist', ${locationValue('artist')}
      ) order by l.key)
      from listed l
    ), '[]'::jsonb) as tags`
}

/** The tags named by the query's Tags filters, and a navigation tag. */
function requestedTags(query: CountsQuery) {
  const values = query.filters
    .filter(({ field }) => field === 'genre')
    .map(({ value }) => value)
  if ('tag' in query && query.tag) values.push(query.tag)
  return [...new Set(values.map(normalizeTagName).filter(Boolean))]
}

async function readTagCounts(
  library: Library,
  query: CountsQuery,
): Promise<TagCounts> {
  const levels = tagLevelsOf(query)
  const pool = await queryBrowseShownItems(library, pagedQuery(query))
  const statement = tagCountsStatement(
    library,
    pool,
    library === 'film' ? undefined : levels,
    requestedTags(query),
  )
  const locations = libraryLocations[library]
  return tagCountsCache(
    checksumJson(dialect.sqlToQuery(statement)),
    async () => {
      // Compiling the statement can take longer than running it.
      const result = await db.transaction(
        async (tx) => {
          await tx.execute(sql`set local jit = off`)
          return tx.execute(statement)
        },
        { accessMode: 'read only' },
      )
      const [row] = CountRowsSchema.parse(result.rows)
      const cells = (values: Record<string, number>) => ({
        count: values.count ?? 0,
        ...Object.fromEntries(
          locations.map((location) => [location, values[location] ?? 0]),
        ),
      })
      return TagCountsSchema.parse({
        total: row.summary.total,
        locations: [...locations],
        withTags: cells(row.summary.with),
        outside: cells(row.summary.outside),
        tags: row.tags.map((tag) => ({
          key: tag.key,
          name: formatTagName(tag.name),
          parents: tag.parents,
          placed: tag.parents.length > 0 || tag.subtags > 0,
          subtags: tag.subtags,
          count: tag.count,
          ...Object.fromEntries(
            locations.map((location) => [location, tag[location]]),
          ),
        })),
      })
    },
  )
}

export function queryTrackTagCounts(query: TrackTagCountsQuery) {
  return readTagCounts('track', query)
}
export function queryAlbumTagCounts(query: AlbumTagCountsQuery) {
  return readTagCounts('album', query)
}
export function queryFilmTagCounts(query: FilmTagCountsQuery) {
  return readTagCounts('film', query)
}

const CellIdsSchema = z.tuple([
  z.object({
    total: z.number().int().nonnegative(),
    ids: z.array(z.string()),
  }),
])

/**
 * The items behind one number, in the order of the results: the Browse
 * page and count services with the cell as one more condition (and, under a
 * results limit, the items shown), or the Ratings results filtered by it.
 */
async function readCellIds(
  library: Library,
  query: LibraryQuery,
  cell: Cell,
  page: { offset: number; limit: number },
) {
  const levels = library === 'film' ? undefined : tagLevelsOf(query)
  const ratings = ratingsRequest(library, query)
  if (ratings) {
    const condition = cellCondition(
      library,
      levels,
      cell,
      sql`select id from shown`,
    )(sql`shown.id`)
    const rows = await readRatingsBrowseShown(
      ratings,
      sql`select (select count(*)::int from shown where ${condition}) as total,
        coalesce((select jsonb_agg(cell.id order by cell.position) from (
          select shown.id, shown.position from shown where ${condition}
          order by shown.position limit ${page.limit} offset ${page.offset}
        ) cell), '[]'::jsonb) as ids`,
    )
    const [result] = CellIdsSchema.parse(rows)
    return { ...result, listeningScrobbles: undefined }
  }
  const shown = await queryBrowseShownItems(library, query)
  const condition = cellCondition(library, levels, cell, shown)
  const conditions = [
    ...(query.limitResults === undefined
      ? []
      : [sql`${mediaItem.id} in (${shown})`]),
    condition(sql`${mediaItem.id}`),
  ]
  const cellQuery = { ...query, limitResults: undefined }
  const [{ totalCount }, rows] = await Promise.all([
    queryBrowseCount(library, cellQuery, { conditions }),
    page.offset === 0 && page.limit > 100
      ? queryBrowseSelectionIds(library, cellQuery, page.limit, false, {
          conditions,
        }).then((ids) => ({ ids, listeningScrobbles: undefined }))
      : queryBrowsePageIds(
          library,
          {
            ...cellQuery,
            page: page.offset / page.limit + 1,
            size: page.limit,
          },
          { conditions },
        ),
  ])
  return {
    total: totalCount,
    ids: rows.ids,
    listeningScrobbles: rows.listeningScrobbles,
  }
}

type TagRow = {
  id: string
  location: TagLevel
  name: string
  key: string
  providers: string[]
  placed: boolean
  wanted: boolean
  spoken: boolean
}

const EvidenceRowsSchema = z.tuple([
  z.object({
    tags: z.array(
      z.object({
        id: z.string(),
        location: z.enum(['track', 'album', 'artist']),
        name: z.string(),
        key: z.string(),
        providers: z.array(z.string()),
        placed: z.boolean(),
        wanted: z.boolean(),
        spoken: z.boolean(),
      }),
    ),
    items: z.array(
      z.object({
        id: z.string(),
        own: z.boolean(),
        sparse: z.boolean(),
        albumInLibrary: z.boolean(),
        spotify: z.boolean(),
        lookedUp: z.boolean(),
      }),
    ),
  }),
])

/**
 * The visible tags of the page's items at each location, with the providers
 * that reported them, read for the page only.
 */
async function readEvidenceRows(
  library: Library,
  ids: string[],
  cell: Cell,
  spoken: boolean,
) {
  const tagType = tagLibrary(library)
  const page = sql`any(${sql.param(ids)}::text[])`
  const key = norm(sql`t.name`)
  const visible = sql`not t.hidden and ${key} <> ''
    and not exists (select 1 from tag hidden_tag where hidden_tag.media_type = ${tagType}
      and hidden_tag.hidden and ${norm(sql`hidden_tag.name`)} = ${key})`
  const occurrences = (media: SQL) => sql`array(
    select distinct o.provider from tag_occurrence o
    where o.media_item_id = ${media} and o.provider is not null
      and o.tag_id in (select same.id from tag same
        where same.media_type = ${tagType} and ${norm(sql`same.name`)} = ${key}))`
  const releases =
    library === 'track'
      ? sql`select lt.media_item_id as id, 'album' as location, t.name, ${key} as key,
          ${occurrences(sql`mt.media_item_id`)} as providers
        from library_track lt join media_item_tag mt on mt.media_item_id = lt.album_media_item_id
        join tag t on t.id = mt.tag_id
        where lt.media_item_id = ${page} and t.media_type = 'album' and ${visible}`
      : sql`select mt.media_item_id as id, 'album' as location, t.name, ${key} as key,
          ${occurrences(sql`mt.media_item_id`)} as providers
        from media_item_tag mt join tag t on t.id = mt.tag_id
        where mt.media_item_id = ${page} and t.media_type = ${tagType} and ${visible}`
  const ownTracks =
    library === 'track'
      ? sql`tt.media_item_id = ${page}`
      : sql`tt.media_item_id in (select lt.media_item_id from library_track lt
          where lt.album_media_item_id = ${page})`
  const ownId =
    library === 'track'
      ? sql`tt.media_item_id`
      : sql`own_track.album_media_item_id`
  const own = sql`select ${ownId} as id, 'track' as location, t.name, ${key} as key,
      case when tt.sonovault then array['sonovault'] else array[]::text[] end as providers
    from track_tag tt join tag t on t.id = tt.tag_id
    join library_track own_track on own_track.media_item_id = tt.media_item_id
    where tt.in_browse and ${ownTracks} and t.media_type = 'album' and ${visible}`
  const artists = sql`select a.media_item_id as id, 'artist' as location, a.name,
      a.name_key as key, array[a.provider] as providers
    from (${artistTagProvidersForItems(page)}) a
    where a.name_key <> '' and not exists (select 1 from tag hidden_tag
      where hidden_tag.media_type = 'album' and hidden_tag.hidden
        and ${norm(sql`hidden_tag.name`)} = a.name_key)`
  const sources = library === 'film' ? [releases] : [own, releases, artists]
  const wanted =
    cell.row === 'tag' && cell.tag !== undefined
      ? sql`r.key in (${matchingTagNames(normalizeTagName(cell.tag), tagType)})`
      : sql`false`
  // TTAG-21: whether Sonovault gives the tag, or a visible tag beneath it,
  // to a track.
  const spokenName = norm(sql`st.name`)
  const spokenKey = spoken
    ? sql`exists (select 1 from track_tag sonovault_tag
        join tag st on st.id = sonovault_tag.tag_id
        where sonovault_tag.in_browse and sonovault_tag.sonovault
          and st.media_type = 'album' and not st.hidden
          and not exists (select 1 from tag hidden_tag where hidden_tag.media_type = 'album'
            and hidden_tag.hidden and ${norm(sql`hidden_tag.name`)} = ${spokenName})
          and (${spokenName} = r.key or ${spokenName} in (
            select a.descendant_key from tag_ancestor a
            where a.media_type = 'album' and a.ancestor_key = r.key)))`
    : sql`false`
  const items =
    library === 'track'
      ? sql`select lt.media_item_id as id, lt.has_own_tags as own,
          (lt.album_media_item_id is null or lt.album_media_item_id not in (
            ${albumsWithEnoughTags(sql`select album_media_item_id from library_track where media_item_id = ${page}`)})) as sparse,
          coalesce(album.in_library, false) as "albumInLibrary",
          lt.spotify_track_id is not null as spotify,
          exists (select 1 from sonovault_track_lookup l where l.media_item_id = lt.media_item_id) as "lookedUp"
        from library_track lt left join media_item album on album.id = lt.album_media_item_id
        where lt.media_item_id = ${page}`
      : sql`select m.id, false as own,
          m.id not in (${albumsWithEnoughTags(sql`select id from media_item where id = ${page}`)}) as sparse,
          false as "albumInLibrary", false as spotify, false as "lookedUp"
        from media_item m where m.id = ${page}`
  const result = await db.execute(sql`
    with item_tags as materialized (${sql.join(sources, sql` union all `)}),
    rows as materialized (
      select t.id, t.location, min(t.name) as name, t.key,
        coalesce(array_agg(distinct p.provider order by p.provider)
          filter (where p.provider is not null), array[]::text[]) as providers
      from item_tags t left join lateral unnest(t.providers) as p(provider) on true
      group by t.id, t.location, t.key
    )
    select coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'location', r.location,
        'name', r.name, 'key', r.key, 'providers', r.providers,
        'placed', not (${unplacedTagKey(tagType, sql`r.key`)}),
        'wanted', ${wanted}, 'spoken', ${spokenKey})) from rows r), '[]'::jsonb) as tags,
      coalesce((select jsonb_agg(i) from (${items}) i), '[]'::jsonb) as items`)
  return EvidenceRowsSchema.parse(result.rows)[0]
}

async function providerLabels() {
  const plugins = await listLoadedScrapePlugins()
  return (provider: string) =>
    provider === 'sonovault'
      ? sourceProviderLabel(provider, 'Sonovault')
      : sourceProviderLabel(
          provider,
          plugins.find(({ manifest }) => manifest.id === provider)?.manifest
            .displayName ?? null,
        )
}

/** TAGP-18: what each listed item shows for the number it is behind. */
async function readEvidence(
  library: Library,
  levels: TagLevels | undefined,
  ids: string[],
  cell: Cell,
): Promise<TagCountEvidence[]> {
  if (!ids.length) return []
  const autoTracks = library === 'track' && !levels && cell.column === 'count'
  const { tags, items } = await readEvidenceRows(library, ids, cell, autoTracks)
  const label = await providerLabels()
  const facts = new Map(items.map((item) => [item.id, item]))
  const byItem = new Map<string, TagRow[]>()
  const ordered = tags
    .map((tag) => ({ ...tag, name: formatTagName(tag.name) }))
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.location.localeCompare(b.location),
    )
  for (const tag of ordered)
    byItem.set(tag.id, [...(byItem.get(tag.id) ?? []), tag])
  const locations: readonly TagLevel[] = libraryLocations[library]
  return ids.map((id) => {
    const fact = facts.get(id)
    const own = fact?.own ?? false
    const sparse = fact?.sparse ?? true
    const rows = byItem.get(id) ?? []
    // The tags the column reads for this item.
    const counted = rows.filter((tag) => {
      if (library === 'film') return true
      if (cell.column !== 'count') return tag.location === cell.column
      if (levels) return levels.includes(tag.location)
      if (tag.location === 'track') return library === 'track'
      if (tag.location === 'artist' && !sparse) return false
      return library !== 'track' || !own || !tag.spoken
    })
    if (cell.row === 'without') {
      const others = (library === 'film' ? [] : locations).filter((location) =>
        cell.column === 'count'
          ? !levels?.includes(location)
          : location !== cell.column,
      )
      return {
        id,
        others: Object.fromEntries(
          others.map((location) => [
            location,
            rows
              .filter((tag) => tag.location === location)
              .map((tag) => tag.name),
          ]),
        ),
        ...(library === 'track' && cell.column !== 'count' && fact
          ? { reason: missingReason(cell.column, fact) }
          : {}),
      }
    }
    const matched = counted.filter((tag) =>
      cell.row === 'tag'
        ? tag.wanted
        : cell.row === 'outside'
          ? !tag.placed
          : true,
    )
    return {
      id,
      matched: matched.map(
        (tag): TagCountMatch => ({
          name: tag.name,
          location: library === 'film' ? null : tag.location,
          providers: tag.providers.map(label),
        }),
      ),
    }
  })
}

/** TAGP-18 reasons, only where the stored rows establish them. */
function missingReason(
  column: Exclude<TagCountColumn, 'count'>,
  fact: { albumInLibrary: boolean; spotify: boolean; lookedUp: boolean },
) {
  if (column === 'album')
    return fact.albumInLibrary ? 'albumNoTags' : 'albumNotInLibrary'
  if (column === 'artist') return 'artistNoTags'
  // A track that was looked up and got no tags gets no reason.
  if (fact.lookedUp) return undefined
  return fact.spotify ? 'notLookedUp' : 'noSpotifyMatch'
}

/** The cell of an items query, and the Browse query it narrows. */
function splitCellQuery<Query extends Cell>(query: Query) {
  const { row, column, tag, ...browse } = query
  return { cell: { row, column, tag }, browse }
}

export async function queryTrackTagCountItems(
  query: TrackTagCountItemsQuery,
): Promise<TrackTagCountItems> {
  const { cell, browse } = splitCellQuery(query)
  const offset = (browse.page - 1) * browse.size
  const { ids, total, listeningScrobbles } = await readCellIds(
    'track',
    browse,
    cell,
    { offset, limit: browse.size },
  )
  const [tracks, evidence] = await Promise.all([
    loadTracks(ids, selectedBrowseProviders(browse.filters)),
    readEvidence('track', browse.tagLevels, ids, cell),
  ])
  return {
    rows: tracks.map((track) => {
      const scrobbles = listeningScrobbles?.get(track.id)
      return scrobbles === undefined
        ? track
        : { ...track, listeningScrobbles: scrobbles }
    }),
    evidence,
    total,
    page: browse.page,
    size: browse.size,
  }
}

export async function queryAlbumTagCountItems(
  query: AlbumTagCountItemsQuery,
): Promise<AlbumTagCountItems> {
  const { cell, browse } = splitCellQuery(query)
  const offset = (browse.page - 1) * browse.size
  const { ids, total, listeningScrobbles } = await readCellIds(
    'album',
    browse,
    cell,
    { offset, limit: browse.size },
  )
  const [rows, evidence] = await Promise.all([
    loadAlbums(ids, listeningScrobbles),
    readEvidence('album', browse.tagLevels, ids, cell),
  ])
  return { rows, evidence, total, page: browse.page, size: browse.size }
}

export async function queryFilmTagCountItems(
  query: FilmTagCountItemsQuery,
): Promise<FilmTagCountItems> {
  const { cell, browse } = splitCellQuery(query)
  const offset = (browse.page - 1) * browse.size
  const { ids, total } = await readCellIds('film', browse, cell, {
    offset,
    limit: browse.size,
  })
  const [rows, evidence] = await Promise.all([
    loadFilms(ids),
    readEvidence('film', undefined, ids, cell),
  ])
  return { rows, evidence, total, page: browse.page, size: browse.size }
}

async function readCellItemIds(
  library: Library,
  query:
    | TrackTagCountItemIdsQuery
    | AlbumTagCountItemIdsQuery
    | FilmTagCountItemIdsQuery,
): Promise<TagCountItemIds> {
  const { cell, browse } = splitCellQuery(query)
  const { ids, total } = await readCellIds(library, pagedQuery(browse), cell, {
    offset: 0,
    limit: BROWSE_SELECTION_MAX,
  })
  return { ids, total }
}

export function queryTrackTagCountItemIds(query: TrackTagCountItemIdsQuery) {
  return readCellItemIds('track', query)
}
export function queryAlbumTagCountItemIds(query: AlbumTagCountItemIdsQuery) {
  return readCellItemIds('album', query)
}
export function queryFilmTagCountItemIds(query: FilmTagCountItemIdsQuery) {
  return readCellItemIds('film', query)
}
