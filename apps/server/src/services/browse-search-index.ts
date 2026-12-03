import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { canReadDatabaseWithoutCache } from '@/lib/database-read-cache'
import { db } from '@/lib/db'
import {
  browseSearchMediaTypes,
  browseSearchValueRows,
} from './browse-search-values'

/**
 * Stored Browse search rows (`browse_search_value`). Every library item of a
 * covered media type either has rows equal to its derivation
 * (browseSearchValueRows) or a mark in `browse_search_dirty`, which triggers
 * append on every write its rows read. `drainBrowseSearchMarks` renders
 * marked items and a sweep corrects anything a mark missed, both under one
 * advisory lock. Shaped like the resource search index
 * (resource-search-index.ts).
 *
 * Each batch also takes the writes lock exclusively, waiting at most
 * `writersWaitMs`, and skips when that wait ends: the triggers take it shared
 * before finding the items a write marks and keep it until their transaction
 * ends. A batch therefore never runs between the commits of two writes that
 * each mark what the other changes, and a trigger that runs during a batch,
 * or while the batch waits, waits for it and then reads what the batch read
 * (mark_browse_search_dirty in 0105_browse_search_track_rows.sql). The wait
 * lets a batch through between overlapping writers: new writers queue behind
 * the waiting batch instead of keeping the lock held without a gap.
 */

type Database = typeof db
type Reader = Pick<Database, 'execute'>
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

/**
 * Marks read per drain batch, and IDs listed per sweep batch, so at most this
 * many items are rendered at once. A write waits for the batch it meets:
 * 1,000 marked synthetic albums took about a second, 400 about a quarter of
 * one.
 */
const drainMarkBatch = 400
const sweepBatch = 400
/**
 * How long a batch waits for writers to end. A write that starts meanwhile
 * waits behind the batch, so a writer waits at most this plus one batch.
 */
const writersWaitMs = 250
/**
 * Unmarked library items compared per drift check statement, so that a
 * library of tens of thousands of tracks is derived a range of IDs at a time.
 */
const driftBatch = 5000
/** A completed sweep rests this long before the next pass starts. */
export const BROWSE_SEARCH_SWEEP_REST_HOURS = 24
/**
 * Within the five-minute maintenance invocation, which runs before the
 * resource search's: marks are rendered for up to 10 seconds, then a due
 * sweep goes on until 20 seconds from the start, for at most 20,000 IDs.
 */
const maintenanceDrainBudgetMs = 10_000
const maintenanceBudgetMs = 20_000
const maintenanceSweepRows = 20_000
/** The statement and lock budget of a rebuild. */
const rebuildBudgetMs = 60 * 60 * 1000
/**
 * A rebuild that finds writes in flight tries again after this pause, so a
 * writer kept open does not hold every other writer back in turn, and fails
 * once it has made no progress for `rebuildWritesWaitMs`.
 */
const rebuildWritesPauseMs = 2000
const rebuildWritesWaitMs = 10 * 60 * 1000

/** Serialises drains and sweeps. */
const rowsLock = sql`hashtextextended(current_schema() || ':browse_search', 0)`
/** Taken shared by the trigger of every statement that writes rows to a table these rows read. */
const writesLock = sql`hashtextextended(current_schema() || ':browse_search_writes', 0)`

export class BrowseSearchWritersInFlightError extends Error {
  constructor() {
    super(
      `Writes to the tables Browse search reads stayed in flight for ${rebuildWritesWaitMs / 60_000} minutes, so rendering stopped. Run the backfill again: rows already stored are not written again.`,
    )
    this.name = 'BrowseSearchWritersInFlightError'
  }
}

const coveredTypes = sql`array[${sql.join(
  browseSearchMediaTypes.map((type) => sql`${type}`),
  sql`, `,
)}]::text[]`

const count = z.coerce.number().int()
const RenderRowSchema = z.object({
  marks: count,
  items: count,
  removed: count,
  added: count,
})
const LockRowSchema = z.object({ locked: z.boolean(), pending: z.boolean() })
const LockTimeoutSchema = z.object({ code: z.literal('55P03') })
const SweepStateSchema = z.object({
  sweep_after: z.string().nullable(),
  sweep_due: z.boolean(),
})
const MaintenanceStateSchema = z.object({
  pending: z.boolean(),
  sweep_due: z.boolean(),
})
const DriftTotalsSchema = z.object({
  library_items: count,
  stored_rows: count,
  marked_items: count,
  orphan_rows: count,
})
const DriftBatchSchema = z.object({
  items: count,
  last_id: z.string().nullable(),
  drift_items: count,
  missing_rows: count,
  extra_rows: count,
})

/** The derived rows of the items in the `targets` CTE, for every covered type. */
const derivedRows = sql.join(
  browseSearchMediaTypes.map(
    (type) => sql`select id, ${type}::text as media_type, field, value
      from (${browseSearchValueRows(type, sql`select id from targets`)}) ${sql.identifier(`${type}_rows`)}`,
  ),
  sql` union all `,
)

/** Rows `a` and `b`, each of columns `id`, `media_type`, `field` and `value`, are equal. */
const sameRow = (a: string, b: string) => {
  const [x, y] = [sql.identifier(a), sql.identifier(b)]
  return sql`${x}.id = ${y}.id and ${x}.media_type = ${y}.media_type
    and ${x}.field = ${y}.field and ${x}.value = ${y}.value`
}

type RenderCounts = z.infer<typeof RenderRowSchema>

/**
 * Renders the items of the `targets` CTE (column `id`) that `prelude`, a list
 * of CTEs, ends with, in one statement: deletes their stored rows that are
 * not derived (and every copy after the first of a repeated row), inserts
 * the derived rows not stored, and runs `after`, more data-modifying CTEs.
 * Rows that are already right are not touched. The stored rows of the items
 * are read once and compared with the derived rows as sets. The statement
 * reads one snapshot, so a mark committed meanwhile is neither read nor
 * deleted. `marks` counts the marks read.
 */
async function render(
  reader: Reader,
  options: { prelude: SQL; marks?: SQL; after?: SQL },
): Promise<RenderCounts> {
  const result = await reader.execute(sql`with ${options.prelude},
    derived as materialized (${derivedRows}),
    stored as materialized (
      select ctid as row_id, media_item_id as id, media_type, field, value,
        row_number() over (partition by media_item_id, media_type, field, value) as copy
      from browse_search_value
      where media_item_id = any(array(select id from targets))
    ),
    removed as (
      delete from browse_search_value
      where ctid = any(array(select s.row_id from stored s
        where s.copy > 1 or not exists (select 1 from derived d where ${sameRow('d', 's')})))
      returning 1
    ),
    added as (
      insert into browse_search_value (media_item_id, media_type, field, value)
      select d.id, d.media_type, d.field, d.value from derived d
      where not exists (select 1 from stored s where ${sameRow('s', 'd')})
      returning 1
    )${options.after ? sql`, ${options.after}` : sql``}
    select ${options.marks ?? sql`0`} as marks, (select count(*) from targets) as items,
      (select count(*) from removed) as removed, (select count(*) from added) as added`)
  return RenderRowSchema.parse(result.rows[0])
}

/**
 * Renders the stored rows of the given items and writes what changed (see
 * render), removing every row of an item that is no longer a library item of
 * a covered type. Takes no lock and leaves marks: drains and sweeps call
 * render under theirs. Returns the items rendered and the rows written.
 */
export async function renderBrowseSearchRows(
  reader: Reader,
  ids: readonly string[],
): Promise<{ items: number; removed: number; added: number }> {
  if (ids.length === 0) return { items: 0, removed: 0, added: 0 }
  const { items, removed, added } = await render(reader, {
    prelude: sql`targets as materialized (
      select distinct id from unnest(${sql.param([...ids])}::text[]) listed(id))`,
  })
  return { items, removed, added }
}

/** A lock wait ended by `lock_timeout`. */
const isLockTimeout = (error: unknown) =>
  LockTimeoutSchema.safeParse(error).success ||
  (error instanceof Error && LockTimeoutSchema.safeParse(error.cause).success)

/**
 * Runs `work` in a transaction holding the stored rows' lock and the writes
 * lock, with lock and statement timeouts ending at `deadline`. Without
 * `wait`, a held rows lock skips the work. The writes lock is waited for at
 * most `writersWaitMs`, and the work is skipped when that wait ends; with
 * `onlyWhenPending` it is not taken, and the work is skipped, when no mark is
 * waiting. `work` runs in later statements, so at READ COMMITTED it reads a
 * snapshot taken once both are held. `done` is undefined when the work was
 * skipped; `writersInFlight` says the wait for writers ended, and `pending`
 * whether marks were waiting.
 */
async function withRowsLock<T>(
  database: Database,
  options: { wait: boolean; deadline: number; onlyWhenPending?: boolean },
  work: (tx: Transaction, pending: boolean) => Promise<T>,
): Promise<{
  done: T | undefined
  pending: boolean
  writersInFlight: boolean
}> {
  const remainingMs = Math.max(1, options.deadline - Date.now())
  let pending = false
  let waitingForWriters = false
  try {
    return await database.transaction(async (tx) => {
      const result = await tx.execute(sql`select
        set_config('lock_timeout', ${String(remainingMs)}, true),
        set_config('statement_timeout', ${String(remainingMs)}, true),
        ${options.wait ? sql`pg_advisory_xact_lock(${rowsLock}) is not null` : sql`pg_try_advisory_xact_lock(${rowsLock})`} as locked,
        exists (select 1 from browse_search_dirty) as pending`)
      const locked = LockRowSchema.parse(result.rows[0])
      pending = locked.pending
      if (!locked.locked || (options.onlyWhenPending && !pending))
        return { done: undefined, pending, writersInFlight: false }
      // The columns are evaluated in order, so the shorter timeout bounds
      // only this wait.
      waitingForWriters = true
      await tx.execute(sql`select
        set_config('lock_timeout', ${String(Math.min(writersWaitMs, remainingMs))}, true),
        pg_advisory_xact_lock(${writesLock}) is not null,
        set_config('lock_timeout', ${String(remainingMs)}, true)`)
      waitingForWriters = false
      return { done: await work(tx, pending), pending, writersInFlight: false }
    })
  } catch (error) {
    // Nothing was written before the wait, so the transaction rolls back.
    if (waitingForWriters && isLockTimeout(error))
      return { done: undefined, pending, writersInFlight: true }
    throw error
  }
}

/**
 * Renders marked items, oldest marks first, in batches of at most `limit`
 * marks until none remain or `budgetMs` has passed, and deletes only the
 * marks each batch read. A batch is one statement after the locks. Returns
 * at once, leaving the marks, when another drain or sweep holds the lock or
 * writes stayed in flight for the bounded wait (`writersInFlight`). A batch
 * that waited for writers renders what they committed. `rendered` counts the items
 * rendered; `pending` says marks remain.
 */
export async function drainBrowseSearchMarks(
  database: Database,
  options: { limit: number; budgetMs: number },
): Promise<{
  rendered: number
  written: number
  pending: boolean
  writersInFlight: boolean
}> {
  const deadline = Date.now() + options.budgetMs
  const limit = Math.max(1, Math.min(options.limit, drainMarkBatch))
  let rendered = 0
  let written = 0
  try {
    for (;;) {
      const batch = await withRowsLock(
        database,
        { wait: false, deadline, onlyWhenPending: true },
        async (tx) =>
          render(tx, {
            prelude: sql`batch as materialized (
                select key, media_item_id from browse_search_dirty order by key limit ${limit}
              ),
              targets as materialized (select distinct media_item_id as id from batch)`,
            marks: sql`(select count(*) from batch)`,
            after: sql`cleared as (
              delete from browse_search_dirty
              where key = any(array(select key from batch)) returning 1)`,
          }),
      )
      if (!batch.pending)
        return { rendered, written, pending: false, writersInFlight: false }
      if (!batch.done)
        return {
          rendered,
          written,
          pending: true,
          writersInFlight: batch.writersInFlight,
        }
      rendered += batch.done.items
      written += batch.done.removed + batch.done.added
      if (batch.done.marks < limit)
        return { rendered, written, pending: false, writersInFlight: false }
      if (Date.now() >= deadline)
        return { rendered, written, pending: true, writersInFlight: false }
    }
  } catch (error) {
    // A timeout or a table not yet migrated leaves the marks for later.
    if (canReadDatabaseWithoutCache(error))
      return { rendered, written, pending: true, writersInFlight: false }
    throw error
  }
}

// A pass is due while one is under way, before the first pass, or once the
// last completed pass has rested.
const sweepDue = sql`(sweep_after is not null or swept_at is null
  or swept_at <= now() - make_interval(hours => ${BROWSE_SEARCH_SWEEP_REST_HOURS}))`

/** Creates the state row when it is missing. */
async function ensureState(reader: Reader) {
  await reader.execute(
    sql`insert into browse_search_state (id) values (true) on conflict do nothing`,
  )
}

/**
 * The state row's `columns`. A missing row, as after a truncate, is created
 * as "never swept" and read again, so the next sweep starts a pass.
 */
async function readState<T>(
  reader: Reader,
  schema: z.ZodType<T>,
  columns: SQL,
): Promise<T> {
  const read = async () =>
    (
      await reader.execute(
        sql`select ${columns} from browse_search_state where id`,
      )
    ).rows[0]
  const row = await read()
  if (row !== undefined) return schema.parse(row)
  await ensureState(reader)
  return schema.parse(await read())
}

/**
 * One sweep batch under the lock: renders the next `limit` IDs after the
 * cursor, those of library items of a covered type and those with stored
 * rows, so a missing row is added and a stale one removed; clears the marks
 * of those items the render covered and moves the cursor. A short listing
 * completes the pass. `done` is undefined when no pass is due or a write is
 * in flight (`writersInFlight`).
 */
async function sweepBatchUnderLock(
  database: Database,
  deadline: number,
  limit: number,
) {
  const batch = await withRowsLock(
    database,
    { wait: true, deadline },
    async (tx) => {
      const state = await readState(
        tx,
        SweepStateSchema,
        sql`sweep_after, ${sweepDue} as sweep_due`,
      )
      if (!state.sweep_due) return undefined
      const after = (column: SQL) =>
        state.sweep_after === null
          ? sql``
          : sql`and ${column} > ${state.sweep_after}`
      const rendered = await render(tx, {
        prelude: sql`targets as materialized (
          select id from (
            (select m.id from media_item m
              where m.media_type::text = any(${coveredTypes}) and m.in_library ${after(sql`m.id`)}
              order by m.id limit ${limit})
            union
            (select distinct v.media_item_id from browse_search_value v
              where true ${after(sql`v.media_item_id`)}
              order by v.media_item_id limit ${limit})
          ) listed order by id limit ${limit})`,
        after: sql`cleared as (
            delete from browse_search_dirty
            where media_item_id = any(array(select id from targets)) returning 1
          ),
          moved as (
            update browse_search_state set
              sweep_after = case when (select count(*) from targets) = ${limit}
                then (select max(id) from targets) end,
              swept_at = case when (select count(*) from targets) < ${limit}
                then now() else swept_at end
            where id returning 1
          )`,
      })
      return {
        listed: rendered.items,
        written: rendered.removed + rendered.added,
        complete: rendered.items < limit,
      }
    },
  )
  return { done: batch.done, writersInFlight: batch.writersInFlight }
}

/**
 * Sweeps until a pass completes, `maxRows` IDs were listed or `budgetMs`
 * passed, or stops early when a write is in flight. A pass starts before the
 * first one and when the last completed more than
 * BROWSE_SEARCH_SWEEP_REST_HOURS ago. `swept` counts the IDs listed,
 * `written` the rows written, `complete` says a pass completed and
 * `writersInFlight` that a batch was skipped for a write in flight.
 */
export async function sweepBrowseSearchRows(
  database: Database,
  options: { maxRows: number; budgetMs: number },
): Promise<{
  swept: number
  written: number
  complete: boolean
  writersInFlight: boolean
}> {
  const deadline = Date.now() + options.budgetMs
  let swept = 0
  let written = 0
  while (swept < options.maxRows && Date.now() < deadline) {
    const { done, writersInFlight } = await sweepBatchUnderLock(
      database,
      deadline,
      Math.min(sweepBatch, options.maxRows - swept),
    )
    if (!done) return { swept, written, complete: false, writersInFlight }
    swept += done.listed
    written += done.written
    if (done.complete)
      return { swept, written, complete: true, writersInFlight: false }
  }
  return { swept, written, complete: false, writersInFlight: false }
}

/**
 * Renders every item now: restarts the sweep pass at the first ID and sweeps
 * until it completes, clearing the marks of the items it renders, then
 * renders the marks that remain. While writes are in flight it pauses and
 * tries again, and throws BrowseSearchWritersInFlightError after
 * `rebuildWritesWaitMs` without progress. Rows that are already right are
 * not written, so it is safe to run again.
 */
export async function rebuildBrowseSearchRows(
  database: Database,
): Promise<{ swept: number; written: number; marksRendered: number }> {
  await ensureState(database)
  await database.execute(sql`update browse_search_state
    set sweep_after = null, swept_at = null where id`)
  // When the current run of skipped batches started, if one is under way.
  let waitingSince: number | undefined
  const pauseForWriters = async (progressed: boolean) => {
    const now = Date.now()
    if (progressed || waitingSince === undefined) waitingSince = now
    else if (now - waitingSince >= rebuildWritesWaitMs)
      throw new BrowseSearchWritersInFlightError()
    await new Promise((resolve) => setTimeout(resolve, rebuildWritesPauseMs))
  }
  let swept = 0
  let written = 0
  for (;;) {
    const result = await sweepBrowseSearchRows(database, {
      maxRows: Number.MAX_SAFE_INTEGER,
      budgetMs: rebuildBudgetMs,
    })
    swept += result.swept
    written += result.written
    if (result.writersInFlight) await pauseForWriters(result.swept > 0)
    else if (result.complete || result.swept === 0) break
    else waitingSince = undefined
  }
  waitingSince = undefined
  let marksRendered = 0
  for (;;) {
    const drained = await drainBrowseSearchMarks(database, {
      limit: drainMarkBatch,
      budgetMs: rebuildBudgetMs,
    })
    marksRendered += drained.rendered
    written += drained.written
    if (!drained.pending || !drained.writersInFlight) break
    await pauseForWriters(drained.rendered > 0)
  }
  return { swept, written, marksRendered }
}

/**
 * The five-minute maintenance task: renders marked items, then continues a
 * due sweep within the run's budget. One read decides which has work, so a
 * run with none is one statement. `true` when it rendered an item or wrote a
 * row.
 */
export async function refreshBrowseSearchForMaintenance(
  database: Database = db,
): Promise<boolean> {
  const start = Date.now()
  let changed = false
  try {
    const state = await readState(
      database,
      MaintenanceStateSchema,
      sql`exists (select 1 from browse_search_dirty) as pending, ${sweepDue} as sweep_due`,
    )
    if (state.pending) {
      const drained = await drainBrowseSearchMarks(database, {
        limit: drainMarkBatch,
        budgetMs: maintenanceDrainBudgetMs,
      })
      changed = drained.rendered > 0
    }
    if (!state.sweep_due) return changed
    const swept = await sweepBrowseSearchRows(database, {
      maxRows: maintenanceSweepRows,
      budgetMs: Math.max(0, start + maintenanceBudgetMs - Date.now()),
    })
    return changed || swept.written > 0
  } catch (error) {
    // Lock waits, timeouts and tables not yet migrated leave the rest of the
    // work to the next tick.
    if (canReadDatabaseWithoutCache(error)) return changed
    throw error
  }
}

export type BrowseSearchDrift = {
  /** Library items of a covered media type. */
  libraryItems: number
  storedRows: number
  /** Items with a mark: their rows may differ until a drain renders them. */
  markedItems: number
  /** Unmarked library items whose stored rows differ from their derivation. */
  driftItems: number
  /** Derived rows of those items that are not stored. */
  missingRows: number
  /** Stored rows of those items that are not derived, including repeats. */
  extraRows: number
  /** Stored rows of unmarked items that are not library items of a covered type. */
  orphanRows: number
  /** Rows that break the invariant: missing, extra and orphan rows. 0 when the triggers are complete. */
  unmarkedDrift: number
}

/**
 * Compares the stored rows with the derivation in a read-only transaction
 * and returns counts only. Marked items may differ; every other difference
 * is a write the triggers did not mark. The unmarked library items are
 * derived and compared in ranges of `driftBatch` IDs, all in the
 * transaction's one snapshot.
 */
export async function checkBrowseSearchDrift(
  database: Database,
): Promise<BrowseSearchDrift> {
  const library = sql`m.media_type::text = any(${coveredTypes}) and m.in_library`
  return database.transaction(
    async (tx) => {
      const totals = DriftTotalsSchema.parse(
        (
          await tx.execute(sql`with library as materialized (
              select m.id from media_item m where ${library}
            ),
            marked as materialized (select distinct media_item_id as id from browse_search_dirty)
            select (select count(*) from library) as library_items,
              (select count(*) from browse_search_value) as stored_rows,
              (select count(*) from marked) as marked_items,
              (select count(*) from browse_search_value v
                where v.media_item_id not in (select id from library)
                  and v.media_item_id not in (select id from marked)) as orphan_rows`)
        ).rows[0],
      )
      let driftItems = 0
      let missingRows = 0
      let extraRows = 0
      let after: string | null = null
      for (;;) {
        const range: SQL = after === null ? sql`` : sql`and m.id > ${after}`
        const batch = DriftBatchSchema.parse(
          (
            await tx.execute(sql`with targets as materialized (
                select m.id from media_item m
                where ${library} ${range}
                  and not exists (select 1 from browse_search_dirty d where d.media_item_id = m.id)
                order by m.id limit ${driftBatch}
              ),
              derived as materialized (${derivedRows}),
              stored as materialized (
                select media_item_id as id, media_type, field, value from browse_search_value
                where media_item_id = any(array(select id from targets))
              ),
              missing as materialized (
                select id, media_type, field, value from derived
                except all select id, media_type, field, value from stored
              ),
              extra as materialized (
                select id, media_type, field, value from stored
                except all select id, media_type, field, value from derived
              )
              select (select count(*) from targets) as items,
                (select max(id) from targets) as last_id,
                (select count(*) from (select id from missing union select id from extra) differing)
                  as drift_items,
                (select count(*) from missing) as missing_rows,
                (select count(*) from extra) as extra_rows`)
          ).rows[0],
        )
        driftItems += batch.drift_items
        missingRows += batch.missing_rows
        extraRows += batch.extra_rows
        if (batch.items < driftBatch || batch.last_id === null) break
        after = batch.last_id
      }
      return {
        libraryItems: totals.library_items,
        storedRows: totals.stored_rows,
        markedItems: totals.marked_items,
        driftItems,
        missingRows,
        extraRows,
        orphanRows: totals.orphan_rows,
        unmarkedDrift: missingRows + extraRows + totals.orphan_rows,
      }
    },
    { accessMode: 'read only', isolationLevel: 'repeatable read' },
  )
}
