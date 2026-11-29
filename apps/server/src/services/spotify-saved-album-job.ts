import type { JsonValue } from '@repo/schemas/common'
import { getJobActivityStage, getJobProgress } from '@repo/schemas/job'
import {
  SPOTIFY_SAVED_ALBUM_TASK,
  SpotifySavedAlbumsInputSchema,
} from '@repo/schemas/spotify'
import type { SpotifyPlaylistJob } from '@repo/schemas/tracks'
import { and, desc, eq, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  SpotifyIdSchema,
  SpotifySavedPageSchema,
  spotifyJson,
} from '@/lib/spotify-api'
import { scrapeJob, spotifySavedAlbumSchedule } from '@/schemas/db'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import {
  getSpotifyAccountStatus,
  spotifyAccountToken,
  spotifyOperation,
} from './spotify-oauth'
import {
  finishSpotifySavedAlbumSchedule,
  isSpotifySavedAlbumScheduleCurrent,
  latestSpotifySavedAlbumScheduleJob,
  nextSavedAlbumCheck,
  readSpotifySavedAlbumSchedule,
} from './spotify-saved-album-schedule'
import { saveSpotifySavedAlbumJobPage } from './spotify-saved-album-store'

const PAGE_SIZE = 50
const PAGES_PER_JOB = 5
const MAX_SCAN_ALBUMS = 10000

const CheckpointSchema = z.object({
  offset: z.number().int().min(0).max(MAX_SCAN_ALBUMS),
  total: z.number().int().nonnegative(),
  pagesRead: z.number().int().positive(),
  seenAlbumIds: z.array(SpotifyIdSchema).max(MAX_SCAN_ALBUMS),
})
const JobOptionsSchema = z.object({
  discovery: SpotifySavedAlbumsInputSchema,
  checkpoint: CheckpointSchema.optional(),
  autoImportSince: z.string().datetime().optional(),
  userId: z.string().min(1),
  groupKey: z.string().min(1),
})
type DiscoveryOptions = z.infer<typeof SpotifySavedAlbumsInputSchema>
type JobOptions = z.infer<typeof JobOptionsSchema>
type SavedPage = z.infer<typeof SpotifySavedPageSchema>
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

const groupKey = (userId: string) => `spotify-saved-albums:${userId}`
const discoveryError = (message: string) =>
  new ServerError({ statusCode: 422, message })

class SavedAlbumScheduleChanged extends ServerError {
  constructor() {
    super({
      statusCode: 409,
      message: 'The Spotify saved album schedule changed.',
    })
  }
}

export async function prepareSpotifySavedAlbumJob(
  userId: string | null,
  input: Record<string, JsonValue>,
) {
  if (!userId) throw discoveryError('Sign in to find saved Spotify albums.')
  if (input.userId !== undefined && input.userId !== userId)
    throw new ServerError({ statusCode: 404, message: 'Job not found' })
  const { discovery, checkpoint, autoImportSince } = JobOptionsSchema.parse({
    ...input,
    userId,
    groupKey: groupKey(userId),
  })
  if (
    autoImportSince &&
    (!discovery.scanAll ||
      !(await isSpotifySavedAlbumScheduleCurrent(userId, autoImportSince)))
  )
    throw new SavedAlbumScheduleChanged()
  const access = await getSpotifyAccountStatus(userId)
  if (!access.configured)
    throw discoveryError(
      'Spotify is not configured. Configure and connect the account first.',
    )
  if (!access.connected)
    throw discoveryError(
      'Connect a Spotify account before discovering saved albums.',
    )
  return {
    userId,
    groupKey: groupKey(userId),
    discovery,
    ...(autoImportSince ? { autoImportSince } : {}),
    ...(checkpoint
      ? {
          checkpoint,
          progress: {
            pagesRead: checkpoint.pagesRead,
            totalPages: expectedPages(discovery, checkpoint),
          },
        }
      : {}),
  }
}

export async function queueSpotifySavedAlbumJob(
  userId: string,
  input: DiscoveryOptions,
): Promise<SpotifyPlaylistJob> {
  const job = await createTaskJob(SPOTIFY_SAVED_ALBUM_TASK, userId, {
    taskOptions: { discovery: SpotifySavedAlbumsInputSchema.parse(input) },
  })
  return {
    jobId: job.id,
    status: job.status,
    errorMessage: job.errorMessage,
    finishedAt: job.finishedAt,
    progress: getJobProgress(job.options),
    activity: getJobActivityStage(job.options),
  }
}

async function readSpotifySavedAlbumJob(
  userId: string,
): Promise<SpotifyPlaylistJob | null> {
  // Polling reads status only; full scan checkpoints can hold many album IDs.
  const [row] = await db
    .select({
      jobId: scrapeJob.id,
      status: scrapeJob.status,
      errorMessage: scrapeJob.errorMessage,
      finishedAt: scrapeJob.finishedAt,
      progress: sql<unknown>`${scrapeJob.options}->'progress'`,
      activity: sql<unknown>`${scrapeJob.options}->'activity'`,
    })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.provider, 'spotify'),
        eq(scrapeJob.requestedByUserId, userId),
        sql`${scrapeJob.options}->>'task' = ${SPOTIFY_SAVED_ALBUM_TASK}`,
        sql`${scrapeJob.options}->>'groupKey' = ${groupKey(userId)}`,
      ),
    )
    .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
    .limit(1)
  return row
    ? {
        jobId: row.jobId,
        status: row.status,
        errorMessage: row.errorMessage,
        finishedAt: row.finishedAt?.toISOString() ?? null,
        progress: getJobProgress(row),
        activity: getJobActivityStage(row),
      }
    : null
}

export async function readSpotifySavedAlbumStatus(userId: string) {
  const [job, sync] = await Promise.all([
    readSpotifySavedAlbumJob(userId),
    readSpotifySavedAlbumSchedule(userId),
  ])
  return { job, sync }
}

/** Recheck the generation under lock after the normal task deduplication check. */
export async function assertSpotifySavedAlbumScheduleDue(
  tx: Transaction,
  userId: string,
  enabledAt: string,
  now: number,
) {
  const [row] = await tx
    .select()
    .from(spotifySavedAlbumSchedule)
    .where(eq(spotifySavedAlbumSchedule.userId, userId))
    .for('update')
  if (!row || row.enabledAt?.toISOString() !== enabledAt)
    throw new SavedAlbumScheduleChanged()
  const status = await latestSpotifySavedAlbumScheduleJob(userId, enabledAt, tx)
  const next = nextSavedAlbumCheck(row, status)
  if (!next || next.getTime() > now)
    throw new ServerError({
      statusCode: 409,
      message: 'The Spotify saved album schedule is not due.',
    })
}

/** Queues due automatic scans while connecting and rate control stay in the task. */
export async function queueDueSpotifySavedAlbumSyncs(
  now = Date.now(),
): Promise<boolean> {
  const rows = await db
    .select()
    .from(spotifySavedAlbumSchedule)
    .where(ne(spotifySavedAlbumSchedule.schedule, 'off'))
  let queued = false
  for (const row of rows) {
    const enabledAt = row.enabledAt?.toISOString()
    const earliest = nextSavedAlbumCheck(row, null)
    if (!enabledAt || !earliest || earliest.getTime() > now) continue
    const status = await latestSpotifySavedAlbumScheduleJob(
      row.userId,
      enabledAt,
    )
    const next = nextSavedAlbumCheck(row, status)
    if (!next || next.getTime() > now) continue
    try {
      await createTaskJob(SPOTIFY_SAVED_ALBUM_TASK, row.userId, {
        scheduled: true,
        scheduledAt: now,
        skipActive: true,
        taskOptions: {
          discovery: { scanAll: true, confirmBroadRun: true },
          autoImportSince: enabledAt,
        },
      })
      queued = true
    } catch (error) {
      // Another job, changed settings or provider safety can defer the scan.
      if (!(error instanceof ServerError)) throw error
    }
  }
  return queued
}

function expectedPages(
  options: DiscoveryOptions,
  checkpoint: Pick<
    NonNullable<JobOptions['checkpoint']>,
    'offset' | 'total' | 'pagesRead'
  >,
) {
  const last = options.scanAll
    ? checkpoint.total
    : Math.min(checkpoint.total, options.offset + options.limit)
  return (
    checkpoint.pagesRead + Math.ceil((last - checkpoint.offset) / PAGE_SIZE)
  )
}

function validatePage(
  page: SavedPage,
  offset: number,
  limit: number,
  knownTotal: number | null,
  seen: Set<string>,
  scanAll: boolean,
) {
  const nextOffset = offset + page.items.length
  if (
    page.offset !== offset ||
    page.items.length > limit ||
    nextOffset > page.total ||
    (page.next !== null && (!page.items.length || nextOffset === page.total))
  )
    throw discoveryError('Invalid Spotify saved album pagination.')
  if (knownTotal !== null && page.total !== knownTotal)
    throw discoveryError(
      'The Spotify library changed during discovery. Start a new scan.',
    )
  if (scanAll && page.total > MAX_SCAN_ALBUMS)
    throw discoveryError(
      'The Spotify library exceeds the 10,000-album scan limit.',
    )
  if (scanAll && nextOffset < page.total && page.next === null)
    throw discoveryError('Spotify returned an incomplete saved library.')
  for (const { album } of page.items) {
    if (seen.has(album.id))
      throw discoveryError(
        'The Spotify library order changed during discovery. Start a new scan.',
      )
    seen.add(album.id)
  }
}

export async function runSpotifySavedAlbumJob(
  context: TaskJobContext,
  input: Record<string, JsonValue>,
): Promise<TaskJobResult> {
  try {
    const options = JobOptionsSchema.parse(input)
    const { userId, discovery, checkpoint, autoImportSince } = options
    if (
      context.requestedByUserId !== userId ||
      options.groupKey !== groupKey(userId)
    )
      throw new ServerError({ statusCode: 404, message: 'Job not found' })
    const assertScheduleCurrent = async () => {
      if (
        autoImportSince &&
        !(await isSpotifySavedAlbumScheduleCurrent(userId, autoImportSince))
      )
        throw new SavedAlbumScheduleChanged()
    }
    const assertActive = async () => {
      await context.assertActive()
      await assertScheduleCurrent()
    }
    await assertActive()
    return await spotifyOperation(
      async (request): Promise<TaskJobResult> => {
        const token = await spotifyAccountToken(userId, request)
        const seen = new Set(checkpoint?.seenAlbumIds)
        let offset = checkpoint?.offset ?? discovery.offset
        let total = checkpoint?.total ?? 0
        let pagesRead = checkpoint?.pagesRead ?? 0
        let totalPages = checkpoint
          ? expectedPages(discovery, checkpoint)
          : null
        await context.progress({ pagesRead, totalPages })
        const stage = 'Reading and saving Spotify albums'
        await context.activity(stage, {
          done: pagesRead,
          ...(totalPages === null ? {} : { total: totalPages }),
          unit: 'pages',
        })
        for (let index = 0; index < PAGES_PER_JOB; index += 1) {
          if (!(await context.isActive())) return { outcome: 'stopped' }
          const limit = discovery.scanAll
            ? pagesRead === 0
              ? PAGE_SIZE
              : Math.min(PAGE_SIZE, total - offset)
            : Math.min(PAGE_SIZE, discovery.limit - (offset - discovery.offset))
          const page = SpotifySavedPageSchema.parse(
            await spotifyJson(request, token, 'me/albums', {
              limit: String(limit),
              offset: String(offset),
            }),
          )
          validatePage(
            page,
            offset,
            limit,
            pagesRead === 0 ? null : total,
            seen,
            discovery.scanAll === true,
          )
          if (!(await context.isActive())) return { outcome: 'stopped' }
          await saveSpotifySavedAlbumJobPage(
            userId,
            context.jobId,
            page,
            autoImportSince,
          ).catch((cause: unknown) => {
            throw new ServerError({
              statusCode: 500,
              message: 'Could not save the Spotify album page.',
              cause,
            })
          })
          await assertScheduleCurrent()
          offset += page.items.length
          total = page.total
          pagesRead += 1
          const done =
            page.next === null ||
            offset >= total ||
            offset > MAX_SCAN_ALBUMS ||
            (!discovery.scanAll && offset - discovery.offset >= discovery.limit)
          totalPages = done
            ? pagesRead
            : expectedPages(discovery, { offset, total, pagesRead })
          await context.progress({ pagesRead, totalPages })
          await context.activity(stage, {
            done: pagesRead,
            total: totalPages,
            unit: 'pages',
          })
          if (done) {
            const scanned = offset - discovery.offset
            return {
              outcome: 'complete',
              message: `Saved ${scanned} Spotify ${scanned === 1 ? 'album' : 'albums'}.`,
              ...(autoImportSince
                ? {
                    persist: (tx: Transaction) =>
                      finishSpotifySavedAlbumSchedule(
                        tx,
                        userId,
                        autoImportSince,
                      ),
                  }
                : {}),
            }
          }
        }
        return {
          outcome: 'continue',
          message: 'The next job continues reading saved Spotify albums.',
          nextOptions: {
            userId,
            groupKey: options.groupKey,
            discovery,
            ...(autoImportSince ? { autoImportSince } : {}),
            checkpoint: { offset, total, pagesRead, seenAlbumIds: [...seen] },
            progress: { pagesRead, totalPages },
          },
        }
      },
      context.jobId,
      assertActive,
    )
  } catch (error) {
    if (error instanceof SavedAlbumScheduleChanged)
      return { outcome: 'stopped', stoppedMessage: error.message }
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}
