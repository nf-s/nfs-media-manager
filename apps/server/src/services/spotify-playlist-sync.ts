import { and, desc, eq, isNotNull, ne, or } from 'drizzle-orm'
import {
  SPOTIFY_PLAYLIST_IMPORT_TASK,
  type PlaylistSyncSchedule,
} from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { playlist, playlistPendingAddition } from '@/schemas/db'
import { createTaskJob } from './jobs'
import { queueDuePublicPlaylistSyncs } from './soundcharts'
import { storedImportTarget } from './spotify-playlists'
import {
  isPublicSpotifyImportSnapshot,
  latestSpotifyJobs,
  playlistSync,
  storedGroupKey,
} from './spotify-playlist-state'

/** Sets how often an imported playlist is imported again; off by default. */
export async function setPlaylistSyncSchedule(
  playlistId: string,
  schedule: PlaylistSyncSchedule,
  userId: string,
) {
  const [row] = await db
    .select({
      source: playlist.source,
      spotifyId: playlist.spotifyId,
      snapshotId: playlist.snapshotId,
    })
    .from(playlist)
    .where(eq(playlist.id, playlistId))
  if (!row)
    throw new ServerError({ statusCode: 404, message: 'Playlist not found' })
  if (
    storedGroupKey(row) === null ||
    isPublicSpotifyImportSnapshot(row.snapshotId)
  )
    throw new ServerError({
      statusCode: 422,
      message:
        'Only imported Spotify playlists and Liked Songs can be synced on a schedule.',
    })
  await db
    .update(playlist)
    .set({ syncSchedule: schedule, syncUserId: userId })
    .where(eq(playlist.id, playlistId))
}

/**
 * Queues an import of each playlist whose schedule is due. Nothing is queued
 * for a playlist with an import queued or running, after a failed or
 * cancelled import, or while Spotify is cooling down or halted.
 */
export async function queueDueSpotifyPlaylistSyncs(
  now = Date.now(),
): Promise<boolean> {
  const pending = db
    .selectDistinctOn([playlistPendingAddition.playlistId], {
      playlistId: playlistPendingAddition.playlistId,
      addedAt: playlistPendingAddition.addedAt,
      userId: playlistPendingAddition.addedByUserId,
    })
    .from(playlistPendingAddition)
    .where(eq(playlistPendingAddition.state, 'pending'))
    .orderBy(
      playlistPendingAddition.playlistId,
      desc(playlistPendingAddition.addedAt),
    )
    .as('pending')
  const rows = await db
    .select({
      row: playlist,
      lastPendingAt: pending.addedAt,
      addedBy: pending.userId,
    })
    .from(playlist)
    .leftJoin(pending, eq(playlist.id, pending.playlistId))
    .where(
      and(
        isNotNull(playlist.source),
        or(
          and(ne(playlist.syncSchedule, 'off'), isNotNull(playlist.syncUserId)),
          isNotNull(pending.userId),
        ),
      ),
    )
  let queued = await queueDuePublicPlaylistSyncs(now)
  if (!rows.length) return queued
  const jobs = await latestSpotifyJobs(SPOTIFY_PLAYLIST_IMPORT_TASK)
  for (const { row, lastPendingAt, addedBy } of rows) {
    const key = storedGroupKey(row)
    const target = storedImportTarget(row)
    const userId = addedBy ?? row.syncUserId
    if (!key || !target || !userId) continue
    const job = jobs.get(key)?.job ?? null
    const next = playlistSync({ ...row, lastPendingAt }, job).nextScheduledAt
    if (!next || Date.parse(next) > now) continue
    const scheduled = playlistSync(row, job).nextScheduledAt
    const syncTrigger = scheduled && scheduled === next ? 'schedule' : 'pending'
    try {
      await createTaskJob(SPOTIFY_PLAYLIST_IMPORT_TASK, userId, {
        scheduled: true,
        taskOptions: { ...target, syncTrigger },
      })
      queued = true
    } catch (error) {
      // A cooldown, halt or disconnected account defers the import to a later check.
      if (!(error instanceof ServerError)) throw error
    }
  }
  return queued
}
