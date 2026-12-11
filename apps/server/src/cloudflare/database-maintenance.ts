import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { writeRequestLog } from '@/lib/request-log'
import {
  refreshAlbumFacetVocabularyForMaintenance,
  refreshFilmFacetVocabularyForMaintenance,
  refreshRecordingBrowseOrderForMaintenance,
  refreshTrackFacetVocabularyForMaintenance,
} from '@/services/browse'
import {
  runDeviceFeedMaintenance,
  type DeviceFeedRunCounts,
} from '@/services/device-feed'
import { refreshBrowseSearchForMaintenance } from '@/services/browse-search-index'
import { recoverInterruptedSimilarReads } from '@/services/jobs'
import { refreshMusicBrainzIdPassForMaintenance } from '@/services/musicbrainz-id-pass/pending'
import type { RecordingOrderMaintenanceSource } from '@/services/recording-groups'
import { refreshResourceSearchForMaintenance } from '@/services/resource-search-index'
import { refreshTrackDuplicatesForMaintenance } from '@/services/track-duplicates'

/** One bounded round trip on a fresh invocation pool, even when the library is idle. */
async function probeDatabase() {
  const start = performance.now()
  let available = false
  try {
    await db.execute(sql`select 1`)
    available = true
  } finally {
    writeRequestLog({
      event: 'database.probe',
      outcome: available ? 'ok' : 'failed',
      durationMs: performance.now() - start,
    })
  }
}

async function refreshCache(
  event:
    | { event: 'database.facet-maintenance' }
    | { event: 'database.album-facet-maintenance' }
    | { event: 'database.film-facet-maintenance' }
    | { event: 'database.duplicate-maintenance' }
    | { event: 'database.device-feed-maintenance' }
    | { event: 'database.browse-search-maintenance' }
    | { event: 'database.resource-search-maintenance' }
    | { event: 'database.musicbrainz-id-pass-maintenance' }
    | {
        event: 'database.recording-order-maintenance'
        source: RecordingOrderMaintenanceSource
      },
  refresh: () => Promise<
    | boolean
    | {
        published: boolean
        renderFailures: Partial<Record<string, number>>
        run?: DeviceFeedRunCounts
      }
  >,
) {
  const refreshStart = performance.now()
  let outcome: 'skipped' | 'published' | 'deferred' | 'failed' = 'failed'
  let renderFailures: Partial<Record<string, number>> = {}
  let run: DeviceFeedRunCounts | undefined
  try {
    const result = await refresh()
    if (typeof result === 'object') {
      renderFailures = result.renderFailures
      run = result.run
    }
    const published = typeof result === 'object' ? result.published : result
    outcome = published
      ? 'published'
      : run?.interruption
        ? 'deferred'
        : 'skipped'
  } finally {
    writeRequestLog({
      ...event,
      outcome,
      durationMs: performance.now() - refreshStart,
      ...(Object.keys(renderFailures).length > 0 && { renderFailures }),
      ...run,
    })
  }
}

export function runRecordingOrderMaintenance(
  source: RecordingOrderMaintenanceSource,
) {
  return refreshCache(
    { event: 'database.recording-order-maintenance', source },
    () => refreshRecordingBrowseOrderForMaintenance(source),
  )
}

export async function runDatabaseMaintenance(scheduledTime: number) {
  // The existing five-minute maintenance cron also supplies one daily probe.
  const tick = new Date(scheduledTime)
  if (tick.getUTCHours() === 20 && tick.getUTCMinutes() === 0)
    await probeDatabase()
  const rebuilds = [
    recoverInterruptedSimilarReads,
    () =>
      refreshCache(
        { event: 'database.facet-maintenance' },
        refreshTrackFacetVocabularyForMaintenance,
      ),
    () =>
      refreshCache(
        { event: 'database.album-facet-maintenance' },
        refreshAlbumFacetVocabularyForMaintenance,
      ),
    () =>
      refreshCache(
        { event: 'database.film-facet-maintenance' },
        refreshFilmFacetVocabularyForMaintenance,
      ),
    () => runRecordingOrderMaintenance('scheduled'),
    () =>
      refreshCache(
        { event: 'database.duplicate-maintenance' },
        refreshTrackDuplicatesForMaintenance,
      ),
    // Before the device feed, which can run for minutes with a backlog.
    () =>
      refreshCache({ event: 'database.browse-search-maintenance' }, () =>
        refreshBrowseSearchForMaintenance(),
      ),
    () =>
      refreshCache({ event: 'database.resource-search-maintenance' }, () =>
        refreshResourceSearchForMaintenance(),
      ),
    // Looks marked items up on the local MusicBrainz database, within a
    // minute, before the device feed.
    () =>
      refreshCache({ event: 'database.musicbrainz-id-pass-maintenance' }, () =>
        refreshMusicBrainzIdPassForMaintenance(),
      ),
    () =>
      refreshCache({ event: 'database.device-feed-maintenance' }, () =>
        runDeviceFeedMaintenance({ scheduledTime }),
      ),
  ]
  let firstFailure: { reason: unknown } | undefined
  // Keep expensive rebuilds from competing within the same cron invocation.
  for (const rebuild of rebuilds)
    try {
      await rebuild()
    } catch (reason) {
      firstFailure ??= { reason }
    }
  if (firstFailure) throw firstFailure.reason
}
