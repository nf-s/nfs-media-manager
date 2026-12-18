import { and, eq, gte, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  isProviderItemAmbiguousError,
  isProviderItemNotFoundError,
  ProviderRequestError,
} from '@repo/media-plugin-sdk'
import {
  SOUNDCHARTS_PLACEMENTS_TASK,
  SOUNDCHARTS_SNAPSHOT_TASK,
  PublicPlaylistReadSchema,
  SoundchartsIdSchema,
  SoundchartsPlacementsQuerySchema,
  soundchartsPlacementSortKey,
} from '@repo/schemas/soundcharts'
import { env } from '@/env'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import {
  createProviderResponseRecorder,
  ProviderResponseStorageError,
  providerResponseSecretValues,
} from '@/lib/provider-response-history'
import {
  fetchSoundchartsPlaylistMetadata,
  fetchSoundchartsPlacements,
  fetchSoundchartsRecording,
  fetchSoundchartsSnapshot,
  SOUNDCHARTS_PROVIDER,
  soundchartsPlugin,
  soundchartsToken,
} from '@/plugins/builtin/soundcharts'
import { providerResponse, providerSecret, scrapeJob } from '@/schemas/db'
import type { JobTransaction, TaskJobContext, TaskJobResult } from './jobs'
import { providerOperation } from './manual-add'
import { latestCatalogResponseId } from './music-catalog-observations'
import { createProviderRequest } from './provider-requests'
import {
  nextTaskResponseOrdinal,
  saveProviderResponseCapture,
} from './provider-response-history'
import {
  getSoundchartsPlaylistSource,
  getSoundchartsSeed,
  bindSoundchartsPlacementJob,
  publishSoundchartsPlacements,
  publishSoundchartsSnapshot,
} from './soundcharts-catalogue'
import { soundchartsMetadata } from './soundcharts-playlists'
import { listingRequested } from './public-playlist-source'
import {
  checkPlaylistSync,
  playlistDateOrder,
  readPlaylistGeneration,
} from './public-playlist-incremental'

const PlacementsOptionsSchema = SoundchartsPlacementsQuerySchema.extend({
  itemId: SoundchartsIdSchema,
})
const SnapshotOptionsSchema = z.object({
  playlistId: SoundchartsIdSchema,
  read: PublicPlaylistReadSchema.optional(),
})

const PlacementSubjectSchema = PlacementsOptionsSchema.extend({
  recordingId: SoundchartsIdSchema.nullable(),
})

export function soundchartsPlacementJobSubject(input: Record<string, unknown>) {
  const { itemId, platform, offset, recordingId, ...sort } =
    PlacementSubjectSchema.parse(input)
  const sameItem = sql`${scrapeJob.options}->>'itemId' = ${itemId}`
  return and(
    sql`${scrapeJob.options}->>'platform' = ${platform}`,
    sql`${scrapeJob.options}->>'offset' = ${String(offset)}`,
    sql`${scrapeJob.options}->>'placementSort' = ${soundchartsPlacementSortKey(sort)}`,
    recordingId
      ? or(
          sql`${scrapeJob.options}->>'recordingId' = ${recordingId}`,
          and(sql`${scrapeJob.options}->>'recordingId' is null`, sameItem),
        )
      : sameItem,
  )
}

export async function soundchartsFetchConfigured(): Promise<boolean> {
  if (!env.SCRAPING_ENABLED) return false
  const credentials = await db
    .select({ key: providerSecret.key })
    .from(providerSecret)
    .where(eq(providerSecret.provider, SOUNDCHARTS_PROVIDER))
  const keys = new Set(credentials.map(({ key }) => key))
  return soundchartsPlugin.manifest.secrets.every(({ key }) => keys.has(key))
}

async function requireSoundchartsFetch() {
  if (!(await soundchartsFetchConfigured()))
    throw new ServerError({
      statusCode: 422,
      message:
        'Enable scraping and configure Soundcharts credentials in Providers.',
    })
}

async function requireSeed(itemId: string) {
  const seed = await getSoundchartsSeed(itemId)
  if (!seed.recordingId && !seed.spotifyId && !seed.isrc)
    throw new ServerError({
      statusCode: 409,
      message: 'This track has no Spotify recording ID or ISRC.',
    })
  return seed
}

async function requirePlaylist(playlistId: string) {
  const source = await getSoundchartsPlaylistSource(playlistId)
  if (!source)
    throw new ServerError({
      statusCode: 404,
      message: 'Soundcharts playlist not found.',
    })
  return source
}

export async function prepareSoundchartsPlacements(
  _userId: string | null,
  input: Record<string, unknown>,
) {
  await requireSoundchartsFetch()
  const options = PlacementsOptionsSchema.parse(input)
  const seed = await requireSeed(options.itemId)
  return {
    ...options,
    placementSort: soundchartsPlacementSortKey(options),
    itemId: seed.itemId,
    recordingId: seed.recordingId,
    groupKey: createStableId(
      SOUNDCHARTS_PLACEMENTS_TASK,
      JSON.stringify([
        seed.recordingId ?? seed.itemId,
        options.platform,
        options.offset,
        options.sortBy,
        options.sortOrder,
      ]),
    ),
  }
}

export async function prepareSoundchartsSnapshot(
  _userId: string | null,
  input: Record<string, unknown>,
) {
  await requireSoundchartsFetch()
  const { playlistId, read } = SnapshotOptionsSchema.parse(input)
  const source = await requirePlaylist(playlistId)
  return {
    playlistId: source.playlistId,
    ...(read && { read }),
    groupKey: createStableId(SOUNDCHARTS_SNAPSHOT_TASK, source.playlistId),
  }
}

type Request = ReturnType<typeof createProviderRequest>

function readSoundcharts<T>(
  context: TaskJobContext,
  execute: (
    request: Request,
    token: string,
    firstOrdinal: number,
  ) => Promise<T>,
) {
  return providerOperation(
    SOUNDCHARTS_PROVIDER,
    async ({ secrets }, plugin) => {
      await context.assertActive()
      const token = await soundchartsToken(secrets)
      const firstOrdinal = await nextTaskResponseOrdinal(context.jobId)
      const recorder = createProviderResponseRecorder(
        (capture) =>
          saveProviderResponseCapture({
            jobId: context.jobId,
            provider: SOUNDCHARTS_PROVIDER,
            attempt: 1,
            capture,
          }),
        [...providerResponseSecretValues(secrets), token],
        undefined,
        undefined,
        undefined,
        { firstOrdinal },
      )
      const request = createProviderRequest(plugin, context.assertActive, {
        beginResponseCapture: recorder('task'),
        maxSlotWaitMs: context.maxSlotWaitMs,
      })
      const result = await execute(request, token, firstOrdinal)
      recorder.assertStored()
      return result
    },
    context.assertActive,
    'fetching public playlists',
  )
}

async function requireResponse(jobId: string) {
  const responseId = await latestCatalogResponseId(
    db,
    jobId,
    SOUNDCHARTS_PROVIDER,
  )
  if (!responseId) throw new ProviderResponseStorageError()
  return responseId
}

function capturedResponses(jobId: string, firstOrdinal: number) {
  return db
    .select({ id: providerResponse.id })
    .from(providerResponse)
    .where(
      and(
        eq(providerResponse.jobId, jobId),
        eq(providerResponse.provider, SOUNDCHARTS_PROVIDER),
        eq(providerResponse.phase, 'task'),
        eq(providerResponse.attempt, 1),
        gte(providerResponse.ordinal, firstOrdinal),
        gte(providerResponse.status, 200),
        lt(providerResponse.status, 300),
      ),
    )
    .orderBy(providerResponse.ordinal)
}

export async function soundchartsTaskFailure(
  context: TaskJobContext,
  error: unknown,
): Promise<TaskJobResult> {
  if (!(await context.isActive())) return { outcome: 'stopped' }
  const reason: unknown =
    error instanceof ServerError && error.cause ? error.cause : error
  if (isProviderItemNotFoundError(reason))
    return {
      outcome: 'failed',
      error: reason,
      failureClassification: 'not-found',
    }
  if (isProviderItemAmbiguousError(reason))
    return {
      outcome: 'failed',
      error: reason,
      failureClassification: 'ambiguous',
    }
  if (reason instanceof ProviderRequestError)
    return { outcome: 'failed', error: reason }
  return { outcome: 'failed', error }
}

async function readPlacementPage(
  context: TaskJobContext,
  {
    itemId,
    platform,
    offset,
    ...sort
  }: z.infer<typeof PlacementsOptionsSchema>,
  singleJob?: { recordingId: unknown },
  publicEntry?: Awaited<ReturnType<typeof getSoundchartsSeed>>,
) {
  await requireSoundchartsFetch()
  const seed = publicEntry ?? (await requireSeed(itemId))
  const observedAt = new Date()
  const { page, recordingId, responseId, lookupResponseId } =
    await readSoundcharts(context, async (request, token, firstOrdinal) => {
      const capturedResponse = async () => {
        if (singleJob) return requireResponse(context.jobId)
        const latest = (
          await capturedResponses(context.jobId, firstOrdinal)
        ).at(-1)
        if (!latest) throw new ProviderResponseStorageError()
        return latest.id
      }
      let recordingId = seed.recordingId
      let lookupResponseId: string | undefined
      if (!recordingId) {
        await context.activity('Finding the recording in Soundcharts')
        recordingId = await fetchSoundchartsRecording(request, token, seed)
        lookupResponseId = await capturedResponse()
        await context.assertActive()
        if (singleJob)
          await bindSoundchartsPlacementJob(context.jobId, recordingId, {
            itemId: seed.itemId,
            responseId: lookupResponseId,
            observedAt,
          })
      } else if (singleJob && singleJob.recordingId !== recordingId) {
        await bindSoundchartsPlacementJob(context.jobId, recordingId)
      }
      await context.activity('Reading public playlists')
      const page = await fetchSoundchartsPlacements(
        request,
        token,
        recordingId,
        platform,
        offset,
        sort,
      )
      const responseId = await capturedResponse()
      if (responseId === lookupResponseId)
        throw new ProviderResponseStorageError()
      return { page, recordingId, responseId, lookupResponseId }
    })
  await context.assertActive()
  return {
    page,
    recordingId,
    persist: (tx: JobTransaction) =>
      publishSoundchartsPlacements(
        {
          ...page,
          itemId: seed.itemId,
          platform,
          offset,
          sort,
          recordingId,
          jobId: context.jobId,
          observedAt,
          responseId,
          ...(!singleJob && { version: responseId, lookupResponseId }),
          ...(publicEntry && { publicEntry: true }),
        },
        tx,
      ),
  }
}

export async function readExplorePlacementPage(
  context: TaskJobContext,
  itemId: string,
  offset: number,
  publicEntry?: Awaited<ReturnType<typeof getSoundchartsSeed>>,
): Promise<{
  recordingId: string
  nextOffset: number | null
  persist: (tx: JobTransaction) => Promise<void>
}> {
  const { page, persist, recordingId } = await readPlacementPage(
    context,
    PlacementsOptionsSchema.parse({ itemId, offset, platform: 'spotify' }),
    undefined,
    publicEntry,
  )
  return { nextOffset: page.nextOffset, persist, recordingId }
}

export async function runSoundchartsPlacements(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const { page, persist } = await readPlacementPage(
      context,
      PlacementsOptionsSchema.parse(input),
      { recordingId: input.recordingId },
    )
    return {
      outcome: 'complete',
      message: `Soundcharts returned ${page.placements.length} playlist placements.`,
      persist,
    }
  } catch (error) {
    return soundchartsTaskFailure(context, error)
  }
}

class PlaylistSourceChanged extends Error {}

export async function runSoundchartsSnapshot(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const { playlistId, read } = SnapshotOptionsSchema.parse(input)
    await requireSoundchartsFetch()
    const source = await requirePlaylist(playlistId)
    const assertSelected = async () => {
      await context.assertActive()
      if (
        source.platform === 'spotify' &&
        !(await listingRequested(
          db,
          source.playlistId,
          SOUNDCHARTS_PROVIDER,
          context.jobId,
        ))
      )
        throw new PlaylistSourceChanged('Playlist source changed.')
    }
    await assertSelected()
    const previous = read?.version
      ? await readPlaylistGeneration(
          db,
          source.playlistId,
          SOUNDCHARTS_PROVIDER,
          read.version,
        )
      : undefined
    if (
      read?.version &&
      (!previous ||
        previous.marker.relationshipRole === 'playlist_progress' ||
        previous.entries.length !==
          (previous.marker.details?.loaded ?? previous.marker.details?.total) ||
        previous.entries.some((entry, index) => entry.position !== index + 1))
    )
      throw new Error(
        'The saved playlist version is incomplete. Refresh the playlist.',
      )
    const prefix = read?.action === 'more' ? previous?.entries : undefined
    if (
      read?.action === 'more' &&
      (!prefix?.length ||
        previous?.marker.relationshipRole !== 'playlist_preview' ||
        previous.marker.details?.canResume === false)
    )
      throw new Error(
        'The saved playlist cannot continue. Refresh the playlist.',
      )
    const start = prefix?.length ?? 0
    const syncing =
      read?.action === 'sync' && previous?.entries.length ? previous : undefined
    const observedAt = new Date()
    await context.activity('Reading the public playlist track list')
    const { snapshot, pages, responseId } = await readSoundcharts(
      { ...context, assertActive: assertSelected },
      async (request, token, firstOrdinal) => {
        const positions: { first: number; last: number }[] = []
        const snapshot = await fetchSoundchartsSnapshot(
          request,
          token,
          source.providerPlaylistId,
          source.platform,
          async (range) => {
            positions.push(range)
          },
          {
            start,
            limit: read?.limit,
            stop: syncing
              ? (entries, total) =>
                  checkPlaylistSync(
                    entries,
                    syncing,
                    'recordingId',
                    total,
                    false,
                  ).kind !== 'pending'
              : undefined,
          },
        )
        // Requests and capture complete in page order. A retry records its reused
        // response in this run's ordinal range, while failed requests stay in History.
        const responses = await capturedResponses(context.jobId, firstOrdinal)
        const [firstPage] = responses
        if (!firstPage || responses.length !== positions.length)
          throw new ProviderResponseStorageError()
        const pages = positions.map((range, index) => {
          const page = responses[index]
          if (!page) throw new ProviderResponseStorageError()
          return { ...range, responseId: page.id }
        })
        if (
          start + snapshot.entries.length < snapshot.total ||
          syncing ||
          prefix ||
          (snapshot.playlistMetadata.description &&
            snapshot.playlistMetadata.genres != null)
        )
          return { snapshot, pages, responseId: firstPage.id }

        await context.activity('Reading public playlist metadata')
        const metadata = await fetchSoundchartsPlaylistMetadata(
          request,
          token,
          source.providerPlaylistId,
          source.platform,
        ).catch((error: unknown) => {
          if (
            isProviderItemNotFoundError(error) ||
            error instanceof ProviderRequestError
          )
            return null
          throw error
        })
        if (!metadata) return { snapshot, pages, responseId: firstPage.id }
        const playlistMetadataResponseId = await requireResponse(context.jobId)
        return {
          snapshot: {
            ...snapshot,
            playlistMetadata: soundchartsMetadata(
              snapshot.playlistMetadata,
              metadata,
            ),
            playlistMetadataResponseId,
          },
          pages,
          responseId: firstPage.id,
        }
      },
    )
    await assertSelected()
    if (
      prefix &&
      (!previous ||
        snapshot.total !== previous.marker.details?.total ||
        (snapshot.sourceObservedAt?.toISOString() ?? null) !==
          previous.marker.details?.sourceObservedAt)
    )
      throw new Error(
        'The playlist changed between pages. Refresh the playlist.',
      )
    const partial = start + snapshot.entries.length < snapshot.total
    const decision =
      syncing && partial
        ? checkPlaylistSync(
            snapshot.entries,
            syncing,
            'recordingId',
            snapshot.total,
            true,
          )
        : undefined
    const pauseReason =
      decision?.kind === 'unsafe'
        ? decision.reason
        : partial
          ? playlistDateOrder([
              ...(prefix ?? []).map((row) => row.details ?? {}),
              ...snapshot.entries,
            ])
          : undefined
    const retain = decision?.kind === 'unsafe' ? syncing : undefined
    const tail =
      decision?.kind === 'overlap'
        ? syncing?.entries.slice(decision.matched)
        : retain?.entries
    const previousTotal = retain?.marker.details?.total
    return {
      outcome: 'complete',
      message:
        pauseReason ??
        `Saved ${snapshot.entries.length} public playlist entries.`,
      persist: (tx) =>
        publishSoundchartsSnapshot(
          {
            ...snapshot,
            prefix,
            tail,
            pauseReason,
            total:
              typeof previousTotal === 'number'
                ? previousTotal
                : snapshot.total,
            entries: retain ? [] : snapshot.entries,
            playlistId: source.playlistId,
            jobId: context.jobId,
            observedAt,
            responseId,
            pages: retain ? undefined : pages,
          },
          tx,
        ),
    }
  } catch (error) {
    if (error instanceof PlaylistSourceChanged)
      return { outcome: 'stopped', stoppedMessage: error.message }
    return soundchartsTaskFailure(context, error)
  }
}
