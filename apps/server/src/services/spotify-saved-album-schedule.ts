import { and, desc, eq, sql } from 'drizzle-orm'
import { SPOTIFY_SAVED_ALBUM_TASK } from '@repo/schemas/spotify'
import {
  PlaylistSyncScheduleSchema,
  type PlaylistSyncSchedule,
  type SpotifyPlaylistJob,
} from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { nextPlaylistSyncAt } from '@/lib/playlist-sync'
import { scrapeJob, spotifySavedAlbumSchedule } from '@/schemas/db'
import { getSpotifyAccountStatus } from './spotify-oauth'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export function currentSchedule(userId: string, enabledAt: string) {
  return and(
    eq(spotifySavedAlbumSchedule.userId, userId),
    eq(spotifySavedAlbumSchedule.enabledAt, new Date(enabledAt)),
  )
}

export async function latestSpotifySavedAlbumScheduleJob(
  userId: string,
  enabledAt: string,
  reader: Pick<typeof db, 'select'> = db,
) {
  const [job] = await reader
    .select({ status: scrapeJob.status })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.provider, 'spotify'),
        eq(scrapeJob.requestedByUserId, userId),
        sql`${scrapeJob.options}->>'task' = ${SPOTIFY_SAVED_ALBUM_TASK}`,
        sql`${scrapeJob.options}->>'autoImportSince' = ${enabledAt}`,
      ),
    )
    .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
    .limit(1)
  return job?.status ?? null
}

export function nextSavedAlbumCheck(
  row: typeof spotifySavedAlbumSchedule.$inferSelect,
  jobStatus: SpotifyPlaylistJob['status'] | null,
) {
  return nextPlaylistSyncAt({
    syncable: true,
    schedule: PlaylistSyncScheduleSchema.parse(row.schedule),
    checkedAt: row.checkedAt,
    importedAt: row.enabledAt,
    jobStatus,
  })
}

export async function readSpotifySavedAlbumSchedule(userId: string) {
  const [row] = await db
    .select()
    .from(spotifySavedAlbumSchedule)
    .where(eq(spotifySavedAlbumSchedule.userId, userId))
  const schedule = PlaylistSyncScheduleSchema.parse(row?.schedule ?? 'off')
  const enabledAt = row?.enabledAt.toISOString() ?? null
  const next =
    row && enabledAt
      ? nextSavedAlbumCheck(
          row,
          await latestSpotifySavedAlbumScheduleJob(userId, enabledAt),
        )
      : null
  return {
    schedule,
    enabledAt,
    checkedAt: row?.checkedAt?.toISOString() ?? null,
    nextScheduledAt: next?.toISOString() ?? null,
  }
}

export async function setSpotifySavedAlbumSchedule(
  userId: string,
  schedule: PlaylistSyncSchedule,
) {
  if (schedule === 'off') {
    await db
      .delete(spotifySavedAlbumSchedule)
      .where(eq(spotifySavedAlbumSchedule.userId, userId))
  } else {
    if (!(await getSpotifyAccountStatus(userId)).connected)
      throw new ServerError({
        statusCode: 422,
        message: 'Connect Spotify before scheduling saved album imports.',
      })
    await db
      .insert(spotifySavedAlbumSchedule)
      .values({ userId, schedule, enabledAt: new Date() })
      .onConflictDoUpdate({
        target: spotifySavedAlbumSchedule.userId,
        set: { schedule },
      })
  }
  return readSpotifySavedAlbumSchedule(userId)
}

export async function isSpotifySavedAlbumScheduleCurrent(
  userId: string,
  enabledAt: string,
) {
  return Boolean(
    await db.$count(
      spotifySavedAlbumSchedule,
      currentSchedule(userId, enabledAt),
    ),
  )
}

export async function finishSpotifySavedAlbumSchedule(
  tx: Transaction,
  userId: string,
  enabledAt: string,
) {
  await tx
    .update(spotifySavedAlbumSchedule)
    .set({ checkedAt: new Date() })
    .where(currentSchedule(userId, enabledAt))
}
