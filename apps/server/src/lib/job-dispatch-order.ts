import { sql, type AnyColumn } from 'drizzle-orm'
import { SPOTIFY_PLAYLIST_IMPORT_TASK } from '@repo/schemas/tracks'

/**
 * A provider's queued jobs run highest `options.dispatchPriority` first
 * (0 when unset), then oldest first, so work someone is waiting on is not
 * stuck behind a bulk run. Jobs without a priority keep their order.
 */
export const dispatchPriorityOrder = (options: AnyColumn) => sql`case
  when ${options}->>'dispatchPriority' ~ '^[0-9]{1,3}$'
  then (${options}->>'dispatchPriority')::int else 0 end desc`

/** A local playlist import can dispatch once its exact provider read ends. */
export const playlistSnapshotDependencyReady = (options: AnyColumn) => sql`(
  coalesce(${options}->>'task', '') <> ${SPOTIFY_PLAYLIST_IMPORT_TASK}
  or ${options}#>>'{publicSnapshot,jobId}' is null or not exists (
    select 1 from scrape_job playlist_read_job
    where playlist_read_job.id = ${options}#>>'{publicSnapshot,jobId}'
      and playlist_read_job.status in ('queued', 'running')
  )
)`
