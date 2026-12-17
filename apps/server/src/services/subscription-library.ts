import { and, sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import {
  LIBRARY_PLAYLIST_FILTER_FIELD,
  PLAYLIST_FOLDER_FILTER_FIELD,
  type BrowseFilter,
} from '@repo/schemas/browse'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
import type { ArtistMixQuery } from '@repo/schemas/creators'
import {
  MatchDiagnosticsPageSchema,
  type MatchDiagnosticsQuery,
} from '@repo/schemas/match-diagnostics'
import {
  SubscriptionFacetQuerySchema,
  SubscriptionItemIdSchema,
  SubscriptionItemPageSchema,
  SubscriptionItemSchema,
  SubscriptionProviderSchema,
  SubscriptionPublishedPrecisionSchema,
  SubscriptionRangeFieldSchema,
  SubscriptionSourceDetailSchema,
  SubscriptionSourceBrowsePageSchema,
  SubscriptionSourceIdSchema,
  SubscriptionSourceListSchema,
  SubscriptionSourceQuerySchema,
  SubscriptionTextFieldSchema,
  SubscriptionTypeSchema,
  subscriptionBrowseFieldsFor,
  subscriptionItemUrl,
  subscriptionLibraryHasRange,
  subscriptionLibraryHasSort,
  subscriptionLibraryHasTextFilter,
  subscriptionLibraryOf,
  subscriptionLibraryTypes,
  subscriptionSourceUrl,
  subscriptionLiveLabels,
  subscriptionTypeLabels,
  type SubscriptionFacetQuery,
  type SubscriptionItem,
  type SubscriptionItemPage,
  type SubscriptionItemPatch,
  type SubscriptionItemQuery,
  type SubscriptionLibrary,
  type SubscriptionSort,
  type SubscriptionSourceBrowseQuery,
  type SubscriptionType,
} from '@repo/schemas/subscriptions'
import { rangeCondition } from '@/lib/browse-range'
import {
  readBrowseSelectionRows,
  type BrowseSelectionPositions,
} from '@/lib/browse-selection'
import { db } from '@/lib/db'
import { createDatabaseReadCache } from '@/lib/database-read-cache'
import { measureRequestPhase } from '@/lib/request-log'
import { lotRadioAbout, lotRadioTracklistText } from '@/lib/mix-description'
import { ServerError } from '@/lib/error'
import { catalogScopeCondition } from './catalog-scope'
import { inLibraryPlaylist } from './library-playlist-entries'
import { inheritedMixTags, mixPageMetadata } from './mix-library-metadata'
import { storedMixEpisodeMetadata } from './stored-mix-episode-metadata'
import { matchingTagNames } from './music-tags'
import { normalizedTagSql, normalizeTagName } from './tag-state'

// Every query reads stored rows only and makes no provider requests. In SQL,
// `i` is a subscription_item and `s` its subscription_source. A row belongs
// to the library of its type; lists, counts and facets read one library.

/**
 * Title (A), source title and tags (B), description (D): English stems for
 * word forms, then the same fields unstemmed for partial words. A mix's billed
 * artists go with its tags, so search and the artist lookups find them.
 * Migration 0021 rebuilt stored YouTube rows with the same expression.
 */
export function subscriptionSearchVector(
  title: SQL,
  sourceTitle: SQL,
  tags: SQL,
  description: SQL,
) {
  return sql`setweight(to_tsvector('english', ${title}), 'A') ||
    setweight(to_tsvector('english', ${sourceTitle} || ' ' || ${tags}), 'B') ||
    setweight(to_tsvector('english', ${description}), 'D') ||
    setweight(to_tsvector('simple', ${title}), 'A') ||
    setweight(to_tsvector('simple', ${sourceTitle} || ' ' || ${tags}), 'B') ||
    setweight(to_tsvector('simple', ${description}), 'D')`
}

const isoSeconds = (value: number | null) =>
  value === null ? null : new Date(value * 1000).toISOString()

/** The row's type is one of the library's. */
export function inSubscriptionLibrary(type: SQL, library: SubscriptionLibrary) {
  return sql`${type} in (${sql.join(
    subscriptionLibraryTypes[library].map((value) => sql`${value}`),
    sql`, `,
  )})`
}

/** Compares names ignoring case and surrounding spaces. */
const nameKey = (value: SQL) => sql`lower(btrim(${value}))`

const CountSchema = z.coerce.number().nullable()

type SearchTerm = { text: string; phrase: boolean; exclude: boolean }

// An optional run of dashes, then a quoted phrase (an unclosed quote runs to
// the end) or a word.
const SEARCH_TOKEN = /(-*)(?:"([^"]*)"?|([^\s"]+))/g
const WORD_PARTS = /[\p{L}\p{M}\p{N}]+/gu

/**
 * Reads web-search syntax as `websearch_to_tsquery` does: groups separated by
 * `or`, matched if any group matches, each holding terms that must all match.
 */
function searchGroups(text: string) {
  let group: SearchTerm[] = []
  const groups = [group]
  for (const [, dashes, phrase, word] of text.matchAll(SEARCH_TOKEN)) {
    if (phrase === undefined && !dashes && word?.toLowerCase() === 'or') {
      group = []
      groups.push(group)
    } else
      group.push({
        text: phrase ?? word ?? '',
        phrase: phrase !== undefined,
        exclude: Boolean(dashes),
      })
  }
  return groups.filter((terms) => terms.length)
}

/**
 * A phrase matches its English stems in order. A word matches its English
 * stem or the start of an unstemmed stored word, so `depressio` finds
 * "depression"; a stop word matches nothing. Operator characters in the text
 * are never read as tsquery syntax: the text is a parameter, and each prefix
 * holds only letters, marks and digits.
 */
function termQuery({ text, phrase }: SearchTerm) {
  const stems = sql`phraseto_tsquery('english', ${text})`
  const parts = phrase ? [] : (text.match(WORD_PARTS) ?? [])
  if (!parts.length) return stems
  const prefix = sql.join(
    parts.map((part) => sql`to_tsquery('simple', ${`${part}:*`})`),
    sql` <-> `,
  )
  return sql`case when numnode(${stems}) = 0 then ${stems} else ${stems} || (${prefix}) end`
}

/** The tsquery for a search, or null when it has no terms. */
function searchQuery(text: string) {
  const groups = searchGroups(text).map(
    (terms) =>
      sql`(${sql.join(
        terms.map((term) =>
          term.exclude
            ? sql`!!(${termQuery(term)})`
            : sql`(${termQuery(term)})`,
        ),
        sql` && `,
      )})`,
  )
  return groups.length ? sql`(${sql.join(groups, sql` || `)})` : null
}

const LexemeRowsSchema = z.array(z.object({ nodes: z.coerce.number() }))
const TotalRowsSchema = z.array(z.object({ total: z.coerce.number() }))
const IdRowsSchema = z.array(z.object({ id: z.string() }))
const countCache = createDatabaseReadCache<number>({
  maxEntries: 128,
  maxValueBytes: 64,
})
const dialect = new PgDialect()
export const subscriptionItemMembership = sql`(s.subscribed or i.added_to_library)`
export const subscriptionSourceMembership = sql`(s.subscribed or s.added_to_library)`

const ItemRowsSchema = z.array(
  z.object({
    in_library: z.boolean(),
    id: z.string(),
    type: SubscriptionTypeSchema,
    source_id: z.string(),
    source_title: z.string(),
    source_thumbnail_url: z.string().nullable(),
    title: z.string(),
    description: z.string(),
    tags: z.array(z.string()),
    library_artists: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          matchedName: z.string().optional(),
        }),
      )
      .nullish(),
    inherited_tags: z.array(z.string()).nullish(),
    tag_source: z.enum(['track', 'artist']).nullish(),
    published: z.coerce.number(),
    published_precision: SubscriptionPublishedPrecisionSchema.catch('time'),
    duration_sec: z.coerce.number(),
    view_count: CountSchema,
    like_count: CountSchema,
    comment_count: CountSchema,
    live: z.enum(['none', 'live', 'upcoming']).catch('none'),
    artwork_url: z.string().nullable(),
    artists: z.array(z.string()),
    url: z.string().nullable(),
    audio_url: z.string().nullable(),
    watched: z.coerce.number().nullable(),
  }),
)
type SubscriptionItemRow = z.infer<typeof ItemRowsSchema>[number]

/** A page of stored items from subscribed sources. */
type SubscriptionItemSearch = {
  scope?: CatalogScopeQuery
  eligibleOnly?: boolean
  /** Reads rows of this library only; a read by ID leaves it out. */
  library?: SubscriptionLibrary
  /** Web-search syntax over the stored search text. */
  text?: string
  /** `title` leaves the description out of a ranked search. */
  fields: 'title' | 'all'
  /** Further conditions over `i` and `s`. */
  conditions: SQL[]
  /** Exact item IDs to check before applying the ordinary search filters. */
  candidateIds?: SQL
  /** The ordering before the ID tie-breaker; `ranked` is null without a ranked search. */
  order: (ranked: SQL | null) => SQL
  page: number
  size: number
}

/**
 * Searches items of subscribed sources. A search made only of stop words,
 * such as "The Who", or of punctuation has no lexemes to match; it falls back
 * to the literal text in the item or source title, or a mix's billed artist.
 */
async function subscriptionSearchQueries(search: SubscriptionItemSearch) {
  const text = search.text || null
  const match = text === null ? null : searchQuery(text)
  const literal =
    text !== null &&
    (match === null ||
      LexemeRowsSchema.parse(
        (await db.execute(sql`select numnode(${match}) as nodes`)).rows,
      )[0]?.nodes === 0)
  const pattern = `%${(text ?? '').replace(/[\\%_]/g, '\\$&')}%`
  const ranked = literal ? null : match
  const eligibility: SQL[] = []
  if (search.eligibleOnly) {
    const { mixBrowseSourceEligibility } = await import('./browse-source-sql')
    eligibility.push(
      await mixBrowseSourceEligibility(sql`i.id`, sql`i.url`, sql`i.type`),
    )
  }
  const where = sql.join(
    [
      catalogScopeCondition(
        sql`i.id`,
        subscriptionItemMembership,
        search.scope ?? {},
        'subscription-item',
      ),
      ...(search.library
        ? [inSubscriptionLibrary(sql`i.type`, search.library)]
        : []),
      ...eligibility,
      ...(literal
        ? [
            sql`(i.title ilike ${pattern} or s.title ilike ${pattern}${
              search.library === 'mixes'
                ? sql` or exists (select 1 from jsonb_array_elements_text(i.artists) billed(value)
                    where billed.value ilike ${pattern})`
                : sql``
            })`,
          ]
        : []),
      ...(ranked
        ? [
            sql`i.search @@ ${ranked}`,
            // The index narrows on every field; titles-only rechecks the heavier weights.
            ...(search.fields === 'title'
              ? [sql`ts_filter(i.search, '{a,b}') @@ ${ranked}`]
              : []),
          ]
        : []),
      ...search.conditions,
    ],
    sql` and `,
  )
  const candidateIds = search.candidateIds
  // Anchor exact lookups on the narrow candidate set rather than walking
  // broadcast order until PostgreSQL can prove that no more candidates match.
  const candidateItems = candidateIds
    ? sql`lateral (select * from subscription_item where id = candidate.id offset 0) i`
    : sql`subscription_item i`
  const membership = candidateIds
    ? sql`from (${candidateIds}) candidate join ${candidateItems} on true`
    : sql`from ${candidateItems}`
  const source = sql`join subscription_source s on s.id = i.source_id`
  const members = sql`${membership} ${source} where ${where}`
  const matchingIds = sql`matching_ids as materialized (select i.id ${members})`
  const pageMembers = candidateIds
    ? sql`from matching_ids candidate join ${candidateItems} on true ${source}`
    : members
  const offset = (search.page - 1) * search.size
  const columns = sql`i.id, i.type, i.source_id, s.title as source_title,
    ${subscriptionItemMembership} as in_library,
    s.thumbnail_url as source_thumbnail_url, i.title, i.description,
    i.tags, extract(epoch from i.published_at)::float8 as published,
    i.published_precision, i.duration_sec, i.view_count, i.like_count,
    i.comment_count, i.live, i.artwork_url, i.artists, i.url,
    i.audio_url, extract(epoch from i.watched_at)::float8 as watched`
  const order = sql`order by ${search.order(ranked)}, i.id`
  const count = sql`select count(*) as total ${candidateIds ? sql`from matching_ids` : members}`
  const withMixes = search.library !== 'subscriptions'
  const displayColumns = withMixes
    ? sql`${columns}, mix.artists as library_artists,
    mix.labels as inherited_tags, mix.source as tag_source`
    : columns
  const pageRows = sql`matched_page join subscription_item i on i.id = matched_page.id
    join subscription_source s on s.id = i.source_id
    ${withMixes ? sql`left join (${mixPageMetadata(sql`matched_page`)}) mix on mix.id = i.id` : sql``}`
  function pageCtes(size: number) {
    return sql`with ${candidateIds ? sql`${matchingIds},` : sql``} matched_page as materialized (
      select i.id ${pageMembers} ${order} limit ${size} offset ${offset}
    )`
  }
  async function readPage(size: number) {
    const prefix = candidateIds ? sql`with ${matchingIds}` : sql``
    const result = await db.execute(
      withMixes
        ? sql`${pageCtes(size)} select ${displayColumns} from ${pageRows} ${order}`
        : sql`${prefix} select ${columns} ${pageMembers} ${order} limit ${size} offset ${offset}`,
    )
    return ItemRowsSchema.parse(result.rows)
  }
  /** The IDs of a page in its order, without the display columns. */
  async function readIds(size: number) {
    const prefix = candidateIds ? sql`with ${matchingIds}` : sql``
    const result = await db.execute(sql`${prefix} select i.id ${pageMembers}
      ${order} limit ${size} offset ${offset}`)
    return IdRowsSchema.parse(result.rows).map((row) => row.id)
  }
  function readSelection(selection: BrowseSelectionPositions) {
    const prefix = candidateIds ? sql`with ${matchingIds}` : sql``
    return readBrowseSelectionRows(
      sql`select i.id, row_number() over (${order}) as rank ${pageMembers}`,
      selection,
      prefix,
    )
  }
  async function readPageWithCount() {
    // Count and page share a snapshot. The count reads no display payload and
    // still returns a row when the requested page has no matches.
    const result = await db.execute(sql`${pageCtes(search.size)}
      select ${displayColumns}, totals.total from (${count}) totals
      left join (${pageRows}) on true
      ${order}`)
    return {
      rows: ItemRowsSchema.parse(result.rows.filter((row) => row.id !== null)),
      totalCount: TotalRowsSchema.element.parse(result.rows[0]).total,
    }
  }
  async function readCount() {
    const prefix = candidateIds ? sql`with ${matchingIds}` : sql``
    const result = await db.execute(sql`${prefix} ${count}`)
    return TotalRowsSchema.parse(result.rows)[0]?.total ?? 0
  }
  return {
    members,
    shownItems: sql`select i.id ${members}`,
    readPage,
    readIds,
    readSelection,
    readCount,
    readPageWithCount,
  }
}

function subscriptionItem(row: SubscriptionItemRow): SubscriptionItem {
  const shared = {
    inLibrary: row.in_library,
    id: row.id,
    sourceId: row.source_id,
    sourceTitle: row.source_title,
    sourceThumbnailUrl: row.source_thumbnail_url,
    title: row.title,
    description: row.description,
    tags: row.tags,
    publishedAt: new Date(row.published * 1000).toISOString(),
    publishedPrecision: row.published_precision,
    durationSec: row.duration_sec > 0 ? row.duration_sec : null,
    url: subscriptionItemUrl(row.type, row.id, row.url),
    watchedAt: isoSeconds(row.watched),
  }
  if (row.type === 'youtube')
    return SubscriptionItemSchema.parse({
      type: row.type,
      ...shared,
      viewCount: row.view_count,
      likeCount: row.like_count,
      commentCount: row.comment_count,
      live: row.live,
    })
  if (row.type === 'spotify')
    return SubscriptionItemSchema.parse({
      type: row.type,
      ...shared,
      artworkUrl: row.artwork_url,
    })
  return SubscriptionItemSchema.parse({
    type: row.type,
    ...shared,
    artworkUrl: row.artwork_url,
    artists: row.artists,
    audioUrl: row.audio_url,
    tags: row.inherited_tags ?? row.tags,
    ...(row.tag_source ? { tagSource: row.tag_source } : {}),
    libraryArtists: row.library_artists ?? [],
  })
}

const typeLabel = sql`(case i.type ${sql.join(
  SubscriptionTypeSchema.options.map(
    (type) => sql`when ${type} then ${subscriptionTypeLabels[type]}::text`,
  ),
  sql` `,
)} end)`

const textValues: Record<z.infer<typeof SubscriptionTextFieldSchema>, SQL> = {
  title: sql`i.title`,
  source: sql`s.title`,
  type: typeLabel,
  artist: sql`item_values.value`,
  genre: sql`item_values.value`,
  // Yes or No, as the film Watched field.
  watched: sql`(case when i.watched_at is null then 'No'::text else 'Yes'::text end)`,
  live: sql`(case i.live when 'live' then ${subscriptionLiveLabels.live}::text
    when 'upcoming' then ${subscriptionLiveLabels.upcoming}::text
    else ${subscriptionLiveLabels.none}::text end)`,
  hasRecording: sql`(case when nullif(i.audio_url, '') is null then 'No'::text else 'Yes'::text end)`,
}

const textArrays: Partial<
  Record<z.infer<typeof SubscriptionTextFieldSchema>, SQL>
> = {
  artist: sql`i.artists`,
  genre: sql`i.tags`,
}

/**
 * Exact, case-insensitive matches, as the other libraries' text filters. A
 * mix's tags are music genres: a tag filter resolves merged names and matches
 * the visible tags beneath it in the album tag hierarchy, by normalized name.
 */
function filterMatch(
  filter: BrowseFilter,
  library: SubscriptionLibrary,
  folders: ReadonlyMap<string, SQL>,
) {
  // PL-18: one hashed set of the playlist's items, as in the other libraries.
  if (filter.field === LIBRARY_PLAYLIST_FILTER_FIELD)
    return inLibraryPlaylist(library, filter.value, sql`i.id`)
  if (filter.field === PLAYLIST_FOLDER_FILTER_FIELD) {
    const members = folders.get(filter.value)
    if (members) return sql`coalesce(i.id in (${members}), false)`
  }
  const field = SubscriptionTextFieldSchema.safeParse(filter.field)
  if (!field.success || !subscriptionLibraryHasTextFilter(library, field.data))
    throw new ServerError({ statusCode: 422, message: 'Unknown text filter' })
  const value = sql`lower(${filter.value}::text)`
  if (field.data === 'genre' && library === 'mixes') {
    const wanted = matchingTagNames(normalizeTagName(filter.value), 'album')
    return sql`(exists (select 1 from jsonb_array_elements_text(i.tags) tag(value)
      where ${normalizedTagSql(sql`tag.value`)} in (${wanted}))
      or i.id in (select inherited.id from (${inheritedMixTags()}) inherited
        where ${normalizedTagSql(sql`inherited.name`)} in (${wanted})))`
  }
  if (field.data === 'genre')
    return sql`exists (select 1 from jsonb_array_elements_text(i.tags) tag(value) where lower(tag.value) = ${value})`
  if (field.data === 'artist')
    return sql`exists (select 1 from jsonb_array_elements_text(i.artists) artist(value) where lower(artist.value) = ${value})`
  return sql`lower(${textValues[field.data]}) = ${value}`
}

// Durations of zero are unknown: a live stream or premiere that has not finished.
const rangeColumns: Record<
  z.infer<typeof SubscriptionRangeFieldSchema>,
  { value: SQL; bound?: (value: number) => SQL }
> = {
  publishedAt: {
    value: sql`i.published_at`,
    // Epoch milliseconds to the stored UTC timestamp, so the index applies.
    bound: (value) =>
      sql`(to_timestamp(${value}::float8 / 1000) at time zone 'UTC')`,
  },
  durationSec: {
    value: sql`nullif(i.duration_sec, 0)`,
  },
  watchedAt: {
    value: sql`i.watched_at`,
    bound: (value) =>
      sql`(to_timestamp(${value}::float8 / 1000) at time zone 'UTC')`,
  },
  viewCount: { value: sql`i.view_count` },
  likeCount: { value: sql`i.like_count` },
  commentCount: {
    value: sql`i.comment_count`,
  },
}

function sortOrder(
  sortBy: SubscriptionSort,
  direction: 'asc' | 'desc',
  ranked: SQL | null,
) {
  const dir = direction === 'asc' ? sql`asc` : sql`desc`
  // Missing values sort last in both directions.
  const orders: Record<SubscriptionSort, SQL> = {
    // Relevance without a ranked search is by published date.
    relevance: ranked
      ? sql`ts_rank(i.search, ${ranked}) ${dir}, i.published_at desc`
      : sql`i.published_at ${dir}`,
    publishedAt: sql`i.published_at ${dir}`,
    title: sql`lower(i.title) ${dir}`,
    source: sql`lower(s.title) ${dir}`,
    durationSec: sql`nullif(i.duration_sec, 0) ${dir} nulls last`,
    watchedAt: sql`i.watched_at ${dir} nulls last`,
    viewCount: sql`i.view_count ${dir} nulls last`,
    likeCount: sql`i.like_count ${dir} nulls last`,
    commentCount: sql`i.comment_count ${dir} nulls last`,
  }
  return orders[sortBy]
}

/**
 * Browses stored videos and podcast episodes from subscribed sources with the
 * other libraries' filter semantics: required and excluded filters, one any-of
 * group across fields, and inclusive ranges with an optional missing value.
 */
function subscriptionBrowseSearch(
  query: SubscriptionItemQuery,
  sourceId = query.sourceId,
  folders: ReadonlyMap<string, SQL> = new Map(),
): SubscriptionItemSearch {
  const { library } = query
  const conditions =
    sourceId === undefined ? [] : [sql`i.source_id = ${sourceId}`]
  const any: SQL[] = []
  for (const filter of query.filters) {
    const match = filterMatch(filter, library, folders)
    if (filter.mode === 'exclude') conditions.push(sql`not (${match})`)
    else if (filter.mode === 'required') conditions.push(match)
    else any.push(match)
  }
  if (any.length) conditions.push(sql`(${sql.join(any, sql` or `)})`)
  for (const range of query.ranges) {
    const field = SubscriptionRangeFieldSchema.safeParse(range.field)
    if (!field.success || !subscriptionLibraryHasRange(library, field.data))
      throw new ServerError({
        statusCode: 422,
        message: 'Unknown numeric filter',
      })
    const { value, bound } = rangeColumns[field.data]
    conditions.push(rangeCondition(range, value, bound))
  }
  const sortBy = query.sortBy ?? (query.q ? 'relevance' : 'publishedAt')
  if (!subscriptionLibraryHasSort(library, sortBy))
    throw new ServerError({ statusCode: 422, message: 'Unknown sort' })
  return {
    library,
    scope: query,
    eligibleOnly: library === 'mixes' && query.eligibleOnly === 'true',
    text: query.q,
    fields: query.fields,
    conditions,
    order: (ranked) => sortOrder(sortBy, query.direction, ranked),
    page: query.page,
    size: query.size,
  }
}

async function prepareSubscriptionBrowseSearch(
  query: SubscriptionItemQuery,
  sourceId = query.sourceId,
  folderPath?: readonly string[],
) {
  if (
    !query.filters.some(({ field }) => field === PLAYLIST_FOLDER_FILTER_FIELD)
  )
    return subscriptionBrowseSearch(query, sourceId)
  // Folder membership imports tracks, which loads the job runner. Keep it
  // out of subscription sync initialization, like loadTracks below.
  const { playlistFolderFilterMembers } =
    await import('./playlist-folder-members')
  return subscriptionBrowseSearch(
    query,
    sourceId,
    await playlistFolderFilterMembers(query.library, query.filters, folderPath),
  )
}

async function subscriptionItemPage(
  search: SubscriptionItemSearch,
): Promise<SubscriptionItemPage> {
  const { readPageWithCount } = await subscriptionSearchQueries(search)
  const { rows, totalCount } = await readPageWithCount()
  return SubscriptionItemPageSchema.parse({
    items: rows.map((row) => subscriptionItem(row)),
    totalCount,
    page: search.page,
    size: search.size,
    pageCount: Math.ceil(totalCount / search.size),
  })
}

export async function listSubscriptionItems(
  query: SubscriptionItemQuery,
  sourceId = query.sourceId,
): Promise<SubscriptionItemPage> {
  return subscriptionItemPage(
    await prepareSubscriptionBrowseSearch(query, sourceId),
  )
}

/**
 * Match billed artists and show titles by exact normalized name. Keep the
 * original search-vector condition for names with searchable words.
 */
/** Mixes naming any of the names: an artist's own and the names it keeps. */
function artistMixes(
  names: string[],
  query: ArtistMixQuery,
  artistId?: string,
) {
  const keys = sql.join(
    names.map((name) => nameKey(sql`${name}::text`)),
    sql`, `,
  )
  const search = subscriptionBrowseSearch({
    library: 'mixes',
    q: query.q,
    fields: 'all',
    filters: [],
    ranges: [],
    sortBy: query.sortBy,
    direction: query.direction,
    page: query.page,
    size: query.size,
  })
  const aliases = sql`select r.source_id,r.source_key,coalesce(a.merged_into_id,a.id) artist_id
      from match_review_item r join artist a on a.id=r.target_id where r.step='mix-billing'`
  const candidateIds = sql`
    select i.id from subscription_item i
    where subscription_artist_name_keys(i.artists) && array[${keys}]
    ${
      artistId
        ? sql`and exists(select from jsonb_array_elements_text(i.artists) n(name)
     where lower(trim(name)) in (${keys}) and not exists(select from (${aliases}) x
       where x.source_id=i.id and x.source_key=lower(trim(n.name))))
    union select i.id from subscription_item i join (${aliases}) x on x.source_id=i.id
      where x.artist_id=${artistId} and x.source_key=any(subscription_artist_name_keys(i.artists))`
        : sql``
    }
    union
    select i.id from subscription_source s
    join subscription_item i on i.source_id = s.id
    where s.subscribed and ${nameKey(sql`s.title`)} in (${keys})
    union
    select i.id from subscription_item i
    join subscription_source s on s.id = i.source_id
    where i.added_to_library and not s.subscribed
      and ${nameKey(sql`s.title`)} in (${keys})`
  if (!artistId && names.every((name) => name.match(WORD_PARTS)))
    search.conditions.push(
      sql`(${sql.join(
        names.map(
          (name) => sql`i.search @@ plainto_tsquery('simple', ${name})`,
        ),
        sql` or `,
      )})`,
    )
  return { ...search, candidateIds }
}

/**
 * A page of the mixes that bill a library artist's name, or a name it keeps,
 * or are on its show.
 */
export async function listMixesNamingArtist(
  name: string,
  query: ArtistMixQuery,
  keptNames: string[] = [],
  artistId?: string,
) {
  return subscriptionItemPage(
    artistMixes([name, ...keptNames], query, artistId),
  )
}

export async function countMixesNamingArtist(
  name: string,
  keptNames: string[] = [],
  artistId?: string,
) {
  const { readCount } = await subscriptionSearchQueries(
    artistMixes(
      [name, ...keptNames],
      {
        page: 1,
        size: 1,
        sortBy: 'publishedAt',
        direction: 'desc',
      },
      artistId,
    ),
  )
  return readCount()
}

const SubscriptionDiagnosticRowsSchema = z.array(
  z.object({
    id: SubscriptionItemIdSchema,
    source_id: SubscriptionSourceIdSchema,
    type: SubscriptionProviderSchema,
    title: z.string(),
    source_title: z.string(),
  }),
)

/** Videos and episodes are stored by native ID together with their source ID; mixes are left out. */
export async function listSubscriptionMatchDiagnostics(
  query: MatchDiagnosticsQuery,
) {
  const provider = SubscriptionProviderSchema.safeParse(query.sortBy)
  let sort: SQL
  if (provider.success)
    sort = sql`case when i.type = ${provider.data} then lower(i.title) end`
  else if (query.sortBy === 'creator') sort = sql`lower(s.title)`
  else if (query.sortBy === 'name') sort = sql`lower(i.title)`
  else
    throw new ServerError({
      statusCode: 422,
      message: 'Unknown subscription diagnostics sort.',
    })

  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`
  const conditions = (query.q ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const pattern = `%${word.replace(/[\\%_]/g, '\\$&')}%`
      return sql`(i.title ilike ${pattern} or s.title ilike ${pattern}
        or i.id ilike ${pattern} or s.id ilike ${pattern})`
    })
  const members = sql`from subscription_item i
    join subscription_source s on s.id = i.source_id
    where ${sql.join(
      [
        subscriptionItemMembership,
        inSubscriptionLibrary(sql`i.type`, 'subscriptions'),
        ...conditions,
      ],
      sql` and `,
    )}`
  const [count, page] = await Promise.all([
    db.execute(sql`select count(*) as total ${members}`),
    db.execute(sql`
      select i.id, i.source_id, i.type, i.title, s.title as source_title
      ${members}
      order by ${sort} ${direction} nulls last, lower(i.title), i.id
      limit ${query.size} offset ${(query.page - 1) * query.size}
    `),
  ])
  const totalCount = TotalRowsSchema.parse(count.rows)[0]?.total ?? 0
  return MatchDiagnosticsPageSchema.parse({
    providers: [
      { key: 'youtube', label: 'YouTube' },
      { key: 'spotify', label: 'Spotify' },
    ],
    items: SubscriptionDiagnosticRowsSchema.parse(page.rows).map((row) => ({
      id: row.id,
      name: row.title,
      creator: row.source_title,
      sourceId: row.source_id,
      matches: [
        {
          provider: row.type,
          name: row.title,
          creator: row.source_title,
          identifier: row.id,
        },
      ],
    })),
    totalCount,
    pageCount: Math.ceil(totalCount / query.size),
  })
}

export async function listSubscriptionBrowsePage(query: SubscriptionItemQuery) {
  const { readPage } = await subscriptionSearchQueries(
    await prepareSubscriptionBrowseSearch(query),
  )
  const rows = await readPage(query.size + 1)
  return {
    items: rows.slice(0, query.size).map((row) => subscriptionItem(row)),
    page: query.page,
    size: query.size,
    hasMore: rows.length > query.size,
  }
}

/** The IDs of a Browse query in its order from the first row, at most `limit`. */
export async function querySubscriptionSelectionIds(
  query: SubscriptionItemQuery,
  limit: number,
) {
  const { readIds } = await subscriptionSearchQueries(
    await prepareSubscriptionBrowseSearch({ ...query, page: 1, size: limit }),
  )
  return readIds(limit)
}

/** The complete stored view membership. Subscriptions and Mixes have no result cap. */
export async function querySubscriptionPlaylistViewItems(
  query: SubscriptionItemQuery,
  folderPath: readonly string[],
) {
  const { shownItems } = await subscriptionSearchQueries(
    await prepareSubscriptionBrowseSearch(query, query.sourceId, folderPath),
  )
  return shownItems
}

export async function querySubscriptionBrowseSelectionRows(
  query: SubscriptionItemQuery,
  selection: BrowseSelectionPositions,
) {
  const { readSelection } = await subscriptionSearchQueries(
    await prepareSubscriptionBrowseSearch(query),
  )
  return readSelection(selection)
}

/** PL-02: Browse of `library` at the In library scope can list item `id`. */
export function listedInSubscriptionLibrary(
  library: SubscriptionLibrary,
  id: SQL,
) {
  return sql`exists (select 1 from subscription_item i
    join subscription_source s on s.id = i.source_id
    where i.id = ${id} and ${inSubscriptionLibrary(sql`i.type`, library)}
      and ${catalogScopeCondition(
        sql`i.id`,
        subscriptionItemMembership,
        { libraryScope: 'library' },
        'subscription-item',
      )})`
}

/** Browse rows of stored items of either library, in the order of `ids`. */
export async function loadSubscriptionItems(ids: string[]) {
  if (!ids.length) return []
  const { readPage } = await subscriptionSearchQueries({
    scope: { libraryScope: 'all' },
    fields: 'all',
    conditions: [sql`i.id = any(${sql.param(ids)}::text[])`],
    order: () => sql`i.published_at desc`,
    page: 1,
    size: ids.length,
  })
  const rows = new Map(
    (await readPage(ids.length)).map((row) => [row.id, subscriptionItem(row)]),
  )
  return ids.flatMap((id) => {
    const item = rows.get(id)
    return item ? [item] : []
  })
}

export async function countSubscriptionBrowseItems(
  query: SubscriptionItemQuery,
) {
  const { members, readCount } = await subscriptionSearchQueries(
    await prepareSubscriptionBrowseSearch(query),
  )
  const totalCount =
    query.library === 'mixes' && query.eligibleOnly === 'true'
      ? await readCount()
      : await countCache(JSON.stringify(dialect.sqlToQuery(members)), readCount)
  return { totalCount }
}

/**
 * The filtered count and, for "N of M", the count Clear filters leaves:
 * every stored item of a subscribed source, without search, filters, ranges
 * or a channel.
 */
export async function subscriptionBrowseCounts(query: SubscriptionItemQuery) {
  const filtered =
    Boolean(query.q) ||
    query.eligibleOnly === 'true' ||
    query.filters.length > 0 ||
    query.ranges.length > 0 ||
    query.sourceId !== undefined
  const [{ totalCount }, unfiltered] = await Promise.all([
    countSubscriptionBrowseItems(query),
    filtered
      ? countSubscriptionBrowseItems({
          ...query,
          q: undefined,
          eligibleOnly: undefined,
          filters: [],
          ranges: [],
          sourceId: undefined,
        })
      : undefined,
  ])
  return { totalCount, unfilteredCount: unfiltered?.totalCount ?? totalCount }
}

const MixTrackRowsSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    artist: z.string().nullable(),
    position: z.number().int().positive(),
  }),
)

/**
 * A mix's catalog tracks in position order, each with its Tracks Browse item
 * (in the library or not) for the tracklist's Browse rows.
 */
async function mixTracklist(id: string) {
  const rows = MixTrackRowsSchema.parse(
    (
      await db.execute(sql`
    select distinct on (o.position) t.id, t.title,
      o.details->>'creditedArtist' as artist, o.position
    from catalog_observation o
    join media_item t on t.id = o.media_item_id
    where o.subject_kind = 'subscription-item' and o.subject_id = ${id}
      and o.relationship_role = 'mix-track' and o.position > 0
      and t.media_type = 'track' and t.metadata->>'legacyHidden' is distinct from 'true'
    order by o.position, o.observed_at desc, o.id
    limit 100
  `)
    ).rows,
  )
  // Loaded on use: a module-level import of tracks changes the order the
  // subscription sync modules load in.
  const { loadTracks } = await import('./tracks')
  const items = new Map(
    (await loadTracks([...new Set(rows.map((row) => row.id))])).map((item) => [
      item.id,
      item,
    ]),
  )
  return rows.map((row) => {
    const item = items.get(row.id)
    return item ? { ...row, item } : row
  })
}

/**
 * One stored item of a subscribed source, of either library, for a link to a
 * row outside the loaded pages. A mix carries the library artists named by
 * its billed artists or its show.
 */
export async function getSubscriptionItem(id: string) {
  const { readPage } = await subscriptionSearchQueries({
    scope: { libraryScope: 'all' },
    fields: 'all',
    conditions: [sql`i.id = ${id}`],
    order: () => sql`i.published_at desc`,
    page: 1,
    size: 1,
  })
  const [row] = await readPage(1)
  if (!row) return null
  if (subscriptionLibraryOf(row.type) !== 'mixes') return subscriptionItem(row)
  if (row.type !== 'lotradio') return subscriptionItem(row)
  const [tracklist, metadata] = await Promise.all([
    mixTracklist(id),
    storedMixEpisodeMetadata(db, [id]),
  ])
  return SubscriptionItemSchema.parse({
    ...subscriptionItem(row),
    ...(tracklist.length
      ? {
          tracklist,
          description: lotRadioAbout(
            row.description,
            lotRadioTracklistText(tracklist),
            metadata.get(id)?.description,
          ),
        }
      : {}),
  })
}

const UpdatedRowsSchema = z.array(z.object({ id: z.string() }))

/**
 * Sets the watched date of a stored item of a subscribed source, or clears it
 * with null. No provider supplies it and a sync never changes it.
 */
export async function setSubscriptionItemWatched(
  id: string,
  { watchedAt }: SubscriptionItemPatch,
) {
  const value =
    watchedAt === null
      ? sql`null`
      : sql`(${watchedAt}::timestamptz at time zone 'UTC')`
  const updated = UpdatedRowsSchema.parse(
    (
      await db.execute(sql`
        update subscription_item i set watched_at = ${value}
        from subscription_source s
        where i.id = ${id} and s.id = i.source_id and ${subscriptionItemMembership}
        returning i.id`)
    ).rows,
  )
  const item = updated.length ? await getSubscriptionItem(id) : null
  if (!item)
    throw new ServerError({ statusCode: 404, message: 'Item not found' })
  return item
}

const SourceRowsSchema = z.array(
  z.object({
    in_library: z.boolean(),
    subscribed: z.boolean(),
    id: z.string(),
    type: SubscriptionTypeSchema,
    title: z.string(),
    handle: z.string().nullable(),
    description: z.string().nullable(),
    thumbnail_url: z.string().nullable(),
    url: z.string().nullable(),
    subscriber_count: CountSchema,
    item_total: CountSchema,
    history_complete: z.boolean(),
    stored: z.coerce.number(),
    latest: z.coerce.number().nullable(),
  }),
)

type SourceLookup = {
  library?: SubscriptionLibrary
  type?: SubscriptionType
  id?: string
} & CatalogScopeQuery

const sourceColumns = sql`s.id, s.type, s.title, s.handle, s.description, s.thumbnail_url,
  s.subscribed, ${subscriptionSourceMembership} as in_library,
  s.url, s.subscriber_count, s.item_total, s.history_complete,
  stats.stored, extract(epoch from stats.latest)::float8 as latest`

function sourceStats(input: CatalogScopeQuery) {
  return sql`cross join lateral (
    select count(*) as stored, max(i.published_at) as latest
    from subscription_item i where i.source_id = s.id and
      ${catalogScopeCondition(sql`i.id`, subscriptionItemMembership, input, 'subscription-item')}
  ) stats`
}

function sourceScope(input: SourceLookup) {
  return sql`${catalogScopeCondition(sql`s.id`, subscriptionSourceMembership, input, 'subscription-source')}
    ${input.library ? sql`and ${inSubscriptionLibrary(sql`s.type`, input.library)}` : sql``}
    ${input.type ? sql`and s.type = ${input.type}` : sql``}
    ${input.id === undefined ? sql`` : sql`and s.id = ${input.id}`}`
}

function subscriptionSource(row: z.infer<typeof SourceRowsSchema>[number]) {
  const shared = {
    inLibrary: row.in_library,
    subscribed: row.subscribed,
    id: row.id,
    title: row.title,
    description: row.description,
    thumbnailUrl: row.thumbnail_url,
    url: subscriptionSourceUrl(row.type, row.id, row.url),
    storedItems: row.stored,
    latestItemAt: isoSeconds(row.latest),
    historyComplete: row.history_complete,
  }
  return row.type === 'youtube'
    ? {
        type: row.type,
        ...shared,
        handle: row.handle,
        subscriberCount: row.subscriber_count,
      }
    : { type: row.type, ...shared, itemTotal: row.item_total }
}

/** Sources with their stored item counts; a read by ID leaves the library out. */
async function readSubscriptionSources(input: SourceLookup) {
  const rows = SourceRowsSchema.parse(
    (
      await db.execute(sql`
        select ${sourceColumns} from subscription_source s ${sourceStats(input)}
        where ${sourceScope(input)}
        order by lower(s.title), s.id`)
    ).rows,
  )
  return SubscriptionSourceListSchema.parse({
    items: rows.map(subscriptionSource),
  })
}

function sourceBrowse(query: SubscriptionSourceBrowseQuery) {
  const handle = sql`case when s.type = 'youtube' then s.handle end`
  const where = sql`${sourceScope(query)}
    ${query.q ? sql`and position(lower(${query.q}) in lower(s.title || ' ' || coalesce(${handle}, ''))) > 0` : sql``}
    ${query.types.length ? sql`and s.type = any(${sql.param(query.types)}::text[])` : sql``}
    ${query.history.length === 1 ? sql`and s.history_complete = ${query.history[0] === 'complete'}` : sql``}`
  const typeNames = sql.join(
    subscriptionLibraryTypes[query.library].map(
      (type) => sql`when ${type} then ${subscriptionTypeLabels[type]}`,
    ),
    sql` `,
  )
  const sortValues = {
    title: sql`lower(s.title)`,
    type: sql`lower(case s.type ${typeNames} end)`,
    storedItems: sql`stats.stored`,
    latestItemAt: sql`stats.latest`,
    size: sql`case when s.type = 'youtube' then s.subscriber_count else s.item_total end`,
    description: sql`lower(s.description)`,
    handle: sql`lower(${handle})`,
    historyComplete: sql`s.history_complete`,
  }
  const ascending =
    query.sortBy === 'historyComplete'
      ? query.direction === 'desc'
      : query.direction === 'asc'
  const order = sql`order by ${sortValues[query.sortBy]} ${ascending ? sql`asc` : sql`desc`} nulls last, lower(s.title), s.id`
  const stats =
    query.sortBy === 'storedItems' || query.sortBy === 'latestItemAt'
      ? sourceStats(query)
      : sql``
  return { where, order, stats }
}

export function querySubscriptionSourceSelectionRows(
  query: SubscriptionSourceBrowseQuery,
  selection: BrowseSelectionPositions,
) {
  const { where, order, stats } = sourceBrowse(query)
  return readBrowseSelectionRows(
    sql`select s.id, row_number() over (${order}) as rank
    from subscription_source s ${stats} where ${where}`,
    selection,
  )
}

export async function listSubscriptionSourceBrowsePage(
  query: SubscriptionSourceBrowseQuery,
) {
  const { where, order, stats } = sourceBrowse(query)
  const narrowed = Boolean(
    query.q || query.types.length || query.history.length,
  )
  const { rows } = await db.execute(sql`
    with matching as materialized (select s.id from subscription_source s where ${where}),
    page as (
      select s.id, row_number() over (${order}) as rank
      from matching join subscription_source s on s.id = matching.id ${stats}
      ${order} limit ${query.size} offset ${(query.page - 1) * query.size}
    )
    select ${sourceColumns}, totals.total
      ${narrowed && query.page === 1 ? sql`, (select count(*)::int from subscription_source s where ${sourceScope(query)}) as unfiltered` : sql``}
      from (select count(*)::int as total from matching) totals
      left join (page join subscription_source s on s.id = page.id ${sourceStats(query)}) on true
      order by page.rank
  `)
  const { total: totalCount, unfiltered } = z
    .object({
      total: z.number(),
      unfiltered: z.number().optional(),
    })
    .parse(rows[0])
  return SubscriptionSourceBrowsePageSchema.parse({
    items: SourceRowsSchema.parse(rows.filter((row) => row.id !== null)).map(
      subscriptionSource,
    ),
    page: query.page,
    size: query.size,
    hasMore: query.page * query.size < totalCount,
    totalCount,
    unfilteredCount: unfiltered,
  })
}

/**
 * Every subscribed channel and podcast, or every station show, with its
 * stored item count.
 */
export async function listSubscriptionSources(
  input: z.input<typeof SubscriptionSourceQuerySchema> = {},
) {
  return readSubscriptionSources(SubscriptionSourceQuerySchema.parse(input))
}

/** A channel, podcast or show and its items, read in the library of its type. */
export async function getSubscriptionSource(
  id: string,
  query: SubscriptionItemQuery,
) {
  const {
    items: [source],
  } = await readSubscriptionSources({ id, libraryScope: 'all' })
  if (!source)
    throw new ServerError({ statusCode: 404, message: 'Channel not found' })
  return SubscriptionSourceDetailSchema.parse({
    source,
    items: await listSubscriptionItems(
      { ...query, library: subscriptionLibraryOf(source.type) },
      id,
    ),
  })
}

const FacetRowSchema = z.object({
  field: z.string(),
  value: z.string(),
  count: z.coerce.number().int().positive(),
})
const facetCache = createDatabaseReadCache<z.infer<typeof FacetRowSchema>[]>({
  maxEntries: 4,
  maxValueBytes: 512 * 1024,
})

const facetFields = (library: SubscriptionLibrary) =>
  subscriptionBrowseFieldsFor(library).filter(
    (field) => field.type === 'text' && field.filterable,
  )

type SubscriptionFacetField = {
  key: z.infer<typeof SubscriptionTextFieldSchema>
  patterns: string[]
}

function facetValuesWhere(value: SQL, { patterns }: SubscriptionFacetField) {
  return and(
    sql`${value} is not null and ${value} <> ''`,
    ...patterns.map((pattern) => sql`${value} ilike ${pattern}`),
  )
}

/** Group low-cardinality values together before emitting one row per field. */
function scalarFacetCounts(fields: SubscriptionFacetField[], members: SQL) {
  const columns = sql.join(
    fields.map(({ key }) => sql.identifier(key)),
    sql`, `,
  )
  const dimensions = fields.map(
    ({ key }) => sql`${textValues[key]} as ${sql.identifier(key)}`,
  )
  const values = fields.map((field) => {
    const value = sql`bucket.${sql.identifier(field.key)}`
    return sql`select ${field.key}::text as field, ${value} as value
        where ${facetValuesWhere(value, field)}`
  })
  return sql`select choice.field, min(choice.value) as value, sum(bucket.items)::int as count
    from (select ${columns}, count(*) as items
      from (select ${sql.join(dimensions, sql`, `)} ${members}) visible
      group by ${columns}) bucket
    cross join lateral (${sql.join(values, sql` union all `)}) choice
    group by choice.field, lower(choice.value)`
}

async function queryFacets(query: SubscriptionFacetQuery) {
  const fields = facetFields(query.library)
  const limit = Math.min(
    query.limitPerField,
    Math.max(1, Math.floor(1000 / fields.length)),
  )
  const words = (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const facetInputs = fields.map((field): SubscriptionFacetField => {
    const key = SubscriptionTextFieldSchema.parse(field.key)
    // A word in the field's label, such as "channel", selects the field
    // instead of filtering its values.
    return {
      key,
      patterns: words
        .filter(
          (word) =>
            key === 'title' || !`${field.label}:`.toLowerCase().includes(word),
        )
        .map((word) => `%${word.replace(/[\\%_]/g, '\\$&')}%`),
    }
  })
  const membership = sql`from subscription_item i
    join subscription_source s on s.id = i.source_id`
  const visibility = catalogScopeCondition(
    sql`i.id`,
    subscriptionItemMembership,
    query,
    'subscription-item',
  )
  const scope = sql`${visibility}
    and ${inSubscriptionLibrary(sql`i.type`, query.library)}`
  const order = sql`case when lower(value) = ${query.q?.toLowerCase() ?? ''} then 0 else 1 end,
    count desc, value asc`
  // For title and typed channel suggestions, let PostgreSQL match the
  // indexed column before it joins and groups the visible items.
  const readSeparately = ({ key, patterns }: SubscriptionFacetField) =>
    key === 'title' || (key === 'source' && patterns.length > 0)
  const scalar = scalarFacetCounts(
    facetInputs.filter(
      (field) => !textArrays[field.key] && !readSeparately(field),
    ),
    sql`${membership} where ${scope}`,
  )
  const limitField = (counts: SQL) =>
    sql`(select field, value, count from (${counts}) counts order by ${order} limit ${limit})`
  const queries = facetInputs.flatMap((field) => {
    const { key } = field
    if (readSeparately(field)) {
      const value = textValues[key]
      return [
        limitField(sql`select ${key}::text as field, min(${value}) as value, count(*)::int as count
        ${membership} where ${scope} and ${facetValuesWhere(value, field)}
        group by lower(${value})`),
      ]
    }
    const arrays = textArrays[key]
    if (!arrays) return []
    const mixGenres = key === 'genre' && query.library === 'mixes'
    const tags = mixGenres ? sql`coalesce(fallback.tags, ${arrays})` : arrays
    // Suggestions span the library. Resolve canonical tags once instead of
    // scanning the tag table again for each distinct artist label.
    const fallback = mixGenres
      ? sql`left join (select id, jsonb_agg(name) as tags
        from (${inheritedMixTags(visibility, 'all')}) inherited group by id) fallback on fallback.id = i.id`
      : sql``
    // Items with identical arrays contribute the same values. Expand each
    // array once and count the items behind it once per case-insensitive value.
    return [
      limitField(sql`select ${key}::text as field, min(item_values.value) as value,
        sum(bucket.items)::int as count
      from (select ${tags} as tags, count(*) as items
        ${membership} ${fallback} where ${scope} and ${tags} <> '[]'::jsonb group by 1) bucket
      cross join lateral (
        select min(raw.value) as value from jsonb_array_elements_text(bucket.tags) raw(value)
        where ${facetValuesWhere(sql`raw.value`, field)} group by lower(raw.value)
      ) item_values
      group by lower(item_values.value)`),
    ]
  })
  const statement = sql`select field, value, count from (
      select *, row_number() over (partition by field order by ${order}) as position
      from (${scalar}) counts
    ) ranked where position <= ${limit}
    union all ${sql.join(queries, sql` union all `)}`
  const result = await measureRequestPhase('facetLive', () =>
    query.library === 'mixes'
      ? db.transaction(
          async (tx) => {
            // The inheritance estimate can make a nested loop walk every
            // artist label for every eligible mix. Compilation adds startup cost.
            await tx.execute(sql`select set_config('jit', 'off', true),
              set_config('enable_nestloop', 'off', true)`)
            return tx.execute(statement)
          },
          { accessMode: 'read only' },
        )
      : db.execute(statement),
  )
  return z.array(FacetRowSchema).parse(result.rows)
}

/**
 * Filter suggestions for each text field of one library (title, channel or
 * show, type or station, artist and tag values), counted over every item of
 * that library and limited per field.
 */
export async function listSubscriptionFacets(
  input: Partial<SubscriptionFacetQuery> = {},
) {
  const query = SubscriptionFacetQuerySchema.parse(input)
  const fields = facetFields(query.library)
  const rows = await facetCache(JSON.stringify(query), () => queryFacets(query))
  return rows
    .map((row) => ({
      ...row,
      label: `${fields.find((field) => field.key === row.field)?.label ?? row.field}: ${row.value}`,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
}
