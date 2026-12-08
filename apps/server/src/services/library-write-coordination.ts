import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { measureCatalogWriteLock } from '@/lib/request-log'
import {
  catalogWriterMarker,
  type CatalogLockWriter,
} from './catalog-write-diagnostics'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Writer = Pick<Transaction, 'execute'>
type Observer = {
  query(
    statement: string,
    values: (string | number)[],
  ): Promise<{ rows: unknown[] }>
}
const optimistic = new WeakSet<Writer>()
const lockedTransactions = new WeakSet<Writer>()
const revisionRow = z.object({
  revision: z.string(),
  pid: z.number().int(),
  xid: z.string(),
})
const acquiredRow = z.object({ acquired: z.boolean() })
const retryable = z.object({ code: z.enum(['40001', '40P01', '55P03']) })

class LibraryWriteConflict extends Error {}

export function isLibraryWriteConflict(error: unknown) {
  return (
    error instanceof LibraryWriteConflict ||
    retryable.safeParse(error).success ||
    (error instanceof Error && retryable.safeParse(error.cause).success)
  )
}

// Keep the existing exclusive lock for ordinary catalogue edits. Publish the
// transaction ID with the edit so speculative import work can detect a writer
// that already finished, including one that was running when the slice began.
async function acquire(tx: Writer, wait: boolean, writer: CatalogLockWriter) {
  const gate = wait
    ? sql`pg_advisory_xact_lock(614106) is not null`
    : sql`pg_try_advisory_xact_lock(614106)`
  return measureCatalogWriteLock(() =>
    tx.execute(sql`with gate as materialized (select ${gate} as acquired),
      mark as (update library_write_revision set revision = txid_current()
        from gate where gate.acquired and singleton and revision <> txid_current()
        returning 1)
      select acquired, case when exists (select from mark)
        then ${catalogWriterMarker(writer)} end as labelled from gate`),
  )
}

export async function lockLibraryTrackWrites(tx: Writer) {
  if (!optimistic.has(tx) && !lockedTransactions.has(tx))
    await acquire(tx, true, 'catalog-edit')
}

export async function lockLibraryTrackWritesInTransaction(
  tx: Transaction,
  writer: CatalogLockWriter,
) {
  if (optimistic.has(tx) || lockedTransactions.has(tx)) return
  await acquire(tx, true, writer)
  // This transaction owns the lock until it ends. Plain writers may be
  // autocommit connections, so only remember an explicit transaction handle.
  lockedTransactions.add(tx)
}

export async function tryLockLibraryTrackWrites(
  tx: Transaction,
  writer: CatalogLockWriter = 'catalog-edit',
) {
  if (optimistic.has(tx) || lockedTransactions.has(tx)) return true
  const { acquired } = acquiredRow.parse(
    (await acquire(tx, false, writer)).rows[0],
  )
  if (acquired) lockedTransactions.add(tx)
  return acquired
}

// An edit can take the catalogue gate and then wait on a row that this
// checkpoint has already written. Comparing revisions at commit is too late
// in that case: every other edit would queue behind the first one. Check only
// long-running slices, on a different connection, for that specific wait edge.
function watchForBlockedEditor(
  tx: Writer,
  observer: Observer,
  owner: z.infer<typeof revisionRow>,
) {
  let stopped = false
  let yielded = false
  let failure: { error: unknown } | undefined
  let pending: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout>
  const check = async () => {
    const result = await observer.query(
      `select
        case when worker.state = 'active' then pg_cancel_backend(worker.pid) end
      from pg_stat_activity worker
      where worker.pid = $1 and worker.backend_xid = $2::xid
        and worker.datname = current_database() and worker.usename = current_user
        and exists (select from pg_locks gate where gate.database = worker.datid
          and gate.locktype = 'advisory' and gate.classid = 0 and gate.objid = 614106
          and gate.objsubid = 1 and gate.granted and gate.mode = 'ExclusiveLock'
          and worker.pid = any(pg_blocking_pids(gate.pid)))`,
      [owner.pid, owner.xid],
    )
    if (!result.rows.length) return
    yielded = true
    // An idle worker can be awaiting object storage rather than SQL. Abort
    // its transaction on its own connection now, releasing rows immediately.
    // Any outstanding callback can only see an aborted transaction. The job
    // keeps the connection until both this check and that callback settle.
    await tx
      .execute(
        sql`do $$ begin
      raise serialization_failure using message = 'Playlist checkpoint yielded to a catalogue edit';
    end $$`,
      )
      .catch(() => {})
  }
  const schedule = () => {
    timer = setTimeout(() => {
      pending = check()
        .catch((error: unknown) => {
          failure = { error }
        })
        .finally(() => {
          if (!stopped && !yielded && !failure) schedule()
        })
    }, 750)
  }
  schedule()
  return async () => {
    stopped = true
    clearTimeout(timer)
    await pending
    if (yielded) throw new LibraryWriteConflict()
    if (failure) throw failure.error
  }
}

/**
 * The caller owns the transaction and retries the entire checkpoint after a
 * conflict. Writes, including progress, remain invisible until validation.
 * Only the final compare-and-set takes the ordinary writer lock. Never wait
 * for it with speculative row locks held: a foreground editor may need them.
 */
export async function withOptimisticLibraryWrites<T>(
  tx: Writer,
  work: () => Promise<T>,
): Promise<T> {
  const before = revisionRow.parse(
    (
      await tx.execute(sql`select revision::text, pg_backend_pid() as pid,
        pg_current_xact_id()::xid::text as xid
        from library_write_revision where singleton`)
    ).rows[0],
  )
  // Reserve the observer before taking any shared catalogue rows. A saturated
  // request pool must not put our wait check behind edits waiting on this job.
  const observer = await db.$client.connect()
  optimistic.add(tx)
  try {
    const stop = watchForBlockedEditor(tx, observer, before)
    const value = await work()
      .finally(stop)
      .catch(async (error: unknown) => {
        if (isLibraryWriteConflict(error)) throw error
        // A concurrent edit can invalidate a constraint or a publication check
        // before the final compare-and-set. Read outside the failed transaction.
        const changed = await observer.query(
          'select 1 from library_write_revision where singleton and revision <> $1::bigint',
          [before.revision],
        )
        if (changed.rows.length) throw new LibraryWriteConflict()
        throw error
      })
    const committed = await tx.execute(sql`with gate as materialized (
        select pg_try_advisory_xact_lock(614106) as acquired
      ) update library_write_revision set revision = txid_current()
        from gate where singleton and gate.acquired and revision = ${before.revision}::bigint
        returning revision::text, ${catalogWriterMarker('playlist-checkpoint')}`)
    if (!committed.rows.length) throw new LibraryWriteConflict()
    return value
  } finally {
    optimistic.delete(tx)
    observer.release()
  }
}
