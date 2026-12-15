import { createHash } from 'node:crypto'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import {
  ALBUM_COLLECTION_SCAN_TASK,
  albumMetadataProviders,
  type AlbumCollectionMetadataInput,
  type AlbumCollectionMetadataPreview,
  type QueueAlbumCollectionMetadata,
} from '@repo/schemas/album-collections'
import {
  canIdentifyMedia,
  isAcceptedAlbumReference,
} from '@repo/schemas/provider-identification'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { isProviderSecretConfigured } from '@/lib/provider-secrets'
import { getScrapePlugin } from '@/plugins/registry'
import {
  matchDecision,
  mediaItem,
  playlistItem,
  providerReference,
  providerSecret,
  scrapeJob,
  scrapeJobItem,
} from '@/schemas/db'
import { readAlbumMetadataInventory } from './album-metadata-inventory'
import { visibleRankedCollectionMember } from './album-collection-ranks'
import { readAlbumSpotifyUrlHints } from './album-spotify-url-hints'
import { verifiedRymAlbumAddresses } from './album-verified-rym-address'
import { requireEnrichmentConfirmation } from './film-enrichment'
import { wakeJobProvider } from './job-dispatch-context'
import {
  insertMediaJobs,
  requireMediaJobProviderSafety,
  type JobTransaction,
} from './jobs'
import { albumReviewsForItems } from './match-review'

type Database = typeof db | JobTransaction
type Candidate = Pick<
  AlbumCollectionMetadataPreview['items'][number],
  'id' | 'position' | 'artists' | 'inLibrary' | 'title'
> & { spotifyUrl: string | null }
type Pair = { id: string; provider: string; verifiedRymReleaseUrl?: string }
type Plan = { preview: AlbumCollectionMetadataPreview; pairs: Pair[] }

const labels = new Map([
  ['spotify', 'Spotify'],
  ['musicbrainz', 'MusicBrainz'],
  ['discogs', 'Discogs'],
  ['lastfm', 'Last.fm'],
  ['serply', 'Rate Your Music'],
])

function jobKey(id: string, provider: string) {
  return JSON.stringify([id, provider])
}

async function albumAvailability(database: Database, ids: string[]) {
  const targets = sql.param(ids)
  const [references, inventory, history, reviews, decisions, addresses] =
    await Promise.all([
      database
        .select({
          id: providerReference.mediaItemId,
          provider: providerReference.provider,
          referenceType: providerReference.referenceType,
          externalId: providerReference.externalId,
          metadata: providerReference.metadata,
        })
        .from(providerReference)
        .where(sql`${providerReference.mediaItemId} = any(${targets}::text[])`),
      readAlbumMetadataInventory(ids, [], database),
      database
        .select({
          id: scrapeJobItem.mediaItemId,
          provider: scrapeJob.provider,
          active: sql<boolean>`bool_or(${scrapeJob.status} in ('queued','running') and ${scrapeJobItem.status} in ('queued','running'))`,
          failed: sql<boolean>`(array_agg(${scrapeJobItem.status} order by ${scrapeJob.createdAt} desc, ${scrapeJob.id} desc))[1] = 'failed'`,
        })
        .from(scrapeJobItem)
        .innerJoin(scrapeJob, eq(scrapeJob.id, scrapeJobItem.jobId))
        .where(
          and(
            sql`${scrapeJobItem.mediaItemId} = any(${targets}::text[])`,
            inArray(scrapeJob.provider, albumMetadataProviders),
          ),
        )
        .groupBy(scrapeJobItem.mediaItemId, scrapeJob.provider),
      albumReviewsForItems(database, ids),
      database
        .select({
          id: matchDecision.subjectId,
          provider: matchDecision.provider,
        })
        .from(matchDecision)
        .where(
          and(
            eq(matchDecision.subjectKind, 'album'),
            eq(matchDecision.action, 'no-match'),
            isNull(matchDecision.supersededById),
            sql`${matchDecision.subjectId} = any(${targets}::text[])`,
          ),
        ),
      verifiedRymAlbumAddresses(ids, database),
    ])
  const byAlbum = new Map<string, typeof references>()
  for (const ref of references) {
    const list = byAlbum.get(ref.id)
    if (list) list.push(ref)
    else byAlbum.set(ref.id, [ref])
  }
  return {
    byAlbum,
    inventory,
    addresses,
    history: new Map(
      history.flatMap((row) =>
        row.id ? [[jobKey(row.id, row.provider), row]] : [],
      ),
    ),
    review: new Set(reviews.map((row) => jobKey(row.id, row.provider))),
    unavailable: new Set(decisions.map((row) => jobKey(row.id, row.provider))),
  }
}

async function availableProviders(database: Database) {
  const secrets = await database
    .select()
    .from(providerSecret)
    .where(inArray(providerSecret.provider, albumMetadataProviders))
  return Promise.all(
    albumMetadataProviders.map(async (id) => {
      const plugin = await getScrapePlugin(id)
      const manifest = plugin?.manifest
      const rows = secrets.filter((row) => row.provider === id)
      const blocked =
        !plugin?.scrapeMediaItem ||
        !manifest?.mediaTypes.includes('album') ||
        manifest.runsInRequest
          ? 'Album lookup is unavailable.'
          : manifest.secrets.some(
                (field) =>
                  field.required &&
                  !isProviderSecretConfigured(
                    id,
                    field.key,
                    rows,
                    manifest.secrets,
                  ),
              )
            ? 'Configure the required credentials in Providers.'
            : undefined
      return { id, manifest, blocked }
    }),
  )
}

function matchesStatus(
  item: AlbumCollectionMetadataPreview['items'][number],
  query: AlbumCollectionMetadataInput['query'],
) {
  const status = query.metadataStatus
  if (!status) return true
  if (item.inLibrary) return false
  const providers = query.metadataProvider
    ? [query.metadataProvider]
    : albumMetadataProviders
  return providers.some((provider) =>
    status === 'missing'
      ? !item.have.includes(provider)
      : item[status].includes(provider),
  )
}

/** One set of album reads, independent of the number of chosen providers. */
export async function planCollectionMetadata(
  database: Database,
  collectionId: string,
  input: AlbumCollectionMetadataInput,
  rows: Candidate[],
): Promise<Plan> {
  const { query, selection, limit, providers: chosen } = input
  const outside = rows.filter((row) => !row.inLibrary)
  const [availability, services] = await Promise.all([
    albumAvailability(
      database,
      outside.map((row) => row.id),
    ),
    availableProviders(database),
  ])
  const hints = await readAlbumSpotifyUrlHints(
    outside.map((row) => ({
      id: row.id,
      spotifyUrl: row.spotifyUrl,
      references: availability.byAlbum.get(row.id) ?? [],
    })),
    undefined,
    database,
  )
  const items: AlbumCollectionMetadataPreview['items'] = []
  const pairs: Pair[] = []
  let albumCount = 0
  for (const row of rows) {
    const { id, artists, title, position, inLibrary } = row
    const item: AlbumCollectionMetadataPreview['items'][number] = {
      id,
      artists,
      title,
      position,
      inLibrary,
      have: [],
      eligible: [],
      blocked: [],
      queued: [],
      failed: [],
      review: [],
    }
    const references = (availability.byAlbum.get(id) ?? []).filter(
      isAcceptedAlbumReference,
    )
    const hint = hints.get(id)
    if (!inLibrary)
      for (const { id: provider, manifest, blocked } of services) {
        const key = jobKey(id, provider)
        const history = availability.history.get(key)
        if (availability.review.has(key)) item.review.push(provider)
        else if (history?.failed) item.failed.push(provider)
        if (availability.inventory.get(id)?.providers.has(provider)) {
          item.have.push(provider)
          continue
        }
        const reason = history?.active
          ? 'Already queued or running.'
          : availability.unavailable.has(key)
            ? 'Marked no match. Reopen the decision in Matches.'
            : availability.review.has(key)
              ? 'Review the match in Sources.'
              : provider === 'serply' && !availability.addresses.has(id)
                ? 'Verify the Rate Your Music release URL in Sources.'
                : (blocked ??
                  (!manifest ||
                  !canIdentifyMedia(manifest, {
                    mediaType: 'album',
                    title,
                    artists,
                    providerReferences: hint
                      ? [...references, hint]
                      : references,
                  })
                    ? 'Add a source identifier or artist in Sources.'
                    : undefined))
        if (reason) item.blocked.push({ provider, reason })
        else item.eligible.push(provider)
      }
    if (!matchesStatus(item, query)) continue
    items.push(item)
    if (limit !== 'all' && albumCount >= Number(limit)) continue
    item.queued = item.eligible.filter((provider) => chosen.includes(provider))
    if (item.queued.length) albumCount++
    for (const provider of item.queued) {
      const url =
        provider === 'serply'
          ? availability.addresses.get(id)?.externalId
          : undefined
      pairs.push({ id, provider, ...(url && { verifiedRymReleaseUrl: url }) })
    }
  }
  const outsideCount = items.filter((item) => !item.inLibrary).length
  const providers = services.map(({ id }) => {
    const have = items.filter((item) => item.have.includes(id)).length
    return {
      id,
      label: labels.get(id) ?? id,
      have,
      missing: outsideCount - have,
      eligible: items.filter((item) => item.eligible.includes(id)).length,
    }
  })
  const token = createHash('sha256')
    .update(
      JSON.stringify([collectionId, query, selection, limit, chosen, pairs]),
    )
    .digest('hex')
  return {
    pairs,
    preview: {
      total: items.length,
      outsideCount,
      providers,
      items,
      jobCount: pairs.length,
      albumCount,
      paidCount: pairs.filter((pair) => pair.provider === 'serply').length,
      token,
    },
  }
}

const batch = sql<string>`${scrapeJob.options}->>'batchId'`
const collection = sql<string>`${scrapeJob.options}->>'collectionId'`
const metadataBatch = sql`(${scrapeJob.options} ? 'collectionMetadataToken' or ${scrapeJob.options}->>'collectionSpotifyLookup' = 'true')`

export async function albumCollectionActivity(id: string) {
  const recent = db
    .selectDistinctOn([mediaItem.id], {
      id: mediaItem.id,
      title: mediaItem.title,
      jobId: sql<string>`${scrapeJob.id}`.as('job_id'),
      createdAt: scrapeJob.createdAt,
    })
    .from(scrapeJob)
    .innerJoin(
      mediaItem,
      sql`${mediaItem.id} = ${scrapeJob.options}->>'albumId'`,
    )
    .innerJoin(playlistItem, eq(playlistItem.mediaItemId, mediaItem.id))
    .where(
      and(
        eq(playlistItem.playlistId, id),
        eq(mediaItem.inLibrary, true),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
        sql`${scrapeJob.options}->>'task' = 'album-admission-metadata'`,
      ),
    )
    .orderBy(mediaItem.id, desc(scrapeJob.createdAt), desc(scrapeJob.id))
    .as('recent')
  const visible = (libraryScope: 'all' | 'outside' | 'library') =>
    visibleRankedCollectionMember({ libraryScope }, sql`${id}`)
  const [scan, latest, additions, [counts]] = await Promise.all([
    db
      .select({ id: scrapeJob.id })
      .from(scrapeJob)
      .where(
        and(
          eq(collection, id),
          sql`${scrapeJob.options}->>'task' = ${ALBUM_COLLECTION_SCAN_TASK}`,
        ),
      )
      .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
      .limit(1),
    db
      .select({ batchId: batch })
      .from(scrapeJob)
      .where(and(eq(collection, id), metadataBatch, sql`${batch} is not null`))
      .orderBy(
        sql`case when ${scrapeJob.status}='queued' and ${scrapeJob.options}->>'collectionBatchPaused'='true' then 0 when ${scrapeJob.status} in ('queued','running') then 1 else 2 end`,
        desc(scrapeJob.createdAt),
        desc(scrapeJob.id),
      )
      .limit(1),
    db
      .select({ id: recent.id, title: recent.title, jobId: recent.jobId })
      .from(recent)
      .orderBy(desc(recent.createdAt), desc(recent.jobId))
      .limit(3),
    db
      .select({
        all: sql<number>`count(*) filter (where ${visible('all')})::int`,
        library: sql<number>`count(*) filter (where ${mediaItem.inLibrary} and ${visible('library')})::int`,
        outside: sql<number>`count(*) filter (where not ${mediaItem.inLibrary} and ${visible('outside')})::int`,
      })
      .from(playlistItem)
      .innerJoin(mediaItem, eq(playlistItem.mediaItemId, mediaItem.id))
      .where(
        and(
          eq(playlistItem.playlistId, id),
          eq(mediaItem.mediaType, 'album'),
          sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
        ),
      ),
  ])
  const batchId = latest[0]?.batchId ?? null
  const held = batchId
    ? await db
        .select({ id: scrapeJob.id })
        .from(scrapeJob)
        .where(
          and(
            eq(batch, batchId),
            eq(collection, id),
            eq(scrapeJob.status, 'queued'),
            sql`${scrapeJob.options}->>'collectionBatchPaused' = 'true'`,
          ),
        )
        .limit(1)
    : []
  return {
    scanJobId: scan[0]?.id ?? null,
    batchId,
    paused: held.length > 0,
    counts,
    additions,
  }
}

export async function pauseCollectionMetadata(
  id: string,
  input: { batchId: string; paused: boolean },
) {
  const jobs = await db
    .update(scrapeJob)
    .set({
      options: input.paused
        ? sql`${scrapeJob.options} || '{"collectionBatchPaused":true}'::jsonb`
        : sql`${scrapeJob.options} - 'collectionBatchPaused'`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(batch, input.batchId),
        eq(collection, id),
        metadataBatch,
        eq(scrapeJob.status, 'queued'),
      ),
    )
    .returning({ provider: scrapeJob.provider })
  if (!input.paused) {
    for (const provider of new Set(jobs.map((job) => job.provider)))
      await wakeJobProvider(provider)
  }
  return albumCollectionActivity(id)
}

export async function submitCollectionMetadata(
  id: string,
  input: QueueAlbumCollectionMetadata,
  userId: string | null,
  resolve: (tx: JobTransaction) => Promise<Plan>,
) {
  const { batchId, token } = input
  const receipt = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(614104)`)
    const [prior] = await tx
      .select({
        count: sql<number>`count(*)::int`,
        matches: sql<boolean>`bool_and(${collection} is not distinct from ${id}
        and ${scrapeJob.options}->>'collectionMetadataToken' is not distinct from ${token}
        and ${scrapeJob.requestedByUserId} is not distinct from ${userId})`,
      })
      .from(scrapeJob)
      .where(
        and(eq(batch, batchId), sql`${scrapeJob.options}->>'retryOf' is null`),
      )
    if (prior?.count) {
      if (!prior.matches)
        throw new ServerError({
          statusCode: 409,
          message: 'This batch belongs to another selection.',
        })
      return { queued: prior.count, providers: [] }
    }
    const { pairs, preview } = await resolve(tx)
    if (token !== preview.token || !pairs.length)
      throw new ServerError({
        statusCode: 409,
        message:
          'The eligible albums or provider jobs changed. Refresh the preview to check the current selection.',
        data: { albumCount: preview.albumCount, jobCount: preview.jobCount },
      })
    requireEnrichmentConfirmation(pairs.length, input.confirmBroadRun)
    const providers = [...new Set(pairs.map((pair) => pair.provider))]
    for (const provider of providers) {
      const plugin = await getScrapePlugin(provider)
      if (!plugin)
        throw new ServerError({
          statusCode: 422,
          message: 'Album lookup is unavailable.',
        })
      await requireMediaJobProviderSafety(plugin, true, tx)
    }
    await insertMediaJobs(
      tx,
      pairs.map(({ id: albumId, provider, verifiedRymReleaseUrl }) => ({
        id: nanoid(),
        provider,
        scope: { mediaItemIds: [albumId], mediaType: 'album', limit: 1 },
        options: {
          batchId,
          collectionId: id,
          collectionMetadataToken: token,
          ...(verifiedRymReleaseUrl && { verifiedRymReleaseUrl }),
        },
        requestedByUserId: userId,
        confirmBroadRun: input.confirmBroadRun,
      })),
      false,
    )
    return { queued: pairs.length, providers }
  })
  for (const provider of receipt.providers) await wakeJobProvider(provider)
  return { batchId, queued: receipt.queued, skipped: 0, warnings: [] }
}
