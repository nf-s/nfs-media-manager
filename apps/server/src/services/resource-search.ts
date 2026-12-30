import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { youtubeThumbnailUrl } from '@repo/schemas/youtube'
import {
  MixStationSchema,
  SubscriptionProviderSchema,
} from '@repo/schemas/subscriptions'
import {
  RESOURCE_SEARCH_GROUP_SIZE,
  ResourceSearchGroupKindSchema,
  ResourceSearchResultSchema,
  type ResourceSearchGroup,
  type ResourceSearchGroupKind,
  type ResourceSearchQuery,
  type ResourceSearchResponse,
  type ResourceSearchResult,
} from '@repo/schemas/resource-search'
import type { db } from '@/lib/db'
import { foldSearchText, searchTokens } from '@/lib/resource-search-text'
import { spotifyAlbumId } from '@/lib/spotify-api'
import { artistArtwork } from './artist-library'
import { artistLibraryMusicCounts } from './artist-browse'
import { notAlbumEdition, unarchivedMedia } from './browse'
import { collectionItemCount, matchingCollections } from './collections'
import { personFilmCredits } from './creators'
import { summaryColumns } from './library-playlists'
import {
  isoTimestamp,
  playlistTrackStats,
  visiblePlaylists,
} from './playlist-directory'
import { drainResourceSearchMarks } from './resource-search-index'
import {
  compareResourceSearchGroups,
  LIBRARY_PLAYS_BONUS,
  oneEditPatterns,
  ResourceSearchIndexKindSchema,
  resourceSearchGroupOf,
  tokenPattern,
  type ResourceSearchGroupRank,
} from './resource-search-match'
import { creditedArtists, trackArtwork } from './tracks'
import { albumTrackDurationExpression } from './track-values'

type Database = typeof db

/** Marks a read renders before it answers again; maintenance renders the rest. */
const READ_DRAIN = { limit: 200, budgetMs: 300 }

/** Every token is in `key` the way it matches `search_text`. */
function containsTokens(key: SQL, tokens: readonly string[]) {
  return sql.join(
    tokens.map((token) => sql`(' ' || ${key}) like ${tokenPattern(token)}`),
    sql` and `,
  )
}

/**
 * The rank of a folded name against the folded query: 0 the name, 1 starts
 * with it, 2 every token starts a word, 3 every token is in it, 4 neither.
 * Spaces do not count for 0 and 1, so `acdc` is the name `ac dc`; `squash`
 * is the name without its spaces and `squashed` the typed text without them.
 */
function rankClass(
  key: SQL,
  squash: SQL,
  tokens: readonly string[],
  squashed: string,
) {
  const startsWords = sql.join(
    tokens.map((token) => sql`(' ' || ${key}) like ${`% ${token}%`}`),
    sql` and `,
  )
  return sql`case
    when ${squash} = ${squashed} then 0
    when ${squash} like ${`${squashed}%`} then 1
    when ${startsWords} then 2
    when ${containsTokens(key, tokens)} then 3
    else 4 end`
}

/** Play scores beyond this rank as equal. */
const SCORE_CAP = 2 ** 23 - 1
/** An alternate name's rank and position, packed as rank * ALT_RANK + position. */
const ALT_RANK = 1_000_000
const groupCodes = sql`${sql.param(ResourceSearchGroupKindSchema.options)}::text[]`

/**
 * A row's place among the matches as one number, smallest first: bits 59-62
 * its group, 56-58 the rank class, 55 an alternate-name match, 32-54 the
 * play score (plays, plus LIBRARY_PLAYS_BONUS in the library) below
 * SCORE_CAP, and 0-31 the first bytes of the folded title. Reads the columns
 * of `m`.
 */
function rankKey(rank: SQL, alternate: SQL) {
  return sql`(m.grp_code::bigint << 59) | ((${rank})::bigint << 56)
    | ((${alternate})::int::bigint << 55)
    | ((${SCORE_CAP}::int - least(m.plays + m.in_library::int * ${LIBRARY_PLAYS_BONUS}::int,
      ${SCORE_CAP}::int))::bigint << 32)
    | m.title_order`
}

function exactMatch(tokens: readonly string[]) {
  return sql.join(
    tokens.map((token) => sql`r.search_text like ${tokenPattern(token)}`),
    sql` and `,
  )
}

/** The most tokens that may match with a typo; the others match as typed. */
const MAX_TYPO_TOKENS = 8

/** The tokens that may match one edit away, with their patterns. */
function typoPatterns(tokens: readonly string[]) {
  const typos = new Map<string, string[]>()
  for (const token of tokens) {
    const patterns = oneEditPatterns(token)
    if (patterns.length && typos.size < MAX_TYPO_TOKENS)
      typos.set(token, patterns)
  }
  return typos
}

/** Tokens long enough for a typo may also match one edit away. */
function typoMatch(tokens: readonly string[]) {
  const typos = typoPatterns(tokens)
  return sql.join(
    tokens.map((token) => {
      const patterns = typos.get(token) ?? []
      const exact = sql`r.search_text like ${tokenPattern(token)}`
      return patterns.length
        ? sql`(${exact} or r.search_text like any(${sql.param(patterns)}::text[]))`
        : exact
    }),
    sql` and `,
  )
}

const subscriptionTypes = sql`${sql.param(SubscriptionProviderSchema.options)}::text[]`
const stationTypes = sql`${sql.param(MixStationSchema.options)}::text[]`
const noCreators = sql`'[]'::jsonb`

function mediaBranches() {
  return [
    sql`select jsonb_build_object(
        'title', media_item.title,
        'creators', ${creditedArtists(sql`media_item.id`, 'artist')},
        'artworkUrl', media_item.artwork_url,
        'releaseDate', ${isoTimestamp(sql`media_item.release_date`)},
        'trackCount', album.track_count,
        'spotifyUrl', album.spotify_url,
        'links', coalesce((select jsonb_agg(jsonb_build_object('url', l.url) order by l.url)
          from external_link l where l.media_item_id = media_item.id
            and l.url like 'https://open.spotify.com/%'), '[]'::jsonb),
        'providerReferences', coalesce((select jsonb_agg(jsonb_build_object(
            'referenceType', r.reference_type, 'externalId', r.external_id) order by r.external_id)
          from provider_reference r where r.media_item_id = media_item.id
            and r.reference_type = 'spotify'), '[]'::jsonb)) as data
      from media_item join album on album.media_item_id = media_item.id
      where page.kind = 'album' and media_item.id = page.id
        and media_item.media_type = 'album' and ${unarchivedMedia} and ${notAlbumEdition}`,
    sql`select jsonb_build_object(
        'title', media_item.title,
        'creators', credits.list,
        'artists', coalesce((select jsonb_agg(credit->'name' order by n)
          from jsonb_array_elements(credits.list) with ordinality e(credit, n)), '[]'::jsonb),
        'artistCredits', credits.list,
        'artworkUrl', ${trackArtwork(sql`media_item`, sql`am`)},
        'albumName', coalesce(lt.album_name, am.title),
        'album', case when am.id is not null then jsonb_build_object(
          'id', am.id, 'title', am.title, 'inLibrary', am.in_library) end,
        'spotifyTrackId', lt.spotify_track_id,
        'spotifyAlbumId', lt.spotify_album_id,
        -- The Tracks Browse list row's values, from the same row.
        'durationSec', coalesce(lt.duration_sec, ${albumTrackDurationExpression(sql`lt.media_item_id`, sql`lt.album_media_item_id`)}),
        'scrobbles', lt.scrobble_count,
        'dateAdded', case when media_item.in_library then ${isoTimestamp(sql`lt.date_added`)} end) as data
      from library_track lt
      join media_item on media_item.id = lt.media_item_id
      left join media_item am on am.id = lt.album_media_item_id
      cross join lateral (select ${creditedArtists(sql`media_item.id`, 'artist')} as list) credits
      where page.kind = 'track' and lt.media_item_id = page.id and ${unarchivedMedia}`,
    sql`select jsonb_build_object(
        'title', media_item.title,
        'creators', ${creditedArtists(sql`media_item.id`, 'director')},
        'artworkUrl', media_item.artwork_url,
        'releaseDate', ${isoTimestamp(sql`media_item.release_date`)}) as data
      from media_item join film on film.media_item_id = media_item.id
      where page.kind = 'film' and media_item.id = page.id
        and media_item.media_type = 'film' and ${unarchivedMedia}`,
  ]
}

function creatorBranches(query: ResourceSearchQuery) {
  return [
    sql`select jsonb_build_object(
        'title', a.name, 'creators', ${noCreators},
        'artworkUrl', ${artistArtwork(sql`a.id`)},
        'albumCount', coalesce(counts.albums, 0),
        'trackCount', coalesce(counts.tracks, 0)) as data
      from artist a
      left join lateral (${artistLibraryMusicCounts(sql`a.id`)}) counts on true
      where page.kind = 'artist' and a.id = page.id and a.merged_into_id is null`,
    sql`select jsonb_build_object(
        'title', a.name, 'creators', ${noCreators}, 'artworkUrl', null,
        'roles', to_jsonb(array_remove(array[
          case when bool_or(credit.role = 'director') then 'director' end,
          case when bool_or(credit.role = 'actor') then 'actor' end], null)),
        'filmCount', count(distinct credit.film_id)) as data
      from artist a
      left join lateral (${personFilmCredits(sql`a.id`, query)}) credit on true
      where page.kind = 'person' and a.id = page.id and a.merged_into_id is null
      group by a.id`,
  ]
}

function playlistBranches(query: ResourceSearchQuery) {
  const libraryPlaylist = (kind: 'library-playlist' | 'smart-playlist') => {
    const smart = kind === 'smart-playlist'
    return sql`select jsonb_build_object(
        'title', library_playlist.name, 'creators', ${noCreators}, 'artworkUrl', null,
        'playlistType', ${smart ? 'smart' : 'library'}::text,
        'library', library_playlist.library,
        'view', ${smart ? sql`library_playlist.view` : sql`null`},
        'ownerName', null, 'source', null,
        'itemCount', ${smart ? sql`null` : summaryColumns.entryCount}) as data
      from library_playlist
      where page.kind = ${kind} and library_playlist.id = page.id
        and library_playlist.type = ${smart ? 'smart' : 'playlist'}
        and library_playlist.deleted_at is null`
  }
  // The directory can check membership across the whole catalogue. For a
  // search hit, scope its playlist_item reads (including ranked and cross-
  // listed members) to that collection, as the displayed count already does.
  const collection = (mediaType: 'album' | 'film') =>
    sql`select jsonb_build_object(
        'title', playlist.name, 'creators', ${noCreators}, 'artworkUrl', null,
        'mediaType', ${mediaType}::text,
        'itemCount', ${collectionItemCount(mediaType, query)}) as data
      from playlist
      where page.kind = ${`${mediaType}-collection`} and playlist.id = page.id
        and exists (
          with playlist_item as not materialized (
            select * from playlist_item where playlist_id = page.id
          )
          select 1 where ${matchingCollections(mediaType, { libraryScope: 'all' }) ?? sql`true`})`
  return [
    sql`select jsonb_build_object(
        'title', p.name,
        'creators', case when p.owner_name is null then ${noCreators}
          else jsonb_build_array(jsonb_build_object('id', null, 'name', p.owner_name)) end,
        'artworkUrl', p.artwork_url,
        'playlistType', 'imported', 'library', null, 'view', null,
        'ownerName', p.owner_name, 'source', p.source,
        'itemCount', stats.track_count) as data
      from playlist p cross join lateral (${playlistTrackStats}) stats
      where page.kind = 'playlist' and p.id = page.id and ${visiblePlaylists}`,
    libraryPlaylist('library-playlist'),
    libraryPlaylist('smart-playlist'),
    collection('album'),
    collection('film'),
  ]
}

function subscriptionBranches() {
  const item = (kind: 'subscription' | 'mix', types: SQL) =>
    sql`select jsonb_build_object(
        'title', i.title,
        'creators', jsonb_build_array(jsonb_build_object('id', s.id, 'name', s.title)),
        'artworkUrl', coalesce(i.artwork_url, s.thumbnail_url),
        'type', i.type,
        'publishedAt', ${isoTimestamp(sql`i.published_at`)},
        'publishedPrecision', i.published_precision) as data
      from subscription_item i join subscription_source s on s.id = i.source_id
      where page.kind = ${kind} and i.id = page.id and i.type = any(${types})`
  const source = (kind: 'channel' | 'show', types: SQL) =>
    sql`select jsonb_build_object(
        'title', s.title, 'creators', ${noCreators},
        'artworkUrl', s.thumbnail_url, 'type', s.type, 'handle', s.handle) as data
      from subscription_source s
      where page.kind = ${kind} and s.id = page.id and s.type = any(${types})`
  return [
    item('subscription', subscriptionTypes),
    item('mix', stationTypes),
    source('channel', subscriptionTypes),
    source('show', stationTypes),
  ]
}

/**
 * What a returned row displays, read from its source row by primary key.
 * Each branch is skipped unless it is the row's kind; none returns a row for
 * a source row that is gone or no longer listed.
 */
function displayFields(query: ResourceSearchQuery) {
  return sql.join(
    [
      ...mediaBranches(),
      ...creatorBranches(query),
      ...playlistBranches(query),
      ...subscriptionBranches(),
    ],
    sql` union all `,
  )
}

/**
 * SEARCH-16, for a returned row `page` ranked by `hit_page`: the alternate
 * that ranked it when one holds every token; otherwise, when a token is in
 * neither the title nor the creator names, the first alternate holding the
 * most of those tokens; otherwise none.
 */
function matchedName(tokens: readonly string[]) {
  const missing = tokens.map(
    (
      token,
    ) => sql`(case when not (' ' || page.title_key) like ${tokenPattern(token)}
      and not (' ' || page.creator_key) like ${tokenPattern(token)}
      and (' ' || a.key) like ${tokenPattern(token)} then 1 else 0 end)`,
  )
  return sql`case when hit_page.alt_n is not null then page.alt_names[hit_page.alt_n]
    when cardinality(page.alt_keys) > 0 then (
      select a.name from (
        select a.name, a.n, ${sql.join(missing, sql` + `)} as held
        from unnest(page.alt_keys, page.alt_names) with ordinality a(key, name, n)) a
      where a.held > 0 order by a.held desc, a.n limit 1) end`
}

/**
 * SEARCH-10 to SEARCH-17 in one statement: the matches, ranked; the typo
 * matches only when nothing matches as typed; per group the total, how many
 * of it are outside the library, and the first rows, or one page of one
 * group; their display fields; and whether marks are pending and the index
 * was ever built.
 */
export function resourceSearchStatement(
  tokens: readonly string[],
  query: ResourceSearchQuery,
) {
  const filters = sql.join(
    [
      ...(query.libraryScope === 'library' ? [sql`and r.in_library`] : []),
      ...(query.kind ? [sql`and r.grp = ${query.kind}`] : []),
    ],
    sql` `,
  )
  const typos = typoPatterns(tokens).size > 0
  const squashed = foldSearchText(query.q).replaceAll(' ', '')
  const page = query.kind
    ? sql`position > ${query.offset} and position <= ${query.offset + query.limit}`
    : sql`position <= ${RESOURCE_SEARCH_GROUP_SIZE}`
  const pageRows = query.kind
    ? query.limit
    : RESOURCE_SEARCH_GROUP_SIZE * ResourceSearchGroupKindSchema.options.length
  // A page of one kind orders exactly by title; the first results of every
  // kind order by the first bytes of the title, then by id.
  const titleOrder = query.kind ? sql`hit.title_key collate "C",` : sql``
  const titleKey = query.kind ? sql`r.title_key` : sql`null::text`
  // The columns a match is ranked by, read once per row: the offset keeps
  // the planner from repeating the alternate-name subquery in the rank.
  const columns = sql`r.ctid as row_id, r.id, ${titleKey} as title_key,
    array_position(${groupCodes}, r.grp) as grp_code, r.in_library, r.plays, r.title_order`
  return sql`with matched as (
      select m.row_id, m.id, m.title_key, m.in_library,
        ${rankKey(sql`coalesce(m.alt / ${ALT_RANK}, m.class)`, sql`m.alt is not null`)} as rank,
        (m.alt % ${ALT_RANK})::int as alt_n
      from (
        select ${columns}, ${rankClass(sql`r.title_key`, sql`r.title_squash`, tokens, squashed)} as class,
          case when cardinality(r.alt_keys) > 0
            and ${rankClass(sql`r.title_key`, sql`r.title_squash`, tokens, squashed)} = 4 then (
            select min(${rankClass(sql`a.key`, sql`replace(a.key, ' ', '')`, tokens, squashed)} * ${ALT_RANK} + a.n)
            from unnest(r.alt_keys) with ordinality a(key, n)
            where ${containsTokens(sql`a.key`, tokens)}) end as alt
        from resource_search r
        where ${exactMatch(tokens)} ${filters}
        offset 0
      ) m
    ), typo as (
      select m.row_id, m.id, m.title_key, m.in_library,
        ${rankKey(sql`5`, sql`false`)} as rank, null::int as alt_n
      from (
        select ${columns}
        from resource_search r
        where ${typos ? sql`not exists (select 1 from matched) and ${typoMatch(tokens)}` : sql`false`} ${filters}
      ) m
    ), ranked as (
      select hit.row_id, hit.rank, hit.alt_n,
        row_number() over places as position, count(*) over places as total,
        count(*) filter (where not hit.in_library) over places as outside_total
      from (select * from matched union all select * from typo) hit
      window places as (partition by hit.rank >> 59
        order by hit.rank, ${titleOrder} hit.id collate "C"
        rows between unbounded preceding and unbounded following)
    ), hit_page as (
      select * from ranked where ${page} limit ${pageRows}
    )
    select exists (select 1 from resource_search_dirty) as pending,
      coalesce((select built_at is not null from resource_search_state), false) as built,
      coalesce((
        select jsonb_agg(jsonb_build_object(
          'kind', page.kind, 'id', page.id, 'rankClass', (hit_page.rank >> 56) & 7,
          'alternate', hit_page.alt_n is not null, 'inLibrary', page.in_library,
          'plays', page.plays, 'total', hit_page.total,
          'outsideTotal', hit_page.outside_total,
          'matchedName', ${matchedName(tokens)},
          'data', display.data) order by hit_page.rank >> 59, hit_page.position)
        from hit_page
        cross join lateral (select r.kind, r.id, r.title_key, r.creator_key,
            r.alt_names, r.alt_keys, r.in_library, r.plays
          from resource_search r where r.ctid = hit_page.row_id) page
        left join lateral (${displayFields(query)}) display on true
      ), '[]'::jsonb) as hits`
}

const HitSchema = z.object({
  kind: ResourceSearchIndexKindSchema,
  id: z.string(),
  rankClass: z.number().int(),
  alternate: z.boolean(),
  inLibrary: z.boolean(),
  plays: z.number().int(),
  total: z.number().int().nonnegative(),
  outsideTotal: z.number().int().nonnegative(),
  matchedName: z.string().nullable(),
  data: z.record(z.string(), z.unknown()).nullable(),
})
const AnswerSchema = z.object({
  pending: z.boolean(),
  built: z.boolean(),
  hits: z.array(HitSchema),
})
type Hit = z.infer<typeof HitSchema>

function result(
  hit: Hit,
  kind: ResourceSearchGroupKind,
  data: Record<string, unknown>,
): ResourceSearchResult {
  const parsed = ResourceSearchResultSchema.parse({
    ...data,
    kind,
    id: hit.id,
    inLibrary: hit.inLibrary,
    matchedName: hit.matchedName,
  })
  if (parsed.kind === 'track')
    return {
      ...parsed,
      spotifyAlbumId: parsed.spotifyAlbumId
        ? spotifyAlbumId(parsed.spotifyAlbumId)
        : null,
    }
  // As the Subscriptions list: a video's still derives from its ID.
  if (parsed.kind === 'subscription' && parsed.type === 'youtube')
    return { ...parsed, artworkUrl: youtubeThumbnailUrl(parsed.id) }
  return parsed
}

/** The groups of the hits, which arrive in group and rank order. */
function groupHits(
  hits: readonly Hit[],
  kind: ResourceSearchGroupKind | undefined,
): ResourceSearchGroup[] {
  const groups = new Map<
    ResourceSearchGroupKind,
    { rank: ResourceSearchGroupRank; group: ResourceSearchGroup }
  >()
  for (const hit of hits) {
    const group = resourceSearchGroupOf(hit.kind)
    const entry = groups.get(group) ?? {
      rank: {
        kind: group,
        rankClass: hit.rankClass,
        alternate: hit.alternate,
        inLibrary: hit.inLibrary,
        plays: hit.plays,
      },
      group: {
        kind: group,
        total: hit.total,
        outsideTotal: hit.outsideTotal,
        results: [],
      },
    }
    groups.set(group, entry)
    // A row whose source is gone stays in `total`, which counts index rows;
    // the next drain or sweep removes it.
    if (hit.data) entry.group.results.push(result(hit, group, hit.data))
  }
  return [...groups.values()]
    .filter((entry) => kind !== undefined || entry.group.results.length > 0)
    .sort((left, right) => compareResourceSearchGroups(left.rank, right.rank))
    .map((entry) => entry.group)
}

async function readSearch(
  database: Database,
  tokens: readonly string[],
  query: ResourceSearchQuery,
) {
  const { rows } = await database.execute(
    resourceSearchStatement(tokens, query),
  )
  return AnswerSchema.parse(rows[0])
}

/**
 * SEARCH-10: one request answers every group from `resource_search`. Marks
 * still pending are rendered within a small budget first, and the read runs
 * once more when that rendered any.
 */
export async function searchResources(
  database: Database,
  query: ResourceSearchQuery,
): Promise<ResourceSearchResponse> {
  const tokens = searchTokens(query.q)
  const empty = {
    query: query.q,
    libraryScope: query.libraryScope,
    groups: [],
    indexing: false,
  }
  if (!tokens.length) return empty
  let answer = await readSearch(database, tokens, query)
  if (answer.pending) {
    const drained = await drainResourceSearchMarks(database, READ_DRAIN).catch(
      // The answer stands; the next read or maintenance renders the marks.
      () => ({ rendered: 0 }),
    )
    if (drained.rendered > 0) answer = await readSearch(database, tokens, query)
  }
  return {
    ...empty,
    groups: groupHits(answer.hits, query.kind),
    indexing: !answer.built,
  }
}
