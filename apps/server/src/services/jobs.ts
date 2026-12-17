import {
  CreateJobSchema,
  BulkRetryJobsSchema,
  BulkDismissJobsSchema,
  BulkCancelJobsSchema,
  CancelJobBatchSchema,
  JobScopeSchema,
  JobListQuerySchema,
  JobActivitySchema,
  JobCountQuerySchema,
  JobActivityStageSchema,
  getJobActivityStage,
  getJobDismissal,
  getJobProgressCount,
  getJobTask,
  isRetryableJobStatus,
  isUnfinishedJobItem,
  JobProgressSchema,
  LIBRARY_JOB_PROVIDER,
  type CreateJobInput,
  type BulkRetryJobsInput,
  type BulkRetryJobsResult,
  type BulkDismissJobsInput,
  type BulkDismissJobsResult,
  type BulkCancelJobsInput,
  type BulkCancelJobsResult,
  type CancelJobBatchInput,
  type Job,
  type JobPage,
  type JobProgress,
} from '@repo/schemas/job'
import type { JsonValue } from '@repo/schemas/common'
import { canIdentifyMedia } from '@repo/schemas/provider-identification'
import {
  ARTIST_ENRICHMENT_TASK,
  ArtistProviderIdSchema,
} from '@repo/schemas/artist-profiles'
import {
  LASTFM_SCROBBLE_SYNC_TASK,
  LASTFM_SPOTIFY_SEARCH_TASK,
  LASTFM_TRACK_STATS_TASK,
  LastfmTrackStatsParamsSchema,
} from '@repo/schemas/lastfm'
import {
  SPOTIFY_PLAYLIST_ADD_ALBUM_TASK,
  SPOTIFY_PLAYLIST_IMPORT_TASK,
  SPOTIFY_PLAYLIST_LISTING_TASK,
  SPOTIFY_PLAYLIST_RECONCILIATION_TASK,
} from '@repo/schemas/tracks'
import { SPOTIFY_PLAYLIST_ADD_TRACK_TASK } from '@repo/schemas/track-playlist-additions'
import {
  SOUNDCHARTS_CACHE_MS,
  SPOTIFY_LISTING_TASK,
  SpotifyListingProviderSchema,
  SOUNDCHARTS_PLACEMENTS_TASK,
  SOUNDCHARTS_SNAPSHOT_TASK,
} from '@repo/schemas/soundcharts'
import {
  prepareSoundchartsPlacements,
  soundchartsPlacementJobSubject,
  runSoundchartsPlacements,
  prepareSoundchartsSnapshot,
  runSoundchartsSnapshot,
} from './soundcharts-worker'
import {
  prepareSpotifyListing,
  runSpotifyListing,
} from './public-spotify-worker'
import {
  preparePublicSpotifySearch,
  preparePublicSpotifyUrlLookup,
  runPublicSpotifySearch,
  runPublicSpotifyUrlLookup,
} from './public-spotify-playlist-search'
import {
  PUBLIC_SPOTIFY_SEARCH_TASK,
  PUBLIC_SPOTIFY_URL_LOOKUP_TASK,
  PublicSpotifyPlaylistSearchProviderSchema,
} from '@repo/schemas/public-spotify-playlists'
import { SPOTIFY_ARTIST_ALBUMS_TASK } from '@repo/schemas/spotify-artist-albums'
import { SPOTIFY_SAVED_ALBUM_TASK } from '@repo/schemas/spotify'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import {
  prepareAlbumCollectionScan,
  runAlbumCollectionScan,
} from './album-collection-scan'
import { SPOTIFY_TRACK_ALBUM_LOOKUP_TASK } from '@repo/schemas/spotify-album-reference'
import {
  SPOTIFY_TRACK_SEARCH_TASK,
  SpotifyTrackSearchFreshnessSchema,
  SpotifyTrackSearchParamsSchema,
} from '@repo/schemas/spotify-track-search'
import {
  LASTFM_SIMILAR_HOPS_TASK,
  LASTFM_SIMILAR_MATCHES_TASK,
  LASTFM_SIMILAR_TASK,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
  TIDAL_SIMILAR_HOPS_TASK,
  TIDAL_SIMILAR_TASK,
  TIDAL_TRACK_MATCH_TASK,
  TidalSimilarKindSchema,
  TidalTrackMatchParamsSchema,
} from '@repo/schemas/tidal'
import {
  LASTFM_PLAYLIST_EXPLORE_TASK,
  TIDAL_PLAYLIST_EXPLORE_TASK,
} from '@repo/schemas/playlist-explore'
import { PLAYLIST_OVERLAP_TASK } from '@repo/schemas/playlist-overlap'
import {
  SONOVAULT_SIMILAR_LOOKUP_TASK,
  SONOVAULT_TRACK_LOOKUP_TASK,
  SonovaultTrackLookupParamsSchema,
} from '@repo/schemas/sonovault'
import {
  SONOVAULT_ALBUM_LOOKUP_TASK,
  SonovaultAlbumLookupParamsSchema,
} from '@repo/schemas/sonovault-album'
import { YOUTUBE_SYNC_TASK } from '@repo/schemas/youtube'
import { MUSICBRAINZ_ID_PASS_TASK } from '@repo/schemas/musicbrainz-id-pass'
import { MUSICBRAINZ_SERIES_PASS_TASK } from '@repo/schemas/musicbrainz-series-pass'
import {
  COLLECTION_SIMILAR_TASK,
  COLLECTION_SIMILARITY_LISTS_TASK,
} from '@repo/schemas/collection-similar'
import { MUSICBRAINZ_SERIES_SHADOWS_TASK } from '@repo/schemas/musicbrainz-series-shadows'
import {
  MIX_STATION_SYNC_TASKS,
  MIX_METADATA_REFRESH_TASK,
  MIX_SYNC_TASKS,
  MixStationSchema,
  SPOTIFY_PODCAST_SYNC_TASK,
  SUBSCRIPTION_SYNC_TASKS,
} from '@repo/schemas/subscriptions'
import { z } from 'zod'
import {
  PluginResultSchema,
  ProviderItemNotFoundError,
  ProviderRequestError,
  providerItemClassification,
  type MatchClassification,
  type MediaProviderPlugin,
  type PluginReference,
} from '@repo/media-plugin-sdk'
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  lt,
  notInArray,
  or,
  sql,
} from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from '@/lib/db'
import { isJsonRecord } from '@/lib/provider-normalizers'
import { albumCatalogueContext } from './album-catalogue'
import {
  forcedAlbumAddress,
  verifyForcedAlbumAddress,
} from './forced-album-address'
import {
  confirmedSpotifyAlbumId,
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
  isAcceptedAlbumReference,
  isRejectedSpotifyAlbumId,
  isSpotifyAlbumReference,
} from '@/lib/album-match-identities'
import { readAlbumSpotifyUrlHints } from './album-spotify-url-hints'
import { ServerError } from '@/lib/error'
import {
  jobErrorDetails,
  jobErrorReview,
  jobLogSecrets,
  redactJobText,
} from '@/lib/job-errors'
import {
  isProviderSecretConfigured,
  resolveProviderSecrets,
} from '@/lib/provider-secrets'
import { spotifyAlbumId } from '@/lib/spotify-api'
import {
  createJobDiagnostics,
  providerResponseEvidence,
} from '@/lib/job-diagnostics'
import {
  createProviderResponseRecorder,
  providerResponseSecretValues,
  ProviderResponseStorageError,
} from '@/lib/provider-response-history'
import { scrapeMediaType } from '@/lib/scrape-media-type'
import { sanitizeAlbumProviderResult } from '@/lib/spotify-audio-features'
import { importMediaTypeExpression } from '@/lib/import-media-type'
import { writeRequestLog } from '@/lib/request-log'
import { jobActivityEnding } from '@/lib/job-stage-history'
import { env } from '@/env'
import {
  albumAdmissionDependencyReady,
  batchReady,
  dispatchPriorityOrder,
  playlistSnapshotDependencyReady,
} from '@/lib/job-dispatch-order'
import { PublicSpotifyImportSnapshotSchema } from './spotify-public-playlist-import'
import {
  ALBUM_ADMISSION_METADATA_TASK,
  type AlbumAdmissionConfirmation,
  AlbumAdmissionAddressSchema,
  AlbumAdmissionProviderSchema,
} from '@repo/schemas/album-admission'
import {
  albumAdmissionLookupAddress,
  confirmAdmissionLookup,
  runAlbumAdmissionMetadata,
} from './album-admission-metadata'
import { verifiedRymAlbumAddress } from './album-verified-rym-address'
import { getScrapePlugin, listLoadedScrapePlugins } from '@/plugins/registry'
import {
  artistProviderCurrentState,
  artistProviderSnapshot,
  libraryImport,
  mediaItem,
  providerCurrentState,
  providerResponse,
  scrapeJob,
  scrapeJobItem,
  scrapeJobLog,
} from '@/schemas/db'
import { applyProviderResultInTransaction } from '@/services/provider-state'
import { hasBlockedFilmReference } from '@/services/film-reference-state'
import { readAlbumMatchRejections } from '@/services/album-match-rejections'
import {
  albumRequestAddressHints,
  coreAlbumAddressReceipt,
  getProviderReferenceHints,
} from '@/services/provider-reference-hints'
import { getAlbumReleaseHints } from '@/services/album-release-hints'
import {
  IN_REQUEST_SLOT_WAIT_MS,
  MAX_CONSECUTIVE_PROVIDER_FAILURES,
} from '@/lib/request-policy'
import {
  resumeJobProvider,
  wakeJobProvider,
} from '@/services/job-dispatch-context'
import type { CloudJobOutcome } from '@/services/cloud-job-contract'
import { waitingQueue, type WaitingQueue } from '@/services/job-waiting'
import {
  retryResponseLogData,
  usedOnlySavedResponses,
  withJobRetryResponses,
} from './job-retry-responses'
import {
  classificationHeadlines,
  codeHeadlines,
  describeJob,
  describeListedJobs,
  quotaHeadline,
} from '@/services/job-summary'
import { withJobSubjects } from '@/services/job-subjects'
import {
  prepareLastfmSyncRun,
  runLastfmSyncJob,
  type LastfmSyncJobContext,
  type LastfmSyncJobResult,
} from '@/services/lastfm-scrobbles'
import {
  prepareYoutubeSyncRun,
  runYoutubeSyncJob,
} from '@/services/youtube-sync'
import {
  createProviderRequest,
  getProviderSafety,
  recordProviderFailure,
  recordProviderSuccess,
} from '@/services/provider-requests'
import { saveProviderResponseCapture } from './provider-response-history'
import { spotifyBatchReader } from './spotify-batch'
import {
  prepareLastfmSpotifySearch,
  runLastfmSpotifySearch,
} from '@/services/lastfm-spotify-search'
import {
  prepareLastfmTrackStats,
  runLastfmTrackStats,
} from '@/services/lastfm-track-facts'
import {
  prepareSpotifyPlaylistImport,
  prepareSpotifyPlaylistReconciliation,
  runSpotifyPlaylistImport,
  runSpotifyPlaylistReconciliation,
} from '@/services/spotify-playlists'
import {
  prepareSpotifyPlaylistListing,
  runSpotifyPlaylistListing,
} from '@/services/spotify-playlist-listing'
import {
  assertSpotifySavedAlbumScheduleDue,
  prepareSpotifySavedAlbumJob,
  runSpotifySavedAlbumJob,
} from '@/services/spotify-saved-album-job'
import {
  prepareSpotifyArtistAlbums,
  runSpotifyArtistAlbums,
} from '@/services/spotify-artist-albums'
import {
  prepareSpotifyTrackAlbumLookup,
  runSpotifyTrackAlbumLookup,
} from '@/services/spotify-album-reference'
import {
  prepareSpotifyPodcastSyncRun,
  runSpotifyPodcastSyncJob,
} from '@/services/spotify-podcast-sync'
import {
  prepareMixStationSyncRun,
  runMixStationSyncJob,
} from '@/services/mix-station-sync'
import {
  MixMetadataStationSchema,
  prepareMixMetadataRefresh,
  runMixMetadataRefresh,
} from '@/services/refresh-mix-metadata'
import {
  prepareBrowseSpotifyTrackSearch,
  prepareSpotifyTrackSearch,
  runSpotifyTrackSearch,
  validateQueuedSpotifyTrackSearch,
} from '@/services/spotify-track-search'
import {
  prepareBrowseTidalTrackMatch,
  prepareTidalTrackMatch,
  runTidalTrackMatch,
} from '@/services/tidal-track-match'
import { prepareSpotifyCatalogTrackSearch } from '@/services/manual-add'
import {
  filmSourceEligibility,
  supportsSelectedMediaJobs,
} from '@/services/browse-source-sql'
import { prepareTidalSimilar, runTidalSimilar } from '@/services/tidal-similar'
import {
  prepareCollectionSimilar,
  runCollectionSimilar,
} from '@/services/collection-similar'
import {
  prepareCollectionSimilarityLists,
  runCollectionSimilarityLists,
} from '@/services/collection-similarity-lists'
import {
  prepareLastfmSimilar,
  prepareLastfmSimilarMatches,
  runLastfmSimilar,
  runLastfmSimilarMatches,
} from '@/services/lastfm-similar'
import {
  prepareLastfmSimilarHops,
  prepareTidalSimilarHops,
  runLastfmSimilarHops,
  runTidalSimilarHops,
} from '@/services/similar-hops'
import {
  prepareLastfmPlaylistExplore,
  prepareTidalPlaylistExplore,
  runLastfmPlaylistExplore,
  runTidalPlaylistExplore,
} from '@/services/playlist-explore'
import {
  preparePlaylistOverlap,
  runPlaylistOverlap,
} from '@/services/playlist-overlap'
import {
  prepareLastfmSonovaultLookup,
  prepareLastfmSpotifyLookup,
  runLastfmSonovaultLookup,
  runLastfmSpotifyLookup,
} from '@/services/lastfm-similar-lookup'
import {
  prepareSonovaultTrackLookup,
  runSonovaultTrackLookup,
} from '@/services/sonovault-track-lookup'
import { runSonovaultTrackNameLookup } from '@/services/sonovault-track-candidates'
import {
  prepareSonovaultSimilarLookup,
  runSonovaultSimilarLookup,
} from '@/services/sonovault-similar-lookup'
import {
  prepareSonovaultAlbumLookup,
  runSonovaultAlbumLookup,
} from '@/services/sonovault-album-lookup'
import {
  prepareMusicBrainzIdPass,
  runMusicBrainzIdPass,
} from '@/services/musicbrainz-id-pass/task'
import {
  prepareMusicBrainzSeriesPass,
  runMusicBrainzSeriesPass,
} from '@/services/musicbrainz-series-pass/task'
import {
  prepareMusicBrainzSeriesShadows,
  runMusicBrainzSeriesShadows,
} from '@/services/musicbrainz-series-shadows/task'
import {
  prepareSpotifySimilarLookup,
  runSpotifySimilarLookup,
} from '@/services/spotify-similar-lookup'
import {
  collectAlbumArtistProfiles,
  prepareArtistEnrichment,
  runArtistEnrichment,
} from '@/services/artist-enrichment'
import { requireMatchAvailable, unavailableMatches } from './match-review'
import {
  loadArtistProviderTarget,
  saveArtistProviderResult,
} from '@/services/artist-profiles'

let workerRunning = false

export type JobTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

// The row lock fences worker writes against cancellation, including provider
// persistence. Explicit retries create a new job ID.
export async function withRunningJob(
  jobId: string,
  write: (
    tx: JobTransaction,
    job: typeof scrapeJob.$inferSelect,
  ) => Promise<void>,
  lock: 'update' | 'no key update' = 'update',
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [job] = await tx
      .select()
      .from(scrapeJob)
      .where(eq(scrapeJob.id, jobId))
      .for(lock)
    if (job?.status !== 'running') return false
    await write(tx, job)
    return true
  })
}

export async function logJob(
  jobId: string,
  level: 'info' | 'warn' | 'error',
  message: string,
  metadata: Record<string, JsonValue> = {},
  database: Pick<typeof db, 'insert'> = db,
): Promise<void> {
  await database.insert(scrapeJobLog).values({
    id: nanoid(),
    jobId,
    level,
    message,
    metadata,
  })
}

async function saveTaskJobEnd(
  tx: JobTransaction,
  job: Pick<typeof scrapeJob.$inferSelect, 'id' | 'options'>,
  status: 'succeeded' | 'failed' | 'cancelled',
  level: 'info' | 'warn' | 'error',
  message: string,
  metadata: Record<string, JsonValue>,
  options?: Record<string, JsonValue>,
) {
  const finishedAt = new Date()
  await tx
    .update(scrapeJob)
    .set({
      status,
      errorMessage: status === 'succeeded' ? null : message,
      finishedAt,
      updatedAt: finishedAt,
      ...(options ? { options: { ...job.options, ...options } } : {}),
    })
    .where(eq(scrapeJob.id, job.id))
  const logId = nanoid()
  await tx.insert(scrapeJobLog).values({
    id: logId,
    jobId: job.id,
    level,
    message,
    metadata: { ...metadata, ...jobActivityEnding(job.options, finishedAt) },
  })
  return logId
}

// In-request reads have no dispatcher lease. The same backstop covers a
// missing delivery during a multi-page TIDAL save.
const similarReadIdleMs = 15 * 60_000

/** Only called under the running job's row lock. */
export async function failSimilarRead(
  tx: JobTransaction,
  job: Pick<typeof scrapeJob.$inferSelect, 'id' | 'options'>,
  reason: 'worker_interrupted' | 'save_failed',
) {
  await saveTaskJobEnd(
    tx,
    job,
    'failed',
    'error',
    reason === 'worker_interrupted'
      ? 'Similar Tracks read interrupted. Review any saved responses before retrying.'
      : 'Could not save the TIDAL Similar Tracks results. The previous list is unchanged.',
    { reason },
  )
}

export async function recoverInterruptedSimilarReads() {
  const cutoff = new Date(Date.now() - similarReadIdleMs)
  return db.transaction(async (tx) => {
    const interrupted = await tx
      .select({ id: scrapeJob.id, options: scrapeJob.options })
      .from(scrapeJob)
      .where(
        and(
          eq(scrapeJob.status, 'running'),
          sql`${scrapeJob.options}->>'kind' = 'track'`,
          inArray(sql`${scrapeJob.options}->>'task'`, [
            TIDAL_SIMILAR_TASK,
            LASTFM_SIMILAR_TASK,
            TIDAL_SIMILAR_HOPS_TASK,
            LASTFM_SIMILAR_HOPS_TASK,
          ]),
          lt(scrapeJob.updatedAt, cutoff),
        ),
      )
      // Skip a read that is committing its result.
      .for('update', { skipLocked: true })
    if (!interrupted.length) return
    // Receipts are stored separately. Check them in a fresh statement after
    // locking the jobs so a page committed during selection is visible.
    const recent = await tx
      .selectDistinct({ id: providerResponse.jobId })
      .from(providerResponse)
      .where(
        and(
          inArray(
            providerResponse.jobId,
            interrupted.map((job) => job.id),
          ),
          gte(providerResponse.receivedAt, cutoff),
        ),
      )
    const active = new Set(recent.map((row) => row.id))
    for (const job of interrupted) {
      if (active.has(job.id)) continue
      await failSimilarRead(tx, job, 'worker_interrupted')
    }
  })
}

/** Ends a task inside its last checkpoint, while its running row is locked. */
export async function completeTaskJobCheckpoint(
  tx: JobTransaction,
  jobId: string,
  message: string,
  options: Record<string, JsonValue>,
) {
  const [job] = await tx
    .select({ id: scrapeJob.id, options: scrapeJob.options })
    .from(scrapeJob)
    .where(and(eq(scrapeJob.id, jobId), eq(scrapeJob.status, 'running')))
  if (!job) throw new Error('Job is no longer running')
  await saveTaskJobEnd(
    tx,
    job,
    'succeeded',
    'info',
    message,
    retryResponseLogData(),
    options,
  )
}

export type JobActivityProgress = {
  done?: number
  total?: number
  unit?: string
}

function jobActivityWriter(jobId: string, withJob = withRunningJob) {
  // The current count is saved as work advances. Persist milestone log rows
  // at most twice per minute per stage, except when the full count is reached.
  let lastMilestoneAt = 0
  let activeStage: string | undefined
  const activity = async (stage: string, progress?: JobActivityProgress) => {
    let stageEvent: Parameters<typeof writeRequestLog>[0] | undefined
    await withJob(
      jobId,
      async (tx, job) => {
        const now = new Date()
        const current = getJobActivityStage(job.options)
        const stageChanged =
          current?.stage !== stage || current.unit !== progress?.unit
        if (stageChanged)
          stageEvent = {
            event: 'job.activity',
            outcome: 'stage',
            stage,
            ...(current
              ? {
                  previousStage: current.stage,
                  previousDurationMs: Math.max(
                    0,
                    now.getTime() - Date.parse(current.startedAt),
                  ),
                }
              : {}),
          }
        const next = JobActivityStageSchema.parse({
          stage,
          ...progress,
          startedAt: stageChanged ? now.toISOString() : current.startedAt,
        })
        if (
          !stageChanged &&
          current.done === next.done &&
          current.total === next.total
        )
          return
        const value = JSON.stringify({ activity: next })
        await tx
          .update(scrapeJob)
          .set({
            options: sql`${scrapeJob.options} || ${value}::jsonb`,
            updatedAt: now,
          })
          .where(eq(scrapeJob.id, jobId))
        const done = next.done !== undefined && next.done === next.total
        if (stageChanged || done || now.getTime() - lastMilestoneAt >= 30_000) {
          await logJob(
            jobId,
            'info',
            stage,
            {
              activity: next,
              ...(stageChanged ? jobActivityEnding(job.options, now) : {}),
            },
            tx,
          )
          lastMilestoneAt = now.getTime()
        }
      },
      // Catalog evidence may hold a foreign-key share lock on the same job
      // while an import runs. This still serializes writes and cancellation.
      'no key update',
    )
    if (stageEvent) {
      activeStage = stage
      writeRequestLog(stageEvent)
    }
  }
  return { activity, activeStage: () => activeStage }
}

function mapJob(
  jobRecord: {
    id: string
    provider: string
    status: Job['status']
    createdAt: Date
    startedAt: Date | null
    finishedAt: Date | null
    errorMessage: string | null
    scope: unknown
    options: Job['options']
    confirmBroadRun: boolean
    items: Array<{
      id: string
      mediaItemId: string | null
      mediaItem: { title: string; mediaType: string } | null
      provider: string
      status: Job['status']
      attemptCount: number
      message: string | null
      createdAt: Date
      startedAt: Date | null
      finishedAt: Date | null
    }>
    logs: Array<{
      id: string
      level: string
      message: string
      metadata: Job['logs'][number]['metadata']
      createdAt: Date
    }>
  },
  plugin: MediaProviderPlugin | null,
): Job {
  const parsedScope = JobScopeSchema.parse(jobRecord.scope)

  return {
    id: jobRecord.id,
    provider: jobRecord.provider,
    status: jobRecord.status,
    createdAt: jobRecord.createdAt.toISOString(),
    startedAt: jobRecord.startedAt?.toISOString() ?? null,
    finishedAt: jobRecord.finishedAt?.toISOString() ?? null,
    errorMessage: jobRecord.errorMessage ?? null,
    scope: parsedScope,
    options: jobRecord.options,
    confirmBroadRun: jobRecord.confirmBroadRun,
    progress: getJobProgressCount(jobRecord.options),
    items: jobRecord.items.map((item) => ({
      id: item.id,
      mediaItemId: item.mediaItemId ?? null,
      mediaTitle: item.mediaItem?.title ?? null,
      mediaType: item.mediaItem
        ? scrapeMediaType(item.mediaItem.mediaType)
        : null,
      provider: item.provider,
      status: item.status,
      attemptCount: item.attemptCount,
      message: item.message ?? null,
      createdAt: item.createdAt.toISOString(),
      startedAt: item.startedAt?.toISOString() ?? null,
      finishedAt: item.finishedAt?.toISOString() ?? null,
    })),
    logs: jobRecord.logs.map((item) => {
      const review = jobErrorReview(
        item.level === 'error' ? item.metadata : null,
        plugin,
      )
      return {
        id: item.id,
        level:
          item.level === 'warn' || item.level === 'error' ? item.level : 'info',
        message: item.message,
        metadata: item.metadata ?? null,
        createdAt: item.createdAt.toISOString(),
        ...review,
        canMarkBenign: jobRecord.status === 'failed' && review.canMarkBenign,
      }
    }),
  }
}

async function getJobRecord(jobId: string): Promise<Job | null> {
  const jobRecord = await db.query.scrapeJob.findFirst({
    where: (table, operators) => operators.eq(table.id, jobId),
    with: {
      items: {
        with: { mediaItem: { columns: { title: true, mediaType: true } } },
        orderBy: (table, operators) => [operators.asc(table.createdAt)],
      },
      logs: {
        orderBy: (table, operators) => [operators.asc(table.createdAt)],
      },
    },
  })

  if (!jobRecord) {
    return null
  }

  return mapJob(jobRecord, await getScrapePlugin(jobRecord.provider))
}

async function nextQueuedJob(
  excludedProviders: string[],
  activeJobIds: string[] = [],
) {
  return db.query.scrapeJob.findFirst({
    where: (table, operators) =>
      operators.and(
        operators.eq(table.status, 'queued'),
        batchReady(table.options),
        playlistSnapshotDependencyReady(table.options),
        albumAdmissionDependencyReady(table.options),
        activeJobIds.length
          ? operators.notInArray(table.id, activeJobIds)
          : undefined,
        excludedProviders.length
          ? operators.notInArray(table.provider, excludedProviders)
          : undefined,
        sql`not exists (
        select 1 from provider_request_state safety where safety.provider = ${table.provider}
        and (safety.halted or safety.cooldown_until > now() or safety.lease_until > now())
      )`,
      ),
    orderBy: (table, operators) => [
      dispatchPriorityOrder(table.options),
      operators.asc(table.createdAt),
      operators.asc(table.id),
    ],
    with: {
      items: {
        orderBy: (table, operators) => [operators.asc(table.createdAt)],
      },
    },
  })
}

type ProviderExecution = {
  failures: number
  stopped: boolean
  ownsWorker?: () => boolean
  /** Set for a job run in the request: how long a request waits for a slot. */
  maxSlotWaitMs?: number
  /** When a job run in the request stopped at a cooldown or a busy slot. */
  rateLimitedUntil?: number
  /** For each final request failure, the cooldown that failure itself set. */
  failureCooldowns?: Promise<number | null>[]
}

/** Whether a final failure in this execution itself set this cooldown. */
async function setByExecution(
  execution: ProviderExecution,
  cooldownUntil: number,
) {
  const cooldowns = await Promise.all(execution.failureCooldowns ?? [])
  return cooldowns.includes(cooldownUntil)
}

/** The first matching provider request error within four causes of an error. */
function providerRequestErrorCause(
  error: unknown,
  matches: (error: ProviderRequestError) => boolean,
) {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof ProviderRequestError && matches(current))
      return current
    current = current.cause
  }
  return null
}

/** Notes a cooldown or busy slot that stopped a job run in the request. */
function noteRateLimit(execution: ProviderExecution, error: unknown) {
  if (execution.maxSlotWaitMs === undefined) return
  const limit = providerRequestErrorCause(
    error,
    (cause) => cause.code === 'cooldown' || cause.code === 'rate-limit',
  )
  if (limit) execution.rateLimitedUntil = limit.retryAt ?? Date.now()
}

function rateLimitedInRequest(displayName: string, until: number) {
  const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000))
  return new ServerError({
    statusCode: 429,
    message: `${displayName} is rate limited. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`,
  })
}

/** The 429 that refuses new work while the provider is halted or cooling down. */
function providerSafetyRefusal(
  plugin: MediaProviderPlugin | null,
  safety: Awaited<ReturnType<typeof getProviderSafety>>,
) {
  if (!safety.halted && safety.cooldownUntil && plugin?.manifest.runsInRequest)
    return rateLimitedInRequest(
      plugin.manifest.displayName,
      Date.parse(safety.cooldownUntil),
    )
  return new ServerError({
    statusCode: 429,
    message: safety.halted
      ? 'Provider requests are halted after access denial'
      : `Provider is cooling down until ${safety.cooldownUntil}`,
  })
}

export interface QueuedJobExecution {
  canContinue(): Promise<boolean>
  activeUntil?(): Promise<number | null>
  recordOutcome(outcome: CloudJobOutcome): Promise<void>
}

export class JobExecutionControlError extends Error {}

async function getDispatchDeadline(control?: QueuedJobExecution) {
  if (!control) return Infinity
  try {
    if (control.activeUntil) return await control.activeUntil()
    return (await control.canContinue()) ? Infinity : null
  } catch (cause) {
    throw new JobExecutionControlError('Cloud job ownership check failed', {
      cause,
    })
  }
}

function assertDispatchLease(
  deadline: number | null,
  execution: ProviderExecution,
) {
  if (
    deadline === null ||
    Date.now() >= deadline ||
    execution.ownsWorker?.() === false
  ) {
    throw new JobExecutionControlError('Job dispatch ownership has ended')
  }
}

// The Queue/DO owns the provider slot; the conditional Postgres transition is
// still the sole authority to execute a queued job or one of its continuations.
export async function processQueuedJobById(
  jobId: string,
  provider: string,
  control: QueuedJobExecution,
): Promise<void> {
  const job = await db.query.scrapeJob.findFirst({
    where: (table, operators) =>
      operators.and(
        operators.eq(table.id, jobId),
        operators.eq(table.provider, provider),
        operators.eq(table.status, 'queued'),
        batchReady(table.options),
        albumAdmissionDependencyReady(table.options),
        provider === LIBRARY_JOB_PROVIDER
          ? playlistSnapshotDependencyReady(table.options)
          : undefined,
      ),
    with: { items: true },
  })
  if (!job || !(await control.canContinue())) return
  await processJob(
    job,
    await getScrapePlugin(provider),
    {
      failures: 0,
      stopped: false,
    },
    control,
  )
  if (typeof job.options.albumAdmissionJobId === 'string')
    await wakeJobProvider(LIBRARY_JOB_PROVIDER).catch(() => undefined)
  if (getJobTask(job.options) === SPOTIFY_LISTING_TASK) {
    const [dependent] = await db
      .select({ id: scrapeJob.id })
      .from(scrapeJob)
      .where(
        and(
          eq(scrapeJob.provider, LIBRARY_JOB_PROVIDER),
          eq(scrapeJob.status, 'queued'),
          sql`${scrapeJob.options}#>>'{publicSnapshot,jobId}' = ${jobId}`,
          playlistSnapshotDependencyReady(scrapeJob.options),
        ),
      )
      .limit(1)
    if (dependent)
      await wakeJobProvider(LIBRARY_JOB_PROVIDER).catch(() => undefined)
  }
}

export async function processQueuedJobs(
  shouldDispatch: () => boolean = () => true,
  ownsWorker: () => boolean = () => true,
): Promise<void> {
  if (workerRunning) return
  workerRunning = true
  // Each job owns one media item and one slot belonging to its provider.
  const active = new Map<
    string,
    {
      provider: string
      completion: Promise<void>
    }
  >()
  const providers = new Map<string, ProviderExecution>()
  const errors: unknown[] = []
  let completed = 0
  try {
    for (; shouldDispatch() || active.size > 0; ) {
      const completedBefore = completed
      const excluded = new Set<string>()
      while (errors.length === 0 && shouldDispatch()) {
        for (const [provider, execution] of providers)
          if (execution.stopped) excluded.add(provider)
        const nextJob = await nextQueuedJob([...excluded], [...active.keys()])
        if (!nextJob) break
        const plugin = await getScrapePlugin(nextJob.provider)
        if (plugin?.manifest.localWorkerRequired) {
          excluded.add(nextJob.provider)
          continue
        }
        const concurrent =
          plugin?.manifest.rateLimit.concurrentRequests === true
        if (!concurrent) {
          const safety = await db.query.providerRequestState.findFirst({
            where: (table, operators) =>
              operators.eq(table.provider, nextJob.provider),
          })
          if (
            safety?.nextAllowedAt &&
            safety.nextAllowedAt.getTime() > Date.now()
          ) {
            excluded.add(nextJob.provider)
            continue
          }
        }
        const limit = concurrent
          ? (plugin?.manifest.rateLimit.maxConcurrent ?? 1)
          : 1
        const siblings = [...active.values()].filter(
          (job) => job.provider === nextJob.provider,
        )
        if (siblings.length >= limit) {
          excluded.add(nextJob.provider)
          continue
        }
        const execution = providers.get(nextJob.provider) ?? {
          failures: 0,
          stopped: false,
          ownsWorker,
        }
        if (!shouldDispatch()) break
        providers.set(nextJob.provider, execution)
        const completion = processJob(nextJob, plugin, execution)
          .catch((error: unknown) => {
            execution.stopped = true
            errors.push(error)
          })
          .finally(() => {
            active.delete(nextJob.id)
            completed += 1
          })
        active.set(nextJob.id, {
          provider: nextJob.provider,
          completion,
        })
      }
      if (active.size === 0) {
        if (completed === completedBefore) break
      } else {
        // Refill on completion immediately; also discover work queued while a
        // slow request is in flight without spawning a second dispatcher.
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            ...[...active.values()].map((job) => job.completion),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 250)
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }
    }
    if (errors.length) throw errors[0]
  } finally {
    await Promise.all([...active.values()].map((job) => job.completion))
    workerRunning = false
  }
}

async function processJob(
  nextJob: NonNullable<Awaited<ReturnType<typeof nextQueuedJob>>>,
  plugin: MediaProviderPlugin | null,
  execution: ProviderExecution,
  control?: QueuedJobExecution,
): Promise<void> {
  const task = getJobTask(nextJob.options)
  if (task !== null && taskJobs.get(task)?.continueSameJob) {
    const deadline = await getDispatchDeadline(control)
    const claimed = await db.transaction(async (tx) => {
      const [job] = await tx
        .select()
        .from(scrapeJob)
        .where(eq(scrapeJob.id, nextJob.id))
        .for('update')
      if (job?.status !== 'queued') return
      assertDispatchLease(deadline, execution)
      const now = new Date()
      await tx
        .update(scrapeJob)
        .set({
          status: 'running',
          startedAt: job.startedAt ?? now,
          updatedAt: now,
        })
        .where(eq(scrapeJob.id, nextJob.id))
      assertDispatchLease(deadline, execution)
      return { ...job, items: nextJob.items }
    })
    if (claimed) await runClaimedJob(claimed, plugin, execution, control)
    return
  }
  const [claimed] = await db
    .update(scrapeJob)
    .set({
      status: 'running',
      startedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(scrapeJob.id, nextJob.id),
        eq(scrapeJob.status, 'queued'),
        batchReady(scrapeJob.options),
      ),
    )
    .returning({ id: scrapeJob.id })
  if (!claimed) return
  await runClaimedJob(nextJob, plugin, execution, control)
}

/** Runs a job this process has set running. */
async function runClaimedJob(
  nextJob: NonNullable<Awaited<ReturnType<typeof nextQueuedJob>>>,
  plugin: MediaProviderPlugin | null,
  execution: ProviderExecution,
  control?: QueuedJobExecution,
): Promise<void> {
  const task = getJobTask(nextJob.options)
  if (task !== null) {
    await withJobRetryResponses(nextJob, () =>
      processTaskJob(nextJob, task, plugin, execution, control),
    )
    return
  }

  const item = nextJob.items[0]
  if (
    nextJob.items.length !== 1 ||
    !item ||
    item.provider !== nextJob.provider
  ) {
    const message =
      'Jobs must contain exactly one item for the same provider. Legacy jobs must be split before they can run.'
    await withRunningJob(nextJob.id, async (tx) => {
      await tx
        .update(scrapeJob)
        .set({
          status: 'failed',
          errorMessage: message,
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(scrapeJob.id, nextJob.id))
      await tx
        .update(scrapeJobItem)
        .set({
          status: 'cancelled',
          message,
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(scrapeJobItem.jobId, nextJob.id),
            eq(scrapeJobItem.status, 'queued'),
          ),
        )
      await logJob(nextJob.id, 'error', message, {}, tx)
    })
    writeRequestLog({
      event: 'job.activity',
      outcome: 'failed',
      stage: 'Validating metadata job',
    })
    return
  }

  if (!plugin?.scrapeMediaItem) {
    const message = 'No executable plugin is loaded for this provider.'
    await withRunningJob(nextJob.id, async (tx) => {
      await tx
        .update(scrapeJob)
        .set({
          status: 'failed',
          errorMessage: message,
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(scrapeJob.id, nextJob.id))
      await logJob(nextJob.id, 'error', message, {}, tx)
    })
    writeRequestLog({
      event: 'job.activity',
      outcome: 'failed',
      stage: 'Loading metadata provider',
    })
    return
  }

  await withRunningJob(nextJob.id, (tx) =>
    logJob(nextJob.id, 'info', `Started job for ${nextJob.provider}`, {}, tx),
  )
  const { activity, activeStage } = jobActivityWriter(nextJob.id)
  let stopped = false
  // Set once a request this job sent has a final failure; never reset.
  let requestFailed = false
  const stoppedError = new Error(
    'Stopped to protect provider limits. No retry scheduled.',
  )
  const assertActive = async () => {
    const job = await db.query.scrapeJob.findFirst({
      where: (table, operators) => operators.eq(table.id, nextJob.id),
      columns: { status: true },
    })
    if (job?.status !== 'running') throw new Error('Job is no longer running')
    if (stopped || execution.stopped) throw stoppedError
    if (typeof nextJob.options.albumAdmissionJobId === 'string') {
      const [admission] = await db
        .select({ id: scrapeJob.id })
        .from(scrapeJob)
        .where(
          and(
            eq(scrapeJob.id, nextJob.options.albumAdmissionJobId),
            eq(scrapeJob.status, 'queued'),
            sql`${scrapeJob.options}#>>'{albumAdmission,waitingFor}' = ${nextJob.id}`,
          ),
        )
      if (!admission) throw stoppedError
    }
    if (control) {
      let active: boolean
      try {
        active = await control.canContinue()
      } catch (cause) {
        throw new JobExecutionControlError('Cloud job ownership check failed', {
          cause,
        })
      }
      if (!active) {
        stopped = execution.stopped = true
        throw stoppedError
      }
    }
  }

  const scrapeMediaItem = plugin.scrapeMediaItem.bind(plugin)
  const processItem = async (item: (typeof nextJob.items)[number]) => {
    if (item.status !== 'queued') return
    const mediaItemId = item.mediaItemId

    let itemStarted = false
    const started = await withRunningJob(nextJob.id, async (tx) => {
      if (stopped || execution.stopped) return
      const [claimedItem] = await tx
        .update(scrapeJobItem)
        .set({
          status: 'running',
          attemptCount: item.attemptCount + 1,
          startedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(scrapeJobItem.id, item.id),
            eq(scrapeJobItem.status, 'queued'),
          ),
        )
        .returning({ id: scrapeJobItem.id })
      itemStarted = claimedItem !== undefined
    })
    if (!started) stopped = true
    if (!itemStarted) return

    await activity('Preparing metadata lookup')
    const storedRecord = mediaItemId
      ? await db.query.mediaItem.findFirst({
          where: (table, operators) => operators.eq(table.id, mediaItemId),
          with: {
            album: { columns: { spotifyUrl: true } },
            credits: { with: { artist: true } },
          },
        })
      : null
    // A library track is never queued for scraping; treat one as missing.
    const storedType = storedRecord
      ? scrapeMediaType(storedRecord.mediaType)
      : null
    const mediaRecord =
      storedRecord && storedType
        ? { ...storedRecord, mediaType: storedType }
        : null

    if (!mediaRecord || !mediaItemId) {
      await withRunningJob(nextJob.id, async (tx, job) => {
        await tx
          .update(scrapeJobItem)
          .set({
            status: 'failed',
            message: 'Media item not found.',
            finishedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(scrapeJobItem.id, item.id))
        await logJob(
          nextJob.id,
          'error',
          'Media item not found.',
          jobActivityEnding(job.options, new Date()),
          tx,
        )
      })
      writeRequestLog({
        event: 'job.activity',
        outcome: 'failed',
        stage: 'Preparing metadata lookup',
      })
      return
    }

    const storedReferences = await db.query.providerReference.findMany({
      where: (table, operators) => operators.eq(table.mediaItemId, mediaItemId),
    })
    const supportsCatalogue =
      mediaRecord.mediaType === 'album' &&
      ['discogs', 'musicbrainz', 'spotify', 'tidal'].includes(
        plugin.manifest.id,
      )
    const useCatalogue = supportsCatalogue && nextJob.options.force !== true
    const crossProviders = supportsCatalogue
      ? ['musicbrainz', 'spotify', 'tidal'].filter(
          (provider) => provider !== plugin.manifest.id,
        )
      : mediaRecord.mediaType === 'album' && plugin.manifest.id === 'lastfm'
        ? ['musicbrainz']
        : []
    const overrideRows = await db.query.providerReferenceOverride.findMany({
      where: (table, operators) =>
        operators.and(
          operators.eq(table.mediaItemId, mediaItemId),
          operators.or(
            operators.eq(table.provider, plugin.manifest.id),
            operators.inArray(table.provider, [
              'imdb',
              'tmdb',
              ...crossProviders,
            ]),
          ),
        ),
      orderBy: (table, operators) => [
        operators.asc(table.createdAt),
        operators.asc(table.id),
      ],
    })
    const storedOverrides = overrideRows.filter(
      (row) => !crossProviders.includes(row.provider),
    )
    let secrets: Record<string, string> = {}
    let diagnostics: ReturnType<typeof createJobDiagnostics> | undefined
    let storageError:
      | (() => ProviderResponseStorageError | undefined)
      | undefined
    let succeeded = false
    const catalogueEvidence: JsonValue[] = []
    try {
      const rejections =
        mediaRecord.mediaType === 'album'
          ? await readAlbumMatchRejections(db, mediaItemId)
          : []
      const storedRejection = createAlbumMatchRejectionPredicate(
        plugin.manifest.id,
        rejections,
      )
      const crossRejections = new Map(
        crossProviders.map((provider) => [
          provider,
          createAlbumMatchRejectionPredicate(provider, rejections),
        ]),
      )
      const crossOverrides = crossProviders.flatMap(
        (provider) =>
          effectiveReferenceOverrides(
            overrideRows.filter((row) => row.provider === provider),
            crossRejections.get(provider),
          ).active,
      )
      const collectionSpotifyLookup =
        plugin.manifest.id === 'spotify' &&
        mediaRecord.mediaType === 'album' &&
        nextJob.options.collectionSpotifyLookup === true
      const unverifiedSpotifyIds = new Set(
        collectionSpotifyLookup
          ? storedReferences
              .filter(
                (reference) =>
                  isSpotifyAlbumReference(reference) &&
                  !isAcceptedAlbumReference(reference),
              )
              .map(({ externalId }) => spotifyAlbumId(externalId))
          : [],
      )
      const isRejectedMatch: typeof storedRejection = (reference) => {
        if (storedRejection(reference)) return true
        if (
          !collectionSpotifyLookup ||
          !['album', 'spotify', 'spotify_album', 'url'].includes(
            reference.referenceType,
          )
        )
          return false
        const id = spotifyAlbumId(reference.externalId)
        return (
          id !== null &&
          (unverifiedSpotifyIds.has(id) ||
            isRejectedSpotifyAlbumId(storedRejection, id))
        )
      }
      if (collectionSpotifyLookup) {
        const record = await db.query.album.findFirst({
          columns: { spotifyUrl: true },
          where: (table, operators) =>
            operators.eq(table.mediaItemId, mediaItemId),
        })
        if (
          record &&
          confirmedSpotifyAlbumId({
            spotifyUrl: record.spotifyUrl,
            references: storedReferences,
            overrides: storedOverrides,
            rejected: rejections,
          })
        )
          throw new ProviderItemNotFoundError(
            'The album already has a confirmed Spotify link.',
          )
      }
      const { active, latestCount, keepStoredReference } =
        effectiveReferenceOverrides(storedOverrides, isRejectedMatch)
      const blockedFilmReference = (
        reference: Pick<PluginReference, 'referenceType' | 'externalId'>,
      ) =>
        mediaRecord.mediaType === 'film' &&
        hasBlockedFilmReference(storedReferences, reference)
      const overrides = active.filter(
        (reference) => !blockedFilmReference(reference),
      )
      const references = storedReferences.filter(
        (reference) =>
          keepStoredReference(reference) &&
          !isRejectedMatch(reference) &&
          !blockedFilmReference(reference),
      )
      const effectiveIds = new Map(
        overrides.map(({ referenceType, externalId }) => [
          referenceType,
          externalId,
        ]),
      )
      const providerSecrets = await db.query.providerSecret.findMany({
        where: (table, operators) =>
          operators.eq(table.provider, plugin.manifest.id),
      })

      secrets = resolveProviderSecrets(
        plugin.manifest.id,
        providerSecrets,
        plugin.manifest.secrets,
      )
      diagnostics = createJobDiagnostics(jobLogSecrets(secrets), {
        protectProviderResponses:
          plugin.sanitizeResponseCapture !== undefined ||
          plugin.sanitizeNativeJsonResponseCapture !== undefined,
      })

      const referenceHints = await getProviderReferenceHints({
        provider: plugin.manifest.id,
        mediaType: mediaRecord.mediaType,
        mediaItemId,
        existingReferences: [...references, ...overrides],
        identifierTypes: plugin.manifest.identifierTypes,
      })
      if (
        mediaRecord.mediaType === 'album' &&
        !referenceHints.some(
          (hint) => hint.metadata?.pinnedCoreAlbumAddress === true,
        )
      ) {
        referenceHints.push(
          ...albumRequestAddressHints(
            plugin.manifest.id,
            {
              spotifyUrl: mediaRecord.album?.spotifyUrl ?? null,
              references: storedReferences,
              overrides: overrideRows,
              rejected: rejections,
            },
            !collectionSpotifyLookup &&
              (useCatalogue || plugin.manifest.id === 'spotify'),
          ),
        )
      }
      const capture = createProviderResponseRecorder(
        (capture, artistId) =>
          saveProviderResponseCapture({
            jobId: nextJob.id,
            jobItemId: item.id,
            provider: plugin.manifest.id,
            attempt: item.attemptCount + 1,
            artistId,
            capture,
          }),
        providerResponseSecretValues(secrets),
        plugin.sanitizeResponseCapture,
        plugin.sanitizeNativeJsonResponseCapture,
      )
      storageError = capture.storageError
      const requestFor = (artistId?: string) =>
        createProviderRequest(plugin, assertActive, {
          ...(execution.maxSlotWaitMs === undefined
            ? {}
            : { maxSlotWaitMs: execution.maxSlotWaitMs }),
          onFinalFailure: (ownCooldownUntil) => {
            requestFailed = true
            execution.failureCooldowns = [
              ...(execution.failureCooldowns ?? []),
              ownCooldownUntil,
            ]
          },
          beginResponseCapture: capture(
            artistId ? 'artist' : 'media',
            artistId,
          ),
          onRetry: async ({ error, attempt, retryAt }) => {
            const credentials = jobLogSecrets(secrets)
            const details = jobErrorDetails(error, credentials)
            const evidence = providerResponseEvidence(error, credentials)
            const message =
              `Retrying request (attempt ${attempt}) after ${details.name}: ${details.message}`.slice(
                0,
                1000,
              )
            await withRunningJob(nextJob.id, (tx) =>
              logJob(
                nextJob.id,
                'warn',
                message,
                {
                  mediaItemId,
                  error: details,
                  attempt,
                  retryAt: new Date(retryAt).toISOString(),
                  ...(evidence.length ? { diagnostics: evidence } : {}),
                },
                tx,
              ),
            )
          },
        })
      const liveRequest = requestFor()
      let usedLiveRequest = false
      const request: typeof liveRequest = (...args) => {
        usedLiveRequest = true
        return liveRequest(...args)
      }
      Object.assign(request, liveRequest)
      if (
        plugin.manifest.id === 'spotify' &&
        nextJob.options.batchId &&
        !item.attemptCount
      )
        Object.assign(request, {
          spotifyBatch: spotifyBatchReader(
            'albums',
            nextJob.id,
            capture('media'),
            assertActive,
          ),
        })
      const artists = mediaRecord.credits
        .filter((credit) => credit.role === 'artist')
        .sort((a, b) => a.billingOrder - b.billingOrder)
        .map(({ artist: { id, name } }) => ({ id, name }))
      const availableHints = referenceHints.filter(
        (reference) => !isRejectedMatch(reference),
      )
      const coreAddress = availableHints.find(
        (hint) => hint.metadata?.pinnedCoreAlbumAddress === true,
      )
      const coreAddressReceipt =
        coreAddress && coreAlbumAddressReceipt(coreAddress)
      if (coreAddressReceipt) catalogueEvidence.push(coreAddressReceipt)
      const artistNames = artists.map(({ name }) => name)
      if (
        (references.length < storedReferences.length ||
          overrides.length < latestCount ||
          availableHints.length < referenceHints.length) &&
        !canIdentifyMedia(plugin.manifest, {
          ...mediaRecord,
          artists: artistNames,
          providerReferences: [
            ...references,
            ...overrides,
            ...availableHints.map((hint) => ({
              ...hint,
              provider:
                typeof hint.metadata?.['sourceProvider'] === 'string'
                  ? hint.metadata['sourceProvider']
                  : plugin.manifest.id,
            })),
          ],
        })
      )
        throw new ProviderItemNotFoundError(
          mediaRecord.mediaType === 'film'
            ? 'The film reference was rejected or is unverified.'
            : 'The album match was previously rejected.',
        )
      const releaseHints =
        mediaRecord.mediaType === 'album' && plugin.manifest.albumReleaseHints
          ? await getAlbumReleaseHints(
              mediaItemId,
              rejections,
              plugin.manifest.id === 'discogs' ||
                plugin.manifest.id === 'lastfm',
            )
          : undefined
      if (
        mediaRecord.mediaType === 'album' &&
        plugin.manifest.bootstrapAlbumArtists
      )
        await activity('Checking artist profiles')
      const artistProfiles =
        mediaRecord.mediaType === 'album' &&
        plugin.manifest.bootstrapAlbumArtists
          ? await collectAlbumArtistProfiles(
              plugin,
              artists,
              {
                secrets,
                requestFor,
                recordDiagnostic: diagnostics.recordDiagnostic,
              },
              assertActive,
              async (artistId, result) => {
                capture.assertStored()
                await withRunningJob(nextJob.id, (tx) =>
                  saveArtistProviderResult(
                    artistId,
                    plugin.manifest.id,
                    { ...result, scrapeJobId: nextJob.id },
                    tx,
                    { onlyIfMissing: true },
                  ),
                )
              },
            )
          : undefined
      await assertActive()
      const media = {
        title: mediaRecord.title,
        artists: artistNames,
        releaseDate: mediaRecord.releaseDate?.toISOString(),
        ...(releaseHints?.length ? { releaseHints } : {}),
      }
      const existingReferences: PluginReference[] = [
        ...[...effectiveIds].map(([referenceType, externalId]) => ({
          referenceType,
          externalId,
          isPrimary: true,
          metadata: {
            sourceProvider: plugin.manifest.id,
            manualOverride: true,
          },
        })),
        ...crossOverrides.map(({ provider, referenceType, externalId }) => ({
          referenceType,
          externalId,
          isPrimary: true,
          metadata: { sourceProvider: provider, manualOverride: true },
        })),
        ...references
          .filter(
            (reference) =>
              !effectiveIds.has(reference.referenceType) &&
              !crossRejections.get(reference.provider)?.(reference) &&
              !crossOverrides.some(
                (override) =>
                  override.provider === reference.provider &&
                  override.referenceType === reference.referenceType,
              ),
          )
          .sort(
            (a, b) =>
              Number(b.provider === plugin.manifest.id) -
              Number(a.provider === plugin.manifest.id),
          )
          .map((reference) => {
            const metadata = { ...reference.metadata }
            // Only reviewed override rows may grant manual-match authority.
            delete metadata['manualOverride']
            delete metadata['identifiedBy']
            return {
              referenceType: reference.referenceType,
              externalId: reference.externalId,
              isPrimary: reference.isPrimary,
              metadata: {
                ...metadata,
                sourceProvider: reference.provider,
              },
            }
          }),
        ...availableHints,
      ]
      const forced =
        supportsCatalogue && !useCatalogue && !collectionSpotifyLookup
          ? await forcedAlbumAddress({
              ...media,
              provider: plugin.manifest.id,
              references: existingReferences,
              rejected: rejections,
              coreDismissed: async () => {
                const decision = await db.query.musicBrainzCoreMatch.findFirst({
                  columns: { status: true },
                  where: (table, op) => op.eq(table.mediaItemId, mediaItemId),
                })
                return decision?.status === 'dismissed'
              },
            })
          : undefined
      if (forced?.address) {
        existingReferences.unshift(forced.address.reference)
        catalogueEvidence.push(forced.address.evidence)
      }
      const admissionAddress = AlbumAdmissionAddressSchema.safeParse(
        nextJob.options.albumAdmissionAddress,
      ).data
      const admissionProvider = AlbumAdmissionProviderSchema.safeParse(
        nextJob.provider,
      ).data
      if (admissionAddress && admissionProvider) {
        if (
          (
            await unavailableMatches(db, 'media', admissionProvider, [
              mediaItemId,
            ])
          ).has(mediaItemId)
        )
          throw new ProviderItemNotFoundError(
            'No match at this provider. Reopen the decision in Matches before retrying.',
          )
        const current = await albumAdmissionLookupAddress(
          mediaItemId,
          admissionProvider,
        )
        if (
          current?.referenceType !== admissionAddress.referenceType ||
          current.externalId !== admissionAddress.externalId
        )
          throw new ProviderItemNotFoundError(
            'The verified album address changed. Choose a match in Sources.',
          )
      }
      if (
        nextJob.provider === 'serply' &&
        nextJob.options.verifiedRymReleaseUrl !== undefined
      ) {
        const verified = await verifiedRymAlbumAddress(mediaItemId)
        if (
          !verified ||
          verified.externalId !== nextJob.options.verifiedRymReleaseUrl
        )
          throw new ProviderItemNotFoundError(
            'Review the Rate Your Music release URL before searching.',
          )
        existingReferences.unshift(verified)
      }
      await assertActive()
      await activity('Fetching provider metadata')
      const scraped = PluginResultSchema.parse(
        await scrapeMediaItem({
          mediaItemId: mediaRecord.id,
          mediaType: mediaRecord.mediaType,
          options: nextJob.options,
          ...(useCatalogue && {
            ...albumCatalogueContext(
              plugin.manifest.id,
              mediaRecord.metadata,
              mediaRecord.artworkUrl,
            ),
            recordCatalogueEvidence: (evidence: JsonValue) => {
              catalogueEvidence.push(evidence)
            },
            isCatalogueMatchRejected: (provider, reference) =>
              (provider === plugin.manifest.id
                ? storedRejection
                : crossRejections.get(provider))?.(reference) ?? false,
          }),
          media,
          existingReferences,
          ...(rejections.length || collectionSpotifyLookup
            ? { isRejectedMatch }
            : {}),
          secrets,
          request,
          ...(artistProfiles === undefined ? {} : { artistProfiles }),
          recordDiagnostic: diagnostics.recordDiagnostic,
          log: async (level: 'info' | 'warn' | 'error', message: string) => {
            await withRunningJob(nextJob.id, (tx) =>
              logJob(
                nextJob.id,
                level,
                redactJobText(message, jobLogSecrets(secrets)),
                { mediaItemId },
                tx,
              ),
            )
          },
        }),
      )
      capture.assertStored()
      if (forced?.address) verifyForcedAlbumAddress(forced.address, scraped)
      const result =
        mediaRecord.mediaType === 'album'
          ? sanitizeAlbumProviderResult(scraped.payload, scraped.normalized)
          : scraped
      const catalogue =
        isJsonRecord(result.payload) && isJsonRecord(result.payload.catalogue)
          ? result.payload.catalogue
          : undefined
      if (
        (!catalogue || coreAddressReceipt) &&
        catalogueEvidence.length &&
        isJsonRecord(result.payload)
      )
        result.payload = {
          ...result.payload,
          catalogueAttempts: catalogueEvidence,
        }
      const catalogueOnly =
        useCatalogue && catalogue?.mode === 'snapshot' && !usedLiveRequest
      const missingFields = Array.isArray(catalogue?.missingFields)
        ? catalogue.missingFields
            .filter((field) => typeof field === 'string')
            .join(', ')
        : ''
      const completion = catalogueOnly
        ? `Read the ${catalogue?.snapshotDate} catalogue snapshot.`
        : catalogue?.mode === 'mixed' && missingFields
          ? `Used the catalogue and requested ${missingFields} from the provider.`
          : 'Completed successfully.'

      await activity('Saving provider metadata')
      const saved = await withRunningJob(nextJob.id, async (tx, job) => {
        await applyProviderResultInTransaction(
          {
            mediaItemId: mediaRecord.id,
            mediaType: mediaRecord.mediaType,
            provider: plugin.manifest.id,
            source: 'scrape-job',
            payload: result.payload,
            normalized: result.normalized,
            scrapeJobId: nextJob.id,
            albumAddressLookup: forced?.lookup,
            catalogueOnly,
            ...(plugin.manifest.id === 'musicbrainz' && {
              musicBrainzSelectionAtStart:
                overrides.find(
                  (ref) =>
                    ref.provider === 'musicbrainz' &&
                    ['release', 'release-group'].includes(ref.referenceType),
                ) ?? null,
            }),
          },
          tx,
        )

        await tx
          .update(scrapeJobItem)
          .set({
            status: 'succeeded',
            message: completion,
            payload: result.payload,
            finishedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(scrapeJobItem.id, item.id))

        await logJob(
          nextJob.id,
          'info',
          'Saved provider metadata.',
          {
            mediaItemId,
            ...retryResponseLogData(),
            ...jobActivityEnding(job.options, new Date()),
          },
          tx,
        )
        if (!catalogueOnly && !usedOnlySavedResponses(plugin.manifest.id)) {
          await recordProviderSuccess(plugin.manifest.id)
          if (!execution.stopped) execution.failures = 0
        }
      })
      if (!saved) return
      succeeded = true
    } catch (caught) {
      if (caught instanceof JobExecutionControlError) throw caught
      const failure = storageError?.() ?? caught
      // A job that sent nothing and was refused by the very cooldown a sibling's
      // failure itself set stops as if the latch had been set first.
      const refusal = requestFailed
        ? null
        : providerRequestErrorCause(
            failure,
            (cause) => cause.code === 'cooldown' && cause.retryAt !== null,
          )
      const blockedBySiblingFailure =
        refusal !== null &&
        refusal.retryAt !== null &&
        (await setByExecution(execution, refusal.retryAt))
      if (blockedBySiblingFailure) stopped = execution.stopped = true
      const error = blockedBySiblingFailure ? stoppedError : failure
      const evidenceStorageFailed =
        error instanceof ProviderResponseStorageError
      const replayOnly = usedOnlySavedResponses(plugin.manifest.id)
      const classification = providerItemClassification(error)
      const stoppedBeforeRequest = error === stoppedError
      noteRateLimit(execution, failure)
      const handled = await withRunningJob(nextJob.id, async (tx, job) => {
        if (
          !classification &&
          !stoppedBeforeRequest &&
          !evidenceStorageFailed &&
          !replayOnly
        ) {
          // Account only for still-active jobs, then latch before persistence.
          // Late errors from cancelled jobs must not stop sibling dispatch.
          execution.failures += 1
          if (
            execution.failures >= MAX_CONSECUTIVE_PROVIDER_FAILURES ||
            (error instanceof ProviderRequestError &&
              (error.code === 'rate-limit' ||
                error.code === 'cooldown' ||
                error.code === 'access-denied'))
          )
            stopped = execution.stopped = true
          await recordProviderFailure(plugin, error)
        }
        const credentials = jobLogSecrets(secrets)
        const details = jobErrorDetails(error, credentials)
        const message = `${details.name}: ${details.message}`.slice(0, 1000)
        const evidence = [
          ...(diagnostics?.snapshot() ?? []),
          ...providerResponseEvidence(error, credentials),
        ]

        await tx
          .update(scrapeJobItem)
          .set({
            status: stoppedBeforeRequest ? 'cancelled' : 'failed',
            ...(catalogueEvidence.length && { payload: { catalogueEvidence } }),
            message,
            finishedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(scrapeJobItem.id, item.id))

        await logJob(
          nextJob.id,
          stoppedBeforeRequest ? 'warn' : 'error',
          message,
          {
            mediaItemId,
            error: details,
            ...retryResponseLogData(),
            ...jobActivityEnding(job.options, new Date()),
            ...(evidence.length ? { diagnostics: evidence } : {}),
            ...(classification ? { classification } : {}),
          },
          tx,
        )
        if (
          classification ||
          stoppedBeforeRequest ||
          evidenceStorageFailed ||
          replayOnly
        )
          return
        const safety = await getProviderSafety(plugin.manifest.id)
        if (
          execution.failures >= MAX_CONSECUTIVE_PROVIDER_FAILURES ||
          safety.halted ||
          safety.consecutiveFailures >= MAX_CONSECUTIVE_PROVIDER_FAILURES
        ) {
          // Controlled dispatch may select only a canary, not the backlog.
          // Latch persisted failures too so its outcome stops the coordinator.
          if (control) stopped = execution.stopped = true
          else
            await cancelQueuedJobs(
              { provider: plugin.manifest.id },
              'Stopped after repeated provider errors or access denial. Review the error before retrying.',
            )
        }
        if (
          stopped ||
          execution.stopped ||
          safety.halted ||
          safety.cooldownUntil
        ) {
          stopped = execution.stopped = true
          await logJob(
            nextJob.id,
            'warn',
            'Provider dispatch paused after errors or cooldown. No automatic retry scheduled.',
            {},
            tx,
          )
        }
      })
      if (handled && !stoppedBeforeRequest)
        writeRequestLog({
          event: 'job.activity',
          outcome: 'failed',
          stage: activeStage() ?? 'Fetching provider metadata',
        })
      if (!handled) stopped = true
      else if (!classification && !stoppedBeforeRequest && !replayOnly)
        await control?.recordOutcome(execution.stopped ? 'stopped' : 'failure')
    }
    if (succeeded && !usedOnlySavedResponses(plugin.manifest.id))
      await control?.recordOutcome('success')
  }

  if (!stopped && !execution.stopped)
    await withJobRetryResponses(nextJob, () => processItem(item))

  await withRunningJob(nextJob.id, async (tx, job) => {
    if (execution.stopped) {
      const stoppedItems = await tx
        .update(scrapeJobItem)
        .set({
          status: 'cancelled',
          message: stoppedError.message,
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(scrapeJobItem.jobId, nextJob.id),
            eq(scrapeJobItem.status, 'queued'),
          ),
        )
        .returning({ id: scrapeJobItem.id })
      if (stoppedItems.length)
        await logJob(
          nextJob.id,
          'warn',
          stoppedError.message,
          jobActivityEnding(job.options, new Date()),
          tx,
        )
    }
    const remainingFailures = await tx.query.scrapeJobItem.findMany({
      where: (table, operators) =>
        operators.and(
          operators.eq(table.jobId, nextJob.id),
          operators.inArray(table.status, ['failed', 'cancelled']),
        ),
    })
    const failedCount = remainingFailures.filter(
      (item) => item.status === 'failed',
    ).length
    await tx
      .update(scrapeJob)
      .set({
        status:
          failedCount > 0
            ? 'failed'
            : remainingFailures.length > 0
              ? 'cancelled'
              : 'succeeded',
        finishedAt: new Date(),
        errorMessage: remainingFailures[0]?.message ?? null,
        updatedAt: new Date(),
      })
      .where(eq(scrapeJob.id, nextJob.id))
  })
}

// Task work has a provider and a task name instead of a media item.
// It still runs through the provider's dispatcher, cooldowns and cancellation.
export type TaskJobResult = (
  | LastfmSyncJobResult
  | { outcome: 'continue'; message?: string }
  | { outcome: 'checkpoint-complete' }
  | { outcome: 'saving' }
) & {
  failureClassification?: MatchClassification
  metadata?: Record<string, JsonValue>
  options?: Record<string, JsonValue>
  /** The scope a continuation job needs to resume its own checkpoint. */
  nextOptions?: Record<string, JsonValue>
  /** Local completion preserves provider failures. A live continuation explicitly passes false. */
  noProviderRequests?: boolean
  /** Reason shown when the task stops itself. */
  stoppedMessage?: string
  persist?(tx: JobTransaction): Promise<void>
}

export interface TaskJobContext extends LastfmSyncJobContext {
  jobId: string
  requestedByUserId: string | null
  /**
   * Set when the job runs in the request: the task passes it to
   * `createProviderRequest` so a busy provider refuses instead of waiting.
   */
  maxSlotWaitMs?: number
  /** Records how far the job has read, in `options.progress`. */
  progress(progress: JobProgress): Promise<void>
  /** Saves a checkpoint and optional progress under the running job's lock. */
  checkpoint<T>(
    write: (tx: JobTransaction) => Promise<T>,
    progress?: JobProgress,
  ): Promise<T>
  activity(stage: string, progress?: JobActivityProgress): Promise<void>
}

type TaskJobDefinition = {
  provider: string | ((options: Record<string, JsonValue>) => string | null)
  /**
   * True runs the task in the request that creates it; false queues it even
   * when its provider runs its other jobs in the request (`runsInRequest`).
   */
  runsInRequest?: boolean
  /** Checkpointed work returns to the queue under its original job ID. */
  continueSameJob?: boolean
  /**
   * Reads and writes only the app's own database and sends no provider
   * request, so a halt or cooldown of its provider does not refuse it.
   */
  local?: boolean
  prepare(
    userId: string | null,
    options: Record<string, JsonValue>,
  ): Promise<Record<string, JsonValue>>
  run(
    context: TaskJobContext,
    options: Record<string, JsonValue>,
  ): Promise<TaskJobResult>
}

/**
 * Tasks that run before a provider's other queued jobs (`dispatchPriority`,
 * highest first): a Sonovault similar-track lookup has someone waiting on a
 * screen, and bulk track lookups come before the album jobs that read them.
 */
const taskDispatchPriority = new Map<string, number>([
  [SONOVAULT_SIMILAR_LOOKUP_TASK, 2],
  [SONOVAULT_TRACK_LOOKUP_TASK, 1],
])

/**
 * A similar lookup queued by a Last.fm read or an Explore Match click, which
 * also searches by name; a TIDAL read's has no `similarProvider`.
 */
const lastfmOrExploreLookup = (input: Record<string, unknown>) =>
  input.similarProvider === 'lastfm' || input.similarProvider === 'explore'

const taskJobs = new Map<string, TaskJobDefinition>([
  [
    PUBLIC_SPOTIFY_SEARCH_TASK,
    {
      provider: (options) =>
        PublicSpotifyPlaylistSearchProviderSchema.safeParse(options.provider)
          .data ?? null,
      runsInRequest: true,
      prepare: preparePublicSpotifySearch,
      run: runPublicSpotifySearch,
    },
  ],
  [
    PUBLIC_SPOTIFY_URL_LOOKUP_TASK,
    {
      provider: 'soundcharts',
      runsInRequest: true,
      prepare: preparePublicSpotifyUrlLookup,
      run: runPublicSpotifyUrlLookup,
    },
  ],
  [
    SPOTIFY_LISTING_TASK,
    {
      provider: (options) =>
        SpotifyListingProviderSchema.safeParse(options.provider).data ?? null,
      continueSameJob: true,
      prepare: prepareSpotifyListing,
      run: runSpotifyListing,
    },
  ],
  [
    SOUNDCHARTS_PLACEMENTS_TASK,
    {
      provider: 'soundcharts',
      prepare: prepareSoundchartsPlacements,
      run: runSoundchartsPlacements,
    },
  ],
  [
    SOUNDCHARTS_SNAPSHOT_TASK,
    {
      provider: 'soundcharts',
      prepare: prepareSoundchartsSnapshot,
      run: runSoundchartsSnapshot,
    },
  ],
  [
    ALBUM_COLLECTION_SCAN_TASK,
    {
      provider: (options) =>
        typeof options.provider === 'string' ? options.provider : null,
      prepare: prepareAlbumCollectionScan,
      run: runAlbumCollectionScan,
    },
  ],
  [
    ARTIST_ENRICHMENT_TASK,
    {
      provider: (options) => {
        const provider = ArtistProviderIdSchema.safeParse(options.provider)
        return provider.success ? provider.data : null
      },
      prepare: prepareArtistEnrichment,
      run: runArtistEnrichment,
    },
  ],
  [
    LASTFM_SCROBBLE_SYNC_TASK,
    {
      provider: 'lastfm',
      prepare: async (userId) => {
        await prepareLastfmSyncRun(userId)
        return {}
      },
      run: (context) => runLastfmSyncJob(context),
    },
  ],
  [
    LASTFM_SPOTIFY_SEARCH_TASK,
    {
      provider: 'spotify',
      prepare: prepareLastfmSpotifySearch,
      run: runLastfmSpotifySearch,
    },
  ],
  [
    LASTFM_TRACK_STATS_TASK,
    {
      provider: 'lastfm',
      prepare: prepareLastfmTrackStats,
      run: runLastfmTrackStats,
    },
  ],
  [
    SPOTIFY_TRACK_SEARCH_TASK,
    {
      provider: 'spotify',
      prepare: prepareSpotifyTrackSearch,
      run: runSpotifyTrackSearch,
    },
  ],
  [
    SPOTIFY_TRACK_ALBUM_LOOKUP_TASK,
    {
      provider: 'spotify',
      runsInRequest: true,
      prepare: prepareSpotifyTrackAlbumLookup,
      run: runSpotifyTrackAlbumLookup,
    },
  ],
  [
    TIDAL_TRACK_MATCH_TASK,
    {
      provider: 'tidal',
      prepare: prepareTidalTrackMatch,
      run: runTidalTrackMatch,
    },
  ],
  [
    SONOVAULT_TRACK_LOOKUP_TASK,
    {
      provider: 'sonovault',
      prepare: prepareSonovaultTrackLookup,
      // Tracks with neither ID are looked up by artist and title (stage 4).
      run: (context, input) =>
        input.inputType === 'track_name'
          ? runSonovaultTrackNameLookup(context, input)
          : runSonovaultTrackLookup(context, input),
    },
  ],
  [
    SONOVAULT_SIMILAR_LOOKUP_TASK,
    {
      provider: 'sonovault',
      // Only a Last.fm read (a further batch of its ISRCs) and an Explore
      // Match click queue new ones.
      prepare: (userId, input) =>
        lastfmOrExploreLookup(input)
          ? prepareLastfmSonovaultLookup(userId, input)
          : prepareSonovaultSimilarLookup(),
      run: (context, input) =>
        lastfmOrExploreLookup(input)
          ? runLastfmSonovaultLookup(context, input)
          : runSonovaultSimilarLookup(context, input),
    },
  ],
  [
    SONOVAULT_ALBUM_LOOKUP_TASK,
    {
      provider: 'sonovault',
      prepare: prepareSonovaultAlbumLookup,
      run: runSonovaultAlbumLookup,
    },
  ],
  [
    // One window of the ID pass on the local MusicBrainz database (no requests).
    MUSICBRAINZ_ID_PASS_TASK,
    {
      provider: 'musicbrainz',
      runsInRequest: true,
      prepare: prepareMusicBrainzIdPass,
      run: runMusicBrainzIdPass,
    },
  ],
  [
    // One window of the series pass on the local MusicBrainz database (no requests).
    MUSICBRAINZ_SERIES_PASS_TASK,
    {
      provider: 'musicbrainz',
      runsInRequest: true,
      prepare: prepareMusicBrainzSeriesPass,
      run: runMusicBrainzSeriesPass,
    },
  ],
  [
    // One window of series shadows on the local MusicBrainz database (no requests).
    MUSICBRAINZ_SERIES_SHADOWS_TASK,
    {
      provider: 'musicbrainz',
      runsInRequest: true,
      prepare: prepareMusicBrainzSeriesShadows,
      run: runMusicBrainzSeriesShadows,
    },
  ],
  [
    // The library-wide list weights for similar albums (no requests); recorded
    // under MusicBrainz like the other local passes.
    COLLECTION_SIMILARITY_LISTS_TASK,
    {
      provider: 'musicbrainz',
      runsInRequest: true,
      local: true,
      prepare: prepareCollectionSimilarityLists,
      run: runCollectionSimilarityLists,
    },
  ],
  [
    // One album's similar albums by shared lists, in the request (no requests).
    COLLECTION_SIMILAR_TASK,
    {
      provider: 'musicbrainz',
      runsInRequest: true,
      local: true,
      prepare: prepareCollectionSimilar,
      run: runCollectionSimilar,
    },
  ],
  [
    TIDAL_SIMILAR_TASK,
    {
      provider: 'tidal',
      prepare: prepareTidalSimilar,
      run: runTidalSimilar,
    },
  ],
  [
    LASTFM_SIMILAR_TASK,
    {
      provider: 'lastfm',
      // Read in the request that asks for it, through Last.fm's request gate.
      runsInRequest: true,
      prepare: prepareLastfmSimilar,
      run: runLastfmSimilar,
    },
  ],
  [
    // Which track each stored Last.fm Similar row opens (no requests).
    LASTFM_SIMILAR_MATCHES_TASK,
    {
      provider: 'lastfm',
      runsInRequest: true,
      local: true,
      prepare: prepareLastfmSimilarMatches,
      run: runLastfmSimilarMatches,
    },
  ],
  [
    TIDAL_SIMILAR_HOPS_TASK,
    {
      provider: 'tidal',
      // Two hops: the TIDAL lists of the first results, links only.
      prepare: prepareTidalSimilarHops,
      run: runTidalSimilarHops,
    },
  ],
  [
    LASTFM_SIMILAR_HOPS_TASK,
    {
      provider: 'lastfm',
      // Two hops: the Last.fm lists of the strongest results, links only.
      runsInRequest: true,
      prepare: prepareLastfmSimilarHops,
      run: runLastfmSimilarHops,
    },
  ],
  [
    PLAYLIST_OVERLAP_TASK,
    {
      provider: 'soundcharts',
      runsInRequest: false,
      continueSameJob: true,
      prepare: preparePlaylistOverlap,
      run: runPlaylistOverlap,
    },
  ],
  [
    TIDAL_PLAYLIST_EXPLORE_TASK,
    {
      provider: 'tidal',
      // A playlist's lists take minutes: queued, a chunk per invocation.
      runsInRequest: false,
      continueSameJob: true,
      prepare: prepareTidalPlaylistExplore,
      run: runTidalPlaylistExplore,
    },
  ],
  [
    LASTFM_PLAYLIST_EXPLORE_TASK,
    {
      provider: 'lastfm',
      continueSameJob: true,
      prepare: prepareLastfmPlaylistExplore,
      run: runLastfmPlaylistExplore,
    },
  ],
  [
    SPOTIFY_SIMILAR_LOOKUP_TASK,
    {
      provider: 'spotify',
      // A Last.fm page's lookup, and an Explore Match click's, also searches
      // by name (SIMILAR-16).
      prepare: (userId, input) =>
        lastfmOrExploreLookup(input)
          ? prepareLastfmSpotifyLookup(userId, input)
          : prepareSpotifySimilarLookup(userId, input),
      run: (context, input) =>
        lastfmOrExploreLookup(input)
          ? runLastfmSpotifyLookup(context, input)
          : runSpotifySimilarLookup(context, input),
    },
  ],
  [
    SPOTIFY_PLAYLIST_IMPORT_TASK,
    {
      provider: (options) =>
        PublicSpotifyImportSnapshotSchema.safeParse(options.publicSnapshot)
          .success
          ? LIBRARY_JOB_PROVIDER
          : 'spotify',
      continueSameJob: true,
      prepare: prepareSpotifyPlaylistImport,
      run: runSpotifyPlaylistImport,
    },
  ],
  [
    SPOTIFY_PLAYLIST_RECONCILIATION_TASK,
    {
      provider: LIBRARY_JOB_PROVIDER,
      local: true,
      continueSameJob: true,
      prepare: prepareSpotifyPlaylistReconciliation,
      run: runSpotifyPlaylistReconciliation,
    },
  ],
  [
    ALBUM_ADMISSION_METADATA_TASK,
    {
      provider: LIBRARY_JOB_PROVIDER,
      local: true,
      continueSameJob: true,
      async prepare() {
        throw new ServerError({
          statusCode: 422,
          message: 'Use Album Sources to retry an individual provider.',
        })
      },
      run: runAlbumAdmissionMetadata,
    },
  ],
  [
    SPOTIFY_PLAYLIST_LISTING_TASK,
    {
      provider: 'spotify',
      prepare: prepareSpotifyPlaylistListing,
      run: runSpotifyPlaylistListing,
    },
  ],
  [
    SPOTIFY_SAVED_ALBUM_TASK,
    {
      provider: 'spotify',
      prepare: prepareSpotifySavedAlbumJob,
      run: runSpotifySavedAlbumJob,
    },
  ],
  [
    SPOTIFY_ARTIST_ALBUMS_TASK,
    {
      provider: 'spotify',
      prepare: prepareSpotifyArtistAlbums,
      run: runSpotifyArtistAlbums,
    },
  ],
  [
    YOUTUBE_SYNC_TASK,
    {
      provider: 'youtube',
      prepare: async (userId) => {
        await prepareYoutubeSyncRun(userId)
        return {}
      },
      run: (context) => runYoutubeSyncJob(context),
    },
  ],
  [
    SPOTIFY_PODCAST_SYNC_TASK,
    {
      provider: 'spotify',
      prepare: async (userId) => {
        await prepareSpotifyPodcastSyncRun(userId)
        return {}
      },
      run: (context) => runSpotifyPodcastSyncJob(context),
    },
  ],
  [
    MIX_METADATA_REFRESH_TASK,
    {
      provider: (options) =>
        MixMetadataStationSchema.safeParse(options.station).data ?? null,
      prepare: prepareMixMetadataRefresh,
      run: runMixMetadataRefresh,
    },
  ],
  ...MixStationSchema.options.map((station): [string, TaskJobDefinition] => [
    MIX_STATION_SYNC_TASKS[station],
    {
      provider: station,
      prepare: async (userId) => {
        await prepareMixStationSyncRun(station, userId)
        return {}
      },
      run: (context) => runMixStationSyncJob(station, context),
    },
  ]),
])

function taskProvider(
  definition: TaskJobDefinition,
  options: Record<string, JsonValue>,
) {
  return typeof definition.provider === 'string'
    ? definition.provider
    : definition.provider(options)
}

/**
 * Queues a task job within the caller's transaction, with the options its
 * prepare step returned. It runs on the provider's next dispatch.
 */
export async function insertPreparedTaskJob(
  tx: JobTransaction,
  task: string,
  userId: string | null,
  prepared: Record<string, JsonValue>,
) {
  const definition = taskJobs.get(task)
  const provider = definition && taskProvider(definition, prepared)
  if (!provider) throw new Error('Unknown job task')
  return insertTaskJob(
    tx,
    provider,
    { task, ...prepared },
    userId,
    `Queued for ${provider}`,
  )
}

const SimilarScopeSchema = z.object({
  kind: TidalSimilarKindSchema,
  itemId: z.string().min(1),
})

function taskJobRow(
  provider: string,
  options: Record<string, JsonValue>,
  userId: string | null,
  inRequest = false,
): typeof scrapeJob.$inferInsert & { id: string } {
  const jobId = nanoid()
  // An ID pass window is scoped to the kind of item it reads.
  const idPassKind =
    options.task === MUSICBRAINZ_ID_PASS_TASK ? options.kind : undefined
  // These tasks have no album or film media item scope.
  const nonMediaTask =
    Boolean(options.playlistMatch) ||
    idPassKind === 'artist' ||
    options.task === SPOTIFY_PLAYLIST_RECONCILIATION_TASK ||
    (options.task === SPOTIFY_PLAYLIST_IMPORT_TASK &&
      provider === LIBRARY_JOB_PROVIDER) ||
    options.task === PLAYLIST_OVERLAP_TASK ||
    options.task === SOUNDCHARTS_SNAPSHOT_TASK ||
    options.task === SPOTIFY_LISTING_TASK ||
    options.task === ARTIST_ENRICHMENT_TASK ||
    options.task === SPOTIFY_ARTIST_ALBUMS_TASK ||
    options.task === MIX_METADATA_REFRESH_TASK ||
    SUBSCRIPTION_SYNC_TASKS.some((task) => task === options.task) ||
    MIX_SYNC_TASKS.some((task) => task === options.task)
  const trackSearch =
    options.task === SPOTIFY_TRACK_SEARCH_TASK ||
    options.task === SPOTIFY_TRACK_ALBUM_LOOKUP_TASK
      ? SpotifyTrackSearchParamsSchema.parse(options)
      : options.task === TIDAL_TRACK_MATCH_TASK
        ? TidalTrackMatchParamsSchema.parse(options)
        : null
  const similar =
    options.task === TIDAL_SIMILAR_TASK ||
    options.task === LASTFM_SIMILAR_TASK ||
    options.task === TIDAL_SIMILAR_HOPS_TASK ||
    options.task === LASTFM_SIMILAR_HOPS_TASK ||
    (!options.playlistMatch &&
      (options.task === SPOTIFY_SIMILAR_LOOKUP_TASK ||
        options.task === SONOVAULT_SIMILAR_LOOKUP_TASK))
      ? SimilarScopeSchema.parse(options)
      : null
  const albumLookup =
    options.task === SONOVAULT_ALBUM_LOOKUP_TASK
      ? SonovaultAlbumLookupParamsSchema.parse(options)
      : null
  const scopeItem: { id: string; mediaType: 'track' | 'album' } | null =
    options.task === ALBUM_ADMISSION_METADATA_TASK &&
    typeof options.albumId === 'string'
      ? { id: options.albumId, mediaType: 'album' }
      : options.task === SOUNDCHARTS_PLACEMENTS_TASK &&
          typeof options.itemId === 'string'
        ? { id: options.itemId, mediaType: 'track' }
        : similar
          ? { id: similar.itemId, mediaType: similar.kind }
          : trackSearch
            ? { id: trackSearch.trackId, mediaType: 'track' }
            : albumLookup
              ? { id: albumLookup.albumId, mediaType: 'album' }
              : null
  // A Sonovault lookup is one bulk request for up to 100 tracks.
  const lookupTracks =
    options.task === SONOVAULT_TRACK_LOOKUP_TASK
      ? SonovaultTrackLookupParamsSchema.parse({
          trackIds: options.trackIds,
          inputType: options.inputType,
        }).trackIds
      : options.task === LASTFM_TRACK_STATS_TASK
        ? LastfmTrackStatsParamsSchema.parse({ trackIds: options.trackIds })
            .trackIds
        : null
  return {
    id: jobId,
    provider,
    // A job run in the request is never queued, so no dispatcher can take it.
    status: inRequest ? 'running' : 'queued',
    startedAt: inRequest ? new Date() : null,
    scope: {
      mediaItemIds: lookupTracks ?? (scopeItem ? [scopeItem.id] : []),
      mediaType: lookupTracks
        ? 'track'
        : idPassKind === 'track'
          ? 'track'
          : scopeItem
            ? scopeItem.mediaType
            : nonMediaTask
              ? null
              : 'album',
      limit: 1,
    },
    options,
    confirmBroadRun: false,
    requestedByUserId: userId,
  }
}

async function insertTaskJob(
  tx: JobTransaction,
  provider: string,
  options: Record<string, JsonValue>,
  userId: string | null,
  message: string,
  inRequest = false,
): Promise<string> {
  const row = taskJobRow(provider, options, userId, inRequest)
  await tx.insert(scrapeJob).values(row)
  const jobId = row.id
  await logJob(jobId, 'info', message, {}, tx)
  return jobId
}

export async function insertAlbumAdmissionMetadataJob(
  tx: JobTransaction,
  albumId: string,
  userId: string | null,
) {
  return insertTaskJob(
    tx,
    LIBRARY_JOB_PROVIDER,
    {
      task: ALBUM_ADMISSION_METADATA_TASK,
      albumId,
      albumAdmission: { steps: [] },
    },
    userId,
    'Queued metadata for an album added to the library.',
  )
}

/** The capture ID remains stable across retries of the publishing import. */
export async function enqueueSpotifyPlaylistReconciliation(
  tx: JobTransaction,
  userId: string | null,
  input: { captureJobId: string; playlistId: string; playlistName: string },
) {
  const task = SPOTIFY_PLAYLIST_RECONCILIATION_TASK
  const row = taskJobRow(
    LIBRARY_JOB_PROVIDER,
    { task, ...input, groupKey: input.captureJobId },
    userId,
  )
  const id = `${task}:${input.captureJobId}`
  const [queued] = await tx
    .insert(scrapeJob)
    .values({ ...row, id })
    .onConflictDoNothing({ target: scrapeJob.id })
    .returning({ id: scrapeJob.id })
  if (queued) await logJob(id, 'info', 'Queued for library', {}, tx)
  return id
}

/** Queue explicit track matches with the normal task options and one write fence. */
export async function queueSelectedTrackSourceJobs(
  task: typeof SPOTIFY_TRACK_SEARCH_TASK | typeof TIDAL_TRACK_MATCH_TASK,
  ids: string[],
  userId: string,
  batchId: string,
) {
  const provider = task === SPOTIFY_TRACK_SEARCH_TASK ? 'spotify' : 'tidal'
  const plugin = await getScrapePlugin(provider)
  const safety = await getProviderSafety(provider)
  if (safety.halted || safety.cooldownUntil)
    throw providerSafetyRefusal(plugin, safety)
  if (!plugin)
    throw new ServerError({
      statusCode: 422,
      message: 'Provider is unavailable.',
    })
  if (task === SPOTIFY_TRACK_SEARCH_TASK)
    await prepareSpotifyCatalogTrackSearch(userId)
  const queued = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(614104)`)
    const activeId = sql<string>`${scrapeJob.options}->>'trackId'`
    const active = await tx
      .selectDistinct({ id: activeId })
      .from(scrapeJob)
      .where(
        and(
          eq(scrapeJob.provider, provider),
          inArray(scrapeJob.status, ['queued', 'running']),
          sql`${scrapeJob.options}->>'task' = ${task}`,
          sql`${activeId} = any(${sql.param(ids)}::text[])`,
        ),
      )
    const occupied = new Set(active.map(({ id }) => id))
    const selected = ids.filter((id) => !occupied.has(id))
    const options =
      task === SPOTIFY_TRACK_SEARCH_TASK
        ? await prepareBrowseSpotifyTrackSearch(tx, userId, selected)
        : await prepareBrowseTidalTrackMatch(tx, userId, selected)
    const jobs = options.map((option) => ({
      trackId: option.trackId,
      row: taskJobRow(
        provider,
        { task, ...option, batchId, browseSourceBatch: true },
        userId,
      ),
    }))
    for (let start = 0; start < jobs.length; start += 500) {
      const chunk = jobs.slice(start, start + 500)
      await tx.insert(scrapeJob).values(chunk.map(({ row }) => row))
      await tx.insert(scrapeJobLog).values(
        chunk.map(({ row }) => ({
          id: nanoid(),
          jobId: row.id,
          level: 'info',
          message: `Queued for ${provider}`,
        })),
      )
    }
    return jobs.map(({ row, trackId }) => ({
      id: row.id,
      targetIds: [trackId],
    }))
  })
  if (queued.length) await wakeJobProvider(provider)
  return queued
}

async function linkCreatedJobRetry(
  tx: JobTransaction,
  original: typeof scrapeJob.$inferSelect,
  retryJobId: string,
  userId: string | null,
  message: string,
): Promise<void> {
  const options: Record<string, JsonValue> = { retryJobId }
  if (original.status === 'failed' && !getJobDismissal(original.options))
    options.dismissal = { dismissedAt: new Date().toISOString(), userId }

  await tx
    .update(scrapeJob)
    .set({
      options: sql`${scrapeJob.options} || ${JSON.stringify(options)}::jsonb`,
    })
    .where(eq(scrapeJob.id, original.id))
  await logJob(original.id, 'info', message, { retryJobId }, tx)
}

/**
 * Queues a task job, or returns the one already queued or running. With
 * `retryOf`, a newly queued replacement links to the original and dismisses it if failed.
 * Unless `scheduled`, the request is the owner's and restarts a dispatcher
 * that stopped after errors; a cooldown or access halt still refuses it.
 */
export async function createTaskJob(
  task: string,
  userId: string | null,
  scheduling: {
    retryOf?: string
    skipExistingRetry?: boolean
    confirmRunning?: boolean
    scheduled?: boolean
    scheduledAt?: number
    taskOptions?: Record<string, JsonValue>
    skipActive?: boolean
    queueForBrowse?: boolean
    useCachedSoundchartsResult?: boolean
    /** Writes beside a newly inserted job, in its transaction. */
    onCreated?: (
      tx: JobTransaction,
      job: { id: string; options: Record<string, JsonValue> },
    ) => Promise<void>
  } = {},
): Promise<Job> {
  const definition = taskJobs.get(task)
  if (!definition)
    throw new ServerError({ statusCode: 422, message: 'Unknown job task' })
  if (task === SPOTIFY_PLAYLIST_RECONCILIATION_TASK && !scheduling.retryOf)
    throw new ServerError({
      statusCode: 422,
      message: 'Playlist links are queued when the playlist is saved.',
    })
  const input = { ...scheduling.taskOptions }
  if (scheduling.retryOf && task === PLAYLIST_OVERLAP_TASK)
    throw new ServerError({
      statusCode: 409,
      message:
        'Open Explore → Playlists on the playlist to confirm the remaining requests.',
    })
  if (scheduling.retryOf && input.playlistMatch)
    throw new ServerError({
      statusCode: 409,
      message: 'Check the cost again in Playlist Explore before matching.',
    })
  delete input.activity
  delete input.providerReplaySteps
  if (task === SPOTIFY_SAVED_ALBUM_TASK && scheduling.retryOf) {
    // A failed scan may reflect a changed library. The new scan begins with a
    // fresh total and album order while its already saved pages stay available.
    delete input.checkpoint
    delete input.progress
  }
  if (
    task === SPOTIFY_SAVED_ALBUM_TASK &&
    input.autoImportSince !== undefined &&
    !scheduling.scheduled &&
    !scheduling.retryOf
  )
    throw new ServerError({
      statusCode: 422,
      message: 'Automatic Spotify scans are queued by the schedule.',
    })
  const provider = taskProvider(definition, input)
  if (!provider)
    throw new ServerError({ statusCode: 422, message: 'Invalid task provider' })
  const plugin = await getScrapePlugin(provider)
  if (!definition.local) {
    const safety = await getProviderSafety(provider)
    if (safety.halted || safety.cooldownUntil)
      throw providerSafetyRefusal(plugin, safety)
  }
  const prepared = await definition.prepare(userId, input)
  const inRequest =
    definition.runsInRequest ??
    (plugin?.manifest.runsInRequest === true &&
      !(scheduling.queueForBrowse === true && task === TIDAL_TRACK_MATCH_TASK))
  const trackSearch =
    task === SPOTIFY_TRACK_SEARCH_TASK
      ? SpotifyTrackSearchParamsSchema.parse(prepared)
      : null
  const artistId =
    task === ARTIST_ENRICHMENT_TASK && typeof prepared.artistId === 'string'
      ? prepared.artistId
      : null
  const batchId = scheduling.taskOptions?.batchId
  const dispatchPriority = taskDispatchPriority.get(task)
  const taskOptions: Record<string, JsonValue> = {
    ...prepared,
    ...(typeof batchId === 'string' ? { batchId } : {}),
    ...(dispatchPriority ? { dispatchPriority } : {}),
    ...(scheduling.queueForBrowse ? { browseSourceBatch: true } : {}),
  }

  let created = false
  const jobId = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(614104)`)
    if (artistId && !prepared.verifySnapshotId)
      await requireMatchAvailable(tx, 'artist', provider, [artistId])
    let original: typeof scrapeJob.$inferSelect | undefined
    if (scheduling.retryOf) {
      const [job] = await tx
        .select()
        .from(scrapeJob)
        .where(eq(scrapeJob.id, scheduling.retryOf))
        .for('update')
      if (
        !job ||
        job.provider !== provider ||
        getJobTask(job.options) !== task ||
        (artistId !== null && job.options.artistId !== artistId)
      )
        throw new ServerError({ statusCode: 404, message: 'Job not found' })
      original = job
      if (typeof original.options.retryJobId === 'string') {
        const [previous] = await tx
          .select({ id: scrapeJob.id })
          .from(scrapeJob)
          .where(eq(scrapeJob.id, original.options.retryJobId))
        if (previous) {
          if (scheduling.skipExistingRetry)
            throw new ServerError({
              statusCode: 409,
              message: 'Job already retried',
            })
          return previous.id
        }
      }
      if (
        !isRetryableJobStatus(original.status) ||
        (original.status === 'running' && !scheduling.confirmRunning)
      )
        throw new ServerError({
          statusCode: 409,
          message: 'Job is not retryable',
        })
      if (original.status === 'running')
        await cancelActiveJobsInTransaction(
          tx,
          [original.id],
          userId,
          'running',
        )
    }
    // The indexed artist ID is also stored on jobs without a group key.
    const groupTarget =
      task === SOUNDCHARTS_PLACEMENTS_TASK
        ? soundchartsPlacementJobSubject(prepared)
        : typeof prepared.groupKey === 'string'
          ? sql`${scrapeJob.options}->>'groupKey' = ${prepared.groupKey}`
          : undefined
    const activeTarget =
      artistId === null
        ? and(sql`${scrapeJob.options}->>'task' = ${task}`, groupTarget)
        : sql`${scrapeJob.options}->>'task' = ${sql.raw(`'${ARTIST_ENRICHMENT_TASK}'`)}
            and ${scrapeJob.options}->>'artistId' = ${artistId}`
    const [active] = await tx
      .select({
        id: scrapeJob.id,
        status: scrapeJob.status,
        options: scrapeJob.options,
      })
      .from(scrapeJob)
      .where(
        and(
          task === SPOTIFY_PLAYLIST_IMPORT_TASK
            ? inArray(scrapeJob.provider, ['spotify', LIBRARY_JOB_PROVIDER])
            : eq(scrapeJob.provider, provider),
          inArray(scrapeJob.status, ['queued', 'running']),
          activeTarget,
        ),
      )
      .limit(1)
    // A job queued before the provider ran in the request runs now instead.
    if (inRequest && active?.status === 'queued' && !scheduling.retryOf)
      return active.id
    // A search that finished before the active read has already updated freshness.
    if (trackSearch)
      await validateQueuedSpotifyTrackSearch(tx, {
        trackId: trackSearch.trackId,
        userId,
        batchId: typeof batchId === 'string' ? batchId : undefined,
        retryOf: original?.id,
        freshness: original
          ? undefined
          : SpotifyTrackSearchFreshnessSchema.optional().parse(input.freshness),
      })
    if (
      scheduling.queueForBrowse &&
      (task === LASTFM_TRACK_STATS_TASK ||
        task === SONOVAULT_TRACK_LOOKUP_TASK) &&
      Array.isArray(prepared.trackIds)
    ) {
      const [overlap] = await tx
        .select({ id: scrapeJob.id })
        .from(scrapeJob)
        .where(
          and(
            eq(scrapeJob.provider, provider),
            inArray(scrapeJob.status, ['queued', 'running']),
            sql`${scrapeJob.options}->>'task' = ${task}`,
            sql`${scrapeJob.options}->'trackIds' ?| ${sql.param(prepared.trackIds)}::text[]`,
          ),
        )
        .limit(1)
      if (overlap)
        throw new ServerError({
          statusCode: 409,
          message: 'Part of the selection already has active work.',
        })
    }
    // If a sibling finished before the active-job read, its profile is visible
    // here. If it is still active, the branch below won't enqueue a second job.
    if (original && artistId !== null) {
      const [newerProfile] = await tx
        .select({ id: artistProviderSnapshot.id })
        .from(artistProviderCurrentState)
        .innerJoin(
          artistProviderSnapshot,
          eq(
            artistProviderSnapshot.id,
            artistProviderCurrentState.latestSnapshotId,
          ),
        )
        .where(
          and(
            eq(artistProviderCurrentState.artistId, artistId),
            eq(artistProviderCurrentState.provider, provider),
            sql`${artistProviderSnapshot.createdAt} > (
            select ${scrapeJob.createdAt} from ${scrapeJob} where ${scrapeJob.id} = ${original.id}
          )`,
          ),
        )
      if (newerProfile)
        throw new ServerError({
          statusCode: 409,
          message: 'A newer artist profile has already been saved.',
        })
    }
    if (active) {
      if (
        task === PLAYLIST_OVERLAP_TASK &&
        active.options.confirmation !== prepared.confirmation
      )
        throw new ServerError({
          statusCode: 409,
          message:
            'A different Spotify playlist search or refresh is already running for this playlist. Wait for it to finish before confirming another.',
        })
      if (
        task === ARTIST_ENRICHMENT_TASK &&
        ((prepared.verifySnapshotId ?? null) !==
          (active.options.verifySnapshotId ?? null) ||
          (typeof prepared.providerArtistId === 'string' &&
            prepared.providerArtistId !== active.options.providerArtistId))
      )
        throw new ServerError({
          statusCode: 409,
          message:
            'An artist enrichment job for this provider is already queued or running.',
        })
      if (scheduling.skipActive)
        throw new ServerError({
          statusCode: 409,
          message: 'Search is already queued or running.',
        })
      if (
        original &&
        task === SPOTIFY_SAVED_ALBUM_TASK &&
        (prepared.autoImportSince ?? null) !==
          (active.options.autoImportSince ?? null)
      )
        throw new ServerError({
          statusCode: 409,
          message: 'Another Spotify saved album scan is already active.',
        })
      if (scheduling.retryOf && typeof prepared.groupKey === 'string') {
        await tx
          .update(scrapeJob)
          .set({
            options: sql`${scrapeJob.options} || ${JSON.stringify({ retryJobId: active.id })}::jsonb`,
          })
          .where(eq(scrapeJob.id, scheduling.retryOf))
        await logJob(
          scheduling.retryOf,
          'info',
          'The same job is already active.',
          { retryJobId: active.id },
          tx,
        )
      }
      return active.id
    }
    if (artistId !== null && typeof prepared.verifySnapshotId === 'string') {
      const target = await loadArtistProviderTarget(artistId, provider, tx)
      if (target?.snapshotId !== prepared.verifySnapshotId)
        throw new ServerError({
          statusCode: 409,
          message: 'The artist snapshot is no longer current.',
        })
    }
    // A second open can arrive after the first job has already published its
    // result. Reuse that completed job under the same enqueue lock.
    if (
      scheduling.useCachedSoundchartsResult &&
      (task === SOUNDCHARTS_PLACEMENTS_TASK ||
        task === SPOTIFY_LISTING_TASK ||
        task === SOUNDCHARTS_SNAPSHOT_TASK)
    ) {
      const [recent] = await tx
        .select({ id: scrapeJob.id })
        .from(scrapeJob)
        .where(
          and(
            eq(scrapeJob.provider, provider),
            eq(scrapeJob.status, 'succeeded'),
            sql`${scrapeJob.options}->>'task' = ${task}`,
            groupTarget,
            sql`${scrapeJob.finishedAt} > ${new Date(Date.now() - SOUNDCHARTS_CACHE_MS).toISOString()}::timestamptz`,
          ),
        )
        .orderBy(desc(scrapeJob.finishedAt))
        .limit(1)
      if (recent) return recent.id
    }
    if (
      task === SPOTIFY_SAVED_ALBUM_TASK &&
      scheduling.scheduled &&
      userId &&
      typeof prepared.autoImportSince === 'string'
    )
      await assertSpotifySavedAlbumScheduleDue(
        tx,
        userId,
        prepared.autoImportSince,
        scheduling.scheduledAt ?? Date.now(),
      )
    if (
      task === ALBUM_COLLECTION_SCAN_TASK &&
      original &&
      original.options.collectionId === prepared.collectionId &&
      original.options.externalId === prepared.externalId &&
      typeof original.options.scanId === 'string'
    )
      taskOptions.scanId = original.options.scanId
    const id = await insertTaskJob(
      tx,
      provider,
      {
        task,
        ...taskOptions,
        ...(original ? { retryOf: original.id } : {}),
      },
      userId,
      inRequest
        ? `Running for ${provider} in the request`
        : `Queued for ${provider}`,
      inRequest,
    )
    if (original)
      await linkCreatedJobRetry(
        tx,
        original,
        id,
        userId,
        'Queued again as a new job.',
      )
    await scheduling.onCreated?.(tx, { id, options: taskOptions })
    created = true
    return id
  })
  if (inRequest && plugin) return runJobInRequest(jobId, plugin, created)
  else if (!scheduling.scheduled) await resumeJobProvider(provider)
  else if (created) await wakeJobProvider(provider)
  const job = await getJobRecord(jobId)
  if (!job)
    throw new ServerError({ statusCode: 500, message: 'Failed to create job' })
  return job
}

/**
 * Runs a job of a provider that runs in the request (`runsInRequest`) now,
 * through the request gate, and returns it finished. A new job was inserted
 * running; a job queued earlier is claimed first. A job running elsewhere is
 * returned as it is. Refused with a 429 when a cooldown or busy slot stopped
 * it; the finished job keeps the failure and any responses.
 */
async function runJobInRequest(
  jobId: string,
  plugin: MediaProviderPlugin,
  created: boolean,
): Promise<Job> {
  const job = await db.query.scrapeJob.findFirst({
    where: (table, operators) => operators.eq(table.id, jobId),
    with: { items: true },
  })
  if (!job)
    throw new ServerError({ statusCode: 500, message: 'Failed to create job' })
  const execution: ProviderExecution = {
    failures: 0,
    stopped: false,
    maxSlotWaitMs: IN_REQUEST_SLOT_WAIT_MS,
  }
  if (job.status === 'queued') await processJob(job, plugin, execution)
  else if (created && job.status === 'running')
    await runClaimedJob(job, plugin, execution)
  if (execution.rateLimitedUntil !== undefined)
    throw rateLimitedInRequest(
      plugin.manifest.displayName,
      execution.rateLimitedUntil,
    )
  const finished = await getJobRecord(jobId)
  if (!finished)
    throw new ServerError({ statusCode: 500, message: 'Failed to create job' })
  return finished
}

async function processTaskJob(
  nextJob: NonNullable<Awaited<ReturnType<typeof nextQueuedJob>>>,
  task: string,
  plugin: MediaProviderPlugin | null,
  execution: ProviderExecution,
  control?: QueuedJobExecution,
): Promise<void> {
  const definition = taskJobs.get(task)
  const sameJob = definition?.continueSameJob === true
  const withOwnedJob: typeof withRunningJob = async (jobId, write, lock) => {
    // Recovery can be holding the dispatcher lock while waiting for this row.
    // Read this delivery's lease first, then check it around writes under the row lock.
    const deadline = await getDispatchDeadline(control)
    return withRunningJob(
      jobId,
      async (tx, job) => {
        assertDispatchLease(deadline, execution)
        await write(tx, job)
        assertDispatchLease(deadline, execution)
      },
      lock,
    )
  }
  const withCurrentJob = sameJob ? withOwnedJob : withRunningJob
  const { activity, activeStage } = jobActivityWriter(
    nextJob.id,
    withCurrentJob,
  )
  const finish = async (
    status: 'succeeded' | 'failed' | 'cancelled',
    level: 'info' | 'warn' | 'error',
    message: string,
    metadata: Record<string, JsonValue> = {},
    write?: (tx: JobTransaction) => Promise<void>,
    measurePersistence = false,
  ) => {
    const saved = await withCurrentJob(nextJob.id, async (tx, job) => {
      const resultMetadata = { ...metadata, ...retryResponseLogData() }
      const logId = await saveTaskJobEnd(
        tx,
        job,
        status,
        level,
        message,
        resultMetadata,
      )
      await write?.(tx)
      if (measurePersistence) {
        // Result handlers can read the succeeded job and its diagnostics in
        // this transaction. Publish the final timing with those same results.
        const savedAt = new Date()
        await tx
          .update(scrapeJob)
          .set({ finishedAt: savedAt, updatedAt: savedAt })
          .where(eq(scrapeJob.id, nextJob.id))
        await tx
          .update(scrapeJobLog)
          .set({
            metadata: {
              ...resultMetadata,
              ...jobActivityEnding(job.options, savedAt),
            },
          })
          .where(eq(scrapeJobLog.id, logId))
      }
    })
    if (saved && status === 'failed')
      writeRequestLog({
        event: 'job.activity',
        outcome: 'failed',
        stage: activeStage() ?? 'Loading job handler',
      })
    return saved
  }

  if (
    task === SPOTIFY_PLAYLIST_ADD_TRACK_TASK ||
    task === SPOTIFY_PLAYLIST_ADD_ALBUM_TASK
  ) {
    await finish(
      'failed',
      'error',
      'This addition job was retired. Sync the playlist to check its contents before adding again.',
    )
    return
  }
  if (
    !definition ||
    !plugin ||
    taskProvider(definition, nextJob.options) !== nextJob.provider ||
    (task === ARTIST_ENRICHMENT_TASK && nextJob.items.length !== 0)
  ) {
    await finish('failed', 'error', 'No handler is loaded for this job task.')
    return
  }
  if (!sameJob || nextJob.startedAt === null)
    await withCurrentJob(nextJob.id, (tx) =>
      logJob(nextJob.id, 'info', `Started job for ${nextJob.provider}`, {}, tx),
    )
  const stoppedMessage =
    'Stopped to protect provider limits. No retry scheduled.'
  const assertActive = async () => {
    const job = await db.query.scrapeJob.findFirst({
      where: (table, operators) => operators.eq(table.id, nextJob.id),
      columns: { status: true },
    })
    if (job?.status !== 'running') throw new Error('Job is no longer running')
    if (sameJob)
      assertDispatchLease(await getDispatchDeadline(control), execution)
    if (execution.stopped || execution.ownsWorker?.() === false)
      throw new Error(stoppedMessage)
    if (sameJob || !control) return
    let active: boolean
    try {
      active = await control.canContinue()
    } catch (cause) {
      throw new JobExecutionControlError('Cloud job ownership check failed', {
        cause,
      })
    }
    if (!active) {
      execution.stopped = true
      throw new Error(stoppedMessage)
    }
  }
  const saveProgress = async (tx: JobTransaction, progress: JobProgress) => {
    const value = JSON.stringify({
      progress: JobProgressSchema.parse(progress),
    })
    await tx
      .update(scrapeJob)
      .set({
        options: sql`${scrapeJob.options} || ${value}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(scrapeJob.id, nextJob.id))
  }
  const checkpoint = async <T>(
    write: (tx: JobTransaction) => Promise<T>,
    progress?: JobProgress,
  ): Promise<T> => {
    let saved: { value: T } | undefined
    await withOwnedJob(nextJob.id, async (tx) => {
      if (execution.stopped) throw new Error(stoppedMessage)
      saved = { value: await write(tx) }
      if (progress) await saveProgress(tx, progress)
    })
    if (!saved) throw new Error('Job is no longer running')
    return saved.value
  }

  let handlerThrew = false
  const result = await definition
    .run(
      {
        jobId: nextJob.id,
        requestedByUserId: nextJob.requestedByUserId,
        checkpoint,
        ...(execution.maxSlotWaitMs === undefined
          ? {}
          : { maxSlotWaitMs: execution.maxSlotWaitMs }),
        assertActive,
        activity,
        isActive: async () => {
          try {
            await assertActive()
            return true
          } catch (error) {
            if (error instanceof JobExecutionControlError) throw error
            return false
          }
        },
        log: async (level, message) => {
          await withCurrentJob(nextJob.id, (tx) =>
            logJob(nextJob.id, level, message, {}, tx),
          )
        },
        progress: async (progress) => {
          await withCurrentJob(nextJob.id, (tx) => saveProgress(tx, progress))
        },
      },
      nextJob.options,
    )
    .catch((error: unknown): TaskJobResult => {
      if (error instanceof JobExecutionControlError) throw error
      handlerThrew = true
      return { outcome: 'failed', error }
    })

  if (result.outcome === 'checkpoint-complete' || result.outcome === 'saving')
    return
  if (result.outcome === 'stopped') {
    // A user cancellation has already closed the job; this covers a dispatcher stop.
    await finish('cancelled', 'warn', result.stoppedMessage ?? stoppedMessage)
    return
  }
  const fail = async (
    error: unknown,
    metadata: Record<string, JsonValue> = {},
    classification?: TaskJobResult['failureClassification'],
    localFailure = false,
  ) => {
    noteRateLimit(execution, error)
    const providerSecrets = await db.query.providerSecret.findMany({
      where: (table, operators) =>
        operators.eq(table.provider, plugin.manifest.id),
    })
    const credentials = jobLogSecrets(
      resolveProviderSecrets(
        plugin.manifest.id,
        providerSecrets,
        plugin.manifest.secrets,
      ),
    )
    const details = jobErrorDetails(error, credentials)
    const shouldCountFailure =
      !localFailure &&
      !classification &&
      !usedOnlySavedResponses(plugin.manifest.id) &&
      !(error instanceof ProviderResponseStorageError)
    const evidence = providerResponseEvidence(error, credentials)
    const diagnostics = Array.isArray(metadata.diagnostics)
      ? [...metadata.diagnostics, ...evidence]
      : evidence
    const handled = await finish(
      'failed',
      'error',
      `${details.name}: ${details.message}`.slice(0, 1000),
      {
        ...metadata,
        error: details,
        ...(diagnostics.length ? { diagnostics } : {}),
        ...(classification ? { classification } : {}),
      },
      async (tx) => {
        if (!shouldCountFailure) return
        execution.failures += 1
        const safety = await getProviderSafety(plugin.manifest.id)
        if (
          execution.failures >= MAX_CONSECUTIVE_PROVIDER_FAILURES ||
          safety.halted ||
          safety.cooldownUntil ||
          safety.consecutiveFailures >= MAX_CONSECUTIVE_PROVIDER_FAILURES
        ) {
          execution.stopped = true
          await logJob(
            nextJob.id,
            'warn',
            'Provider dispatch paused after errors or cooldown. No automatic retry scheduled.',
            {},
            tx,
          )
        }
      },
    )
    if (handled && shouldCountFailure)
      await control?.recordOutcome(execution.stopped ? 'stopped' : 'failure')
  }
  if (result.outcome === 'failed') {
    if (result.error instanceof JobExecutionControlError) throw result.error
    await fail(
      result.error,
      result.metadata,
      result.failureClassification,
      handlerThrew,
    )
    return
  }
  if (result.outcome === 'continue' && sameJob) {
    if (execution.stopped) {
      await finish('cancelled', 'warn', stoppedMessage)
      return
    }
    const queued = await withOwnedJob(nextJob.id, async (tx) => {
      await tx
        .update(scrapeJob)
        .set({ status: 'queued', updatedAt: new Date() })
        .where(eq(scrapeJob.id, nextJob.id))
    })
    if (queued && result.noProviderRequests === false) {
      execution.failures = 0
      await control?.recordOutcome('success')
    }
    // The hosted slot finish wakes the coordinator. The local dispatcher
    // refills its active set after this invocation returns.
    return
  }

  let continued = false
  if (result.persist) await activity('Saving job results')
  const saved = await finish(
    'succeeded',
    'info',
    result.message ?? 'Queued the next job to continue.',
    result.metadata ?? {},
    async (tx) => {
      if (result.options)
        await tx
          .update(scrapeJob)
          .set({
            options: sql`${scrapeJob.options} || ${JSON.stringify(result.options)}::jsonb`,
          })
          .where(eq(scrapeJob.id, nextJob.id))
      await result.persist?.(tx)
      if (result.outcome !== 'continue') return
      const nextJobId = await insertTaskJob(
        tx,
        nextJob.provider,
        { ...result.nextOptions, task, continues: nextJob.id },
        nextJob.requestedByUserId,
        `Continues job ${nextJob.id}`,
      )
      await logJob(
        nextJob.id,
        'info',
        'Queued the next job to continue.',
        { nextJobId },
        tx,
      )
      continued = true
    },
    result.persist !== undefined,
  ).catch(async (error: unknown) => {
    if (error instanceof JobExecutionControlError) throw error
    if (!result.persist) throw error
    await fail(
      new Error('Could not save the job result.', { cause: error }),
      {},
      undefined,
      true,
    )
    return false
  })
  if (!saved) return
  if (!result.noProviderRequests && !usedOnlySavedResponses(nextJob.provider)) {
    if (!execution.stopped) execution.failures = 0
    await control?.recordOutcome('success')
  }
  if (continued) await wakeJobProvider(nextJob.provider)
}

export async function requireMediaJobProviderSafety(
  plugin: MediaProviderPlugin,
  deferUntilReady: boolean,
  database: Pick<typeof db, 'select'> = db,
) {
  const safety = await getProviderSafety(plugin.manifest.id, database)
  if (
    safety.halted ||
    (safety.cooldownUntil &&
      (plugin.manifest.runsInRequest ||
        !deferUntilReady ||
        safety.consecutiveFailures >= MAX_CONSECUTIVE_PROVIDER_FAILURES))
  )
    throw providerSafetyRefusal(plugin, safety)
}

function activeMediaJobs(
  tx: Pick<JobTransaction, 'select'>,
  provider: string,
  mediaItemIds: string[],
) {
  return tx
    .select({
      jobId: scrapeJob.id,
      status: scrapeJob.status,
      mediaItemId: scrapeJobItem.mediaItemId,
    })
    .from(scrapeJobItem)
    .innerJoin(scrapeJob, eq(scrapeJob.id, scrapeJobItem.jobId))
    .where(
      and(
        eq(scrapeJobItem.provider, provider),
        sql`${scrapeJobItem.mediaItemId} = any(${sql.param(mediaItemIds)}::text[])`,
        inArray(scrapeJobItem.status, ['queued', 'running']),
        inArray(scrapeJob.status, ['queued', 'running']),
      ),
    )
}

type NewMediaJob = {
  id: string
  provider: string
  scope: {
    mediaItemIds: string[]
    mediaType: 'album' | 'film' | null
    limit: number
  }
  options: Job['options']
  requestedByUserId: string | null
  confirmBroadRun: boolean
}

export async function insertMediaJobs(
  tx: JobTransaction,
  jobs: NewMediaJob[],
  inRequest: boolean,
) {
  const status = inRequest ? 'running' : 'queued'
  for (let index = 0; index < jobs.length; index += 500) {
    const group = jobs.slice(index, index + 500)
    await tx.insert(scrapeJob).values(
      group.map((job): typeof scrapeJob.$inferInsert => ({
        ...job,
        status,
        startedAt: inRequest ? new Date() : null,
      })),
    )
    await tx.insert(scrapeJobItem).values(
      group.flatMap(({ id, provider, scope }) =>
        scope.mediaItemIds.map(
          (mediaItemId): typeof scrapeJobItem.$inferInsert => ({
            id: nanoid(),
            jobId: id,
            mediaItemId,
            provider,
            status: 'queued',
            attemptCount: 0,
            payload: {},
          }),
        ),
      ),
    )
    await tx.insert(scrapeJobLog).values(
      group.map(({ id, provider, scope }) => ({
        id: nanoid(),
        jobId: id,
        level: 'info',
        message: inRequest
          ? `Running ${scope.mediaItemIds.length} item(s) for ${provider} in the request`
          : `Queued ${scope.mediaItemIds.length} item(s) for ${provider}`,
        metadata: {},
      })),
    )
  }
}

export async function enqueueAlbumAdmissionLookup(
  tx: JobTransaction,
  context: Pick<TaskJobContext, 'jobId' | 'requestedByUserId'>,
  albumId: string,
  provider: z.infer<typeof AlbumAdmissionProviderSchema>,
  address: z.infer<typeof AlbumAdmissionAddressSchema>,
): Promise<{ id: string } | { message: string }> {
  const plugin = await getScrapePlugin(provider)
  if (
    !plugin?.scrapeMediaItem ||
    !plugin.manifest.mediaTypes.includes('album') ||
    (plugin.manifest.localWorkerRequired && env.RUNTIME_KIND !== 'cloudflare')
  )
    return { message: 'Provider is unavailable.' }
  const secrets = await tx.query.providerSecret.findMany({
    where: (table, operators) => operators.eq(table.provider, provider),
  })
  if (
    plugin.manifest.secrets.some(
      (field) =>
        field.required &&
        !isProviderSecretConfigured(
          provider,
          field.key,
          secrets,
          plugin.manifest.secrets,
        ),
    )
  )
    return { message: 'Provider credentials are missing.' }
  try {
    await requireMediaJobProviderSafety(plugin, true, tx)
    await requireMatchAvailable(tx, 'media', provider, [albumId])
  } catch (error) {
    if (!(error instanceof ServerError)) throw error
    return { message: error.response.message }
  }
  await tx.execute(sql`select pg_advisory_xact_lock(614104)`)
  const [active] = await activeMediaJobs(tx, provider, [albumId]).limit(1)
  if (active) return { id: active.jobId }
  const id = nanoid()
  await insertMediaJobs(
    tx,
    [
      {
        id,
        provider,
        scope: { mediaItemIds: [albumId], mediaType: 'album', limit: 1 },
        options: {
          batchId: context.jobId,
          albumAdmissionJobId: context.jobId,
          albumAdmissionAddress: address,
          ...(provider === 'serply' && {
            verifiedRymReleaseUrl: address.externalId,
          }),
          ...(provider === 'spotify' &&
            address.referenceType === 'album' && {
              spotifyAlbumReference: address.externalId,
            }),
        },
        requestedByUserId: context.requestedByUserId,
        confirmBroadRun: false,
      },
    ],
    false,
  )
  return { id }
}

export async function queueSpotifyAlbumLookupJobs(
  input: {
    collectionId: string
    batchId: string
    expectedCount: number
    requestKey: string
  },
  userId: string | null,
  resolveSelection: (tx: JobTransaction) => Promise<string[]>,
) {
  const provider = 'spotify'
  const { collectionId, batchId, expectedCount, requestKey } = input
  const plugin = await getScrapePlugin(provider)
  if (
    !plugin?.scrapeMediaItem ||
    !plugin.manifest.mediaTypes.includes('album') ||
    plugin.manifest.runsInRequest
  )
    throw new ServerError({
      statusCode: 422,
      message: 'Spotify album lookup is unavailable',
    })

  const receipt = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(614104)`)
    const [previous] = await tx
      .select({
        count: sql<number>`count(*)::int`,
        matches: sql<boolean>`bool_and(
          ${scrapeJob.provider} = ${provider}
          and ${scrapeJob.requestedByUserId} is not distinct from ${userId}
          and ${scrapeJob.options}->>'collectionId' is not distinct from ${collectionId}
          and ${scrapeJob.options}->>'collectionSpotifyRequestKey' is not distinct from ${requestKey}
        )`,
      })
      .from(scrapeJob)
      .where(
        and(
          sql`${scrapeJob.options}->>'batchId' = ${batchId}`,
          sql`${scrapeJob.options}->>'retryOf' is null`,
        ),
      )
    if (previous?.count) {
      if (!previous.matches)
        throw new ServerError({
          statusCode: 409,
          message: 'This batch belongs to another selection.',
        })
      return { queued: previous.count, warnings: [] }
    }

    const selected = await resolveSelection(tx)
    const unavailable = await unavailableMatches(
      tx,
      'album',
      provider,
      selected,
    )
    const ids = selected.filter((id) => !unavailable.has(id))
    const secrets = await tx.query.providerSecret.findMany({
      where: (table, operators) => operators.eq(table.provider, provider),
    })
    if (
      plugin.manifest.secrets.some(
        (field) =>
          field.required &&
          !isProviderSecretConfigured(
            provider,
            field.key,
            secrets,
            plugin.manifest.secrets,
          ),
      )
    )
      return {
        queued: 0,
        warnings: [
          'Spotify credentials are missing. Configure them in Providers.',
        ],
      }
    await requireMediaJobProviderSafety(plugin, true, tx)
    const albums = await tx.query.mediaItem.findMany({
      columns: { id: true, title: true },
      where: (table, { and, eq }) =>
        and(
          eq(table.mediaType, 'album'),
          sql`${table.id} = any(${sql.param(ids)}::text[])`,
        ),
      with: {
        providerReferences: {
          columns: {
            provider: true,
            referenceType: true,
            externalId: true,
            metadata: true,
          },
          where: (table, { and, eq, inArray, or }) =>
            or(
              inArray(table.referenceType, ['upc', 'ean']),
              and(
                eq(table.provider, 'musicbrainz-core'),
                eq(table.referenceType, 'spotify-album'),
              ),
            ),
        },
        credits: {
          columns: {},
          where: (table, { eq }) => eq(table.role, 'artist'),
          with: { artist: { columns: { name: true } } },
        },
      },
    })
    const active = new Set(
      (await activeMediaJobs(tx, provider, ids)).map(
        ({ mediaItemId }) => mediaItemId,
      ),
    )
    const jobs = albums.flatMap<NewMediaJob>((item) => {
      if (
        active.has(item.id) ||
        !canIdentifyMedia(plugin.manifest, {
          ...item,
          mediaType: 'album',
          artists: item.credits.map(({ artist }) => artist.name),
          providerReferences: item.providerReferences.filter(
            isAcceptedAlbumReference,
          ),
        })
      )
        return []
      return [
        {
          id: nanoid(),
          provider,
          scope: { mediaType: 'album', mediaItemIds: [item.id], limit: 1 },
          options: {
            batchId,
            collectionId,
            collectionSpotifyLookup: true,
            collectionSpotifyRequestKey: requestKey,
          },
          requestedByUserId: userId,
          confirmBroadRun: false,
        },
      ]
    })
    await insertMediaJobs(tx, jobs, false)
    return { queued: jobs.length, warnings: [] }
  })
  if (receipt.queued) await wakeJobProvider(provider)
  const skipped = expectedCount - receipt.queued
  const warnings =
    skipped && !receipt.warnings.length
      ? [
          'Albums with active Spotify work or missing lookup details were skipped.',
        ]
      : receipt.warnings
  return { batchId, queued: receipt.queued, skipped, warnings }
}

async function mediaJobTargets(
  database: Pick<typeof db, 'query'>,
  plugin: MediaProviderPlugin,
  ids: string[],
  force = false,
) {
  const selectedItems = (
    await database.query.mediaItem.findMany({
      where: (table, operators) => operators.inArray(table.id, ids),
      with: {
        album: { columns: { spotifyUrl: true } },
        providerReferences: true,
        credits: { with: { artist: true } },
      },
    })
  ).flatMap((item) => {
    const mediaType = scrapeMediaType(item.mediaType)
    return mediaType ? [{ ...item, mediaType }] : []
  })
  const spotifyHints = await readAlbumSpotifyUrlHints(
    plugin.manifest.id === 'spotify' ||
      (plugin.manifest.id === 'tidal' && !force)
      ? selectedItems.flatMap((item) =>
          item.mediaType === 'album' && item.album?.spotifyUrl
            ? [
                {
                  id: item.id,
                  spotifyUrl: item.album.spotifyUrl,
                  references: item.providerReferences,
                },
              ]
            : [],
        )
      : [],
  )
  return selectedItems.map((item) => {
    const hint = spotifyHints.get(item.id)
    return {
      id: item.id,
      mediaType: item.mediaType,
      identifiable: canIdentifyMedia(plugin.manifest, {
        ...item,
        artists: item.credits
          .filter((credit) => credit.role === 'artist')
          .map((credit) => credit.artist.name),
        providerReferences: hint
          ? [...item.providerReferences, hint]
          : item.providerReferences,
      }),
    }
  })
}

export async function eligibleSelectedMediaSourceIds(
  plugin: MediaProviderPlugin,
  mediaType: 'album' | 'film',
  ids: string[],
  database: Pick<typeof db, 'query' | 'select'> = db,
) {
  if (!ids.length || !supportsSelectedMediaJobs(plugin, mediaType)) return []
  if (mediaType === 'film')
    return (
      await database
        .select({ id: mediaItem.id })
        .from(mediaItem)
        .where(
          and(
            inArray(mediaItem.id, ids),
            eq(mediaItem.mediaType, 'film'),
            filmSourceEligibility(sql`${mediaItem.id}`, plugin),
          ),
        )
    ).map(({ id }) => id)
  const [targets, active, unavailable] = await Promise.all([
    mediaJobTargets(database, plugin, ids),
    activeMediaJobs(database, plugin.manifest.id, ids),
    unavailableMatches(database, mediaType, plugin.manifest.id, ids),
  ])
  const occupied = new Set(active.map(({ mediaItemId }) => mediaItemId))
  return targets
    .filter(
      (item) =>
        item.mediaType === mediaType &&
        item.identifiable &&
        !unavailable.has(item.id) &&
        !occupied.has(item.id),
    )
    .map(({ id }) => id)
}

/** A confirmed Browse action queues one bounded media job per reviewed ID. */
export async function queueSelectedMediaSourceJobs(
  plugin: MediaProviderPlugin,
  mediaType: 'album' | 'film',
  ids: string[],
  userId: string,
  batchId: string,
) {
  await requireMediaJobProviderSafety(plugin, false)
  const jobs = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(614104)`)
    const eligible = new Set(
      await eligibleSelectedMediaSourceIds(plugin, mediaType, ids, tx),
    )
    const selected = ids.filter((id) => eligible.has(id))
    const jobs = selected.map(
      (mediaItemId): NewMediaJob => ({
        id: nanoid(),
        provider: plugin.manifest.id,
        scope: { mediaItemIds: [mediaItemId], mediaType, limit: 1 },
        options: { batchId, browseSourceBatch: true },
        confirmBroadRun: true,
        requestedByUserId: userId,
      }),
    )
    await insertMediaJobs(tx, jobs, false)
    return jobs.map(({ id, scope }) => ({ id, targetIds: scope.mediaItemIds }))
  })
  if (jobs.length) await wakeJobProvider(plugin.manifest.id)
  return jobs
}

export async function createJob(
  input: CreateJobInput,
  userId: string | null,
  scheduling: {
    deferUntilReady?: boolean
    retryOf?: string
    skipExistingRetry?: boolean
    confirmRunning?: boolean
    confirmation?: AlbumAdmissionConfirmation
  } = {},
): Promise<Job> {
  const parsedInput = CreateJobSchema.parse(input)
  if (parsedInput.options.task === ALBUM_ADMISSION_METADATA_TASK)
    throw new ServerError({
      statusCode: 422,
      message: 'Add the album to the library to start automatic metadata.',
    })
  if (parsedInput.options.task === ALBUM_COLLECTION_SCAN_TASK)
    throw new ServerError({
      statusCode: 422,
      message: 'Queue this scan from its collection.',
    })
  if (parsedInput.options.task === SPOTIFY_SAVED_ALBUM_TASK)
    throw new ServerError({
      statusCode: 422,
      message: 'Queue this scan from Spotify Saved Albums.',
    })
  const options = { ...parsedInput.options }
  delete options.collectionBatchPaused
  delete options.activity
  delete options.albumAdmission
  delete options.albumAdmissionJobId
  delete options.albumAdmissionAddress
  // Only the retry action establishes the two-way link to earlier evidence.
  delete options.retryJobId
  if (scheduling.retryOf) options.retryOf = scheduling.retryOf
  else delete options.retryOf
  if (
    parsedInput.options.task === ARTIST_ENRICHMENT_TASK ||
    parsedInput.options.task === SPOTIFY_ARTIST_ALBUMS_TASK
  )
    throw new ServerError({
      statusCode: 422,
      message: 'Queue the artist task from its artist endpoint.',
    })
  const plugin = await getScrapePlugin(parsedInput.provider)

  if (!plugin?.scrapeMediaItem) {
    throw new ServerError({
      statusCode: 422,
      message: 'Provider cannot be scraped',
      description:
        'This provider is not backed by a loaded scraping plugin in the current environment.',
    })
  }
  if (plugin.manifest.localWorkerRequired && env.RUNTIME_KIND !== 'cloudflare')
    throw new ServerError({
      statusCode: 422,
      message: 'Provider requires a paired local worker on the hosted runtime',
    })

  let mediaItemIds = parsedInput.scope.mediaItemIds

  if (
    (plugin.manifest.requireExplicitSelection &&
      !parsedInput.scope.mediaItemIds.length) ||
    (plugin.manifest.maxItemsPerJob !== undefined &&
      mediaItemIds.length > plugin.manifest.maxItemsPerJob)
  ) {
    throw new ServerError({
      statusCode: 422,
      message:
        'This provider requires a smaller, explicitly selected set of media items',
    })
  }
  const inRequest = plugin.manifest.runsInRequest === true
  await requireMediaJobProviderSafety(
    plugin,
    scheduling.deferUntilReady === true,
  )

  const jobId = nanoid()
  const selectedItems = await mediaJobTargets(
    db,
    plugin,
    mediaItemIds,
    parsedInput.options.force === true,
  )
  const identifierTypes = plugin.manifest.identifierTypes ?? []
  if (selectedItems.some((item) => !item.identifiable))
    throw new ServerError({
      statusCode: 422,
      message: `Needs ${identifierTypes.join(' or ')} ID. Add an identifier before scraping.`,
    })
  if (
    selectedItems.length !== new Set(mediaItemIds).size ||
    selectedItems.some(
      (item) =>
        !plugin.manifest.mediaTypes.includes(item.mediaType) ||
        (parsedInput.scope.mediaType !== null &&
          item.mediaType !== parsedInput.scope.mediaType),
    )
  ) {
    throw new ServerError({
      statusCode: 422,
      message: 'Selection contains missing or unsupported media items',
    })
  }

  const queuedJobId = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(614104)`)
    await requireMatchAvailable(tx, 'media', parsedInput.provider, mediaItemIds)
    if (scheduling.confirmation) {
      const previous = await confirmAdmissionLookup(
        tx,
        scheduling.confirmation,
        parsedInput.provider,
        mediaItemIds,
        jobId,
      )
      if (previous) return previous
      options.verifiedRymReleaseUrl = scheduling.confirmation.url
      options.batchId = scheduling.confirmation.jobId
    }
    // Link retries under the same lock as queue deduplication, before workers can see them.
    if (scheduling.retryOf) {
      const [original] = await tx
        .select()
        .from(scrapeJob)
        .where(eq(scrapeJob.id, scheduling.retryOf))
        .for('update')
      if (!original)
        throw new ServerError({ statusCode: 404, message: 'Job not found' })
      if (typeof original.options.retryJobId === 'string') {
        const [previous] = await tx
          .select({ id: scrapeJob.id })
          .from(scrapeJob)
          .where(eq(scrapeJob.id, original.options.retryJobId))
        if (previous) {
          if (scheduling.skipExistingRetry)
            throw new ServerError({
              statusCode: 409,
              message: 'Job already retried',
            })
          return previous.id
        }
      }
      if (
        !isRetryableJobStatus(original.status) ||
        (original.status === 'running' && !scheduling.confirmRunning)
      )
        throw new ServerError({
          statusCode: 409,
          message: 'Job is not retryable',
        })
      // A worker may have committed since retry preflight. Re-check under its
      // persistence lock before cancelling and selecting the replacement work.
      const items = await tx
        .select()
        .from(scrapeJobItem)
        .where(eq(scrapeJobItem.jobId, original.id))
      const states = await tx
        .select({
          mediaItemId: providerCurrentState.mediaItemId,
          lastScrapedAt: providerCurrentState.lastScrapedAt,
        })
        .from(providerCurrentState)
        .where(
          and(
            eq(providerCurrentState.provider, original.provider),
            inArray(providerCurrentState.mediaItemId, mediaItemIds),
          ),
        )
      mediaItemIds = mediaItemIds.filter((id) => {
        const item = items.find((item) => item.mediaItemId === id)
        const checked = states.find(
          (state) => state.mediaItemId === id,
        )?.lastScrapedAt
        return (
          item &&
          isUnfinishedJobItem(item.status, original.status) &&
          (!checked || checked < original.createdAt)
        )
      })
      if (!mediaItemIds.length)
        throw new ServerError({
          statusCode: 409,
          message: 'No unfinished work remains',
        })
      if (original.status === 'running')
        await cancelActiveJobsInTransaction(
          tx,
          [original.id],
          userId,
          'running',
        )
      await linkCreatedJobRetry(
        tx,
        original,
        jobId,
        userId,
        'Unfinished items queued for retry.',
      )
    }
    const active = await activeMediaJobs(
      tx,
      parsedInput.provider,
      mediaItemIds,
    ).limit(1)
    // A job queued before the provider ran in the request runs now instead.
    const [queued] = active
    if (inRequest && !scheduling.retryOf && queued?.status === 'queued')
      return queued.jobId
    if (active.length)
      throw new ServerError({
        statusCode: 409,
        message:
          'This provider already has queued or running work for this selection',
      })
    await insertMediaJobs(
      tx,
      [
        {
          id: jobId,
          provider: parsedInput.provider,
          scope: {
            ...parsedInput.scope,
            mediaItemIds,
          },
          options,
          confirmBroadRun: parsedInput.confirmBroadRun,
          requestedByUserId: userId,
        },
      ],
      inRequest,
    )
    return jobId
  })

  if (inRequest)
    return runJobInRequest(queuedJobId, plugin, queuedJobId === jobId)

  await wakeJobProvider(parsedInput.provider)

  const job = await getJobRecord(queuedJobId)

  if (!job) {
    throw new ServerError({
      statusCode: 500,
      message: 'Failed to create job',
    })
  }

  return job
}

export async function createRescrapeJob(
  mediaItemId: string,
  providerId: string,
  userId: string | null,
  confirmation?: AlbumAdmissionConfirmation,
): Promise<Job> {
  const item = await db.query.mediaItem.findFirst({
    where: (table, operators) => operators.eq(table.id, mediaItemId),
  })
  if (!item)
    throw new ServerError({ statusCode: 404, message: 'Media item not found' })
  return createJob(
    {
      provider: providerId,
      scope: {
        mediaItemIds: [mediaItemId],
        mediaType: scrapeMediaType(item.mediaType),
        limit: 1,
      },
      options: item.mediaType === 'album' ? { force: true } : {},
      confirmBroadRun: true,
    },
    userId,
    { confirmation },
  )
}

export function jobsNeedingAttention() {
  return and(
    inArray(scrapeJob.status, ['failed', 'cancelled']),
    sql`${scrapeJob.options}->>'retryJobId' is null`,
    sql`coalesce(${scrapeJob.options}->>'benignReviewed', 'false') <> 'true'`,
    sql`${scrapeJob.options}->'dismissal'->>'dismissedAt' is null`,
    sql`coalesce(${scrapeJob.options}->'cancellation'->>'requestedByUser', 'false') <> 'true'`,
    // A later successful scrape resolves an attempt without rewriting its history.
    // Missing/deleted item identities stay visible rather than being guessed away.
    sql`not (
      exists (select 1 from scrape_job_item resolved_item where resolved_item.job_id = ${scrapeJob.id})
      and not exists (
        select 1 from scrape_job_item unresolved_item
        where unresolved_item.job_id = ${scrapeJob.id}
          and not exists (
            select 1 from provider_current_state successful_state
            where successful_state.media_item_id = unresolved_item.media_item_id
              and successful_state.provider = ${scrapeJob.provider}
              and successful_state.last_scraped_at >= coalesce(unresolved_item.finished_at, ${scrapeJob.finishedAt}, ${scrapeJob.createdAt})
          )
      )
    )`,
  )
}

type JobListQuery = z.infer<typeof JobListQuerySchema>

/** The waiting queue, read only when the list filters to Waiting jobs. */
export async function listedWaitingQueue(
  query: JobListQuery,
): Promise<WaitingQueue | undefined> {
  const statuses = query.statuses.length
    ? query.statuses
    : query.status
      ? [query.status]
      : []
  return statuses.includes('waiting') ? waitingQueue() : undefined
}

/** Queued jobs that a block or a run of selected jobs holds back. */
function waitingJobs({ blocked, held }: WaitingQueue) {
  const conditions = [
    ...(blocked.length ? [inArray(scrapeJob.provider, blocked)] : []),
    ...held.map(({ provider, allowedJobIds }) =>
      and(
        eq(scrapeJob.provider, provider),
        allowedJobIds.length
          ? notInArray(scrapeJob.id, allowedJobIds)
          : undefined,
      ),
    ),
  ]
  return conditions.length
    ? and(eq(scrapeJob.status, 'queued'), or(...conditions))
    : sql`false`
}

/** The jobs list filters as one condition on `scrape_job`. */
export function jobListWhere(
  query: JobListQuery,
  /** From `waitingQueue`, when the filters include Waiting. */
  waiting: WaitingQueue = { blocked: [], held: [] },
) {
  const pattern = `%${(query.q ?? '').replace(/[\\%_]/g, '\\$&')}%`
  const statuses = query.statuses.length
    ? query.statuses
    : query.status
      ? [query.status]
      : []
  const providers = query.providers.length
    ? query.providers
    : query.provider
      ? [query.provider]
      : []
  return and(
    statuses.length
      ? or(
          ...statuses.map((status) =>
            status === 'active'
              ? inArray(scrapeJob.status, ['queued', 'running'])
              : status === 'attention'
                ? jobsNeedingAttention()
                : status === 'waiting'
                  ? waitingJobs(waiting)
                  : eq(scrapeJob.status, status),
          ),
        )
      : undefined,
    providers.length ? inArray(scrapeJob.provider, providers) : undefined,
    query.mediaType ? jobsInMediaScope(query.mediaType) : undefined,
    query.mediaItemId
      ? sql`(exists (
          select 1 from scrape_job_item history_item
          where history_item.job_id = ${scrapeJob.id}
            and history_item.media_item_id = ${query.mediaItemId}
        ) or ${scrapeJob.scope}->'mediaItemIds' @> ${JSON.stringify([query.mediaItemId])}::jsonb)`
      : undefined,
    query.artistId
      ? sql`(${scrapeJob.options}->>'task' = ${ARTIST_ENRICHMENT_TASK}
        and ${scrapeJob.options}->>'artistId' = ${query.artistId})`
      : undefined,
    query.batchId
      ? sql`${scrapeJob.options}->>'batchId' = ${query.batchId}`
      : undefined,
    query.q
      ? sql`(${scrapeJob.provider} ilike ${pattern} or ${scrapeJob.id} ilike ${pattern}
        or ${scrapeJob.options}->>'artistName' ilike ${pattern}
        or ${scrapeJob.options}->>'albumName' ilike ${pattern}
        or ${scrapeJob.options}->>'trackTitle' ilike ${pattern}
        or exists (
      select 1 from scrape_job_item i join media_item m on m.id = i.media_item_id where i.job_id = ${scrapeJob.id} and m.title ilike ${pattern}
    ))`
      : undefined,
  )
}

/** Match the failed and cancelled Result cells before paging, using the
 * inspector's headline vocabulary and only the job's own error logs. */
function jobResultSortValue() {
  const table = scrapeJob
  return sql`case when ${table.status} in ('failed', 'cancelled') then
    regexp_replace(coalesce(
      (select coalesce(
         case when ${table.status} = 'cancelled' then coalesce(${table.errorMessage}, l.message) end,
         ${JSON.stringify(classificationHeadlines)}::jsonb ->> (l.metadata->>'classification'),
         case when l.metadata @> '{"error":{"diagnostics":{"spotifyLimit":"quota"}}}'
           or l.metadata @> '{"error":{"causes":[{"diagnostics":{"spotifyLimit":"quota"}}]}}'
           then ${quotaHeadline} end,
         ${JSON.stringify(codeHeadlines)}::jsonb ->> coalesce(
           l.metadata #>> '{error,code}',
           jsonb_path_query_first(l.metadata, '$.error.causes[*].code') #>> '{}'),
         ${table.errorMessage}, l.message)
       from scrape_job_log l where l.job_id = ${table.id}
         and l.level = 'error' and jsonb_typeof(l.metadata->'error') = 'object'
       order by l.created_at desc limit 1),
      ${table.errorMessage},
      (select l.message from scrape_job_log l where l.job_id = ${table.id}
        and l.level in ('error', 'warn') order by l.created_at desc limit 1),
      case when ${table.status} = 'failed' then 'Failed' else 'Cancelled' end
    ), '^(?:[A-Z][a-zA-Z0-9_]*)?Error:[[:space:]]+(?=[^[:space:]])', '')
    else coalesce(${table.errorMessage}, (select string_agg(nullif(i.message, ''), ' · ' order by i.created_at, i.id) from scrape_job_item i where i.job_id = ${table.id})) end`
}

/** The value a `scrape_job` row sorts by for the list's sort key. */
export async function jobSortField(query: JobListQuery) {
  const table = scrapeJob
  const providerNames =
    query.sortBy === 'provider' && !query.mediaItemId
      ? await listLoadedScrapePlugins()
      : []
  const title = sql`case ${table.options}->>'task'
    when ${ARTIST_ENRICHMENT_TASK} then concat('Artist enrichment · ', ${table.options}->>'artistName')
    when ${ALBUM_COLLECTION_SCAN_TASK} then 'Album collection scan'
    when ${ALBUM_ADMISSION_METADATA_TASK} then 'Album metadata on library addition'
    when ${SPOTIFY_ARTIST_ALBUMS_TASK} then concat_ws(' · ', 'Spotify artist albums', ${table.options}->>'artistName')
    when ${LASTFM_SCROBBLE_SYNC_TASK} then 'Scrobble sync'
    when ${YOUTUBE_SYNC_TASK} then 'YouTube subscription sync'
    when ${SPOTIFY_PODCAST_SYNC_TASK} then 'Spotify podcast sync'
    when ${MIX_STATION_SYNC_TASKS.rinse} then 'Rinse FM mix sync'
    when ${MIX_STATION_SYNC_TASKS.nts} then 'NTS mix sync'
    when ${MIX_STATION_SYNC_TASKS.lotradio} then 'The Lot Radio mix sync'
    when ${MIX_METADATA_REFRESH_TASK} then 'Station metadata refresh'
    when ${SPOTIFY_PLAYLIST_LISTING_TASK} then 'Spotify playlist list'
    when ${SPOTIFY_SAVED_ALBUM_TASK} then 'Spotify saved album list'
    when ${SPOTIFY_PLAYLIST_IMPORT_TASK} then
      case when ${table.options}->>'source' = 'spotify-liked' then 'Spotify Liked Songs import'
      else concat('Spotify playlist import', case when nullif(btrim(${table.options}->>'name'), '') is not null then concat(' · ', ${table.options}->>'name') else '' end) end
    when ${SPOTIFY_PLAYLIST_RECONCILIATION_TASK} then concat_ws(' · ', 'Update album and listening links', nullif(btrim(${table.options}->>'playlistName'), ''))
    when ${SPOTIFY_PLAYLIST_ADD_TRACK_TASK} then concat('Add track to Spotify playlist',
      case when nullif(btrim(${table.options}->>'trackTitle'), '') is not null and nullif(btrim(${table.options}->>'playlistName'), '') is not null
        then concat(' · ', ${table.options}->>'trackTitle', ' to ', ${table.options}->>'playlistName') else '' end)
    when ${SPOTIFY_PLAYLIST_ADD_ALBUM_TASK} then concat('Add album to Spotify playlist',
      case when nullif(btrim(${table.options}->>'albumTitle'), '') is not null and nullif(btrim(${table.options}->>'playlistName'), '') is not null
        then concat(' · ', ${table.options}->>'albumTitle', ' to ', ${table.options}->>'playlistName') else '' end)
    when ${LASTFM_SPOTIFY_SEARCH_TASK} then concat('Spotify album search',
      case when nullif(btrim(concat_ws('', ${table.options}->>'artistName', ${table.options}->>'albumName')), '') is not null
        then concat(' · ', concat_ws(' — ', nullif(btrim(${table.options}->>'artistName'), ''), nullif(btrim(${table.options}->>'albumName'), ''))) else '' end)
    when ${SPOTIFY_TRACK_SEARCH_TASK} then concat_ws(' · ', 'Spotify track search', nullif(btrim(${table.options}->>'trackTitle'), ''))
    when ${SPOTIFY_TRACK_ALBUM_LOOKUP_TASK} then 'Spotify track release lookup'
    when ${TIDAL_TRACK_MATCH_TASK} then concat_ws(' · ', 'TIDAL track match', nullif(btrim(${table.options}->>'trackTitle'), ''))
    when ${SONOVAULT_TRACK_LOOKUP_TASK} then concat_ws(' · ',
      case when ${table.options}->>'refresh' = 'true' then 'Sonovault track refresh' else 'Sonovault track lookup' end,
      jsonb_array_length(${table.options}->'trackIds'), nullif(btrim(${table.options}->>'trackTitle'), ''))
    when ${LASTFM_TRACK_STATS_TASK} then concat_ws(' · ', 'Last.fm track counts',
      jsonb_array_length(${table.options}->'trackIds'), nullif(btrim(${table.options}->>'trackTitle'), ''))
    when ${SONOVAULT_ALBUM_LOOKUP_TASK} then concat_ws(' · ', 'Sonovault album lookup', nullif(btrim(${table.options}->>'albumTitle'), ''))
    when ${MUSICBRAINZ_ID_PASS_TASK} then concat('MusicBrainz ID pass · ', ${table.options}->>'kind', 's')
    when ${MUSICBRAINZ_SERIES_PASS_TASK} then 'MusicBrainz series pass'
    when ${COLLECTION_SIMILARITY_LISTS_TASK} then 'Similar albums list pass'
    when ${LASTFM_SIMILAR_MATCHES_TASK} then 'Last.fm Similar matches'
    when ${COLLECTION_SIMILAR_TASK} then concat_ws(' · ', 'Similar albums from lists', nullif(btrim(${table.options}->>'itemTitle'), ''))
    when ${MUSICBRAINZ_SERIES_SHADOWS_TASK} then 'MusicBrainz series shadows'
    when ${TIDAL_SIMILAR_TASK} then concat_ws(' · ', concat('TIDAL similar ', coalesce(${table.options}->>'kind', 'track'), 's'), nullif(btrim(${table.options}->>'itemTitle'), ''))
    when ${TIDAL_SIMILAR_HOPS_TASK} then concat_ws(' · ', 'TIDAL two hops', nullif(btrim(${table.options}->>'itemTitle'), ''))
    when ${LASTFM_SIMILAR_HOPS_TASK} then concat_ws(' · ', 'Last.fm two hops', nullif(btrim(${table.options}->>'itemTitle'), ''))
    when ${PLAYLIST_OVERLAP_TASK} then concat_ws(' · ', 'Spotify playlist Explore', nullif(btrim(${table.options}->>'playlistTitle'), ''))
    when ${TIDAL_PLAYLIST_EXPLORE_TASK} then concat_ws(' · ', 'TIDAL playlist Explore', nullif(btrim(${table.options}->>'playlistTitle'), ''))
    when ${LASTFM_PLAYLIST_EXPLORE_TASK} then concat_ws(' · ', 'Last.fm playlist Explore', nullif(btrim(${table.options}->>'playlistTitle'), ''))
    when ${SPOTIFY_SIMILAR_LOOKUP_TASK} then 'Spotify search · similar'
    when ${SONOVAULT_SIMILAR_LOOKUP_TASK} then 'Sonovault lookup · similar'
    else (select m.title from scrape_job_item i join media_item m on m.id = i.media_item_id
      where i.job_id = ${table.id} order by i.created_at, i.id limit 1) end`
  const result = query.mediaItemId
    ? sql`coalesce((select i.message from scrape_job_item i where i.job_id = ${table.id} and i.media_item_id = ${query.mediaItemId} order by i.created_at, i.id limit 1), ${table.errorMessage})`
    : jobResultSortValue()
  const fields = {
    provider: sql`lower(case ${table.provider}
      when 'google-custom-search' then 'Google Custom Search (legacy)'
      when ${LIBRARY_JOB_PROVIDER} then 'Library'
      ${sql.join(
        providerNames.map(
          (plugin) =>
            sql`when ${plugin.manifest.id} then ${plugin.manifest.displayName}`,
        ),
        sql` `,
      )}
      else ${table.provider} end)`,
    title: sql`lower(${title})`,
    status: sql`${table.status}::text`,
    createdAt: table.createdAt,
    startedAt: table.startedAt,
    finishedAt: table.finishedAt,
    result: sql`lower(${result})`,
  }
  return fields[query.sortBy]
}

/** Loads jobs with their items and logs in the order of `ids`. */
export async function loadListedJobs(ids: string[]): Promise<Job[]> {
  if (!ids.length) return []
  const jobs = await db.query.scrapeJob.findMany({
    where: inArray(scrapeJob.id, ids),
    with: {
      items: {
        columns: { payload: false },
        with: { mediaItem: { columns: { title: true, mediaType: true } } },
        orderBy: (table, operators) => [
          operators.asc(table.createdAt),
          operators.asc(table.id),
        ],
      },
      logs: {
        columns: { metadata: false },
        extras: (table) => ({
          // Response JSON is fetched on demand from the job data endpoint.
          metadata: sql<
            Job['logs'][number]['metadata']
          >`case when jsonb_typeof(${table.metadata}) = 'object' then ${table.metadata} - 'diagnostics' else ${table.metadata} end`.as(
            'metadata',
          ),
        }),
        orderBy: (table, operators) => [operators.asc(table.createdAt)],
      },
    },
  })
  const order = new Map(ids.map((id, index) => [id, index]))
  const mapped = await Promise.all(
    jobs.map(async (jobRecord) =>
      mapJob(jobRecord, await getScrapePlugin(jobRecord.provider)),
    ),
  )
  return withJobSubjects(
    mapped.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)),
  )
}

async function countedJobs(query: JobListQuery) {
  const where = jobListWhere(query, await listedWaitingQueue(query))
  const [count] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(scrapeJob)
    .where(where)
  return { where, totalCount: count?.count ?? 0 }
}

export async function countJobs(input: z.input<typeof JobCountQuerySchema>) {
  const scope = JobCountQuerySchema.parse(input)
  if (!scope.providers.length && !scope.batchId && !scope.q) {
    const { totalCount } = await countedJobs(
      JobListQuerySchema.parse({ ...scope, status: 'waiting' }),
    )
    return { waiting: totalCount }
  }
  const queue = await waitingQueue()
  const [counts] = await db
    .select({
      queued: sql<number>`count(*) filter (where ${scrapeJob.status} = 'queued')::int`,
      waiting: sql<number>`count(*) filter (where ${waitingJobs(queue)})::int`,
      running: sql<number>`count(*) filter (where ${scrapeJob.status} = 'running')::int`,
      attention: sql<number>`count(*) filter (where ${jobsNeedingAttention()})::int`,
    })
    .from(scrapeJob)
    .where(
      and(
        inArray(scrapeJob.status, ['queued', 'running', 'failed', 'cancelled']),
        jobListWhere(JobListQuerySchema.parse(scope)),
      ),
    )
  return counts ?? { queued: 0, waiting: 0, running: 0, attention: 0 }
}

export async function listJobs(
  input: z.input<typeof JobListQuerySchema> = {},
): Promise<JobPage> {
  const query = JobListQuerySchema.parse(input)
  const { where, totalCount } = await countedJobs(query)
  const sortField = await jobSortField(query)
  const order = query.direction === 'asc' ? asc : desc
  const page = await db
    .select({ id: scrapeJob.id })
    .from(scrapeJob)
    .where(where)
    .orderBy(sql`${order(sortField)} nulls last`, order(scrapeJob.id))
    .limit(query.size)
    .offset((query.page - 1) * query.size)

  return {
    items: await describeListedJobs(
      await loadListedJobs(page.map((row) => row.id)),
    ),
    totalCount,
    page: query.page,
    size: query.size,
    pageCount: Math.ceil(totalCount / query.size),
  }
}

export async function getJob(jobId: string): Promise<Job | null> {
  const job = await getJobRecord(jobId)
  if (!job) return null
  const [named = job] = await withJobSubjects([job])
  return describeJob(named)
}

export async function markJobErrorBenign(
  jobId: string,
  logId: string,
  userId: string | null,
): Promise<Job> {
  const job = await getJobRecord(jobId)
  if (!job) throw new ServerError({ statusCode: 404, message: 'Job not found' })
  const plugin = await getScrapePlugin(job.provider)
  await db.transaction(async (tx) => {
    const [lockedJob] = await tx
      .select()
      .from(scrapeJob)
      .where(eq(scrapeJob.id, jobId))
      .for('update')
    if (!lockedJob || lockedJob.status !== 'failed')
      throw new ServerError({
        statusCode: 409,
        message: 'Only errors in finished failed jobs can be reviewed',
      })
    const [log] = await tx
      .select()
      .from(scrapeJobLog)
      .where(and(eq(scrapeJobLog.id, logId), eq(scrapeJobLog.jobId, jobId)))
      .for('update')
    if (!log || log.level !== 'error')
      throw new ServerError({ statusCode: 404, message: 'Error log not found' })
    const review = jobErrorReview(log.metadata, plugin)
    if (review.benignReview) return
    if (!review.canMarkBenign)
      throw new ServerError({
        statusCode: 422,
        message:
          'This error is not a recognized lookup miss. Provider safety errors cannot be marked benign.',
      })
    const metadata =
      log.metadata &&
      typeof log.metadata === 'object' &&
      !Array.isArray(log.metadata)
        ? log.metadata
        : {}
    await tx
      .update(scrapeJobLog)
      .set({
        metadata: {
          ...metadata,
          benignReview: { reviewedAt: new Date().toISOString(), userId },
        },
      })
      .where(eq(scrapeJobLog.id, log.id))
    const logs = await tx
      .select()
      .from(scrapeJobLog)
      .where(
        and(eq(scrapeJobLog.jobId, jobId), eq(scrapeJobLog.level, 'error')),
      )
    const items = await tx
      .select()
      .from(scrapeJobItem)
      .where(eq(scrapeJobItem.jobId, jobId))
    if (
      logs.length > 0 &&
      logs.every(
        (entry) => jobErrorReview(entry.metadata, plugin).benignReview,
      ) &&
      items.every(
        (item) =>
          item.status === 'succeeded' ||
          (item.status === 'failed' &&
            logs.some((entry) => {
              const data = entry.metadata
              return (
                data &&
                typeof data === 'object' &&
                !Array.isArray(data) &&
                item.mediaItemId !== null &&
                data.mediaItemId === item.mediaItemId
              )
            })),
      )
    ) {
      await tx
        .update(scrapeJob)
        .set({
          options: { ...lockedJob.options, benignReviewed: true },
          updatedAt: new Date(),
        })
        .where(eq(scrapeJob.id, jobId))
    }
  })
  const reviewed = await getJobRecord(jobId)
  if (!reviewed)
    throw new ServerError({ statusCode: 404, message: 'Job not found' })
  return reviewed
}

export async function dismissJob(
  jobId: string,
  userId: string | null,
  skipExistingDismissal = false,
): Promise<Job> {
  await db.transaction(async (tx) => {
    const [job] = await tx
      .select()
      .from(scrapeJob)
      .where(eq(scrapeJob.id, jobId))
      .for('update')
    if (!job)
      throw new ServerError({ statusCode: 404, message: 'Job not found' })
    if (job.status !== 'failed' && job.status !== 'cancelled')
      throw new ServerError({
        statusCode: 409,
        message: 'Only failed or cancelled jobs can be dismissed',
      })
    if (getJobDismissal(job.options)) {
      if (skipExistingDismissal)
        throw new ServerError({
          statusCode: 409,
          message: 'Job already dismissed',
        })
      return
    }
    await tx
      .update(scrapeJob)
      .set({
        options: {
          ...job.options,
          dismissal: { dismissedAt: new Date().toISOString(), userId },
        },
        updatedAt: new Date(),
      })
      .where(eq(scrapeJob.id, jobId))
  })
  const job = await getJobRecord(jobId)
  if (!job) throw new ServerError({ statusCode: 404, message: 'Job not found' })
  return job
}

// One statement gives job and import totals the same database snapshot. Scope
// and attention checks matter only for active jobs and unresolved attempts.
export async function getJobActivity() {
  const libraries: NonNullable<
    z.infer<typeof JobListQuerySchema>['mediaType']
  >[] = ['album', 'film', 'artist', 'track', 'subscription', 'mix']
  const importScope = importMediaTypeExpression(libraryImport.result)
  const activeImport = sql`status in ('queued', 'running')`
  const scopes = libraries.map(
    (mediaType) =>
      sql`${jobsInMediaScope(mediaType)} as ${sql.identifier(mediaType)}`,
  )
  const libraryCounts = libraries.map((mediaType) => {
    const scope = sql`scoped_jobs.${sql.identifier(mediaType)}`
    const imports =
      mediaType === 'album'
        ? sql`import_counts.album`
        : mediaType === 'film'
          ? sql`import_counts.film`
          : sql`0`
    return sql`jsonb_build_object(
      'mediaType', ${mediaType}::text,
      'queued', count(*) filter (where status = 'queued' and ${scope})::int,
      'running', count(*) filter (where status = 'running' and ${scope})::int,
      'failed', count(*) filter (where status in ('failed', 'cancelled') and ${scope})::int,
      'imports', ${imports}
    )`
  })
  const { rows } = await db.execute(sql`
    with scoped_jobs as materialized (
      select status, ${sql.join(scopes, sql`, `)}
      from ${scrapeJob}
      where status in ('queued', 'running') or (${jobsNeedingAttention()})
    ), import_counts as (
      select count(*) filter (where ${activeImport})::int as active,
        count(*) filter (where status in ('succeeded', 'failed'))::int as completed,
        count(*) filter (where ${activeImport} and ${importScope} = 'album')::int as album,
        count(*) filter (where ${activeImport} and ${importScope} = 'film')::int as film
      from ${libraryImport}
    )
    select
      count(*) filter (where status = 'queued')::int as queued,
      count(*) filter (where status = 'running')::int as running,
      count(*) filter (where status in ('failed', 'cancelled'))::int as failed,
      (select count(*)::int from ${scrapeJob} where status = 'succeeded') as completed,
      import_counts.active as imports,
      import_counts.completed as "completedImports",
      jsonb_build_array(${sql.join(libraryCounts, sql`, `)}) as libraries
    from import_counts left join scoped_jobs on true
    group by import_counts.active, import_counts.completed, import_counts.album, import_counts.film
  `)
  return JobActivitySchema.parse(rows[0])
}

/**
 * Artist tasks, subscription syncs and mix syncs have their own
 * libraries. Legacy jobs were stored with the album scope, so the task decides.
 */
function jobsInMediaScope(
  mediaType: NonNullable<z.infer<typeof JobListQuerySchema>['mediaType']>,
) {
  const subscriptionSync = sql`coalesce(${scrapeJob.options}->>'task', '') in (${sql.join(
    SUBSCRIPTION_SYNC_TASKS.map((task) => sql`${task}`),
    sql`, `,
  )})`
  if (mediaType === 'subscription') return subscriptionSync
  const mixSync = sql`coalesce(${scrapeJob.options}->>'task', '') in (${sql.join(
    [...MIX_SYNC_TASKS, MIX_METADATA_REFRESH_TASK].map((task) => sql`${task}`),
    sql`, `,
  )})`
  if (mediaType === 'mix') return mixSync
  const artistTasks = sql`(coalesce(${scrapeJob.options}->>'task', '') in (${ARTIST_ENRICHMENT_TASK}, ${SPOTIFY_ARTIST_ALBUMS_TASK})
    or (coalesce(${scrapeJob.options}->>'task', '') = ${MUSICBRAINZ_ID_PASS_TASK}
      and coalesce(${scrapeJob.options}->>'kind', '') = 'artist'))`
  if (mediaType === 'artist') return artistTasks
  if (mediaType === 'track')
    return sql`(${scrapeJob.options}->>'task' in (${SPOTIFY_TRACK_SEARCH_TASK}, ${SPOTIFY_TRACK_ALBUM_LOOKUP_TASK}, ${TIDAL_TRACK_MATCH_TASK}, ${SONOVAULT_TRACK_LOOKUP_TASK}, ${LASTFM_TRACK_STATS_TASK})
      or (${scrapeJob.options}->>'task' in (${TIDAL_SIMILAR_TASK}, ${SPOTIFY_SIMILAR_LOOKUP_TASK}, ${MUSICBRAINZ_ID_PASS_TASK})
        and ${scrapeJob.scope}->>'mediaType' = 'track'))`
  return sql`((${scrapeJob.scope}->>'mediaType' = ${mediaType} or exists (
    select 1 from scrape_job_item scoped_item join media_item scoped_media on scoped_media.id = scoped_item.media_item_id
    where scoped_item.job_id = ${scrapeJob.id} and scoped_media.media_type = ${mediaType}
  )) and not ${subscriptionSync} and not ${mixSync} and not ${artistTasks})`
}

export async function cancelQueuedJobs(
  selection: { provider?: string; batchId?: string },
  reason = 'Cancelled by user. No further requests scheduled.',
) {
  const jobs = await db
    .update(scrapeJob)
    .set({ status: 'cancelled', errorMessage: reason, finishedAt: new Date() })
    .where(
      and(
        eq(scrapeJob.status, 'queued'),
        selection.provider
          ? eq(scrapeJob.provider, selection.provider)
          : undefined,
        selection.batchId
          ? sql`${scrapeJob.options}->>'batchId' = ${selection.batchId}`
          : undefined,
      ),
    )
    .returning({ id: scrapeJob.id })
  for (const job of jobs) {
    await db
      .update(scrapeJobItem)
      .set({ status: 'cancelled', message: reason, finishedAt: new Date() })
      .where(
        and(
          eq(scrapeJobItem.jobId, job.id),
          eq(scrapeJobItem.status, 'queued'),
        ),
      )
    await logJob(job.id, 'warn', reason)
  }
  await wakeWaitingAlbumAdmissions(jobs.map(({ id }) => id))
  return { cancelled: jobs.length }
}

async function wakeWaitingAlbumAdmissions(jobIds: string[]) {
  if (!jobIds.length) return
  const [waiting] = await db
    .select({ id: scrapeJob.id })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.provider, LIBRARY_JOB_PROVIDER),
        eq(scrapeJob.status, 'queued'),
        sql`${scrapeJob.options}#>>'{albumAdmission,waitingFor}' = any(${sql.param(jobIds)}::text[])`,
      ),
    )
    .limit(1)
  if (waiting)
    await wakeJobProvider(LIBRARY_JOB_PROVIDER).catch(() => undefined)
}

/** Cancels locked jobs that share one status, keeping their finished items. */
async function cancelActiveJobsInTransaction(
  tx: JobTransaction,
  jobIds: string[],
  userId: string | null,
  status: 'queued' | 'running',
): Promise<void> {
  if (!jobIds.length) return
  const reason =
    status === 'queued'
      ? 'Cancelled by user. No further requests scheduled.'
      : 'Cancelled by user. In-flight results will be discarded.'
  const now = new Date()
  const cancelled = await tx
    .update(scrapeJob)
    .set({
      status: 'cancelled',
      errorMessage: reason,
      finishedAt: now,
      updatedAt: now,
      options: sql`${scrapeJob.options} || ${JSON.stringify({ cancellation: { requestedByUser: true, userId, cancelledAt: now.toISOString() } })}::jsonb`,
    })
    .where(inArray(scrapeJob.id, jobIds))
    .returning({ id: scrapeJob.id, options: scrapeJob.options })
  await tx
    .update(scrapeJobItem)
    .set({
      status: 'cancelled',
      message: reason,
      finishedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        inArray(scrapeJobItem.jobId, jobIds),
        inArray(scrapeJobItem.status, ['queued', 'running']),
      ),
    )
  await tx.insert(scrapeJobLog).values(
    cancelled.map((job) => ({
      id: nanoid(),
      jobId: job.id,
      level: 'warn',
      message: reason,
      metadata: { userId, ...jobActivityEnding(job.options, now) },
    })),
  )
  const admissions = cancelled
    .filter(({ options }) => options.task === ALBUM_ADMISSION_METADATA_TASK)
    .map(({ id }) => id)
  if (admissions.length) {
    const children = await tx
      .select({ id: scrapeJob.id, status: scrapeJob.status })
      .from(scrapeJob)
      .where(
        and(
          sql`${scrapeJob.options}->>'albumAdmissionJobId' = any(${sql.param(admissions)}::text[])`,
          inArray(scrapeJob.status, ['queued', 'running']),
        ),
      )
      .for('update')
    for (const status of ['queued', 'running'] satisfies Array<
      'queued' | 'running'
    >)
      await cancelActiveJobsInTransaction(
        tx,
        children.filter((child) => child.status === status).map(({ id }) => id),
        userId,
        status,
      )
  }
}

function cancellationSummary(
  results: BulkCancelJobsResult['results'],
): BulkCancelJobsResult {
  return {
    cancelled: results.filter((result) => result.status === 'cancelled').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
    results,
  }
}

const BATCH_CANCEL_CHUNK = 500

/**
 * Cancels a batch's unfinished jobs. Queued jobs are cancelled together;
 * running jobs follow the bulk path and need `confirmRunning`. Finished jobs
 * and their results are kept.
 */
export async function cancelJobBatch(
  batchId: string,
  input: CancelJobBatchInput,
  userId: string | null,
): Promise<BulkCancelJobsResult> {
  const { confirmRunning } = CancelJobBatchSchema.parse(input)
  const inBatch = sql`${scrapeJob.options}->>'batchId' = ${batchId}`
  const results: BulkCancelJobsResult['results'] = []
  for (;;) {
    const ids = await db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: scrapeJob.id })
        .from(scrapeJob)
        .where(and(inBatch, eq(scrapeJob.status, 'queued')))
        .orderBy(asc(scrapeJob.id))
        .limit(BATCH_CANCEL_CHUNK)
        .for('update')
      const jobIds = rows.map((row) => row.id)
      await cancelActiveJobsInTransaction(tx, jobIds, userId, 'queued')
      return jobIds
    })
    results.push(
      ...ids.map((jobId): BulkCancelJobsResult['results'][number] => ({
        jobId,
        status: 'cancelled',
      })),
    )
    if (ids.length < BATCH_CANCEL_CHUNK) break
  }
  const running = await db
    .select({ id: scrapeJob.id })
    .from(scrapeJob)
    .where(and(inBatch, eq(scrapeJob.status, 'running')))
    .orderBy(asc(scrapeJob.id))
  results.push(
    ...(await cancelEachJob(
      running.map((row) => row.id),
      confirmRunning,
      userId,
    )),
  )
  await wakeWaitingAlbumAdmissions(
    results.flatMap((result) =>
      result.status === 'cancelled' ? [result.jobId] : [],
    ),
  )
  return cancellationSummary(results)
}

async function cancelEachJob(
  jobIds: string[],
  confirmRunning: boolean,
  userId: string | null,
): Promise<BulkCancelJobsResult['results']> {
  const results: BulkCancelJobsResult['results'] = []
  for (const jobId of jobIds) {
    try {
      await db.transaction(async (tx) => {
        const [job] = await tx
          .select()
          .from(scrapeJob)
          .where(eq(scrapeJob.id, jobId))
          .for('update')
        if (!job || (job.status !== 'running' && job.status !== 'queued'))
          throw new ServerError({
            statusCode: 409,
            message: 'Job is no longer queued or running',
          })
        if (job.status === 'running' && !confirmRunning)
          throw new ServerError({
            statusCode: 409,
            message: 'Job is running. Confirm cancellation of in-flight work.',
          })
        await cancelActiveJobsInTransaction(tx, [jobId], userId, job.status)
      })
      results.push({ jobId, status: 'cancelled' })
    } catch (error) {
      results.push(bulkJobFailure(jobId, error))
    }
  }
  return results
}

export async function bulkCancelJobs(
  input: BulkCancelJobsInput,
  userId: string | null,
): Promise<BulkCancelJobsResult> {
  const { jobIds, confirmRunning } = BulkCancelJobsSchema.parse(input)
  const results = await cancelEachJob(jobIds, confirmRunning, userId)
  await wakeWaitingAlbumAdmissions(
    results.flatMap((result) =>
      result.status === 'cancelled' ? [result.jobId] : [],
    ),
  )
  return cancellationSummary(results)
}

export async function retryJob(
  jobId: string,
  userId: string | null,
  confirmBroadRun: boolean,
  skipExistingRetry = false,
  confirmRunning = false,
  batchId?: string,
): Promise<Job> {
  const original = await getJobRecord(jobId)
  if (!original)
    throw new ServerError({ statusCode: 404, message: 'Job not found' })
  const task = getJobTask(original.options)
  if (
    task === SPOTIFY_PLAYLIST_ADD_TRACK_TASK ||
    task === SPOTIFY_PLAYLIST_ADD_ALBUM_TASK
  )
    throw new ServerError({
      statusCode: 422,
      message:
        'This addition job was retired. Sync the playlist to check its contents before adding again.',
    })
  if (task === SPOTIFY_SAVED_ALBUM_TASK && original.options.userId !== userId)
    throw new ServerError({ statusCode: 404, message: 'Job not found' })
  if (typeof original.options.retryJobId === 'string') {
    const previous = await getJobRecord(original.options.retryJobId)
    if (previous) {
      if (skipExistingRetry)
        throw new ServerError({
          statusCode: 409,
          message: 'Job already retried',
        })
      return previous
    }
  }
  const retryOptions = batchId
    ? { ...original.options, batchId }
    : original.options
  if (task !== null)
    return createTaskJob(task, userId, {
      retryOf: original.id,
      skipExistingRetry,
      confirmRunning,
      taskOptions: retryOptions,
      queueForBrowse:
        task === TIDAL_TRACK_MATCH_TASK &&
        original.options.browseSourceBatch === true,
    })
  if (
    !isRetryableJobStatus(original.status) ||
    (original.status === 'running' && !confirmRunning)
  )
    throw new ServerError({
      statusCode: 409,
      message:
        original.status === 'running'
          ? 'Running jobs require explicit cancellation confirmation before retry'
          : 'Only unfinished failed or cancelled work can be retried',
    })
  const states = await db
    .select({
      mediaItemId: providerCurrentState.mediaItemId,
      lastScrapedAt: providerCurrentState.lastScrapedAt,
    })
    .from(providerCurrentState)
    .where(
      and(
        eq(providerCurrentState.provider, original.provider),
        inArray(
          providerCurrentState.mediaItemId,
          original.items.flatMap((item) =>
            item.mediaItemId ? [item.mediaItemId] : [],
          ),
        ),
      ),
    )
  const mediaItemIds = original.items.flatMap((item) => {
    const checked = states.find(
      (state) => state.mediaItemId === item.mediaItemId,
    )?.lastScrapedAt
    return item.mediaItemId &&
      isUnfinishedJobItem(item.status, original.status) &&
      (!checked || checked < new Date(original.createdAt))
      ? [item.mediaItemId]
      : []
  })
  if (!mediaItemIds.length)
    throw new ServerError({
      statusCode: 409,
      message: 'These items have already been scraped successfully',
    })
  const { mediaType, ...scope } = original.scope
  if (mediaType === 'track')
    throw new ServerError({
      statusCode: 409,
      message: 'Track searches must be retried as tasks.',
    })
  return createJob(
    {
      provider: original.provider,
      scope: { ...scope, mediaType, mediaItemIds },
      options: {
        ...retryOptions,
        benignReviewed: false,
        dismissal: null,
        cancellation: null,
        retryJobId: null,
        retryOf: original.id,
      },
      confirmBroadRun,
    },
    userId,
    { retryOf: original.id, skipExistingRetry, confirmRunning },
  )
}

export async function bulkRetryJobs(
  input: BulkRetryJobsInput,
  userId: string | null,
): Promise<BulkRetryJobsResult> {
  const { jobIds, confirmBroadRun, confirmRunning, batchId } =
    BulkRetryJobsSchema.parse(input)
  const originals = await db.query.scrapeJob.findMany({
    where: (table, operators) => operators.inArray(table.id, jobIds),
    with: { items: true },
  })
  // Conservatively count unfinished items before any retry can write, not just jobs.
  const unfinishedCount = originals.reduce(
    (count, job) =>
      count +
      (isRetryableJobStatus(job.status) &&
      (job.status !== 'running' || confirmRunning) &&
      typeof job.options.retryJobId !== 'string'
        ? getJobTask(job.options) !== null
          ? 1
          : job.items.filter(
              (item) =>
                item.mediaItemId !== null &&
                isUnfinishedJobItem(item.status, job.status),
            ).length
        : 0),
    0,
  )
  if (unfinishedCount > 5 && !confirmBroadRun)
    throw new ServerError({
      statusCode: 422,
      message: 'Broad scraping must be confirmed',
      description:
        'Selections with more than five unfinished items require confirmBroadRun to be set to true.',
    })

  const results: BulkRetryJobsResult['results'] = []
  for (const jobId of jobIds) {
    const original = originals.find((job) => job.id === jobId)
    if (
      !original ||
      !isRetryableJobStatus(original.status) ||
      (original.status === 'running' && !confirmRunning) ||
      typeof original.options.retryJobId === 'string'
    ) {
      results.push({
        jobId,
        status: 'skipped',
        message:
          original?.status === 'running' && !confirmRunning
            ? 'Confirm cancellation of running work before retrying.'
            : 'Job is missing, already retried, or has no retryable work.',
      })
      continue
    }
    try {
      const retry = await retryJob(
        jobId,
        userId,
        confirmBroadRun,
        true,
        confirmRunning,
        batchId,
      )
      results.push(
        !batchId || retry.options.batchId === batchId
          ? { jobId, status: 'queued', retryJobId: retry.id }
          : {
              jobId,
              status: 'skipped',
              retryJobId: retry.id,
              message: 'A retry was already active.',
            },
      )
    } catch (error) {
      results.push(bulkJobFailure(jobId, error))
    }
  }
  return {
    queued: results.filter((result) => result.status === 'queued').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
    results,
  }
}

function bulkJobFailure(
  jobId: string,
  error: unknown,
): { jobId: string; status: 'skipped' | 'failed'; message: string } {
  const statusCode =
    error instanceof ServerError ? error.response.statusCode : 500
  return {
    jobId,
    status: statusCode === 404 || statusCode === 409 ? 'skipped' : 'failed',
    message:
      statusCode === 404
        ? 'Job no longer exists.'
        : statusCode === 409
          ? 'Job was already handled or is no longer eligible for this action.'
          : statusCode === 429
            ? 'Provider is cooling down or halted. Review provider safety before retrying.'
            : statusCode === 422
              ? 'Provider or media selection is unavailable or invalid. Review the job before retrying.'
              : 'Unable to update this job. Refresh job history before trying again.',
  }
}

export async function bulkDismissJobs(
  input: BulkDismissJobsInput,
  userId: string | null,
): Promise<BulkDismissJobsResult> {
  const { jobIds } = BulkDismissJobsSchema.parse(input)
  const results: BulkDismissJobsResult['results'] = []
  for (const jobId of jobIds) {
    try {
      await dismissJob(jobId, userId, true)
      results.push({ jobId, status: 'dismissed' })
    } catch (error) {
      results.push(bulkJobFailure(jobId, error))
    }
  }
  return {
    dismissed: results.filter((result) => result.status === 'dismissed').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
    results,
  }
}
