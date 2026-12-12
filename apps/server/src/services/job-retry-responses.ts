import { AsyncLocalStorage } from 'node:async_hooks'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import { getJobTask } from '@repo/schemas/job'
import type { ProviderResponseCapture } from '@repo/schemas/provider-response'
import { SPOTIFY_PLAYLIST_ADD_TRACK_TASK } from '@repo/schemas/track-playlist-additions'
import { SPOTIFY_PLAYLIST_ADD_ALBUM_TASK } from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { providerResponse, scrapeJob } from '@/schemas/db'

type Job = Pick<
  typeof scrapeJob.$inferSelect,
  'id' | 'provider' | 'options' | 'requestedByUserId'
> & { items: readonly { mediaItemId: string | null }[] }
type Request = {
  provider: string
  phase: ProviderResponseCapture['phase']
  artistId?: string | null
  requestKey: string
}
type Receipts = Map<string, Array<string | null>>
type Retry = {
  job: Job
  requireFresh?: boolean
  receipts?: Promise<Receipts>
  positions: Map<string, number>
  live: Set<string>
  reused: Map<string, number>
}
const current = new AsyncLocalStorage<Retry | undefined>()

export function withJobRetryResponses<T>(job: Job, run: () => T): T {
  const task = getJobTask(job.options)
  // These writes resume from the earlier attempt's own record instead.
  const retrying =
    typeof job.options.retryOf === 'string' &&
    task !== SPOTIFY_PLAYLIST_ADD_ALBUM_TASK &&
    task !== SPOTIFY_PLAYLIST_ADD_TRACK_TASK
  // A batch slot also counts as saved evidence for provider health. Only
  // explicit retries may look back through the retry chain.
  const retry =
    retrying ||
    (job.provider === 'spotify' && typeof job.options.batchId === 'string')
      ? {
          job,
          requireFresh: !retrying,
          positions: new Map<string, number>(),
          live: new Set<string>(),
          reused: new Map<string, number>(),
        }
      : undefined
  return current.run(retry, run)
}

export function hasJobRetryResponses() {
  const retry = current.getStore()
  return retry !== undefined && !retry.requireFresh
}

/** The provider must supply the current membership of an unversioned collection. */
export function withoutJobRetryResponses<T>(run: () => T): T {
  const retry = current.getStore()
  return retry ? current.run({ ...retry, requireFresh: true }, run) : run()
}

export function noteRetryDispatch(provider: string) {
  current.getStore()?.live.add(provider)
}

export function noteRetryReuse(provider: string) {
  const counts = current.getStore()?.reused
  if (counts) counts.set(provider, (counts.get(provider) ?? 0) + 1)
}

export function usedOnlySavedResponses(provider: string) {
  const retry = current.getStore()
  return retry?.reused.has(provider) === true && !retry.live.has(provider)
}

export function retryResponseLogData(): { reusedResponses?: number } {
  const counts = current.getStore()?.reused
  if (!counts?.size) return {}
  return {
    reusedResponses: [...counts.values()].reduce(
      (sum, count) => sum + count,
      0,
    ),
  }
}

function identity(input: Request) {
  return JSON.stringify([
    input.provider,
    input.phase,
    input.artistId ?? null,
    input.requestKey,
  ])
}

const receipt = z.object({
  id: z.string().nullable(),
  provider: z.string(),
  phase: z.enum(['media', 'artist', 'task']),
  artistId: z.string().nullable(),
  requestKey: z.string(),
})

/**
 * Index the confirmed retry chain, closest job first for each occurrence of
 * an identical request. A transport retry (502 then 200) is one occurrence.
 * Load only IDs here so a large job's bodies never have to fit in memory.
 */
async function loadReceipts(job: Job): Promise<Receipts> {
  const task = getJobTask(job.options)
  const result = await db.execute(sql`
    with recursive lineage(id, parent_id, path, invalid_from, cancelled_at) as (
      select j.id, j.options->>'retryOf', array[j.id], null::numeric, null::timestamp
      from scrape_job j where j.id = ${job.id}
      union all
      select p.id, p.options->>'retryOf', l.path || p.id,
        case when p.options->>'task' = ${ALBUM_COLLECTION_SCAN_TASK}
          and jsonb_typeof(p.options->'invalidCollectionFromOrdinal') = 'number'
          then (p.options->>'invalidCollectionFromOrdinal')::numeric end,
        case when p.status = 'cancelled' then p.finished_at end
      from lineage l join scrape_job p on p.id = l.parent_id
      where p.options->>'retryJobId' = l.id and not p.id = any(l.path)
        and p.provider = ${job.provider}
        and (p.options->>'task') is not distinct from ${task}
        and (p.options->>'groupKey') is not distinct from ${job.options.groupKey ?? null}
        and ${
          task === null || task === ALBUM_COLLECTION_SCAN_TASK
            ? sql`true`
            : sql`p.requested_by_user_id is not distinct from ${job.requestedByUserId}`
        }
    ), attempts as (
      select l.*, case when exists (
        select 1 from scrape_job_log log where log.job_id = l.id and log.level = 'error'
          and log.metadata->>'classification' in ('not-found', 'ambiguous', 'needs-review')
      ) then (
        select last.id from provider_response last where last.job_id = l.id
        order by last.attempt desc, last.ordinal desc, last.id desc limit 1
      ) end as rejected_lookup
      from lineage l where l.id <> ${job.id}
    ), requests as (
      select case when r.ordinal >= l.invalid_from or r.received_at >= l.cancelled_at or r.id = l.rejected_lookup
                  then null else r.id end as id,
        r.provider, r.phase, r.artist_id, r.request_key, r.ordinal,
        r.job_id, r.attempt, cardinality(l.path) as depth, r.retry,
        lead(r.retry) over (
          partition by r.job_id, r.attempt, r.provider, r.phase, r.artist_id, r.request_key
          order by r.ordinal
        ) as next_retry
      from attempts l join provider_response r on r.job_id = l.id
      where r.request_key is not null
        and ${
          task !== null
            ? sql`r.job_item_id is null`
            : sql`exists (
          select 1 from scrape_job_item i where i.id = r.job_item_id
            and i.job_id = r.job_id and i.media_item_id = ${job.items[0]?.mediaItemId ?? null}
        )`
        }
    ), occurrences as (
      select *, row_number() over (
        partition by job_id, attempt, provider, phase, artist_id, request_key
        order by ordinal
      ) as occurrence
      from requests
      where next_retry is distinct from retry + 1 or next_retry is null
    )
    select distinct on (provider, phase, artist_id, request_key, occurrence)
      id, provider, phase, artist_id as "artistId", request_key as "requestKey"
    from occurrences
    order by provider, phase, artist_id, request_key, occurrence, depth, attempt desc
  `)
  const receipts: Receipts = new Map()
  for (const row of receipt.array().parse(result.rows)) {
    const key = identity(row)
    const ids = receipts.get(key)
    if (ids) ids.push(row.id)
    else receipts.set(key, [row.id])
  }
  return receipts
}

export async function findRetryProviderResponse(
  input: Request,
): Promise<ProviderResponseCapture['response'] | undefined> {
  const retry = current.getStore()
  if (!retry || retry.requireFresh) return undefined
  const key = identity(input)
  const position = retry.positions.get(key) ?? 0
  retry.positions.set(key, position + 1)
  retry.receipts ??= loadReceipts(retry.job)
  const id = (await retry.receipts).get(key)?.[position]
  if (!id) return undefined
  const [row] = await db
    .select({
      status: providerResponse.status,
      contentType: providerResponse.contentType,
      receivedAt: providerResponse.receivedAt,
      notFound: providerResponse.notFound,
      body: providerResponse.body,
    })
    .from(providerResponse)
    .where(eq(providerResponse.id, id))
  return row
    ? { ...row, receivedAt: row.receivedAt?.toISOString() ?? null }
    : undefined
}
