import { and, asc, desc, eq, isNull, notExists, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { ProviderItemNotFoundError } from '@repo/media-plugin-sdk'
import { SPOTIFY_TRACK_SEARCH_TASK } from '@repo/schemas/spotify-track-search'
import { db } from '@/lib/db'
import { batchReady } from '@/lib/job-dispatch-order'
import {
  providerGetResponseKey,
  type BeginProviderResponseCapture,
} from '@/lib/provider-response-history'
import { SpotifyIdSchema, type SpotifyRequest } from '@/lib/spotify-api'
import { providerResponse, scrapeJob, scrapeJobLog } from '@/schemas/db'
import { noteRetryReuse } from './job-retry-responses'
import { spotifyBatchAlbumTargets } from './spotify-batch-albums'
import { spotifyBatchTrackTargets } from './spotify-track-search'

const limits = { tracks: 100, albums: 20 }
type Resource = keyof typeof limits
const batchMessage = 'Spotify item from a shared catalog request'
const batchId = sql<string>`${scrapeJob.options}->>'batchId'`

function eligible(resource: Resource) {
  const options = scrapeJob.options
  return and(
    eq(scrapeJob.provider, 'spotify'),
    sql`${options}->>'retryOf' is null`,
    resource === 'tracks'
      ? sql`${options}->>'task' = ${SPOTIFY_TRACK_SEARCH_TASK}
          and ${options}->>'reviewOnly' is null
          and ${options}->>'sonovaultTrackId' is null
          and ${options}->>'spotifyTrackId' is null`
      : sql`${options}->>'task' is null
          and ${options}->>'collectionSpotifyLookup' is null
          and ${options}->>'spotifyAlbumReference' is null
          and ${scrapeJob.scope}->>'mediaType' = 'album'`,
  )
}

function jobOwner(userId: string | null) {
  return userId === null
    ? isNull(scrapeJob.requestedByUserId)
    : eq(scrapeJob.requestedByUserId, userId)
}

type Selection = { batch: string; owner: string | null; market: string | null }

async function siblingTargets(resource: Resource, selection: Selection) {
  const peers = await db
    .select({
      id: scrapeJob.id,
      options: scrapeJob.options,
      mediaItemId: sql<string | null>`${scrapeJob.scope}->'mediaItemIds'->>0`,
    })
    .from(scrapeJob)
    .where(
      and(
        eligible(resource),
        jobOwner(selection.owner),
        eq(scrapeJob.status, 'queued'),
        batchReady(scrapeJob.options),
        eq(batchId, selection.batch),
        sql`${scrapeJob.options}->>'market' is not distinct from ${selection.market}::text`,
        notExists(
          db
            .select({ id: scrapeJobLog.id })
            .from(scrapeJobLog)
            .where(
              and(
                eq(scrapeJobLog.jobId, scrapeJob.id),
                eq(scrapeJobLog.message, batchMessage),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(scrapeJob.createdAt), asc(scrapeJob.id))
    .limit(limits[resource] - 1)
  return resource === 'tracks'
    ? spotifyBatchTrackTargets(peers)
    : spotifyBatchAlbumTargets(
        peers.flatMap(({ id, mediaItemId }) =>
          mediaItemId ? [{ id, mediaItemId }] : [],
        ),
      )
}

/** Only consume a receipt for the URL the individual job still asks for.
 * Read just its slot from the original capture, including a possible null. */
async function sharedItem(
  jobId: string,
  selection: Selection,
  resource: Resource,
  key: string,
  access: string,
) {
  const [saved] = await db
    .select({
      receivedAt: providerResponse.receivedAt,
      value: sql<unknown>`(${providerResponse.body}->>'text')::jsonb
        -> ${resource}::text -> (${scrapeJobLog.metadata}->>'slot')::int`,
    })
    .from(scrapeJobLog)
    .innerJoin(
      providerResponse,
      sql`${providerResponse.id} = ${scrapeJobLog.metadata}->>'responseId'`,
    )
    .innerJoin(scrapeJob, eq(scrapeJob.id, providerResponse.jobId))
    .where(
      and(
        eq(scrapeJobLog.jobId, jobId),
        eq(scrapeJobLog.message, batchMessage),
        sql`${scrapeJobLog.metadata}->>'requestKey' = ${key}`,
        sql`${scrapeJobLog.metadata}->>'access' = ${access}`,
        eq(batchId, selection.batch),
        jobOwner(selection.owner),
        eq(providerResponse.provider, 'spotify'),
        eq(
          providerResponse.requestUrl,
          `https://api.spotify.com/v1/${resource}`,
        ),
        eq(providerResponse.status, 200),
        eq(providerResponse.bodyState, 'captured'),
        sql`${providerResponse.body}->>'redacted' is distinct from 'true'`,
      ),
    )
    .limit(1)
  return saved
}

/** Keep the actual HTTP response once, and give each queued job a reference
 * to its slot. Only the worker holding a job can record or apply its item. */
async function requestBatch(
  jobId: string,
  resource: Resource,
  url: URL,
  id: string,
  peers: Map<string, string>,
  read: (url: URL) => Promise<Response>,
  access: string,
) {
  const jobs = new Map([[jobId, id], ...peers])
  const ids = [...new Set(jobs.values())]
  const batch = new URL(url)
  batch.pathname = `/v1/${resource}`
  batch.searchParams.set('ids', ids.join(','))
  const key = providerGetResponseKey(batch)
  if (!key) throw new Error('Invalid Spotify batch request')
  const response = await read(batch)
  if (!response.ok)
    throw new Error(`Spotify request failed (HTTP ${response.status})`)
  const schema = z.object({
    [resource]: z.array(z.unknown()).length(ids.length),
  })
  const items = schema.parse(await response.json())[resource]
  const [source] = await db
    .select({
      id: providerResponse.id,
      receivedAt: providerResponse.receivedAt,
      reusable: sql<boolean>`${providerResponse.bodyState} = 'captured'
      and ${providerResponse.body}->>'redacted' is distinct from 'true'`,
    })
    .from(providerResponse)
    .where(
      and(
        eq(providerResponse.jobId, jobId),
        eq(providerResponse.requestKey, key),
        eq(providerResponse.status, 200),
      ),
    )
    .orderBy(desc(providerResponse.ordinal))
    .limit(1)
  if (!source?.receivedAt || !items)
    throw new Error('Missing Spotify batch response')
  const links = [...jobs].flatMap(([target, spotifyId]) => {
    if (!source.reusable && target !== jobId) return []
    const single = new URL(url)
    single.pathname = `/v1/${resource}/${spotifyId}`
    const requestKey = providerGetResponseKey(single)
    if (!requestKey) return []
    return [
      {
        id: nanoid(),
        jobId: target,
        level: 'info',
        message: batchMessage,
        metadata: {
          access,
          sourceJobId: jobId,
          responseId: source.id,
          requestKey,
          slot: ids.indexOf(spotifyId),
        },
      },
    ]
  })
  await db.insert(scrapeJobLog).values(links)
  return {
    value: items[0],
    receivedAt: source.receivedAt,
    reusable: source.reusable,
  }
}

export function spotifyBatchReader(
  resource: Resource,
  jobId: string,
  begin: BeginProviderResponseCapture,
  assertActive?: () => Promise<void>,
  access = 'application',
): NonNullable<SpotifyRequest['spotifyBatch']> {
  return (read) => async (url, options) => {
    const id = SpotifyIdSchema.safeParse(url.pathname.split('/').at(-1)).data
    const key = providerGetResponseKey(url)
    if (!id || !key || url.pathname !== `/v1/${resource}/${id}`)
      return read(url, options)
    const [selection] = await db
      .select({
        batch: batchId,
        owner: scrapeJob.requestedByUserId,
        market: sql<string | null>`${scrapeJob.options}->>'market'`,
      })
      .from(scrapeJob)
      .where(
        and(
          eq(scrapeJob.id, jobId),
          eq(scrapeJob.status, 'running'),
          eligible(resource),
        ),
      )
    if (!selection?.batch) return read(url, options)
    await assertActive?.()
    let item = await sharedItem(jobId, selection, resource, key, access)
    if (item) noteRetryReuse('spotify')
    else {
      const peers = await siblingTargets(resource, selection)
      if (!peers.size) return read(url, options)
      item = await requestBatch(jobId, resource, url, id, peers, read, access)
    }
    await assertActive?.()
    // Pass non-null slots unmodified to the single-item adapter. It checks
    // the schema and requested ID, and distinguishes substitutions from misses.
    const notFound = item.value === null && options?.notFoundOn404 === true
    const text = JSON.stringify(item.value)
    const capture = begin(url, undefined, options)
    if (!capture || !item.receivedAt)
      throw new Error('Missing Spotify item evidence')
    await capture({
      status: notFound ? 404 : 200,
      ...(notFound ? { notFound: true } : {}),
      receivedAt: item.receivedAt.toISOString(),
      contentType: 'application/json',
      // Never bypass the original capture's redaction or retention decision.
      body:
        'reusable' in item && !item.reusable
          ? { state: 'unavailable', reason: 'policy' }
          : { state: 'captured', text },
    })
    if (notFound)
      throw new ProviderItemNotFoundError('Spotify has no matching album')
    return new Response(text, {
      headers: { 'content-type': 'application/json' },
    })
  }
}
