import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { queryCatalogLockProbe } from '@/lib/db'
import { recordsCatalogLockBlockers } from '@/lib/request-log'

// The two-integer advisory namespace is separate from the catalog gate.
// Codes are fixed labels and never contain request, provider or record values.
const markerClass = 72044
const writers = z.enum([
  'catalog-edit',
  'album-reference',
  'playback-current',
  'playback-queue',
  'playback-recovery',
  'server-playback',
  'playlist-reread',
  'playlist-checkpoint',
  'tidal-observation',
  'playlist-addition',
])
export type CatalogLockWriter = z.infer<typeof writers>
const observation = z.object({
  marker: z.number().int().nullable(),
  state: z.enum(['database-lock', 'client-wait', 'active', 'unknown']),
})
export type CatalogLockBlocker = {
  writer: CatalogLockWriter | 'unlabelled'
  state: z.infer<typeof observation>['state']
}
const backend = z.object({ pid: z.number().int().positive() })
let probeRunning = false

export function catalogWriterMarker(writer: CatalogLockWriter) {
  return sql`pg_try_advisory_xact_lock(${markerClass}, ${writers.options.indexOf(writer) + 1})`
}

async function readBlocker(
  pid: number,
): Promise<CatalogLockBlocker | undefined> {
  const result = await queryCatalogLockProbe(
    `with locks as materialized (
      select pid, classid, objid, granted from pg_locks
      where locktype = 'advisory' and mode = 'ExclusiveLock'
        and database = (select oid from pg_database where datname = current_database())
        and ((classid = 0 and objid = 614106 and objsubid = 1)
          or (classid = $2 and objsubid = 2 and granted and objid between 1 and $3))
    )
    select marker.objid::int as marker,
      case when holder.wait_event_type = 'Lock' then 'database-lock'
        when holder.state = 'idle in transaction' then 'client-wait'
        when holder.state = 'active' then 'active'
        else 'unknown' end as state
    from locks waiter join locks owner on owner.classid = 0 and owner.granted
    left join locks marker on marker.classid = $2 and marker.pid = owner.pid
    left join pg_stat_activity holder on holder.pid = owner.pid
    where waiter.pid = $1 and waiter.classid = 0 and not waiter.granted
    limit 1`,
    [pid, markerClass, writers.options.length],
  )
  const row = observation.safeParse(result.rows[0]).data
  if (!row) return
  const writer =
    row.marker === null ? undefined : writers.options[row.marker - 1]
  return { writer: writer ?? 'unlabelled', state: row.state }
}

/** One best-effort sample of a slow gate wait. The write never awaits it. */
export function watchCatalogLockBlocker(connection: unknown) {
  const pid = backend.safeParse(connection).data?.pid
  if (!pid || !recordsCatalogLockBlockers()) return
  let stopped = false
  let blocker: CatalogLockBlocker | undefined
  const timer = setTimeout(() => {
    if (probeRunning) return
    probeRunning = true
    void readBlocker(pid)
      .then((result) => {
        if (!stopped) blocker = result
      })
      .catch(() => {})
      .finally(() => {
        probeRunning = false
      })
  }, 3_000)
  return {
    get blocker() {
      return blocker
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
