import { sql, type AnyColumn } from 'drizzle-orm'
import { SPOTIFY_PLAYLIST_IMPORT_TASK } from '@repo/schemas/tracks'

/** A collection pause holds only its unclaimed jobs, including delivered messages. */
export const batchReady = (options: AnyColumn) =>
  sql`${options}->>'collectionBatchPaused' is distinct from 'true'`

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

/** An album admission waits for its current provider job to reach a terminal state. */
export const albumAdmissionDependencyReady = (options: AnyColumn) => sql`(
  ${options}#>>'{albumAdmission,waitingFor}' is null or not exists (
    select 1 from scrape_job admission_lookup
    where admission_lookup.id = ${options}#>>'{albumAdmission,waitingFor}'
      and admission_lookup.status in ('queued', 'running')
  )
)`
