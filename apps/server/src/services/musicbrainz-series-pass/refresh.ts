import { sql } from 'drizzle-orm'
import type { db } from '@/lib/db'
import {
  persistCollectionSimilarityPlan,
  planCollectionSimilarityLists,
} from '@/services/collection-similarity-lists'
import type { MusicBrainzLocalDatabase } from '@/services/musicbrainz-local/database'
import { persistSeriesLinks } from './persist'
import {
  eachMusicBrainzSeriesPassWindow,
  planMusicBrainzSeriesPassWindow,
  type MusicBrainzSeriesPassLinkWrite,
} from './plan'
import { createMusicBrainzSeriesPassReport } from './report'
import { verifyMusicBrainzSeriesPass } from './verify'

/** A scheduled refresh can fill missing recording and artist links only.
 * Check the whole export and every window before writing anything. */
export async function refreshSeriesLinks(
  database: Pick<typeof db, 'transaction'>,
  local: MusicBrainzLocalDatabase,
  runId: string,
) {
  return database.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read`)
    const lock = await tx.execute(sql`
      select 1 where pg_try_advisory_xact_lock(hashtext('musicbrainz-series-refresh'))`)
    if (!lock.rows.length) throw new Error('Series refresh already running.')

    const check = await verifyMusicBrainzSeriesPass(tx, local)
    const missing = check.links.linkableUnlinked
    if (check.ok) return { linked: 0, weights: 0 }
    if (
      [check.series, check.relationships, check.members].some(
        (rows) => rows.sourceOnly.count || rows.storedOnly.count,
      ) ||
      check.links.conflicting.count ||
      check.links.unverifiable.count ||
      check.collections.missingItems.count ||
      !missing.count ||
      Object.keys(missing.groups).some(
        (key) => key !== 'track' && key !== 'artist',
      )
    )
      throw new Error(
        'Unexpected series differences. Review the series verification before applying changes.',
      )

    const pending: MusicBrainzSeriesPassLinkWrite[] = []
    const report = createMusicBrainzSeriesPassReport()
    await eachMusicBrainzSeriesPassWindow({ window: 1000 }, async (window) => {
      const plan = await planMusicBrainzSeriesPassWindow(tx, local, window)
      if (plan.exportName !== check.exportName)
        throw new Error('The local export changed during refresh.')
      report.add(plan)
      pending.push(...plan.links.writes)
      return { series: plan.windowIds.length, next: plan.next }
    })
    const { links, ...changes } = report.result(0).writes
    if (
      Object.values(changes).some((n) => n !== 0) ||
      Object.keys(links).some(
        (key) => key !== 'track/recording' && key !== 'artist/artist',
      ) ||
      (links['track/recording'] ?? 0) !== (missing.groups.track ?? 0) ||
      (links['artist/artist'] ?? 0) !== (missing.groups.artist ?? 0)
    )
      throw new Error(
        'Unexpected series plan. Review the full plan before applying changes.',
      )

    const written = await persistSeriesLinks(tx, pending, runId)
    if (Object.values(written).reduce((sum, n) => sum + n, 0) !== missing.count)
      throw new Error('Series links changed during refresh.')
    const lists = await planCollectionSimilarityLists(tx)
    if (lists.deletes.length)
      throw new Error(
        'Unexpected list removals. Review list weights before applying changes.',
      )
    await persistCollectionSimilarityPlan(tx, lists, {
      runId,
      runAt: new Date(),
    })
    return { linked: missing.count, weights: lists.writes.length }
  })
}
