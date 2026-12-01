import { isDeepStrictEqual } from 'node:util'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { SeriesMemberRosterPageSchema } from '@repo/schemas/musicbrainz-series-directory'
import { db } from '@/lib/db'
import { nativeCollectionId } from '@/lib/media-utils'
import { isPinnedSeriesWriteConflict } from '@/lib/pinned-series-write-conflict'
import {
  albumCollectionScanPage,
  musicBrainzSeries,
  playlist,
  providerResponse,
  scrapeJob,
} from '@/schemas/db'
import { musicBrainzCatalogueBatchLookup } from './album-catalogue'
import { queuePinnedAlbumSeriesImport } from './album-collection-scan'
import { logJob } from './jobs'
import {
  AlbumSeriesPublicationBusy,
  publishBulkAlbumSeriesWave,
} from './bulk-album-series-publication'
import { PinnedCollectionScanPageSchema } from './pinned-album-collection-scan'
import {
  bulkSeriesWindowSize,
  seriesReceiptCount,
  type BulkSeriesEntry,
  type BulkSeriesPlan,
} from './bulk-album-series-plan'

const coreProvider = 'musicbrainz-core'
const coreOperation = 'musicbrainz-core-series-import'
const albumSeriesImportLease = 614107
const jobStatus = z.enum([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
])
const statusRow = z.object({
  series_id: z.uuid(),
  collection_id: z.string().nullable(),
  scan_id: z.string().nullable(),
  receipts: z.number().int().nonnegative(),
  complete_job: z.string().nullable(),
  last_job: z.string().nullable(),
  last_status: jobStatus.nullable(),
  interrupted: z.boolean(),
})

export async function withLocalAlbumSeriesImport<T>(
  run: (canContinue: () => Promise<boolean>) => Promise<T>,
) {
  const client = await db.$client.connect()
  let held = false
  let lost = false
  const disconnected = () => {
    lost = true
  }
  client.on('error', disconnected)
  let checking: Promise<boolean> | undefined
  const canContinue = () => {
    if (lost || !held) return Promise.resolve(false)
    checking ??= client
      .query(
        `select exists (
      select from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()
        and classid = 0 and objid = $1 and objsubid = 1 and granted
    ) as held`,
        [albumSeriesImportLease],
      )
      .then(({ rows }) => z.object({ held: z.boolean() }).parse(rows[0]).held)
      .finally(() => {
        checking = undefined
      })
    return checking
  }
  try {
    const { rows } = await client.query(
      'select pg_try_advisory_lock($1::bigint) as held',
      [albumSeriesImportLease],
    )
    held = z.object({ held: z.boolean() }).parse(rows[0]).held
    if (!(await canContinue()))
      throw new Error(
        'A direct database connection and an available local import lease are required.',
      )
    await db.transaction(async (tx) => {
      const jobs = await tx
        .update(scrapeJob)
        .set({
          status: 'failed',
          finishedAt: new Date(),
          options: sql`${scrapeJob.options} || '{"localSeriesInterrupted":true}'::jsonb`,
          errorMessage:
            'The local album-series importer stopped before this job finished.',
        })
        .where(
          and(
            eq(scrapeJob.provider, 'musicbrainz'),
            eq(scrapeJob.status, 'running'),
            sql`${scrapeJob.options}->'localPinnedSeriesImport' = 'true'::jsonb`,
          ),
        )
        .returning({ id: scrapeJob.id })
      for (const { id } of jobs)
        await logJob(
          id,
          'warn',
          'Recovered after the previous local import lease ended.',
          {},
          tx,
        )
    })
    return await run(canContinue)
  } finally {
    try {
      if (held && !lost)
        await client.query('select pg_advisory_unlock($1::bigint)', [
          albumSeriesImportLease,
        ])
    } finally {
      client.off('error', disconnected)
      client.release(lost)
    }
  }
}

export function readBulkSeriesDirectory() {
  return db
    .select({
      seriesId: musicBrainzSeries.id,
      entityType: musicBrainzSeries.entityType,
      revision: musicBrainzSeries.revision,
      snapshotDate: musicBrainzSeries.snapshotDate,
      saved: sql<boolean>`${playlist.id} is not null`,
    })
    .from(musicBrainzSeries)
    .leftJoin(
      playlist,
      and(
        eq(playlist.kind, 'collection'),
        eq(playlist.catalogProvider, 'musicbrainz'),
        eq(playlist.catalogExternalId, musicBrainzSeries.id),
      ),
    )
}

export async function readBulkAlbumSeriesState(
  plan: BulkSeriesPlan,
  entries: readonly BulkSeriesEntry[],
  batchId: string,
) {
  if (entries.length > bulkSeriesWindowSize)
    throw new Error('Album series status window is too large.')
  const { rows } = await db.execute(sql`
    with active_batch as materialized (
      select distinct on (j.options->>'externalId') j.options->>'externalId' as series_id, j.id, j.status,
        j.options->'localSeriesInterrupted' = 'true'::jsonb as interrupted
      from scrape_job j
      where j.options->>'batchId' = ${batchId}
        and j.options->>'externalId' = any(${sql.param(entries.map(({ seriesId }) => seriesId))}::text[])
      order by j.options->>'externalId', (j.status in ('queued', 'running')) desc, j.created_at desc, j.id desc
    )
    select requested.series_id, p.id as collection_id, p.snapshot_id as scan_id,
      proof.job_id as complete_job, coalesce(proof.receipts, 0)::int as receipts,
      current.id as last_job, current.status as last_status, coalesce(current.interrupted, false) as interrupted
    from unnest(${sql.param(entries.map(({ seriesId }) => seriesId))}::text[]) requested(series_id)
    left join playlist p on p.kind = 'collection' and p.catalog_provider = 'musicbrainz'
      and p.catalog_external_id = requested.series_id
    left join active_batch current using (series_id)
    left join lateral (
      select o.job_id, (
        select count(*)
        from album_collection_scan_page staged
        join provider_response r on r.id = staged.response_id
        where staged.scan_id = p.snapshot_id and r.provider = ${coreProvider}
          and r.body_state = 'captured' and r.status = 200 and r.ordinal = staged.page
          and staged.payload->'core'->>'revision' = ${plan.pin.revision}
      ) as receipts
      from catalog_observation o
      join scrape_job j on j.id = o.job_id
      join provider_response first on first.id = o.response_id
      where o.target_kind = 'collection' and o.target_id = p.id and o.operation = ${coreOperation}
        and o.provider = ${coreProvider} and o.relationship_role = 'published-scan'
        and o.details->>'revision' = ${plan.pin.revision} and o.details->>'externalId' = requested.series_id
        and first.provider = ${coreProvider} and first.body_state = 'captured' and first.ordinal = 1
        and j.status = 'succeeded' and j.options->>'scanId' = p.snapshot_id
        and j.options->'collectionScan'->>'status' = 'complete'
      order by o.observed_at desc limit 1
    ) proof on true
  `)
  const states = new Map(
    z
      .array(statusRow)
      .parse(rows)
      .map((row) => [row.series_id, row]),
  )
  return entries.map((entry) => {
    const state = states.get(entry.seriesId)
    if (!state)
      throw new Error('An Album series is missing from the job readback.')
    return {
      entry,
      collectionId:
        state.collection_id ??
        nativeCollectionId('musicbrainz', entry.seriesId),
      scanId: state.scan_id,
      completeJob: state.complete_job,
      lastJob: state.last_job,
      lastStatus: state.last_status,
      interrupted: state.interrupted,
      complete:
        state.complete_job !== null &&
        state.receipts === seriesReceiptCount(entry.members),
    }
  })
}

export async function verifyBulkAlbumSeriesCanary(
  plan: BulkSeriesPlan,
  entry: BulkSeriesEntry,
  publication: { scanId: string; completeJob: string; collectionId: string },
) {
  const lookup = musicBrainzCatalogueBatchLookup('series-members')
  if (!lookup)
    throw new Error('The pinned MusicBrainz series catalogue is unavailable.')
  const expected = Array.from(
    { length: seriesReceiptCount(entry.members) },
    (_, index) => `series:${entry.seriesId}:${index + 1}`,
  )
  const [source, saved, matches] = await Promise.all([
    lookup(expected),
    db
      .select({
        page: albumCollectionScanPage.page,
        capture: providerResponse.body,
      })
      .from(albumCollectionScanPage)
      .innerJoin(
        providerResponse,
        eq(providerResponse.id, albumCollectionScanPage.responseId),
      )
      .where(
        and(
          eq(albumCollectionScanPage.scanId, publication.scanId),
          isNotNull(providerResponse.receivedAt),
        ),
      ),
    db.execute(sql`
      select case when ${entry.entityType} = 'release' then o.details->>'releaseId'
        else o.details->>'groupId' end as external_id,
        o.details->>'rank' as rank, o.details->>'revision' as revision,
        o.relationship_role = 'held-member' or exists (
          select from playlist_item pi where pi.playlist_id = ${publication.collectionId}
            and pi.media_item_id = o.target_id
        ) as accounted_for
      from catalog_observation o
      where o.subject_kind = 'collection' and o.subject_id = ${publication.collectionId}
        and o.operation = ${coreOperation} and o.provider = ${coreProvider}
        and o.job_id = ${publication.completeJob}
        and o.relationship_role in ('held-member', 'collection-member')
    `),
  ])
  if (saved.length !== expected.length)
    throw new Error('The canary receipt set is incomplete.')
  const firstRankByItem = new Map<string, string | null>()
  for (const { page, capture } of saved.sort(
    (left, right) => left.page - right.page,
  )) {
    const record = source.get(`series:${entry.seriesId}:${page}`)
    const core =
      capture.state === 'captured'
        ? PinnedCollectionScanPageSchema.shape.core
            .unwrap()
            .parse(JSON.parse(capture.text))
        : null
    if (
      !core ||
      record?.revision !== plan.pin.revision ||
      core.revision !== plan.pin.revision ||
      core.snapshotDate !== plan.pin.snapshotDate ||
      core.mirrorCommit !== plan.pin.mirrorCommit ||
      core.roster.page !== page ||
      core.roster.total !== entry.members ||
      !isDeepStrictEqual(
        core.roster,
        SeriesMemberRosterPageSchema.parse(record.value),
      )
    )
      throw new Error(
        'The retained canary response does not match the pinned source.',
      )
    for (const member of core.roster.members) {
      if (!firstRankByItem.has(member.id))
        firstRankByItem.set(member.id, member.number)
    }
  }
  const decisions = z
    .array(
      z.object({
        external_id: z.uuid(),
        rank: z.string().nullable(),
        revision: z.string(),
        accounted_for: z.boolean(),
      }),
    )
    .parse(matches.rows)
  if (
    decisions.length !== firstRankByItem.size ||
    new Set(decisions.map((row) => row.external_id)).size !==
      firstRankByItem.size ||
    decisions.some(
      (decision) =>
        !decision.accounted_for ||
        decision.revision !== plan.pin.revision ||
        firstRankByItem.get(decision.external_id) !== decision.rank,
    )
  )
    throw new Error(
      'The canary has a source identity without a matching or held import decision.',
    )
}

export async function queueBulkAlbumSeriesWindow(
  plan: BulkSeriesPlan,
  window: readonly BulkSeriesEntry[],
  batchId: string,
  retry: boolean,
  local?: {
    canContinue: () => Promise<boolean>
    concurrency: number
    batchEmpty?: boolean
    batchNewShadows?: boolean
  },
) {
  const status = await readBulkAlbumSeriesState(plan, window, batchId)
  const outcomes = {
    queued: 0,
    active: 0,
    complete: 0,
    needsRetry: 0,
    processed: 0,
  }
  const concurrency = local?.concurrency ?? 1
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
    throw new Error('Local import concurrency must be between 1 and 8.')
  const empty = local?.batchEmpty
    ? await publishBulkAlbumSeriesWave({
        pin: plan.pin,
        batchId,
        canContinue: local.canContinue,
        kind: 'empty',
        entries: status
          .filter(
            (row) =>
              !row.complete && !row.lastStatus && row.entry.members === 0,
          )
          .map(({ entry }) => entry),
      })
    : new Set<string>()
  const prefetch: BulkSeriesEntry[] = []
  if (local?.batchNewShadows) {
    for (const { complete, entry, lastStatus } of status) {
      if (complete || entry.members === 0) continue
      if (lastStatus || entry.members > 50 || prefetch.length === 8) break
      prefetch.push(entry)
    }
  }
  let deferred = false
  const grouped =
    local && prefetch.length
      ? await publishBulkAlbumSeriesWave({
          pin: plan.pin,
          batchId,
          canContinue: local.canContinue,
          entries: prefetch,
          kind: 'new-shadows',
        }).catch((error: unknown) => {
          if (!(error instanceof AlbumSeriesPublicationBusy)) throw error
          deferred = true
          return new Set<string>()
        })
      : new Set<string>()
  if (deferred)
    return {
      ...outcomes,
      processed: empty.size,
      advanced: 0,
      batchedShadows: 0,
      deferred,
    }
  async function advance({
    entry,
    collectionId,
    complete,
    lastJob,
    lastStatus,
    interrupted,
  }: (typeof status)[number]): Promise<keyof typeof outcomes | 'failed'> {
    if (empty.has(entry.seriesId) || grouped.has(entry.seriesId))
      return 'processed'
    if (complete) return 'complete'
    if (lastStatus === 'queued' || lastStatus === 'running') return 'active'
    if (lastStatus && !retry && !(local && interrupted)) return 'needsRetry'
    const target = {
      seriesId: entry.seriesId,
      collectionId,
      revision: plan.pin.revision,
      batchId,
      localLease: local?.canContinue,
      retryOf:
        lastJob && (lastStatus === 'failed' || lastStatus === 'cancelled')
          ? lastJob
          : undefined,
    }
    let job = await queuePinnedAlbumSeriesImport(target)
    for (
      let retries = 0;
      local &&
      retries < 2 &&
      job.status === 'failed' &&
      isPinnedSeriesWriteConflict(job.errorMessage);
      retries++
    )
      job = await queuePinnedAlbumSeriesImport({ ...target, retryOf: job.id })
    if (job.status === 'succeeded') return 'processed'
    if (job.status === 'failed' || job.status === 'cancelled') return 'failed'
    return local ? 'active' : 'queued'
  }
  let advanced = 0
  for (let start = 0; start < status.length; start += concurrency) {
    const results = await Promise.allSettled(
      status.slice(start, start + concurrency).map(advance),
    )
    let blocked = false
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
      if (result.value === 'failed') {
        outcomes.needsRetry++
        blocked = true
      } else {
        outcomes[result.value]++
        if (!blocked) advanced++
      }
    }
    if (blocked) break
  }
  return { ...outcomes, advanced, batchedShadows: grouped.size, deferred }
}
