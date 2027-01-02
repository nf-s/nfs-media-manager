import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import {
  RatingsRankingPageSchema,
  RatingsRankingRowSchema,
  RatingsSourcesPageSchema,
  type RatingsRankingPage,
  type RatingsRankingRequest,
  type RatingsRankingRow,
  type RatingsSettings,
  type RatingsSource,
  type RatingsSourcesPage,
  type RatingsSourcesRequest,
} from '@repo/schemas/ratings-explorer'
import { parseLibraryBrowseView } from '@repo/schemas/library-playlists'
import { ratingSourcesForFields } from '@repo/schemas/ratings-sources'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { artistTagsForItems } from './music-tags'
import {
  listBrowseFields,
  matchesValue,
  notRatingAlbumEdition,
  ratingsBrowseExpressions,
} from './browse'
import {
  rejectedAlbumMetacriticIds,
  storedBrowseNumber,
} from './browse-expressions'

export type Source = RatingsSource & {
  votesKey?: string
  zeroIsMissing: boolean
  weight: number
  minVotes: number
}

const personal = 'ratingImdbPersonal'
const positiveAudienceFields = new Set([
  'ratingImdbValue',
  'ratingTmdbValue',
  'ratingTrakt',
  'ratingLetterboxd',
  'ratingMetacriticUser',
  'ratingRymValue',
  'ratingDiscogsValue',
])
export async function rankingSources(
  request: RatingsSourcesRequest,
): Promise<Source[]> {
  const fields = await listBrowseFields(request.library)
  const overrides = new Map(
    request.settings.sources.map((setting) => [setting.key, setting]),
  )
  const sources: Source[] = []
  for (const source of ratingSourcesForFields(request.library, fields)) {
    const setting = overrides.get(source.key)
    const minVotes = setting?.minVotes ?? 0
    if (minVotes > 0 && !source.hasVotes)
      throw new ServerError({
        statusCode: 422,
        message: 'This rating has no vote count',
      })
    sources.push({
      ...source,
      zeroIsMissing:
        source.key === personal || positiveAudienceFields.has(source.key),
      weight: setting?.weight ?? (source.key === personal ? 0 : 1),
      minVotes,
    })
    overrides.delete(source.key)
  }
  if (overrides.size)
    throw new ServerError({ statusCode: 422, message: 'Unknown rating source' })
  if (sources.length > 64)
    throw new ServerError({
      message: 'This library exceeds the supported limit of 64 rating sources',
    })
  return sources
}

function displayFilter(request: RatingsSourcesRequest) {
  const conditions: SQL[] = []
  if (request.search) {
    const search = request.search.toLowerCase()
    const role = request.library === 'film' ? 'director' : 'artist'
    conditions.push(sql`(strpos(lower(media_item.title), ${search}) > 0 or media_item.id in (
      select c.media_item_id from media_credit c join artist a on a.id = c.artist_id
      where c.role = ${role} and strpos(lower(a.name), ${search}) > 0))`)
  }
  if (request.tag)
    conditions.push(
      matchesValue(request.tagField ?? 'genre', request.tag, request.library),
    )
  if (request.watched !== undefined)
    conditions.push(
      sql`(media_item.id in (select media_item_id from film where watched)) = ${request.watched}`,
    )
  if (request.minPlays)
    conditions.push(
      sql`coalesce(${storedBrowseNumber('scrobbles', 'album', sql`b.fields`)}, 0) >= ${request.minPlays}`,
    )
  if (request.yearFrom !== undefined)
    conditions.push(
      sql`extract(year from media_item.release_date) >= ${request.yearFrom}`,
    )
  if (request.yearTo !== undefined)
    conditions.push(
      sql`extract(year from media_item.release_date) <= ${request.yearTo}`,
    )
  return conditions.length ? sql.join(conditions, sql` and `) : sql`true`
}

function numericArray(expressions: SQL[]) {
  return sql`array[${sql.join(expressions, sql`, `)}]::numeric[]`
}

// Source keys only enter bound JSON field expressions. Array positions come
// from the registry and preserve its order, including on exact scoring ties.
function cohort(
  request: RatingsSourcesRequest,
  sources: Source[],
  browse: RatingBrowse | undefined,
) {
  const metacriticAccepted =
    request.library === 'album'
      ? sql`media_item.id not in (${rejectedAlbumMetacriticIds()})`
      : undefined
  const storedNumber = (key: string) =>
    storedBrowseNumber(key, request.library, sql`b.fields`, metacriticAccepted)
  const raw = sources.map((source) => storedNumber(source.key))
  const votes = sources.map((source) =>
    source.votesKey ? storedNumber(source.votesKey) : sql`null`,
  )
  const clean = sources.map((source, i) => {
    const value = sql`stored.vals[${i + 1}]`
    // A zero without votes is an unrated placeholder. Positive-only sources
    // also use positive placeholder values when no votes are recorded.
    const requiresVotes = source.zeroIsMissing ? sql`true` : sql`${value} = 0`
    const placeholder = source.hasVotes
      ? sql`when ${requiresVotes} and coalesce(verified.votes[${i + 1}], 0) = 0 then null`
      : sql``
    return sql`case ${placeholder} when ${value} ${source.zeroIsMissing ? sql`>` : sql`>=`} 0
      and ${value} <= ${source.scale} then ${value} end`
  })
  const validVotes = sources.map((source, i) => {
    if (!source.hasVotes) return sql`null`
    const value = sql`stored.votes[${i + 1}]`
    return sql`case when ${value} between 0 and 9007199254740991 and trunc(${value}) = ${value}
      then ${value} end`
  })
  return sql`select media_item.id, media_item.title, extract(year from media_item.release_date)::int as year,
    ${browse?.matches ?? displayFilter(request)} as matches, ${numericArray(clean)} as raw, verified.votes
    ${browse?.sort ? sql`, ${browse.sort} as browse_sort` : sql``}
    from media_item ${browse?.join ?? sql``} cross join lateral (
      select media_item.metadata->'browse' as fields offset 0
    ) b cross join lateral (
      select ${numericArray(raw)} as vals, ${numericArray(votes)} as votes offset 0
    ) stored cross join lateral (select ${numericArray(validVotes)} as votes offset 0) verified
    where ${
      browse?.reference ??
      sql`media_item.media_type = ${request.library} and media_item.in_library
      and media_item.metadata->>'legacyHidden' is distinct from 'true'
      ${
        request.library === 'album' ? sql`and ${notRatingAlbumEdition}` : sql``
      }`
    }`
}

function normalized(settings: RatingsSettings, sources: Source[]) {
  const adjusted: SQL[] = []
  const centers: SQL[] = []
  for (const [i, source] of sources.entries()) {
    const value = sql`raw[${i + 1}]`
    const n = sql`count(${value}) over ()`
    const average = sql`avg(${value}) over ()`
    if (settings.normalization === 'scale') {
      adjusted.push(sql`${value} * 100 / ${source.scale}::numeric`)
      centers.push(sql`${average} * 100 / ${source.scale}::numeric`)
    } else {
      centers.push(sql`case when ${n} > 0 then 50 end`)
      if (settings.normalization === 'standardized') {
        adjusted.push(sql`case when ${value} is not null then greatest(0, least(100,
          50 + coalesce(20 * (${value} - ${average}) / nullif(stddev_pop(${value}) over (), 0), 0))) end`)
      } else {
        // The two ends of the peer group are zero-based exclusive boundaries.
        const order = sql`(order by ${value} nulls last)`
        adjusted.push(sql`case when ${value} is not null then
          50.0 * (rank() over ${order} - 1 + count(*) over ${order}) / ${n} end`)
      }
    }
  }
  return sql`select cohort.*, ${numericArray(adjusted)} as adjusted, ${numericArray(centers)} as centers from cohort`
}

function scoreItem(settings: RatingsSettings, sources: Source[]) {
  const distance = settings.outlierDistance
  const exclude =
    distance === null
      ? sql`select * from eligibility`
      : sql`
    select e.*, case when e.reason = 'counted' and cluster.n >= 3 and cluster.near * 2 > cluster.n
      and abs(e.adjusted - cluster.median) > ${distance} then 'outlier' else e.reason end as retained
    from eligibility e cross join (
      select m.median, count(a.position) as n, count(*) filter (where abs(a.adjusted - m.median) <= ${distance}) as near
      from (select percentile_cont(0.5) within group (order by adjusted) as median
        from eligibility where reason = 'counted') m
      left join eligibility a on a.reason = 'counted' group by m.median
    ) cluster`
  // An item with no qualifying observations must still retain its missing or
  // excluded sources, including the weights and centers used for its evidence.
  const retained = distance === null ? sql`reason` : sql`retained`
  const order = sql`order by (${retained} = 'counted') desc, adjusted, position`
  const combine = settings.combine
  const ordered =
    combine === 'mean'
      ? sql`select *, ${retained} as status from retained`
      : sql`select *, ${retained} as status,
      row_number() over (${order}) as ordinal,
      count(*) filter (where ${retained} = 'counted') over () as qualified,
      sum(weight) filter (where ${retained} = 'counted') over () as total_weight,
      sum(weight) filter (where ${retained} = 'counted') over (${order} rows unbounded preceding) as cumulative
      from retained`
  const status =
    combine === 'trimmed'
      ? sql`case when status = 'counted' and qualified >= 4 and ordinal in (1, qualified)
      then 'trimmed' else status end`
      : sql`status`
  const core =
    combine === 'median'
      ? sql`(min(adjusted) filter (where used = 'counted' and cumulative * 2 >= total_weight)
          + min(adjusted) filter (where used = 'counted' and cumulative * 2 > total_weight)) / 2`
      : sql`sum(adjusted * weight) filter (where used = 'counted') /
        nullif(sum(weight) filter (where used = 'counted'), 0)`
  return sql`with eligibility as (
    select v.*, case when adjusted is null then 'missing'
      when min_votes > coalesce(votes, 0) then 'votes'
      when weight = 0 then 'disabled' else 'counted' end as reason
    from unnest(n.adjusted, n.votes, n.centers,
      ${sql.param(sources.map((s) => s.group))}::text[], ${sql.param(sources.map((s) => s.weight))}::numeric[],
      ${sql.param(sources.map((s) => s.minVotes))}::numeric[])
      with ordinality as v(adjusted, votes, center, source_group, weight, min_votes, position)
    ), retained as (${exclude}), ordered as (${ordered}), classified as (
      select *, ${status} as used from ordered
    )
    select array_agg(used order by position) as statuses,
      count(*) filter (where status = 'counted')::int as counted,
      ${core} as core,
      case when count(*) filter (where status = 'counted') >= 2 then
        stddev_pop(adjusted) filter (where status = 'counted') end as spread,
      avg(adjusted) filter (where reason not in ('missing','votes') and source_group = 'critics') as critics,
      avg(adjusted) filter (where reason not in ('missing','votes') and source_group = 'audience') as audience,
      max(adjusted) filter (where source_group = 'personal') as mine,
      coalesce(sum(weight) filter (where status = 'counted'), 0) as observed_weight,
      ${settings.missingWeight}::numeric * coalesce(sum(weight) filter (where status <> 'counted' and center is not null), 0) as missing_weight,
      ${settings.missingWeight}::numeric * coalesce(sum(weight * center) filter (where status <> 'counted'), 0) as missing_sum
    from classified`
}

function furthestPosition() {
  return sql`(select position from (
    select position, abs(count(*) over () * value - sum(value) over ()) as deviation
    from unnest(adjusted, statuses) with ordinality as observation(value, status, position)
    where status in ('counted', 'trimmed')
  ) deviations where deviation > 0 and counted >= 3 order by deviation desc, position limit 1)`
}

export function furthestRatingSource(sources: Source[]) {
  return sql`(${sql.param(sources.map(({ key }) => key))}::text[])[${furthestPosition()}]`
}

type RatingSort = Pick<RatingsRankingRequest, 'sort' | 'direction'>

function sortExpression(
  request: RatingsSourcesRequest,
  sources: Source[],
  sort: string,
) {
  switch (sort) {
    case 'score':
      return sql`score`
    case 'spread':
      return sql`spread`
    case 'counted':
      return sql`counted`
    case 'year':
      return sql`year`
    case 'title':
      return sql`lower(title)`
    case 'position':
      return sql`reference_rank`
    case 'furthest':
      return sql`lower((${sql.param(sources.map((source) => source.label))}::text[])[${furthestPosition()}])`
    case 'criticGap':
      return sql`critic_gap`
    case 'personalGap':
      if (request.library === 'film') return sql`mine - score`
      break
    default: {
      const index = sources.findIndex((source) => source.key === sort)
      if (index >= 0)
        return request.adjustedSort
          ? sql`adjusted[${index + 1}]`
          : sql`raw[${index + 1}]`
    }
  }
}

function unknownSort(): never {
  throw new ServerError({
    statusCode: 422,
    message: 'Unknown rating sort field',
  })
}

function orderBy(value: SQL, direction: RatingSort['direction']) {
  return sql`${value} ${direction === 'asc' ? sql`asc` : sql`desc`} nulls last, id asc`
}

type RatingBrowse = Awaited<ReturnType<typeof ratingsBrowse>>

export async function ratingsBrowse(
  request: RatingsSourcesRequest,
  sources: Source[],
  sorting?: RatingSort,
  scopeOnly = false,
  folderPath?: readonly string[],
) {
  if (!request.browse) return undefined
  const parsed = parseLibraryBrowseView(
    request.library === 'film' ? 'films' : 'albums',
    request.browse,
  )
  if (!parsed.success)
    throw new ServerError({
      statusCode: 422,
      message: parsed.issues.join(', '),
    })
  const { library, query } = parsed.data
  if (library !== 'albums' && library !== 'films')
    throw new ServerError({ message: 'Unsupported Ratings Browse library' })
  const limit = scopeOnly ? undefined : query.limitResults
  const sort = sorting?.sort ?? request.browse.sortBy ?? 'score'
  const hasOrder = !scopeOnly && (sorting !== undefined || limit !== undefined)
  // Let the shared Browse registry provide ordinary field ordering. Ratings
  // sources and calculated fields use the scoring projection instead.
  const value =
    hasOrder && sort !== 'title'
      ? sortExpression(request, sources, sort)
      : undefined
  const useBrowseSort = hasOrder && !value
  const expressions = await ratingsBrowseExpressions(
    request.library,
    { ...request.browse, sortBy: useBrowseSort ? sort : 'title' },
    { scopeOnly, sort: useBrowseSort, folderPath },
  )
  return {
    reference: expressions.reference,
    matches: expressions.matches,
    join: expressions.join,
    sort: useBrowseSort ? expressions.sort : undefined,
    rank: hasOrder && sort === 'position',
    limit,
    order: orderBy(
      value ?? sql`browse_sort`,
      sorting?.direction ?? query.direction,
    ),
  }
}

export function scoringCtes(
  request: RatingsSourcesRequest,
  sources: Source[],
  browse?: RatingBrowse,
  itemId?: string,
  includeRank = false,
) {
  const rank = itemId === undefined && (includeRank || browse?.rank)
  const scored = sql`select n.*, s.*, s.critics - s.audience as critic_gap,
    case when s.counted >= ${request.settings.minSources} then
      (s.core * s.observed_weight + s.missing_sum) / nullif(s.observed_weight + s.missing_weight, 0)
    end as score
    from normalized n cross join lateral (${scoreItem(request.settings, sources)}) s
    ${rank ? sql`` : sql`where n.matches`}
    ${itemId === undefined ? sql`` : sql`and n.id = ${itemId}`}`
  const combined = rank
    ? sql`select * from (
      select scored.*, case when score is not null then
        row_number() over (order by score desc nulls last, id)::int end as reference_rank
      from (${scored}) scored
    ) ranked where matches`
    : scored
  return sql`cohort as materialized (${cohort(request, sources, browse)}),
    normalized as (${normalized(request.settings, sources)}),
    combined as (${combined}), matching as (
      select * from combined ${request.scoredOnly ? sql`where score is not null` : sql``}
    )`
}

export function ratingsLibraryStats(sources: Source[]) {
  return sql`select count(*)::int as library_total, array[${sql.join(
    sources.map((_, i) => sql`count(raw[${i + 1}])::int`),
    sql`, `,
  )}]::int[] as recorded from cohort`
}

export function attachRatingsCoverage(sources: Source[], recorded: unknown) {
  const counts = z
    .array(z.number().int().nonnegative())
    .length(sources.length)
    .parse(recorded)
  return sources.map((source, index) => ({
    ...source,
    recorded: counts[index],
  }))
}

function continuousDimension(dimension: string, value: SQL, scale: number) {
  const edge = (i: number) => sql`${scale}::numeric * ${i}::int / 10`
  const bins = Array.from({ length: 10 }, (_, i) => ({
    lower: edge(i),
    upper: dimension === 'spread' && i === 9 ? sql`50` : edge(i + 1),
    upperInclusive: i === 9,
  }))
  // width_bucket is strict on NULL and otherwise uses half-open intervals.
  // Include the scale maximum in the final bin, including a perfect score.
  const bucket = sql`case when ${value} >= ${scale}::numeric then 9
    else width_bucket(${value}, 0::numeric, ${scale}::numeric, 10) - 1 end`
  return { dimension, bucket, bins }
}

export function histogramDimensions(sources: Source[]) {
  const weighted = sources.filter(({ weight }) => weight > 0).length
  const countBins = Array.from({ length: weighted + 1 }, (_, i) => ({
    lower: sql`${i}::int`,
    upper: sql`${i}::int`,
    upperInclusive: true,
  }))
  return [
    ...sources.map((source, i) =>
      source.key === personal
        ? {
            dimension: 'native.' + source.key,
            bucket: sql`round(raw[${i + 1}])::int - 1`,
            bins: Array.from({ length: 10 }, (_, j) => ({
              lower: sql`${j + 1}::int`,
              upper: sql`${j + 1}::int`,
              upperInclusive: true,
            })),
          }
        : continuousDimension(
            'native.' + source.key,
            sql`raw[${i + 1}]`,
            source.scale,
          ),
    ),
    continuousDimension('score', sql`score`, 100),
    continuousDimension('spread', sql`spread`, 40),
    {
      dimension: 'counted',
      bucket: sql`counted`,
      bins: countBins,
    },
  ]
}

export function selectedRanges(
  request: RatingsSourcesRequest,
  dimensions: ReturnType<typeof histogramDimensions>,
) {
  return request.ranges.map(({ dimension, first, last }) => {
    const index = dimensions.findIndex((entry) => entry.dimension === dimension)
    const entry = dimensions[index]
    if (!entry || (dimension !== 'counted' && last >= entry.bins.length))
      throw new ServerError({
        statusCode: 422,
        message: 'Unknown rating histogram or bin',
      })
    return { position: index + 1, bucket: entry.bucket, first, last }
  })
}

function ratingsRangeFilter(request: RatingsSourcesRequest, sources: Source[]) {
  if (!request.ranges.length) return sql``
  const predicates = selectedRanges(request, histogramDimensions(sources)).map(
    (r) => sql`${r.bucket} between ${r.first} and ${r.last}`,
  )
  return sql`where ${sql.join(predicates, sql` and `)}`
}

type RatingPageOptions = {
  offset: number
  limit: number
  positions?: number[]
  idsOnly?: boolean
  libraryOnly?: boolean
}

function ratingsPageSelection(
  options: RatingPageOptions,
  order: SQL,
  cap?: number,
) {
  const { offset, limit, positions, libraryOnly } = options
  const whereMember = libraryOnly
    ? sql`where id in (select id from media_item where in_library)`
    : sql``
  if (positions) {
    const ranks = positions
      .filter((position) => position < (cap ?? Infinity))
      .map((position) => position + 1)
    const deepest = ranks.reduce((max, rank) => Math.max(max, rank), 0)
    return sql`select positioned.*, (display_rank - 1)::int as browse_position from (
      select displayed.*, row_number() over (order by ${order}) as display_rank
      from displayed
    ) positioned where display_rank <= ${deepest}
      and display_rank = any(${sql.param(ranks)}::bigint[])
      ${libraryOnly ? sql`and id in (select id from media_item where in_library)` : sql``}
      order by browse_position limit ${limit}`
  }
  if (libraryOnly && cap !== undefined)
    return sql`select * from (
      select * from displayed order by ${order} limit ${cap}
    ) capped ${whereMember} order by ${order} limit ${limit} offset ${offset}`
  return sql`select * from displayed ${whereMember}
    order by ${order} limit ${limit} offset ${offset}`
}

const rankingReadSchema = RatingsRankingPageSchema.omit({
  sources: true,
}).extend({
  recorded: z.array(z.number().int().nonnegative()),
  rows: z.array(RatingsRankingRowSchema),
  positions: z.array(z.number().nonnegative().int()).default([]),
})

const ratingsBrowsePageRowSchema = RatingsRankingRowSchema.omit({
  artworkUrl: true,
  credits: true,
  tags: true,
  artistTags: true,
  album: true,
  watched: true,
})
export type RatingsBrowsePageRow = z.infer<typeof ratingsBrowsePageRowSchema>

export async function rankRatings(
  request: RatingsRankingRequest,
  itemId?: string,
): Promise<RatingsRankingPage> {
  const sources = await rankingSources(request)
  const result = await readRanking(request, sources, request, itemId)
  return RatingsRankingPageSchema.parse({
    ...result,
    sources: attachRatingsCoverage(sources, result.recorded),
  })
}

export async function ratingsBrowseResults(
  request: RatingsRankingRequest,
  options: RatingPageOptions,
): Promise<{
  ids: string[]
  positions: number[]
  rows: RatingsRankingRow[]
  total: number
  libraryTotal: number
  unscored: number
  memberTotal?: number
}> {
  const sources = await rankingSources(request)
  if (!options.idsOnly) {
    const result = await readRanking(request, sources, options)
    return {
      ...result,
      ids: result.rows.map(({ id }) => id),
      positions: result.positions,
    }
  }
  const { ctes, order, cap, displaying } = await rankingPageCtes(
    request,
    sources,
    options,
  )
  const memberTotal =
    options.libraryOnly && options.limit === 0
      ? sql`, (select count(*)::int from (
          select id from eligible where ${displaying}
          ${cap === undefined ? sql`` : sql`order by ${order} limit ${cap}`}
        ) capped where id in (select id from media_item where in_library)) as "memberTotal"`
      : sql``
  const statement = sql`${ctes}
    select ${rankingTotals()},
      coalesce((select jsonb_agg(id order by ${order}) from page), '[]'::jsonb) as ids
      ${positionsProjection(options)}
      ${memberTotal}`
  const result =
    options.limit === 0
      ? await executeRatingsRead(statement)
      : await db.execute(statement)
  return rankingReadSchema
    .omit({ rows: true })
    .extend({
      ids: z.array(z.string()),
      rows: z.array(RatingsRankingRowSchema).default([]),
      memberTotal: z.number().nonnegative().int().optional(),
    })
    .parse(result.rows[0])
}

export async function readRatingsBrowsePage(
  request: RatingsRankingRequest,
  offset: number,
  limit: number,
) {
  const sources = await rankingSources(request)
  const options = { offset, limit }
  const { ctes, order, browse, includeRank } = await rankingPageCtes(
    request,
    sources,
    options,
    undefined,
    true,
  )
  const statement = rankingRows(
    ctes,
    order,
    request,
    sources,
    includeRank,
    browse,
    sql`(select count(*) > ${limit} from page_window) as "hasMore"`,
    false,
  )
  const result = await executeRatingsRead(statement)
  return z
    .object({
      rows: z.array(ratingsBrowsePageRowSchema),
      hasMore: z.boolean(),
    })
    .parse(result.rows[0])
}

function executeRatingsRead(statement: SQL) {
  return db.transaction(
    async (tx) => {
      // Compiling the provider predicates can take longer than the ranking.
      // Percentile windows also spill at 4 MB on the dense film fixture.
      await tx.execute(
        sql`select set_config('jit','off',true), set_config('work_mem','16MB',true)`,
      )
      return tx.execute(statement)
    },
    { accessMode: 'read only' },
  )
}

function positionsProjection(options: RatingPageOptions) {
  return options.positions
    ? sql`, coalesce((select jsonb_agg(browse_position order by browse_position) from page), '[]'::jsonb) as positions`
    : sql``
}

function rankingTotals() {
  return sql`(select library_total from library_stats) as "libraryTotal", (select recorded from library_stats) as recorded,
    (select matches from counts) as "matchingTotal", (select unscored from counts) as unscored,
    (select total from counts) as total`
}

export async function ratingsBrowseMembership(
  request: RatingsRankingRequest,
  folderPath?: readonly string[],
) {
  const sources = await rankingSources(request)
  const browse = await ratingsBrowse(
    request,
    sources,
    undefined,
    false,
    folderPath,
  )
  return sql`with ${scoringCtes(request, sources, browse)}
    select id from (${ratingsChartItems(request, sources, browse)}) ranked_items`
}

/**
 * TAGP-17: read `select` after the Ratings results in their order, as
 * `shown (id, position)`: the rows the Ratings page lists, after Hide
 * without a score, the histogram ranges and the results limit.
 * With candidate IDs, `shown` contains only matching IDs, without positions.
 */
async function ratingsShown(
  request: RatingsRankingRequest,
  candidateIds?: readonly string[],
) {
  const sources = await rankingSources(request)
  const { ctes, order, cap, displaying } = await rankingPageCtes(
    request,
    sources,
    { offset: 0, limit: 0, idsOnly: true },
  )
  const cut = cap === undefined ? sql`` : sql`order by ${order} limit ${cap}`
  const rows = sql`from eligible where ${displaying}`
  const candidates =
    candidateIds && sql`id = any(${sql.param(candidateIds)}::text[])`
  const shown = !candidates
    ? sql`select id, row_number() over (order by ${order}) as position ${rows} ${cut}`
    : cap === undefined
      ? sql`select id ${rows} and ${candidates}`
      : sql`select id from (select id ${rows} ${cut}) capped where ${candidates}`
  return sql`${ctes}, shown as materialized (${shown})`
}

export async function ratingsBrowsePositions(request: RatingsRankingRequest) {
  return sql`${await ratingsShown(request)} select id, position from shown`
}

export async function readRatingsBrowseShown(
  request: RatingsRankingRequest,
  select: SQL,
  candidateIds?: readonly string[],
) {
  const statement = sql`${await ratingsShown(request, candidateIds)} ${select}`
  // As the Ratings page: no JIT for the provider predicates, and room for
  // the ranking windows.
  const result = await db.transaction(
    async (tx) => {
      await tx.execute(
        sql`select set_config('jit','off',true), set_config('work_mem','16MB',true)`,
      )
      return tx.execute(statement)
    },
    { accessMode: 'read only' },
  )
  return result.rows
}

export function ratingsChartRequest<T extends RatingsSourcesRequest>(
  request: T,
): T {
  return request.browse ? { ...request, scoredOnly: false } : request
}

export function ratingsChartItems(
  request: RatingsSourcesRequest,
  sources: Source[],
  browse: RatingBrowse,
) {
  return sql`select * from matching ${ratingsRangeFilter(request, sources)}
    ${browse?.limit === undefined ? sql`` : sql`order by ${browse.order} limit ${browse.limit}`}`
}

async function rankingPageCtes(
  request: RatingsRankingRequest,
  sources: Source[],
  options: RatingPageOptions,
  itemId?: string,
  pageOnly = false,
) {
  const browse = await ratingsBrowse(
    request,
    sources,
    request,
    itemId !== undefined,
  )
  const order =
    itemId !== undefined
      ? sql`id asc`
      : (browse?.order ??
        orderBy(
          sortExpression(request, sources, request.sort) ?? unknownSort(),
          request.direction,
        ))
  const includeRank =
    !options.idsOnly && browse !== undefined && itemId === undefined
  const rank = includeRank || request.sort === 'position'
  const cap = browse?.limit
  const scored = request.scoredOnly && !(browse && itemId !== undefined)
  const displaying = scored ? sql`score is not null` : sql`true`
  const filter =
    browse && itemId !== undefined
      ? sql``
      : ratingsRangeFilter(request, sources)
  const scoring = scoringCtes(request, sources, browse, itemId, rank)
  if (pageOnly) {
    const remaining = Math.max(0, (cap ?? Infinity) - options.offset)
    const ctes = sql`with ${scoring}, eligible as (select * from combined ${filter}),
      page_window as materialized (
        select * from eligible where ${displaying}
        order by ${order} limit ${Math.min(options.limit + 1, remaining)} offset ${options.offset}
      ), page as materialized (
        select * from page_window order by ${order} limit ${options.limit}
      )`
    return { browse, ctes, order, includeRank, cap, displaying }
  }
  const exact = scored
    ? sql`count(*) filter (where score is not null)::int`
    : sql`count(*)::int`
  const page =
    options.positions || options.libraryOnly
      ? ratingsPageSelection(options, order, cap)
      : sql`select * from eligible ${scored ? sql`where ${displaying}` : sql``}
      order by ${order} limit ${Math.min(options.limit, Math.max(0, (cap ?? Infinity) - options.offset))} offset ${options.offset}`
  const ctes = sql`with ${scoring},
    library_stats as (${ratingsLibraryStats(sources)}),
    eligible as materialized (select * from combined ${filter}), counts as (
      select count(*)::int as matches, count(*) filter (where score is null)::int as unscored,
      ${cap === undefined ? exact : sql`least(${exact}, ${cap})`} as total from eligible
    ), page as materialized (
      ${
        options.positions || options.libraryOnly
          ? sql`with displayed as (select * from eligible where ${displaying})`
          : sql``
      }
      ${page})`
  return { browse, ctes, order, includeRank, cap, displaying }
}

async function readRanking(
  request: RatingsRankingRequest,
  sources: Source[],
  options: RatingPageOptions,
  itemId?: string,
) {
  const { browse, ctes, order, includeRank } = await rankingPageCtes(
    request,
    sources,
    options,
    itemId,
  )
  const result = await db.execute(
    rankingRows(
      ctes,
      order,
      request,
      sources,
      includeRank,
      browse,
      sql`${rankingTotals()} ${positionsProjection(options)}`,
    ),
  )
  return rankingReadSchema.parse(result.rows[0])
}

function rankingRows(
  ctes: SQL,
  order: SQL,
  request: RatingsRankingRequest,
  sources: Source[],
  includeRank: boolean,
  browse: RatingBrowse | undefined,
  metadata: SQL,
  hydrate = true,
) {
  const keys = sql`${sql.param(sources.map((s) => s.key))}::text[]`
  const isAlbum = request.library === 'album'
  const album =
    isAlbum && hydrate
      ? sql`(select jsonb_build_object(
    'trackCount', a.track_count, 'spotifyUrl', a.spotify_url,
    'links', (select coalesce(jsonb_agg(jsonb_build_object('url', l.url) order by l.provider, l.id), '[]')
      from external_link l where l.media_item_id = p.id and l.url ilike '%open.spotify.com%'),
    'providerReferences', (select coalesce(jsonb_agg(jsonb_build_object('referenceType', r.reference_type,
        'externalId', r.external_id) order by r.provider, r.id), '[]')
      from provider_reference r where r.media_item_id = p.id and r.reference_type = 'spotify')
    ) from album a where a.media_item_id = p.id)`
      : sql`null::jsonb`
  const artistTags =
    isAlbum && hydrate
      ? sql`left join (${artistTagsForItems(sql`any(array(select id from page))`)})
    artist_tags on artist_tags.media_item_id = p.id`
      : sql``
  const plays = isAlbum
    ? storedBrowseNumber('scrobbles', 'album', sql`m.metadata->'browse'`)
    : sql`null::numeric`
  const enriched = hydrate
    ? sql`select p.*, m.artwork_url, ${album} as album_data,
        ${isAlbum ? sql`null::boolean` : sql`(select f.watched from film f where f.media_item_id = p.id)`} as watched,
        ${plays} as plays,
        (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'role', c.role,
          'billingOrder', c.billing_order) order by c.billing_order, a.name, a.id), '[]')
        from media_credit c join artist a on a.id = c.artist_id
        where c.media_item_id = p.id and c.role = ${isAlbum ? 'artist' : 'director'}) as credits,
        (select coalesce(jsonb_agg(t.name order by
          case when exists (select 1 from tag_occurrence o where o.tag_id = t.id
            and o.media_item_id = p.id and ${isAlbum ? sql`o.source = 'rym'` : sql`o.kind = 'genre'`})
            ${isAlbum ? sql`` : sql`or t.kind = 'genre'`} then 0
            when trim(t.name) ~ '^(?:[0-9]{4}|[0-9]{2})s?$' then 2 else 1 end, t.name), '[]')
          from media_item_tag mt join tag t on t.id = mt.tag_id where mt.media_item_id = p.id and not t.hidden) as tags,
        ${isAlbum ? sql`coalesce(artist_tags.tags, '[]'::jsonb)` : sql`'[]'::jsonb`} as artist_tags
      from page p join media_item m on m.id = p.id ${artistTags}`
    : sql`select p.*, ${plays} as plays from page p
      ${isAlbum ? sql`join media_item m on m.id = p.id` : sql``}`
  return sql`${ctes}, enriched as (${enriched})
    select ${metadata},
      coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'title', title, 'year', year, 'score', score, 'core', core, 'spread', spread,
      ${
        hydrate
          ? sql`'artworkUrl', artwork_url, 'credits', credits, 'tags', tags,
        'artistTags', artist_tags, 'album', album_data, 'watched', watched,`
          : sql``
      }
      'plays', plays,
      'counted', counted, 'criticGap', critic_gap, 'personalGap', mine - score,
      ${includeRank ? sql`'rank', reference_rank,` : sql``}
      ${browse ? sql`'furthest', ${furthestRatingSource(sources)},` : sql``}
      'observedWeight', observed_weight, 'missingWeight', missing_weight, 'missingSum', missing_sum,
      'ratings', (select coalesce(jsonb_agg(jsonb_build_object('key', key, 'raw', val,
        'adjusted', adj, 'votes', v, 'center', c, 'status', status) order by pos), '[]'::jsonb)
        from unnest(${keys}, raw, adjusted, votes, centers, statuses)
          with ordinality as observation(key, val, adj, v, c, status, pos))
    ) order by ${order}), '[]'::jsonb) as rows from enriched`
}

export async function summarizeRatingsSources(
  input: RatingsSourcesRequest,
): Promise<RatingsSourcesPage> {
  const request = ratingsChartRequest(input)
  const sources = await rankingSources(request)
  const browse = await ratingsBrowse(request, sources)
  // Native dimensions lead the array in registry order, aligned with statuses.
  const dimensions = histogramDimensions(sources)
  const ranges = selectedRanges(request, dimensions)
  const failures = ranges.map(
    (r) => sql`case when bins[${r.position}] between
    ${r.first} and ${r.last} then null else ${r.position}::int end`,
  )
  const matchesAll = sql`cardinality(failed) = 0`
  const acceptsDimension = (position: number) =>
    sql`(${matchesAll} or failed = array[${position}::int])`
  const completedRank = (condition: SQL) =>
    sql`count(*) filter (where ${condition}) over (order by source_order)`
  const limit = browse?.limit
  const matches =
    limit === undefined
      ? matchesAll
      : sql`${matchesAll} and result_rank <= ${limit}`
  const coverage = sources.map(
    (source, i) => sql`jsonb_build_object(
    'key', ${source.key}::text,
    'recorded', count(*) filter (where ${matches} and bins[${i + 1}] is not null),
    'eligible', count(*) filter (where ${matches} and scored and statuses[${i + 1}] = 'counted'))`,
  )
  // A histogram includes a row when it passes every range, or when only
  // that histogram's range failed. Keep one row per item during aggregation:
  // expanding and sorting (items × dimensions) spills even for a modest library.
  const histograms = dimensions.map(({ dimension, bins }, i) => {
    const selected = ranges.findIndex((r) => r.position === i + 1)
    const accepts =
      selected === -1
        ? matches
        : limit === undefined
          ? acceptsDimension(i + 1)
          : sql`${acceptsDimension(i + 1)} and histogram_ranks[${selected + 1}] <= ${limit}`
    const counts = bins.map(
      (bin, j) => sql`jsonb_build_object(
      'lower', ${bin.lower}, 'upper', ${bin.upper}, 'upperInclusive', ${bin.upperInclusive}::boolean,
      'count', count(*) filter (where ${accepts} and bins[${i + 1}] = ${j}))`,
    )
    const source = sources[i]
    const typicalVotes = !source?.hasVotes
      ? sql`null`
      : browse
        ? sql`percentile_disc(0.5) within group (order by votes[${i + 1}] desc)
          filter (where ${accepts} and raw[${i + 1}] is not null)`
        : sql`(select medians[${i + 1}] from vote_medians)`
    const quartiles = source
      ? sql`, 'quartiles',
      percentile_disc(array[0.75,0.5,0.25]) within group (order by raw[${i + 1}] desc)
        filter (where ${accepts} and raw[${i + 1}] is not null),
      'typicalVotes', ${typicalVotes}`
      : sql``
    return sql`jsonb_build_object('dimension', ${dimension}::text,
      'population', count(*) filter (where ${accepts}),
      'bins', jsonb_build_array(${sql.join(counts, sql`, `)}) ${quartiles})`
  })
  const result =
    await db.execute(sql`with ${scoringCtes(request, sources, browse)}, vote_medians as materialized (
      select ${numericArray(
        sources.map((s, i) =>
          s.hasVotes
            ? sql`percentile_disc(0.5)
        within group (order by votes[${i + 1}] desc)`
            : sql`null`,
        ),
      )} as medians from cohort limit 1
    ), binned as (
      select array[${sql.join(
        dimensions.map((d) => d.bucket),
        sql`, `,
      )}] as bins,
        score is not null as scored, statuses, counted, spread, raw
        ${browse ? sql`, votes` : sql``}
        ${limit === undefined ? sql`` : sql`, row_number() over (order by ${browse?.order}) as source_order`}
        from matching offset 0
    ), ranged as (
      select binned.*, array_remove(array[${sql.join(failures, sql`, `)}]::int[], null) as failed
      from binned offset 0
    ), capped as (
      select ranged.*
        ${
          limit === undefined
            ? sql``
            : sql`, ${completedRank(matchesAll)} as result_rank,
        array[${sql.join(
          ranges.map(({ position }) =>
            completedRank(acceptsDimension(position)),
          ),
          sql`, `,
        )}]::bigint[] as histogram_ranks`
        }
      from ranged
    )
    select count(*) filter (where ${matches})::int as total,
      (select count(*)::int from cohort) as "libraryTotal",
      (select recorded from (${ratingsLibraryStats(sources)}) lib) as recorded,
      count(*) filter (where ${matches} and scored)::int as scored,
      percentile_disc(0.5) within group (order by counted desc) filter (where ${matches}) as "medianCounted",
      (percentile_disc(0.5) within group (order by spread desc) filter (where ${matches}))::float8 as "medianSpread",
      jsonb_build_array(${sql.join(coverage, sql`, `)}) as coverage,
      jsonb_build_array(${sql.join(histograms, sql`, `)}) as histograms from capped`)
  const summary = result.rows[0]
  return RatingsSourcesPageSchema.parse({
    ...summary,
    sources: attachRatingsCoverage(sources, summary?.recorded),
  })
}
