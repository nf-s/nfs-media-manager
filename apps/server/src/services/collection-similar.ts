import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { JsonValue } from '@repo/schemas/common'
import {
  COLLECTION_SIMILAR_CANDIDATES,
  COLLECTION_SIMILAR_LIMIT,
  COLLECTION_SIMILAR_MEMBER_CAP,
  COLLECTION_SIMILAR_SHARED_LIST_LIMIT,
  COLLECTION_SIMILAR_TASK,
  CollectionSimilarParamsSchema,
  CollectionSimilarSchema,
  CollectionSimilarStoredItemSchema,
  type CollectionSimilar,
  type CollectionSimilarStoredItem,
} from '@repo/schemas/collection-similar'
import { JobStatusSchema, type Job } from '@repo/schemas/job'
import type { TidalSimilarJob } from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import {
  spotifyAlbumIdSql,
  spotifyAlbumReferenceSql,
} from '@/lib/spotify-album-id-sql'
import { collectionSimilar } from '@/schemas/db'
import { COLLECTION_SIMILARITY_SHARED_CREDITS } from './collection-similarity-lists'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { isoTimestamp } from './track-values'

type Reader = Pick<typeof db, 'execute'>

const OptionsSchema = z.object({
  itemId: CollectionSimilarParamsSchema.shape.id,
})

const sharedCredits = sql.join(
  COLLECTION_SIMILARITY_SHARED_CREDITS.map((name) => sql`${name}`),
  sql`, `,
)

/** One list a candidate shares with the seed, as the ranking statement returns it. */
export type CollectionSimilarCandidateList = {
  playlistId: string
  familyId: string
  weight: number
  memberCount: number
  position: number
}

/** A candidate before ranking: its shared lists and its own list weight. */
export type CollectionSimilarCandidate = {
  mediaItemId: string
  title: string
  inLibrary: boolean
  norm: number
  lists: readonly CollectionSimilarCandidateList[]
}

const closeTo = (a: number, b: number) => Math.abs(a - b) < 1e-9

/**
 * Scores and orders candidates (SIMILAR-11): each shared family counts its
 * weight once, the sum is divided by the square root of the candidate's own
 * list weight. Ties: in library first, then more shared families, then the
 * nearer position in the smallest shared list, then title. Only the heaviest
 * shared lists are kept; the scores use them all.
 */
export function rankCollectionSimilar(
  candidates: readonly CollectionSimilarCandidate[],
  limit = COLLECTION_SIMILAR_LIMIT,
): CollectionSimilarStoredItem[] {
  const scored = candidates.map((candidate) => {
    // The heaviest list first; within a family the smallest list is counted.
    const lists = [...candidate.lists].sort(
      (a, b) =>
        b.weight - a.weight ||
        a.memberCount - b.memberCount ||
        a.playlistId.localeCompare(b.playlistId),
    )
    const families = new Set<string>()
    const shared = lists.map((list) => {
      const counted = !families.has(list.familyId)
      families.add(list.familyId)
      return { list, counted }
    })
    const sum = shared.reduce(
      (total, { list, counted }) => total + (counted ? list.weight : 0),
      0,
    )
    const smallest = [...lists].sort(
      (a, b) => a.memberCount - b.memberCount || a.position - b.position,
    )[0]
    return {
      candidate,
      families: families.size,
      position: smallest?.position ?? Number.MAX_SAFE_INTEGER,
      item: {
        mediaItemId: candidate.mediaItemId,
        score: sum / Math.sqrt(candidate.norm),
        shared: sum,
        norm: candidate.norm,
        listCount: shared.length,
        lists: shared
          .slice(0, COLLECTION_SIMILAR_SHARED_LIST_LIMIT)
          .map(({ list, counted }) => ({
            playlistId: list.playlistId,
            weight: list.weight,
            memberCount: list.memberCount,
            counted,
          })),
      },
    }
  })
  scored.sort((a, b) => {
    if (!closeTo(a.item.score, b.item.score)) return b.item.score - a.item.score
    if (a.candidate.inLibrary !== b.candidate.inLibrary)
      return a.candidate.inLibrary ? -1 : 1
    return (
      b.families - a.families ||
      a.position - b.position ||
      a.candidate.title.localeCompare(b.candidate.title) ||
      a.candidate.mediaItemId.localeCompare(b.candidate.mediaItemId)
    )
  })
  return scored.slice(0, limit).map(({ item }) => item)
}

const SeedRowsSchema = z.array(
  z.object({
    album: z.boolean(),
    title: z.string(),
    credit: z.string().nullable(),
    lists: z.coerce.number().int().nonnegative(),
    /** The latest list pass, as PostgreSQL text so it is stored back exactly. */
    run_at: z.string().nullable(),
  }),
)

/** The seed album, its artist key, how many counted families it is on, and the latest list pass. */
async function readSeed(database: Reader, id: string) {
  const result = await database.execute(sql`
    select m.media_type = 'album' as album, m.title,
      (select string_agg(c.artist_id, ' ' order by c.artist_id)
        from media_credit c join artist a on a.id = c.artist_id
        where c.media_item_id = m.id and c.role = 'artist'
        having bool_and(lower(a.name) not in (${sharedCredits}))) as credit,
      (select count(distinct l.family_id)
        from playlist_item pi
        join collection_similarity_list l
          on l.playlist_id = pi.playlist_id and l.excluded is null
        where pi.media_item_id = m.id) as lists,
      (select max(run_at)::text from collection_similarity_list) as run_at
    from media_item m where m.id = ${id}`)
  const [seed] = SeedRowsSchema.parse(result.rows)
  if (!seed?.album)
    throw new ServerError({ statusCode: 404, message: 'Album not found' })
  return seed
}

const CandidateRowsSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    in_library: z.boolean(),
    norm: z.coerce.number().positive(),
    lists: z.array(
      z.object({
        playlistId: z.string(),
        familyId: z.string(),
        weight: z.number().positive(),
        memberCount: z.number().int().positive(),
        position: z.number().int(),
      }),
    ),
  }),
)

/**
 * The candidates for one seed: co-members of the counted lists it is on
 * (lists over the member cap are not followed), without the
 * seed's artist credit or hidden albums, the 200 with the largest shared
 * weight, each with its own list weight.
 */
async function readCandidates(
  database: Reader,
  seed: string | SQL,
  credit: string | null,
): Promise<CollectionSimilarCandidate[]> {
  // A playlist contributes the union of its albums' lists. Each shared
  // list appears once, even if it contains several of the seed albums.
  const playlist = typeof seed !== 'string'
  const result = await database.execute(sql`
    with ${playlist ? sql`members as materialized (${seed}),` : sql``}
    seed as (
      select ${playlist ? sql`distinct` : sql``} l.playlist_id, l.family_id, l.weight, l.member_count
      from playlist_item pi
      join collection_similarity_list l
        on l.playlist_id = pi.playlist_id and l.excluded is null
        and l.member_count <= ${COLLECTION_SIMILAR_MEMBER_CAP}
      where pi.media_item_id ${playlist ? sql`in (select id from members)` : sql`= ${seed}`}
    ),
    co as materialized (
      select pi.media_item_id as candidate, s.playlist_id, s.family_id,
        s.weight, s.member_count, pi.position
      from seed s
      join playlist_item pi on pi.playlist_id = s.playlist_id
      where pi.media_item_id ${playlist ? sql`not in (select id from members)` : sql`<> ${seed}`}
    ),
    raw as (
      select candidate, sum(weight) as shared, count(*) as families
      from (select distinct candidate, family_id, weight from co) f
      group by candidate
    ),
    top as (
      select r.candidate, r.shared, m.title, m.in_library
      from raw r
      join media_item m on m.id = r.candidate and m.media_type = 'album'
        and m.metadata->>'legacyHidden' is distinct from 'true'
      where ${credit}::text is null or coalesce((
        select string_agg(c.artist_id, ' ' order by c.artist_id)
        from media_credit c
        where c.media_item_id = r.candidate and c.role = 'artist'), '') <> ${credit}::text
      order by r.shared desc, r.families desc, r.candidate
      limit ${COLLECTION_SIMILAR_CANDIDATES}
    ),
    lists as (
      select co.candidate, json_agg(json_build_object(
        'playlistId', co.playlist_id, 'familyId', co.family_id,
        'weight', co.weight, 'memberCount', co.member_count,
        'position', co.position)) as lists
      from co where co.candidate in (select candidate from top)
      group by co.candidate
    )
    select t.candidate as id, t.title, t.in_library, l.lists,
      (select sum(n.weight) from (
        select distinct l2.family_id, l2.weight
        from playlist_item p2
        join collection_similarity_list l2
          on l2.playlist_id = p2.playlist_id and l2.excluded is null
        where p2.media_item_id = t.candidate) n) as norm
    from top t join lists l on l.candidate = t.candidate`)
  return CandidateRowsSchema.parse(result.rows).map((row) => ({
    mediaItemId: row.id,
    title: row.title,
    inLibrary: row.in_library,
    norm: row.norm,
    lists: row.lists,
  }))
}

export async function prepareCollectionSimilar(
  userId: string | null,
  input: Record<string, unknown>,
): Promise<Record<string, JsonValue>> {
  const { itemId } = OptionsSchema.parse(input)
  const seed = await readSeed(db, itemId)
  return {
    kind: 'album',
    itemId,
    groupKey: createStableId(
      COLLECTION_SIMILAR_TASK,
      JSON.stringify([userId, itemId]),
    ),
    itemTitle: seed.title.slice(0, 500) || itemId,
  }
}

/**
 * Ranks one album's similar albums by shared lists (SIMILAR-11) and stores
 * them with the list pass they used (SIMILAR-13). Sends no provider request.
 */
export async function runCollectionSimilar(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  // An error here is the app's own, so it is not counted against MusicBrainz.
  const { itemId } = OptionsSchema.parse(input)
  await context.assertActive()
  await context.activity('Ranking albums on the same lists')
  const seed = await readSeed(db, itemId)
  const candidates = seed.lists
    ? await readCandidates(db, itemId, seed.credit)
    : []
  const items = rankCollectionSimilar(candidates)
  if (!(await context.isActive())) return { outcome: 'stopped' }
  const computedAt = new Date()
  return {
    outcome: 'complete',
    message: `Ranked ${items.length} albums from ${seed.lists} lists.`,
    noProviderRequests: true,
    options: { count: items.length, lists: seed.lists },
    persist: async (tx) => {
      const values = {
        items: z.array(CollectionSimilarStoredItemSchema).parse(items),
        listRunAt: seed.run_at === null ? null : sql`${seed.run_at}::timestamp`,
        scrapeJobId: context.jobId,
        computedAt,
      }
      await tx
        .insert(collectionSimilar)
        .values({ mediaItemId: itemId, ...values })
        .onConflictDoUpdate({
          target: collectionSimilar.mediaItemId,
          set: values,
        })
    },
  }
}

const StoredRowsSchema = z.array(
  z.object({
    lists: z.coerce.number().int().nonnegative(),
    items: z.array(CollectionSimilarStoredItemSchema).nullable(),
    stale: z.boolean(),
    computed_at: z.string().nullable(),
    job_id: z.string().nullable(),
    job_status: JobStatusSchema.nullable(),
    job_error: z.string().nullable(),
    job_created_at: z.string().nullable(),
    job_finished_at: z.string().nullable(),
  }),
)

const AlbumRowsSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    artists: z.array(z.string()).nullable(),
    release_date: z.string().nullable(),
    artwork_url: z.string().nullable(),
    in_library: z.boolean(),
    spotify_id: z.string().nullable(),
  }),
)

const ListRowsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    provider: z.string().nullable(),
  }),
)

const iso = (column: string) => isoTimestamp(sql.raw(column))

/** The stored ranking, read without computing anything (SIMILAR-13). */
async function readCollectionSimilar(
  database: Reader,
  id: string,
  ran?: Job,
): Promise<CollectionSimilar> {
  const stored = StoredRowsSchema.parse(
    (
      await database.execute(sql`
        select
          (select count(distinct l.family_id)
            from playlist_item pi
            join collection_similarity_list l
              on l.playlist_id = pi.playlist_id and l.excluded is null
            where pi.media_item_id = m.id) as lists,
          cs.items,
          coalesce(cs.list_run_at is distinct from latest.run_at, false)
            and cs.media_item_id is not null as stale,
          ${iso('cs.computed_at')} as computed_at,
          j.id as job_id, j.status as job_status, j.error_message as job_error,
          ${iso('j.created_at')} as job_created_at,
          ${iso('j.finished_at')} as job_finished_at
        from media_item m
        cross join (select max(run_at) as run_at from collection_similarity_list) latest
        left join collection_similar cs on cs.media_item_id = m.id
        left join scrape_job j on j.id = cs.scrape_job_id
        where m.id = ${id} and m.media_type = 'album'`)
    ).rows,
  )[0]
  if (!stored)
    throw new ServerError({ statusCode: 404, message: 'Album not found' })
  const { items, missingLists } = await presentRanking(
    database,
    stored.items ?? [],
  )
  const job: TidalSimilarJob | null = ran
    ? {
        jobId: ran.id,
        status: ran.status,
        errorMessage: ran.errorMessage,
        createdAt: ran.createdAt,
        finishedAt: ran.finishedAt,
      }
    : stored.job_id && stored.job_status && stored.job_created_at
      ? {
          jobId: stored.job_id,
          status: stored.job_status,
          errorMessage: stored.job_error,
          createdAt: stored.job_created_at,
          finishedAt: stored.job_finished_at,
        }
      : null
  return CollectionSimilarSchema.parse({
    itemId: id,
    lists: stored.lists,
    computedAt: stored.computed_at,
    // A list the ranking used that is gone, or no longer weighed, changes
    // its scores without moving the latest list pass.
    stale: stored.stale || missingLists,
    job,
    items,
  })
}

/** Rank against current membership without writing a single-album ranking. */
export async function similarAlbumsForMembers(members: SQL) {
  const candidates = await readCandidates(db, members, null)
  return (await presentRanking(db, rankCollectionSimilar(candidates))).items
}

async function presentRanking(
  database: Reader,
  ranking: CollectionSimilarStoredItem[],
) {
  // Rows stored before the cap may hold more lists than are shown.
  const storedItems = ranking.map((item) => ({
    ...item,
    listCount: item.listCount ?? item.lists.length,
    lists: item.lists.slice(0, COLLECTION_SIMILAR_SHARED_LIST_LIMIT),
  }))
  const albumIds = storedItems.map((item) => item.mediaItemId)
  const listIds = [
    ...new Set(
      storedItems.flatMap((item) => item.lists.map((list) => list.playlistId)),
    ),
  ]
  const [albums, lists] = albumIds.length
    ? await Promise.all([
        database
          .execute(
            sql`
          select m.id, m.title, m.artwork_url, m.in_library,
            to_char(m.release_date, 'YYYY-MM-DD') as release_date,
            (select array_agg(ar.name order by c.billing_order, ar.name)
              from media_credit c join artist ar on ar.id = c.artist_id
              where c.media_item_id = m.id and c.role = 'artist') as artists,
            coalesce(${spotifyAlbumIdSql(sql`a.spotify_url`)}, (
              select ${spotifyAlbumIdSql(sql`r.external_id`)}
              from provider_reference r
              where r.media_item_id = m.id
                and ${spotifyAlbumReferenceSql(sql`r.provider`, sql`r.reference_type`)}
              order by r.id limit 1)) as spotify_id
          from media_item m
          left join album a on a.media_item_id = m.id
          where m.id = any(${sql.param(albumIds)}::text[])`,
          )
          .then((result) => AlbumRowsSchema.parse(result.rows)),
        database
          .execute(
            sql`select p.id, p.name, p.catalog_provider as provider
              from playlist p
              join collection_similarity_list l on l.playlist_id = p.id
              where p.id = any(${sql.param(listIds)}::text[])`,
          )
          .then((result) => ListRowsSchema.parse(result.rows)),
      ])
    : [[], []]
  const albumById = new Map(albums.map((album) => [album.id, album]))
  const listById = new Map(lists.map((list) => [list.id, list]))
  const items = storedItems.flatMap((item) => {
    const album = albumById.get(item.mediaItemId)
    if (!album) return []
    return [
      {
        id: album.id,
        title: album.title,
        artists: album.artists ?? [],
        releaseDate: album.release_date,
        artworkUrl: album.artwork_url,
        inLibrary: album.in_library,
        spotifyId: album.spotify_id,
        score: item.score,
        shared: item.shared,
        norm: item.norm,
        listCount: item.listCount,
        lists: item.lists.flatMap((list) => {
          const stored = listById.get(list.playlistId)
          return stored
            ? [
                {
                  collectionId: stored.id,
                  name: stored.name,
                  provider: stored.provider,
                  memberCount: list.memberCount,
                  weight: list.weight,
                  counted: list.counted,
                },
              ]
            : []
        }),
      },
    ]
  })
  return { items, missingLists: lists.length < listIds.length }
}

export async function getCollectionSimilar(input: { id: string }) {
  const { id } = CollectionSimilarParamsSchema.parse(input)
  return readCollectionSimilar(db, id)
}

/**
 * Ranks the album's similar albums in this request and returns the Lists
 * source. An album on no counted list is answered without a job.
 */
export async function refreshCollectionSimilar(
  input: { id: string },
  userId: string | null,
): Promise<CollectionSimilar> {
  const { id } = CollectionSimilarParamsSchema.parse(input)
  const seed = await readSeed(db, id)
  if (!seed.lists) return readCollectionSimilar(db, id)
  const job = await createTaskJob(COLLECTION_SIMILAR_TASK, userId, {
    taskOptions: { itemId: id },
  })
  return readCollectionSimilar(db, id, job)
}
