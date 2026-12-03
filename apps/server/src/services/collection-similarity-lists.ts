import { inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { JsonValue } from '@repo/schemas/common'
import {
  COLLECTION_SIMILARITY_FAMILY_JACCARD,
  COLLECTION_SIMILARITY_LISTS_TASK,
  COLLECTION_SIMILARITY_ONE_ARTIST_SHARE,
  collectionListWeight,
  type CollectionSimilarityExclusion,
  type CollectionSimilarityPassCounts,
} from '@repo/schemas/collection-similar'
import { db } from '@/lib/db'
import { createStableId } from '@/lib/media-utils'
import { collectionSimilarityList } from '@/schemas/db'
import type { TaskJobContext, TaskJobResult } from './jobs'

type Reader = Pick<typeof db, 'execute' | 'select'>
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * Credits that do not name one artist: an album credited to them has no
 * artist key, so a compilation line is never taken for one artist's list.
 */
export const COLLECTION_SIMILARITY_SHARED_CREDITS = [
  'various artists',
  'various',
  '[unknown]',
  'unknown artist',
] as const

/** One album collection's measured shape, before families are formed. */
export type CollectionListStats = {
  id: string
  memberCount: number
  topCreditShare: number
  releaseSeries: boolean
}

/** A pair of counted lists and how many albums they share. */
export type CollectionListPair = { a: string; b: string; shared: number }

/** One row of `collection_similarity_list`, without its run. */
export type CollectionSimilarityListRow = {
  playlistId: string
  memberCount: number
  topCreditShare: number
  familyId: string
  weight: number
  excluded: CollectionSimilarityExclusion | null
}

/** Why a list does not count, or null when it does (SIMILAR-11). */
export function collectionListExclusion(
  list: Omit<CollectionListStats, 'id'>,
): CollectionSimilarityExclusion | null {
  if (list.releaseSeries) return 'release-series'
  if (list.memberCount < 2) return 'one-member'
  if (list.topCreditShare >= COLLECTION_SIMILARITY_ONE_ARTIST_SHARE)
    return 'one-artist'
  return null
}

/** Whether two lists overlap enough to count once. */
export function nearDuplicateLists(
  sizeA: number,
  sizeB: number,
  shared: number,
): boolean {
  const union = sizeA + sizeB - shared
  return union > 0 && shared / union >= COLLECTION_SIMILARITY_FAMILY_JACCARD
}

/**
 * The rows the pass writes: counted lists joined into families of
 * near-duplicates (Jaccard at least 0.5, joined through each such pair), each
 * family named by its smallest collection ID and weighted by its largest list.
 * Excluded lists are their own family, weighted by their own size.
 */
export function collectionSimilarityRows(
  lists: readonly CollectionListStats[],
  pairs: readonly CollectionListPair[],
): CollectionSimilarityListRow[] {
  // Only counted lists form families; an excluded list stays alone.
  const size = new Map(
    lists
      .filter((list) => !collectionListExclusion(list))
      .map((list) => [list.id, list.memberCount]),
  )
  const parent = new Map<string, string>()
  const root = (id: string): string => {
    let current = id
    for (;;) {
      const next = parent.get(current)
      if (next === undefined || next === current) return current
      current = next
    }
  }
  for (const pair of pairs) {
    const sizeA = size.get(pair.a)
    const sizeB = size.get(pair.b)
    if (sizeA === undefined || sizeB === undefined) continue
    if (!nearDuplicateLists(sizeA, sizeB, pair.shared)) continue
    const [ra, rb] = [root(pair.a), root(pair.b)]
    if (ra === rb) continue
    if (ra < rb) parent.set(rb, ra)
    else parent.set(ra, rb)
  }
  const familySize = new Map<string, number>()
  for (const list of lists) {
    const family = root(list.id)
    familySize.set(
      family,
      Math.max(familySize.get(family) ?? 0, list.memberCount),
    )
  }
  return lists.map((list) => {
    const excluded = collectionListExclusion(list)
    const familyId = excluded ? list.id : root(list.id)
    return {
      playlistId: list.id,
      memberCount: list.memberCount,
      topCreditShare: list.topCreditShare,
      familyId,
      weight: collectionListWeight(
        excluded ? list.memberCount : (familySize.get(familyId) ?? 1),
      ),
      excluded,
    }
  })
}

const StatsRowsSchema = z.array(
  z.object({
    id: z.string(),
    member_count: z.coerce.number().int().positive(),
    top_credit_share: z.coerce.number().min(0).max(1),
    release_series: z.boolean(),
  }),
)

const PairRowsSchema = z.array(
  z.object({
    a: z.string(),
    b: z.string(),
    shared: z.coerce.number().int().positive(),
  }),
)

const sharedCredits = sql.join(
  COLLECTION_SIMILARITY_SHARED_CREDITS.map((name) => sql`${name}`),
  sql`, `,
)

/** Every album collection with album members, its size and its top credit share. */
async function readListStats(database: Reader): Promise<CollectionListStats[]> {
  const result = await database.execute(sql`
    with members as (
      select pi.playlist_id, pi.media_item_id
      from playlist_item pi
      join playlist p on p.id = pi.playlist_id and p.kind = 'collection'
      join media_item m on m.id = pi.media_item_id and m.media_type = 'album'
    ),
    credits as (
      select c.media_item_id, string_agg(c.artist_id, ' ' order by c.artist_id) as credit
      from media_credit c
      join artist a on a.id = c.artist_id
      where c.role = 'artist'
        and c.media_item_id in (select media_item_id from members)
      group by c.media_item_id
      having bool_and(lower(a.name) not in (${sharedCredits}))
    ),
    per_credit as (
      select mb.playlist_id, count(*) as n
      from members mb join credits cr on cr.media_item_id = mb.media_item_id
      group by mb.playlist_id, cr.credit
    ),
    sizes as (
      select playlist_id, count(*) as member_count from members group by playlist_id
    ),
    tops as (
      select playlist_id, max(n) as top from per_credit group by playlist_id
    )
    select s.playlist_id as id, s.member_count,
      coalesce(t.top, 0)::float8 / s.member_count as top_credit_share,
      coalesce(ms.type = 'Release series', false) as release_series
    from sizes s
    join playlist p on p.id = s.playlist_id
    left join tops t on t.playlist_id = s.playlist_id
    left join musicbrainz_series ms
      on p.catalog_provider = 'musicbrainz' and ms.id = p.catalog_external_id
    order by s.playlist_id`)
  return StatsRowsSchema.parse(result.rows).map((row) => ({
    id: row.id,
    memberCount: row.member_count,
    topCreditShare: row.top_credit_share,
    releaseSeries: row.release_series,
  }))
}

/** Pairs of counted lists that could be near-duplicates (3 × shared ≥ both sizes). */
async function readListPairs(
  database: Reader,
  lists: readonly CollectionListStats[],
): Promise<CollectionListPair[]> {
  if (lists.length < 2) return []
  const result = await database.execute(sql`
    with eligible as (
      select * from unnest(
        ${sql.param(lists.map((list) => list.id))}::text[],
        ${sql.param(lists.map((list) => list.memberCount))}::int[]
      ) as e(id, size)
    ),
    members as (
      select pi.playlist_id, pi.media_item_id, e.size
      from eligible e
      join playlist_item pi on pi.playlist_id = e.id
      join media_item m on m.id = pi.media_item_id and m.media_type = 'album'
    ),
    shared_members as (
      select media_item_id from members group by media_item_id having count(*) > 1
    )
    select a.playlist_id as a, b.playlist_id as b, count(*) as shared
    from members a
    join members b on b.media_item_id = a.media_item_id and a.playlist_id < b.playlist_id
    where a.media_item_id in (select media_item_id from shared_members)
    group by a.playlist_id, b.playlist_id
    having 3 * count(*) >= max(a.size) + max(b.size)`)
  return PairRowsSchema.parse(result.rows)
}

const StoredRowsSchema = z.array(
  z.object({
    playlistId: z.string(),
    memberCount: z.number(),
    topCreditShare: z.number(),
    familyId: z.string(),
    weight: z.number(),
    excluded: z.string().nullable(),
  }),
)

const close = (a: number, b: number) => Math.abs(a - b) < 1e-9

function sameRow(
  stored: z.infer<typeof StoredRowsSchema>[number],
  row: CollectionSimilarityListRow,
) {
  return (
    stored.memberCount === row.memberCount &&
    close(stored.topCreditShare, row.topCreditShare) &&
    stored.familyId === row.familyId &&
    close(stored.weight, row.weight) &&
    stored.excluded === row.excluded
  )
}

/** What one pass would write: the rows that are new or changed, and the rows to remove. */
export type CollectionSimilarityPlan = {
  counts: CollectionSimilarityPassCounts
  writes: CollectionSimilarityListRow[]
  deletes: string[]
}

/** Plans the list pass on the current collections. Reads only. */
export async function planCollectionSimilarityLists(
  database: Reader,
): Promise<CollectionSimilarityPlan> {
  const lists = await readListStats(database)
  const counted = lists.filter((list) => !collectionListExclusion(list))
  const pairs = await readListPairs(database, counted)
  const rows = collectionSimilarityRows(lists, pairs)
  const stored = new Map(
    StoredRowsSchema.parse(
      await database
        .select({
          playlistId: collectionSimilarityList.playlistId,
          memberCount: collectionSimilarityList.memberCount,
          topCreditShare: collectionSimilarityList.topCreditShare,
          familyId: collectionSimilarityList.familyId,
          weight: collectionSimilarityList.weight,
          excluded: collectionSimilarityList.excluded,
        })
        .from(collectionSimilarityList),
    ).map((row) => [row.playlistId, row]),
  )
  const current = new Set(rows.map((row) => row.playlistId))
  const writes = rows.filter((row) => {
    const before = stored.get(row.playlistId)
    return !before || !sameRow(before, row)
  })
  const deletes = [...stored.keys()].filter((id) => !current.has(id))
  const excluded: CollectionSimilarityPassCounts['excluded'] = {
    'release-series': 0,
    'one-artist': 0,
    'one-member': 0,
  }
  for (const row of rows) if (row.excluded) excluded[row.excluded] += 1
  const familySizes = new Map<string, number>()
  for (const row of rows)
    if (!row.excluded)
      familySizes.set(row.familyId, (familySizes.get(row.familyId) ?? 0) + 1)
  const joined = [...familySizes.values()].filter((n) => n > 1)
  return {
    counts: {
      lists: rows.length,
      counted: rows.length - Object.values(excluded).reduce((a, b) => a + b, 0),
      excluded,
      families: joined.length,
      listsInFamilies: joined.reduce((a, b) => a + b, 0),
      inserted: writes.filter((row) => !stored.has(row.playlistId)).length,
      updated: writes.filter((row) => stored.has(row.playlistId)).length,
      deleted: deletes.length,
    },
    writes,
    deletes,
  }
}

const WRITE_CHUNK = 2000

/**
 * Writes a plan: new and changed rows with this run, removed lists deleted.
 * Unchanged rows keep their run, so the latest `run_at` moves only when a
 * weight, family or exclusion changed and running the pass again is a no-op.
 */
export async function persistCollectionSimilarityPlan(
  tx: Transaction,
  plan: CollectionSimilarityPlan,
  run: { runId: string; runAt: Date },
) {
  for (let start = 0; start < plan.writes.length; start += WRITE_CHUNK) {
    const values = plan.writes
      .slice(start, start + WRITE_CHUNK)
      .map((row) => ({ ...row, ...run }))
    await tx
      .insert(collectionSimilarityList)
      .values(values)
      .onConflictDoUpdate({
        target: collectionSimilarityList.playlistId,
        set: {
          memberCount: sql`excluded.member_count`,
          topCreditShare: sql`excluded.top_credit_share`,
          familyId: sql`excluded.family_id`,
          weight: sql`excluded.weight`,
          excluded: sql`excluded.excluded`,
          runId: sql`excluded.run_id`,
          runAt: sql`excluded.run_at`,
        },
      })
  }
  for (let start = 0; start < plan.deletes.length; start += WRITE_CHUNK)
    await tx
      .delete(collectionSimilarityList)
      .where(
        inArray(
          collectionSimilarityList.playlistId,
          plan.deletes.slice(start, start + WRITE_CHUNK),
        ),
      )
}

export async function prepareCollectionSimilarityLists(): Promise<
  Record<string, JsonValue>
> {
  // One pass at a time: a second request joins the active one.
  return {
    groupKey: createStableId(COLLECTION_SIMILARITY_LISTS_TASK, 'library'),
  }
}

/**
 * The library-wide list pass (SIMILAR-13): measures every album collection,
 * forms families of near-duplicates and writes what changed in the job's
 * finishing transaction. Sends no provider request.
 */
export async function runCollectionSimilarityLists(
  context: TaskJobContext,
): Promise<TaskJobResult> {
  await context.assertActive()
  await context.activity('Measuring album collections')
  const plan = await planCollectionSimilarityLists(db)
  if (!(await context.isActive())) return { outcome: 'stopped' }
  const { counts } = plan
  return {
    outcome: 'complete',
    message: `${counts.lists} lists, ${counts.counted} counted: ${counts.inserted} added, ${counts.updated} changed, ${counts.deleted} removed.`,
    noProviderRequests: true,
    options: { counts },
    persist: async (tx) => {
      await persistCollectionSimilarityPlan(tx, plan, {
        runId: context.jobId,
        runAt: new Date(),
      })
    },
  }
}
