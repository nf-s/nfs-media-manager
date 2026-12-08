import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { requireTrackSelectionScope } from './catalog-scope'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  ProviderItemNotFoundError,
  type JsonValue,
} from '@repo/media-plugin-sdk'
import {
  TIDAL_TRACK_CANDIDATE_LIMIT,
  TIDAL_TRACK_MATCH_TASK,
  TidalIdSchema,
  TidalSimilarEditionSchema,
  TidalTrackCandidateSchema,
  TidalTrackMatchAcceptInputSchema,
  TidalTrackMatchInputSchema,
  TidalTrackMatchJobSchema,
  TidalTrackMatchParamsSchema,
  TidalTrackMatchReasonSchema,
  TidalTrackMatchReviewSchema,
  TidalTrackMatchRunSchema,
  TidalTrackMatchSchema,
  TidalTrackMatchStatusInputSchema,
  TidalTrackMatchStatusSchema,
  TidalAlbumTrackAlignmentSchema,
  TidalTrackDataSchema,
  type TidalTrackCandidate,
  type TidalTrackMatchInput,
  type TidalTrackMatchReview,
} from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { validIsrc, validIsrcSql } from '@/lib/isrc'
import { plainKey } from '@/lib/lastfm-album-matching'
import { createStableId, parseOptionalDate } from '@/lib/media-utils'
import {
  createProviderResponseRecorder,
  providerResponseSecretValues,
} from '@/lib/provider-response-history'
import { UpcSchema } from '@/lib/spotify-api'
import { tidalCountry, tidalToken } from '@/lib/tidal-api'
import { trackVersionQualifiers } from '@/lib/track-matching'
import {
  libraryTrack,
  mediaItem,
  providerReference,
  scrapeJob,
  scrapeJobLog,
} from '@/schemas/db'
import { lockLibraryTrackWrites } from './album-library-tracks'
import {
  matchCandidate,
  matchIdentity,
  mediaItemSubject,
  recordMatchDecision,
} from './match-decisions'
import { observeCatalogMedia } from './catalog-discoveries'
import { reconcileTidalJobArtists } from './tidal-artist-reconciliation'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { providerOperation } from './manual-add'
import { latestCatalogResponseId } from './music-catalog-observations'
import { createProviderRequest } from './provider-requests'
import { saveProviderResponseCapture } from './provider-response-history'
import { appendProviderTaskReplayStep } from './provider-task-replay'
import {
  lookupTidalTracksByIsrc,
  type TidalTrackLookupPage,
} from './tidal-track-lookup'
import { recordTrackIsrcs } from './track-isrcs'

import { matchStoredCoreItems } from './musicbrainz-core-backfill'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Reader = Pick<typeof db, 'select'>

const PROVIDER = 'tidal'
const SOURCE = 'tidal-track-match'
/** Durations within this many seconds count as the library recording. */
const DURATION_TOLERANCE_SEC = 2

const MatchOptionsSchema = TidalTrackMatchParamsSchema.extend({
  isrc: z.string().min(1).max(40),
  groupKey: z.string().min(1),
  trackTitle: z.string().min(1).max(500),
})
const StoredMatchSchema = z.object({
  diagnostics: z.array(
    z.object({
      kind: z.literal(TIDAL_TRACK_MATCH_TASK),
      isrc: z.string(),
      reason: TidalTrackMatchReasonSchema,
      candidates: z
        .array(TidalTrackCandidateSchema)
        .max(TIDAL_TRACK_CANDIDATE_LIMIT),
    }),
  ),
})
const matchTrackId = sql<string>`${scrapeJob.options}->>'trackId'`
const isTrackMatch = and(
  eq(scrapeJob.provider, PROVIDER),
  sql`${scrapeJob.options}->>'task' = ${sql.raw(`'${TIDAL_TRACK_MATCH_TASK}'`)}`,
)
const jobColumns = {
  id: scrapeJob.id,
  status: scrapeJob.status,
  errorMessage: scrapeJob.errorMessage,
  createdAt: scrapeJob.createdAt,
  finishedAt: scrapeJob.finishedAt,
  options: scrapeJob.options,
}
type MatchJob = Pick<typeof scrapeJob.$inferSelect, keyof typeof jobColumns>

export const matchIsrc = sql<
  string | null
>`coalesce(nullif(btrim(${libraryTrack.isrc}), ''),
  (select min(r.external_id) from provider_reference r
    where r.media_item_id = ${mediaItem.id} and r.reference_type = 'isrc'
      and r.metadata->>'verified' is distinct from 'false'
      and r.metadata->>'rejected' is distinct from 'true' and r.metadata->>'superseded' is distinct from 'true'
      and ${validIsrcSql(sql`r.external_id`)} is not null
    having count(distinct ${validIsrcSql(sql`r.external_id`)}) = 1))`

export function unmatchedTidalTrack(id: SQL) {
  return sql`not exists (select 1 from provider_reference r where r.media_item_id = ${id}
    and r.provider = ${PROVIDER} and r.reference_type = 'track'
    and r.metadata->>'selection' is distinct from 'alternate'
    and r.metadata->>'rejected' is distinct from 'true'
    and r.metadata->>'superseded' is distinct from 'true'
    and r.metadata->>'verified' is distinct from 'false')
    and not exists (select 1 from scrape_job j where j.provider = ${PROVIDER}
    and j.status in ('queued', 'running') and j.options->>'task' = ${TIDAL_TRACK_MATCH_TASK}
    and j.options->>'trackId' = ${id})`
}

export async function tidalMatchableTracks(
  ids: string[],
  database: Pick<typeof db, 'select'> = db,
) {
  if (!ids.length) return []
  return (
    await database
      .select({ id: mediaItem.id, title: mediaItem.title, isrc: matchIsrc })
      .from(mediaItem)
      .innerJoin(libraryTrack, eq(libraryTrack.mediaItemId, mediaItem.id))
      .where(
        and(
          inArray(mediaItem.id, ids),
          eq(mediaItem.mediaType, 'track'),
          sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
          unmatchedTidalTrack(sql`${mediaItem.id}`),
        ),
      )
  ).flatMap((row) => {
    const isrc = validIsrc(row.isrc)
    return isrc ? [{ ...row, isrc }] : []
  })
}

function tidalMatchOptions(
  userId: string | null,
  trackId: string,
  title: string,
  isrc: string,
) {
  return MatchOptionsSchema.parse({
    trackId,
    isrc,
    groupKey: createStableId(
      TIDAL_TRACK_MATCH_TASK,
      JSON.stringify([userId, trackId]),
    ),
    trackTitle: title.trim().slice(0, 500),
  })
}

export async function prepareBrowseTidalTrackMatch(
  database: Pick<typeof db, 'select'>,
  userId: string,
  ids: string[],
) {
  return (await tidalMatchableTracks(ids, database)).map(
    ({ id, title, isrc }) => tidalMatchOptions(userId, id, title, isrc),
  )
}

/** A visible library track, its ISRC and the UPCs of its library albums. */
export async function matchTarget(
  database: Pick<typeof db, 'select'>,
  id: string,
) {
  const [target] = await database
    .select({
      title: mediaItem.title,
      durationSec: sql<number | null>`coalesce(${libraryTrack.durationSec},
        (select t.duration_sec from track t
          where t.track_media_item_id = ${mediaItem.id} and t.duration_sec is not null
          order by t.created_at, t.id limit 1))`,
      isrc: matchIsrc,
      upcs: sql<string[]>`coalesce((select array_agg(distinct r.external_id)
        from provider_reference r
        where r.reference_type in ('upc','ean') and r.external_id ~ '^[0-9]{8,14}$'
          and r.external_id ~ '[1-9]' and r.metadata->>'verified' is distinct from 'false'
          and r.metadata->>'rejected' is distinct from 'true' and r.metadata->>'superseded' is distinct from 'true'
          and r.media_item_id in (
          select t.album_media_item_id from track t
            where t.track_media_item_id = ${mediaItem.id}
          union select ${libraryTrack.albumMediaItemId}
            where ${libraryTrack.albumMediaItemId} is not null)), '{}')`,
    })
    .from(mediaItem)
    .innerJoin(libraryTrack, eq(libraryTrack.mediaItemId, mediaItem.id))
    .where(
      and(
        eq(mediaItem.id, id),
        eq(mediaItem.mediaType, 'track'),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
  if (!target) return undefined
  return {
    ...target,
    title: target.title.trim(),
    isrc: validIsrc(target.isrc),
    upcs: new Set(target.upcs.map(barcodeKey)),
  }
}

const barcodeKey = (value: string) => value.trim().padStart(14, '0')

export async function prepareTidalTrackMatch(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const { trackId } = TidalTrackMatchParamsSchema.parse(input)
  const target = await matchTarget(db, trackId)
  if (!target)
    throw new ServerError({
      statusCode: 404,
      message: 'Library track not found.',
    })
  if (!target.isrc)
    throw new ServerError({
      statusCode: 409,
      message: 'The track has no ISRC.',
    })
  return tidalMatchOptions(userId, trackId, target.title, target.isrc)
}

type Choice = {
  reason: z.infer<typeof TidalTrackMatchReasonSchema>
  chosen: TidalTrackCandidate | null
}

/**
 * Narrows the candidates by album UPC, duration, version and streaming, each
 * step only when it leaves at least one. Several left are left for review.
 */
export function chooseTidalTrack(
  candidates: readonly TidalTrackCandidate[],
  library: { title: string; durationSec: number | null; upcs: Set<string> },
): Choice {
  const [first] = candidates
  if (!first) return { reason: 'none', chosen: null }
  if (candidates.length === 1) return { reason: 'single', chosen: first }
  const versions = trackVersionQualifiers(library.title).map(plainKey)
  const steps: [
    Choice['reason'],
    (list: TidalTrackCandidate[]) => TidalTrackCandidate[],
  ][] = [
    [
      'album-upc',
      (list) =>
        list.filter((candidate) =>
          candidate.albums.some(
            (album) =>
              album.barcodeId !== null &&
              library.upcs.has(barcodeKey(album.barcodeId)),
          ),
        ),
    ],
    [
      'duration',
      (list) => {
        const { durationSec } = library
        if (durationSec === null) return []
        const close = list.flatMap((candidate) =>
          candidate.durationSec !== null &&
          Math.abs(candidate.durationSec - durationSec) <=
            DURATION_TOLERANCE_SEC
            ? [
                {
                  candidate,
                  gap: Math.abs(candidate.durationSec - durationSec),
                },
              ]
            : [],
        )
        const nearest = Math.min(...close.map(({ gap }) => gap))
        return close
          .filter(({ gap }) => gap === nearest)
          .map(({ candidate }) => candidate)
      },
    ],
    [
      'version',
      (list) =>
        list.filter(({ version }) =>
          versions.length
            ? version !== null && versions.includes(plainKey(version))
            : version === null,
        ),
    ],
    ['streamable', (list) => list.filter(({ streamable }) => streamable)],
  ]
  let remaining = [...candidates]
  for (const [reason, step] of steps) {
    const kept = step(remaining)
    if (!kept.length) continue
    remaining = kept
    const [only] = remaining
    if (remaining.length === 1 && only) return { reason, chosen: only }
  }
  return { reason: 'ambiguous', chosen: null }
}

/** What a library track keeps from the chosen TIDAL track. */
function referenceMetadata(
  candidate: TidalTrackCandidate,
  input: {
    jobId: string
    matchReason?: z.infer<typeof TidalTrackMatchReasonSchema>
    recordedAt: Date
  },
): Record<string, JsonValue> {
  const { url, version, durationSec, popularity, bpm, key, keyScale } =
    candidate
  return {
    url,
    version,
    durationSec,
    popularity,
    ...(bpm === undefined ? {} : { bpm }),
    ...(key === undefined ? {} : { key }),
    ...(keyScale === undefined ? {} : { keyScale }),
    source: SOURCE,
    jobId: input.jobId,
    ...(input.matchReason === undefined
      ? {}
      : { matchReason: input.matchReason }),
    recordedAt: input.recordedAt.toISOString(),
  }
}

/**
 * Replaces the track's earlier TIDAL track match with this one and records
 * its ISRC. An independent reference to the same TIDAL track is restored
 * if a later match selects another ID.
 */
async function writeTidalTrackMatch(
  tx: Transaction,
  input: {
    trackId: string
    isrc: string
    candidate: TidalTrackCandidate
    jobId: string
    matchReason?: z.infer<typeof TidalTrackMatchReasonSchema>
  },
) {
  const recordedAt = new Date()
  const directMatch = and(
    eq(providerReference.mediaItemId, input.trackId),
    eq(providerReference.provider, PROVIDER),
    eq(providerReference.referenceType, 'track'),
    sql`${providerReference.metadata}->>'source' = ${SOURCE}`,
  )
  await tx
    .update(providerReference)
    .set({
      metadata: sql`nullif(${providerReference.metadata}->'priorReference'->'metadata', 'null'::jsonb)`,
      isPrimary: sql`coalesce(${providerReference.metadata}->'priorReference'->>'isPrimary' = 'true', false)`,
      updatedAt: recordedAt,
    })
    .where(
      and(directMatch, sql`${providerReference.metadata} ? 'priorReference'`),
    )
  await tx.delete(providerReference).where(directMatch)
  await tx
    .insert(providerReference)
    .values({
      id: createStableId(
        'pref',
        `${input.trackId}:${PROVIDER}:track:${input.candidate.tidalTrackId}`,
      ),
      mediaItemId: input.trackId,
      provider: PROVIDER,
      referenceType: 'track',
      externalId: input.candidate.tidalTrackId,
      isPrimary: true,
      metadata: referenceMetadata(input.candidate, { ...input, recordedAt }),
    })
    .onConflictDoUpdate({
      target: [
        providerReference.mediaItemId,
        providerReference.provider,
        providerReference.referenceType,
        providerReference.externalId,
      ],
      set: {
        isPrimary: true,
        metadata: sql`excluded.metadata || jsonb_build_object(
          'priorReference', jsonb_build_object(
            'metadata', ${providerReference.metadata},
            'isPrimary', ${providerReference.isPrimary}
          )
        )`,
        updatedAt: recordedAt,
      },
    })
  await recordTrackIsrcs(
    tx,
    [
      {
        mediaItemId: input.trackId,
        isrc: validIsrc(input.candidate.isrc) ?? input.isrc,
        provider: PROVIDER,
        source: { kind: SOURCE, jobId: input.jobId },
      },
    ],
    recordedAt,
  )
  await matchStoredCoreItems(tx, 'track', [input.trackId], {
    apply: true,
    jobId: input.jobId,
  })
}

async function libraryTrackExists(tx: Transaction, trackId: string) {
  const [row] = await tx
    .select({ id: libraryTrack.mediaItemId })
    .from(libraryTrack)
    .where(eq(libraryTrack.mediaItemId, trackId))
  return row !== undefined
}

async function observeTidalLookup(
  tx: Transaction,
  jobId: string,
  subjectId: string,
  pages: Array<TidalTrackLookupPage & { responseId?: string }>,
) {
  for (const { page, candidates, responseId } of pages) {
    for (const [index, candidate] of candidates.entries()) {
      const position = index + 1
      const occurrence = {
        provider: PROVIDER,
        operation: 'tidal-track-match',
        jobId,
        responseId,
        page,
        position,
      }
      const trackId = await observeCatalogMedia(
        tx,
        {
          kind: 'track',
          title: candidate.title,
          provider: PROVIDER,
          referenceType: 'track',
          externalId: candidate.tidalTrackId,
          credits: candidate.artistCredits?.map(({ id, name }) => ({
            name,
            externalId: id,
          })),
          durationSec: candidate.durationSec,
          referenceMetadata: {
            url: candidate.url,
            version: candidate.version,
            durationSec: candidate.durationSec,
            popularity: candidate.popularity,
            isrc: candidate.isrc,
          },
        },
        {
          ...occurrence,
          occurrenceKey: JSON.stringify([jobId, page, position]),
          subjectKind: 'track',
          subjectId,
        },
      )
      await recordTrackIsrcs(tx, [
        {
          mediaItemId: trackId,
          isrc: candidate.isrc,
          provider: PROVIDER,
          source: { kind: SOURCE, jobId },
        },
      ])
      for (const [albumIndex, item] of candidate.albums.entries()) {
        const albumId = await observeCatalogMedia(
          tx,
          {
            kind: 'album',
            title: item.title,
            provider: PROVIDER,
            referenceType: 'album',
            externalId: item.tidalAlbumId,
            releaseDate: parseOptionalDate(item.releaseDate),
            referenceMetadata: {
              barcodeId: item.barcodeId,
              albumType: item.albumType,
            },
          },
          {
            ...occurrence,
            occurrenceKey: JSON.stringify([
              jobId,
              page,
              position,
              albumIndex + 1,
            ]),
            subjectKind: 'track',
            subjectId: trackId,
            relationshipRole: 'release',
          },
        )
        const barcode = UpcSchema.safeParse(item.barcodeId?.trim())
        if (barcode.success)
          await tx
            .insert(providerReference)
            .values({
              id: createStableId(
                'pref',
                `${albumId}:tidal:upc:${barcode.data}`,
              ),
              mediaItemId: albumId,
              provider: PROVIDER,
              referenceType: 'upc',
              externalId: barcode.data,
              metadata: { source: SOURCE, jobId },
            })
            .onConflictDoNothing()
      }
    }
  }
}

export async function runTidalTrackMatch(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = MatchOptionsSchema.parse(input)
    await context.assertActive()
    await context.activity('Checking the track’s ISRC')
    const target = await matchTarget(db, options.trackId)
    if (!target || target.isrc !== options.isrc)
      return {
        outcome: 'complete',
        message: 'Match skipped: the track or its ISRC has changed.',
        noProviderRequests: true,
      }
    await context.activity('Searching TIDAL by ISRC', {
      done: 0,
      unit: 'pages',
    })
    const pages: Array<TidalTrackLookupPage & { responseId?: string }> = []
    const candidates = await providerOperation(
      PROVIDER,
      async ({ secrets, request }, plugin) => {
        const token = await tidalToken(secrets, request)
        const lookup = {
          countryCode: tidalCountry(secrets),
          isrc: options.isrc,
        }
        await appendProviderTaskReplayStep(
          context.jobId,
          PROVIDER,
          TIDAL_TRACK_MATCH_TASK,
          { operation: 'isrc-lookup', args: lookup },
        )
        const recorder = createProviderResponseRecorder(
          (capture) =>
            saveProviderResponseCapture({
              jobId: context.jobId,
              provider: PROVIDER,
              attempt: 1,
              capture,
            }),
          providerResponseSecretValues(secrets),
        )
        const found = await lookupTidalTracksByIsrc(
          createProviderRequest(plugin, context.assertActive, {
            ...(context.maxSlotWaitMs === undefined
              ? {}
              : { maxSlotWaitMs: context.maxSlotWaitMs }),
            beginResponseCapture: recorder('task'),
          }),
          token,
          lookup,
          async (page) => {
            const responseId = await latestCatalogResponseId(
              db,
              context.jobId,
              PROVIDER,
            )
            pages.push({ ...page, responseId })
            await context.activity('Searching TIDAL by ISRC', {
              done: pages.length,
              unit: 'pages',
            })
          },
        )
        recorder.assertStored()
        return found
      },
      context.assertActive,
      'matching tracks',
      context.maxSlotWaitMs,
    )
    if (!(await context.isActive())) return { outcome: 'stopped' }
    await context.activity('Checking TIDAL track candidates')
    const kept = candidates.slice(0, TIDAL_TRACK_CANDIDATE_LIMIT)
    const { reason, chosen } = chooseTidalTrack(kept, target)
    const diagnostics = [
      {
        kind: TIDAL_TRACK_MATCH_TASK,
        isrc: options.isrc,
        reason,
        candidates: kept,
      },
    ]
    if (reason === 'none') {
      await db.transaction((tx) =>
        observeTidalLookup(tx, context.jobId, options.trackId, pages),
      )
      return {
        outcome: 'failed',
        failureClassification: 'not-found',
        error: new ProviderItemNotFoundError(
          'TIDAL has no track with this ISRC.',
        ),
        metadata: { diagnostics },
      }
    }
    return {
      outcome: 'complete',
      message: chosen
        ? `Matched TIDAL track ${chosen.tidalTrackId} (${reason}).`
        : `${kept.length} TIDAL tracks share the ISRC. Choose one in review.`,
      options: {
        reason,
        candidateCount: kept.length,
        ...(chosen ? { acceptedTidalTrackId: chosen.tidalTrackId } : {}),
      },
      metadata: { diagnostics },
      persist: async (tx) => {
        await lockLibraryTrackWrites(tx)
        if (chosen && (await libraryTrackExists(tx, options.trackId))) {
          await writeTidalTrackMatch(tx, {
            trackId: options.trackId,
            isrc: options.isrc,
            candidate: chosen,
            jobId: context.jobId,
            matchReason: reason,
          })
        }
        await observeTidalLookup(tx, context.jobId, options.trackId, pages)
        if (chosen) await reconcileTidalJobArtists(tx, context.jobId)
      },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}

/**
 * Matches each track by ISRC in this request, one after another through the
 * request gate, and returns each one's result. Missing tracks, tracks without
 * an ISRC and tracks already being matched are skipped. A cooldown or busy
 * provider refuses the request when nothing has run yet, and otherwise stops
 * the rest. A later bulk run calls this per batch the same way.
 */
export async function matchTidalTracks(
  input: TidalTrackMatchInput,
  userId: string | null,
) {
  const {
    trackIds,
    batchId = nanoid(),
    catalogScope,
  } = TidalTrackMatchInputSchema.parse(input)
  await requireTrackSelectionScope(trackIds, catalogScope)
  const unique = [...new Set(trackIds)]
  const items: TidalTrackMatchReview[] = []
  const warnings: string[] = []
  let skipped = 0
  let notRun = 0
  for (const [index, trackId] of unique.entries()) {
    try {
      await createTaskJob(TIDAL_TRACK_MATCH_TASK, userId, {
        taskOptions: { trackId, batchId },
        skipActive: true,
      })
      items.push(await readTidalTrackMatch(db, trackId))
    } catch (error) {
      if (!(error instanceof ServerError)) throw error
      const { statusCode, message } = error.response
      if (statusCode === 429 && items.length) {
        notRun = unique.length - index
        warnings.push(message)
        break
      }
      if (![404, 409].includes(statusCode)) throw error
      skipped += 1
    }
  }
  if (skipped)
    warnings.unshift(
      'Missing tracks, tracks without an ISRC and tracks already being matched were skipped.',
    )
  return TidalTrackMatchRunSchema.parse({
    batchId,
    items,
    skipped: skipped + trackIds.length - unique.length,
    notRun,
    warnings,
  })
}

// The latest TIDAL match job of a track. Its expressions and order are those
// of the partial index on TIDAL match jobs.
const latestMatchJobId = sql`(select j.id from scrape_job j
  where j.provider = ${PROVIDER}
    and j.options->>'task' = ${sql.raw(`'${TIDAL_TRACK_MATCH_TASK}'`)}
    and j.options->>'trackId' = ${mediaItem.id}
  order by j.created_at desc, j.id desc limit 1)`
// The track's current TIDAL track: a track match before an album alignment,
// then the most recently recorded.
const currentReferenceId = sql`(select r.id from provider_reference r
  where r.media_item_id = ${mediaItem.id} and r.provider = ${PROVIDER}
    and r.reference_type = 'track'
    and r.metadata->>'selection' is distinct from 'alternate'
  order by (r.metadata->>'source' = ${SOURCE}) desc nulls last,
    r.metadata->>'recordedAt' desc nulls last, r.id
  limit 1)`

const ReferenceMetadataSchema = TidalTrackDataSchema.extend({
  source: TidalTrackMatchSchema.shape.source,
  matchReason: TidalTrackMatchReasonSchema.optional(),
  alignment: TidalAlbumTrackAlignmentSchema.optional(),
})

/** Each track's current TIDAL track and latest match job, in one statement. */
function readMatchStates(database: Reader, trackIds: string[]) {
  return database
    .select({
      trackId: mediaItem.id,
      job: jobColumns,
      tidalTrackId: providerReference.externalId,
      referenceMetadata: providerReference.metadata,
    })
    .from(mediaItem)
    .leftJoin(scrapeJob, eq(scrapeJob.id, latestMatchJobId))
    .leftJoin(providerReference, eq(providerReference.id, currentReferenceId))
    .where(inArray(mediaItem.id, trackIds))
}

function currentMatch(
  tidalTrackId: string | null,
  metadata: Record<string, JsonValue> | null,
) {
  const parsed = ReferenceMetadataSchema.safeParse(metadata)
  if (!tidalTrackId || !parsed.success) return null
  const match = TidalTrackMatchSchema.safeParse({
    ...parsed.data,
    tidalTrackId,
    ...(parsed.data.source === 'tidal-similar' && {
      recommendation: TidalSimilarEditionSchema.safeParse({
        ...metadata,
        tidalTrackId,
      }).data,
    }),
    matchReason: parsed.data.matchReason ?? null,
    alignment: parsed.data.alignment ?? null,
  })
  return match.success ? match.data : null
}

const optionalString = (value: JsonValue | undefined) =>
  typeof value === 'string' ? value : null

function summarizeMatch(job: MatchJob) {
  const reason = TidalTrackMatchReasonSchema.safeParse(job.options.reason)
  const count = job.options.candidateCount
  return TidalTrackMatchJobSchema.parse({
    jobId: job.id,
    status: job.status,
    isrc: optionalString(job.options.isrc),
    reason: reason.success ? reason.data : null,
    acceptedTidalTrackId: optionalString(job.options.acceptedTidalTrackId),
    candidateCount: typeof count === 'number' ? count : null,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt.toISOString(),
    finishedAt: job.finishedAt?.toISOString() ?? null,
  })
}

async function storedMatch(database: Pick<Reader, 'select'>, jobId: string) {
  const logs = await database
    .select({ metadata: scrapeJobLog.metadata })
    .from(scrapeJobLog)
    .where(
      and(
        eq(scrapeJobLog.jobId, jobId),
        sql`${scrapeJobLog.metadata} ? 'diagnostics'`,
      ),
    )
    .orderBy(desc(scrapeJobLog.createdAt), desc(scrapeJobLog.id))
  for (const log of logs) {
    const parsed = StoredMatchSchema.safeParse(log.metadata)
    const result = parsed.success ? parsed.data.diagnostics[0] : undefined
    if (result) return result
  }
  return null
}

/**
 * The candidates a review shows: all of an unresolved ambiguous lookup, or
 * the one the job settled on.
 */
async function reviewCandidates(database: Reader, job: MatchJob) {
  if (job.status !== 'succeeded') return []
  const accepted = optionalString(job.options.acceptedTidalTrackId)
  if (!accepted && job.options.reason !== 'ambiguous') return []
  const stored = await storedMatch(database, job.id)
  if (!stored) return []
  return accepted
    ? stored.candidates.filter(({ tidalTrackId }) => tidalTrackId === accepted)
    : stored.candidates
}

async function similarEditions(database: Reader, trackId: string) {
  const rows = await database
    .select({
      tidalTrackId: providerReference.externalId,
      metadata: providerReference.metadata,
    })
    .from(providerReference)
    .where(
      and(
        eq(providerReference.mediaItemId, trackId),
        eq(providerReference.provider, PROVIDER),
        eq(providerReference.referenceType, 'track'),
        sql`${providerReference.metadata}->>'source' = 'tidal-similar'`,
        sql`${providerReference.metadata}->>'selection' = 'alternate'`,
      ),
    )
    .orderBy(providerReference.externalId)
  return rows.flatMap(({ tidalTrackId, metadata }) => {
    const parsed = TidalSimilarEditionSchema.safeParse({
      ...metadata,
      tidalTrackId,
    })
    return parsed.success ? [parsed.data] : []
  })
}

async function readTidalTrackMatch(database: Reader, trackId: string) {
  const [[state], editions] = await Promise.all([
    readMatchStates(database, [trackId]),
    similarEditions(database, trackId),
  ])
  const job = state?.job ?? null
  return TidalTrackMatchReviewSchema.parse({
    trackId,
    match: state
      ? currentMatch(state.tidalTrackId, state.referenceMetadata)
      : null,
    ...(editions.length ? { similarEditions: editions } : {}),
    job: job ? summarizeMatch(job) : null,
    candidates: job ? await reviewCandidates(database, job) : [],
  })
}

export async function getTidalTrackMatch(trackId: string) {
  const { trackId: id } = TidalTrackMatchParamsSchema.parse({ trackId })
  if (!(await matchTarget(db, id)))
    throw new ServerError({
      statusCode: 404,
      message: 'Library track not found.',
    })
  return readTidalTrackMatch(db, id)
}

export async function listTidalTrackMatchStatuses(
  input: z.input<typeof TidalTrackMatchStatusInputSchema>,
) {
  const ids = [
    ...new Set(TidalTrackMatchStatusInputSchema.parse(input).trackIds),
  ]
  const states = new Map(
    (await readMatchStates(db, ids)).map((state) => [state.trackId, state]),
  )
  return TidalTrackMatchStatusSchema.parse({
    items: ids.map((trackId) => {
      const state = states.get(trackId)
      return {
        trackId,
        match: state
          ? currentMatch(state.tidalTrackId, state.referenceMetadata)
          : null,
        job: state?.job ? summarizeMatch(state.job) : null,
        candidates: [],
      }
    }),
  })
}

/** Links the track to a TIDAL track the owner chose from a stored lookup. */
export async function acceptTidalTrackMatch(
  input: {
    trackId: string
    jobId: string
    tidalTrackId: string
  },
  userId: string | null,
) {
  const { trackId } = TidalTrackMatchParamsSchema.parse(input)
  const { jobId, tidalTrackId } = TidalTrackMatchAcceptInputSchema.parse({
    jobId: input.jobId,
    tidalTrackId: input.tidalTrackId,
  })
  return db.transaction(async (tx) => {
    await lockLibraryTrackWrites(tx)
    const [job] = await tx
      .select(jobColumns)
      .from(scrapeJob)
      .where(
        and(eq(scrapeJob.id, jobId), isTrackMatch, eq(matchTrackId, trackId)),
      )
      .for('update')
    if (!job || job.status !== 'succeeded')
      throw new ServerError({
        statusCode: 404,
        message: 'TIDAL match was not found.',
      })
    const [active] = await tx
      .select({ id: scrapeJob.id })
      .from(scrapeJob)
      .where(
        and(
          isTrackMatch,
          eq(matchTrackId, trackId),
          inArray(scrapeJob.status, ['queued', 'running']),
        ),
      )
      .limit(1)
    if (active)
      throw new ServerError({
        statusCode: 409,
        message: 'A newer TIDAL match is queued or running.',
      })
    const stored = await storedMatch(tx, jobId)
    const candidate = stored?.candidates.find(
      (item) => item.tidalTrackId === tidalTrackId,
    )
    if (!stored || !candidate)
      throw new ServerError({
        statusCode: 404,
        message: 'TIDAL candidate was not found in the stored match.',
      })
    const isrc = optionalString(job.options.isrc)
    if (!isrc || !(await libraryTrackExists(tx, trackId)))
      throw new ServerError({
        statusCode: 404,
        message: 'Library track not found.',
      })
    const subject = await mediaItemSubject(tx, trackId)
    await writeTidalTrackMatch(tx, {
      trackId,
      isrc,
      candidate,
      jobId,
      matchReason: 'manual',
    })
    const credits = (item: TidalTrackCandidate) =>
      item.artistCredits?.map(({ name }) => name) ?? []
    if (subject)
      await recordMatchDecision(tx, {
        subject,
        provider: PROVIDER,
        step: 'track-isrc-match',
        action: 'choose-candidate',
        chosen: {
          referenceType: 'track',
          externalId: tidalTrackId,
          identity: matchIdentity({
            title: candidate.title,
            credits: credits(candidate),
          }),
        },
        origin: 'job-candidates',
        matcher: {
          jobId,
          reasonCode: stored.reason,
          candidates: stored.candidates.map((item, index) =>
            matchCandidate(index + 1, {
              referenceType: 'track',
              externalId: item.tidalTrackId,
              title: item.title,
              credits: credits(item),
              type: item.version,
              url: item.url,
            }),
          ),
        },
        details: { isrc },
        userId,
      })
    await reconcileTidalJobArtists(tx, jobId)
    await tx
      .update(scrapeJob)
      .set({
        options: sql`${scrapeJob.options} || ${JSON.stringify({ acceptedTidalTrackId: tidalTrackId })}::jsonb`,
      })
      .where(eq(scrapeJob.id, jobId))
    return readTidalTrackMatch(tx, trackId)
  })
}

/** Repair exact-ID collisions using only an unambiguous retained selection. */
export async function repairTidalTrackMatchReferences(input: {
  apply: boolean
  limit: number
}) {
  const limit = z.number().int().min(1).max(100).parse(input.limit)
  return db.transaction(async (tx) => {
    if (input.apply) await lockLibraryTrackWrites(tx)
    const { rows } = await tx.execute(sql`
      select j.id as job_id, m.id as track_id,
        j.options->>'acceptedTidalTrackId' as tidal_id, j.options->>'isrc' as isrc
      from scrape_job j
      join media_item m on m.id = j.options->>'trackId' and m.media_type = 'track'
      join library_track t on t.media_item_id = m.id
      join provider_reference r on r.media_item_id = m.id and r.provider = 'tidal'
        and r.reference_type = 'track' and r.external_id = j.options->>'acceptedTidalTrackId'
      where j.provider = 'tidal' and j.options->>'task' = 'tidal-track-match'
        and j.status = 'succeeded'
        and j.options->>'acceptedTidalTrackId' ~ '^[0-9]{1,20}$'
        and m.metadata->>'legacyHidden' is distinct from 'true'
        and r.metadata->>'source' is distinct from 'tidal-track-match'
        and r.metadata->>'rejected' is distinct from 'true'
        and r.metadata->>'verified' is distinct from 'false'
        and not exists (
          select 1 from provider_reference current_match
          where current_match.media_item_id = m.id and current_match.provider = 'tidal'
            and current_match.reference_type = 'track'
            and current_match.metadata->>'source' = 'tidal-track-match'
        )
        and not exists (
          select 1 from scrape_job other
          where other.provider = 'tidal' and other.options->>'task' = 'tidal-track-match'
            and other.options->>'trackId' = m.id and other.id <> j.id
            and (other.status in ('queued', 'running') or
              (other.status = 'succeeded' and other.options->>'acceptedTidalTrackId' is not null))
        )
      order by j.created_at, j.id
      limit ${limit}`)
    const matches = z
      .array(
        z.object({
          job_id: z.string(),
          track_id: z.string(),
          tidal_id: TidalIdSchema,
          isrc: z.string().nullable(),
        }),
      )
      .parse(rows)
    let eligible = 0
    for (const match of matches) {
      const stored = await storedMatch(tx, match.job_id)
      const candidate = stored?.candidates.find(
        ({ tidalTrackId }) => tidalTrackId === match.tidal_id,
      )
      const isrc = validIsrc(match.isrc)
      if (!stored || !candidate || !isrc || validIsrc(stored.isrc) !== isrc)
        continue
      eligible += 1
      if (!input.apply) continue
      // An ambiguous job could only have gained its accepted ID by review.
      // A multi-candidate automatic choice may have been changed in review.
      const matchReason =
        stored.reason === 'ambiguous'
          ? 'manual'
          : stored.candidates.length === 1
            ? stored.reason
            : undefined
      await writeTidalTrackMatch(tx, {
        trackId: match.track_id,
        isrc,
        candidate,
        jobId: match.job_id,
        matchReason,
      })
    }
    return {
      scanned: matches.length,
      eligible,
      repaired: input.apply ? eligible : 0,
    }
  })
}

/** Materialize codes already stored on exact native TIDAL resources. */
export async function repairStoredTidalCodeReferences(input: {
  apply: boolean
  limit: number
}) {
  const limit = z.number().int().min(1).max(100).parse(input.limit)
  return db.transaction(async (tx) => {
    if (input.apply) await lockLibraryTrackWrites(tx)
    const { rows } = await tx.execute(sql`
      with stored as (
        select r.id, r.media_item_id, r.metadata->>'jobId' as job_id,
          case when r.reference_type = 'track' then 'isrc' else 'upc' end as reference_type,
          case when r.reference_type = 'track' then ${validIsrcSql(sql`r.metadata->>'isrc'`)}
            else btrim(r.metadata->>'barcodeId') end as code
        from provider_reference r
        join media_item m on m.id = r.media_item_id and m.media_type::text = r.reference_type
        where r.provider = 'tidal' and r.reference_type in ('track', 'album')
          and r.external_id ~ '^[0-9]{1,20}$'
          and m.metadata->>'legacyHidden' is distinct from 'true'
          and r.metadata->>'rejected' is distinct from 'true'
          and r.metadata->>'verified' is distinct from 'false'
      )
      select distinct on (s.media_item_id, s.reference_type, s.code)
        s.id, s.media_item_id, s.reference_type, s.code, s.job_id
      from stored s
      where ((s.reference_type = 'isrc' and s.code is not null)
        or (s.reference_type = 'upc' and s.code ~ '^[0-9]{8,14}$'))
        and not exists (
          select 1 from provider_reference r
          where r.media_item_id = s.media_item_id and r.provider = 'tidal'
            and r.reference_type = s.reference_type and r.external_id = s.code
        )
      order by s.media_item_id, s.reference_type, s.code, s.id
      limit ${limit}`)
    const references = z
      .array(
        z.object({
          id: z.string(),
          media_item_id: z.string(),
          reference_type: z.enum(['isrc', 'upc']),
          code: z.string(),
          job_id: z.string().nullable(),
        }),
      )
      .parse(rows)
    if (!input.apply || !references.length)
      return { eligible: references.length, repaired: 0 }
    const inserted = await tx
      .insert(providerReference)
      .values(
        references.map(
          ({ id, media_item_id, reference_type, code, job_id }) => ({
            id: createStableId(
              'pref',
              `${media_item_id}:tidal:${reference_type}:${code}`,
            ),
            mediaItemId: media_item_id,
            provider: PROVIDER,
            referenceType: reference_type,
            externalId: code,
            metadata: {
              source: 'tidal-native-reference',
              referenceId: id,
              ...(job_id ? { jobId: job_id } : {}),
            },
          }),
        ),
      )
      .onConflictDoNothing()
      .returning({ id: providerReference.id })
    return { eligible: references.length, repaired: inserted.length }
  })
}
