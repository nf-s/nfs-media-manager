import type { z } from 'zod'
import type { JobStatusSchema } from '@repo/schemas/job'
import type { PlaylistSyncSchedule } from '@repo/schemas/tracks'

export const PENDING_PLAYLIST_MINUTES = 5

export const playlistScheduleMinutes: Record<
  PlaylistSyncSchedule,
  number | null
> = {
  off: null,
  '1h': 60,
  '3h': 3 * 60,
  '6h': 6 * 60,
  daily: 24 * 60,
  weekly: 7 * 24 * 60,
}

/**
 * When a playlist's schedule next queues an import, measured from the last
 * completed check. Like the YouTube and Last.fm schedules, it waits while an
 * import is queued or running and after a failed or cancelled one, until
 * the owner imports the playlist again.
 */
export function nextPlaylistSyncAt(input: {
  syncable: boolean
  schedule: PlaylistSyncSchedule
  checkedAt: Date | null
  importedAt: Date | null
  lastPendingAt?: Date | null
  jobStatus: z.infer<typeof JobStatusSchema> | null
}): Date | null {
  const minutes = playlistScheduleMinutes[input.schedule]
  const from = input.checkedAt ?? input.importedAt
  if (!input.syncable) return null
  if (input.jobStatus !== null && input.jobStatus !== 'succeeded') return null
  const scheduled =
    minutes !== null && from ? from.getTime() + minutes * 60 * 1000 : Infinity
  const pending = input.lastPendingAt
    ? input.lastPendingAt.getTime() + PENDING_PLAYLIST_MINUTES * 60 * 1000
    : Infinity
  const next = Math.min(scheduled, pending)
  return Number.isFinite(next) ? new Date(next) : null
}
