import { DrizzleQueryError, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { JsonValue } from '@repo/schemas/common'
import {
  DEVICE_ROW_VERSION,
  DeviceEntitySchema,
  DeviceLiveRowSchema,
  DeviceRowSchema,
  type DeviceChangesQuery,
  type DeviceChangesResponse,
  type DeviceEntity,
  type DeviceFeedState,
  type DeviceSnapshotQuery,
  type DeviceSnapshotResponse,
} from '@repo/schemas/device'
import { db } from '@/lib/db'
import { writeRequestLog } from '@/lib/request-log'
import {
  deviceRowHash,
  groupDeviceMarks,
  withExpandedIds,
} from '@/services/device-feed-batch'
import type {
  DeviceRowReader,
  DeviceRowRenderer,
} from '@/services/device-renderer'
import { deviceRowRenderer } from '@/services/device-rows'

/**
 * The server side of the device feed (docs/requirements/device-store.md,
 * DEVICE-01 and 03 to 09): rows a renderer returns are hashed, numbered and
 * stored in `device_row`; triggers mark rows to render again in
 * `device_dirty`; a sweep corrects anything a trigger missed.
 */
export interface DeviceFeedRenderer extends DeviceRowRenderer {
  /** Maximum marks or source IDs per maintenance batch for this renderer. */
  maintenanceBatchSize?: number
  /**
   * Other IDs of the same entity to render with `ids`, read before any of
   * them is written, so the stored rows still hold what was published. A
   * track mark also renders the tracks whose recording group can change with
   * it. Their own marks, if any, stay for a later batch.
   */
  expand?(
    entity: DeviceEntity,
    ids: readonly string[],
    reader?: DeviceRowReader,
  ): Promise<string[]>
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Tombstones are kept this long (DEVICE-09). */
const tombstoneRetentionDays = 90
/** A page stops before this many payload bytes, after its first row. */
const pageByteBudget = 4 * 1024 * 1024
/**
 * Marks read per render batch, before de-duplication: the most for
 * maintenance and for `changes`, and the first batch of `changes`, small so
 * that a slow render answers close to the budget.
 */
const maintenanceMarkBatch = 1000
const requestMarkBatch = 200
const requestFirstMarkBatch = 20
/** IDs listed per sweep batch, and at most per maintenance run without a backlog. */
const sweepBatch = 500
const sweepRowsPerRun = 20_000
/**
 * A completed sweep rests this long before the next one starts (DEVICE-05).
 * The first sweep, and one after a row-version change, runs in every
 * maintenance run until it completes.
 */
export const SWEEP_REST_HOURS = 24
/** Opportunistic rendering after `changes` answers. */
const changesRenderBudgetMs = 2_000
/** Within the five-minute maintenance invocation. */
const maintenanceRenderBudgetMs = 15_000
const maintenanceBudgetMs = 30_000
/**
 * While a backlog remains after `maintenanceBudgetMs`, a run goes on in
 * phases of rendering and building of at most `backlogPhaseMs` each, so no
 * batch is given longer than one within the first 30 seconds. It stops
 * `backlogBudgetMs` after it started, `runEndsAfterTickMs` after its
 * scheduled time, so that it ends before the next tick, and once it has
 * rendered `backlogRowsPerRun` rows: about 0.18 ms of CPU a track row in
 * Node, so about 9 seconds of the Worker's 30. These ceilings bound only
 * the phases: a run that starts late still has its first 30 seconds.
 */
const backlogPhaseMs = 15_000
const backlogBudgetMs = 240_000
const runEndsAfterTickMs = 270_000
const backlogRowsPerRun = 50_000
const tombstonesPrunedPerRun = 10_000

let configuredRenderer: DeviceFeedRenderer = deviceRowRenderer

/**
 * The renderer the routes and maintenance use: the device row renderer
 * unless a test replaces it. No argument restores it.
 */
export function setDeviceFeedRenderer(
  renderer: DeviceFeedRenderer = deviceRowRenderer,
) {
  configuredRenderer = renderer
}

const StoredStateSchema = z.object({
  epoch: z.string().min(1),
  row_version: z.number().int(),
  min_seq: z.coerce.number().int().nonnegative(),
  seq: z.coerce.number().int().nonnegative(),
  ready: z.boolean(),
  pending: z.boolean(),
  sweep_entity: DeviceEntitySchema.nullable(),
  sweep_after: z.string().nullable(),
  sweep_due: z.boolean(),
  built_entities: z.number().int().nonnegative(),
})
type StoredState = z.infer<typeof StoredStateSchema>

const MaintenanceStateSchema = StoredStateSchema.extend({
  prunable: z.boolean(),
})

const LockRowSchema = z.object({ locked: z.boolean() })
const SeqRowsSchema = z.array(z.object({ seq: z.coerce.number().int() }))
const MarkRowsSchema = z.array(
  z.object({
    key: z.coerce.number().int(),
    entity: z.string(),
    id: z.string(),
  }),
)
const PageRowSchema = z.object({
  epoch: z.string().min(1),
  row_version: z.number().int(),
  min_seq: z.coerce.number().int().nonnegative(),
  pending: z.boolean(),
  entity: z.string().nullable(),
  id: z.string().nullable(),
  seq: z.coerce.number().int().nullable(),
  deleted: z.boolean().nullable(),
  payload: z.unknown(),
  fetched: z.coerce.number().int().nullable(),
})
/** A page's rows with the state they were read in: one row of nulls when the page is empty. */
const PageRowsSchema = z.tuple([PageRowSchema], PageRowSchema)

const pendingMarks = sql`exists (select 1 from device_dirty)`

/** Entities in sweep order; one added since the last completed sweep is built first. */
const sweepOrder: readonly DeviceEntity[] = DeviceEntitySchema.options

// A sweep is due while the feed is being built, an entity added since the
// last completed sweep is not built or a sweep is under way, and once the
// last completed sweep has rested.
const stateColumns = sql`s.epoch, s.row_version, s.min_seq, s.ready,
  s.sweep_entity, s.sweep_after, s.built_entities,
  greatest(s.min_seq, coalesce((select max(seq) from device_row), 0)) as seq,
  ${pendingMarks} as pending,
  (not s.ready or s.built_entities < ${sweepOrder.length}
    or s.sweep_entity is not null or s.swept_at is null
    or s.swept_at <= now() - make_interval(hours => ${SWEEP_REST_HOURS})) as sweep_due`

async function readStoredState(reader: Pick<typeof db, 'execute'> = db) {
  const result = await reader.execute(
    sql`select ${stateColumns} from device_feed_state s where s.singleton`,
  )
  return StoredStateSchema.parse(result.rows[0])
}

/** The state, and whether tombstones are old enough to prune, in one read. */
async function readMaintenanceState() {
  const result = await db.execute(sql`select ${stateColumns},
      exists (select 1 from device_row where deleted
        and rendered_at < now() - make_interval(days => ${tombstoneRetentionDays})) as prunable
    from device_feed_state s where s.singleton`)
  return MaintenanceStateSchema.parse(result.rows[0])
}

const isCurrent = (state: Pick<StoredState, 'row_version'>) =>
  state.row_version === DEVICE_ROW_VERSION

/** Built, of this row version, with every entity this server publishes. */
const isReady = (
  state: Pick<StoredState, 'ready' | 'row_version' | 'built_entities'>,
) =>
  state.ready && isCurrent(state) && state.built_entities >= sweepOrder.length

const CountedStateSchema = StoredStateSchema.extend({
  live_rows: z.coerce.number().int().nonnegative(),
})

/** The state, and the count of live rows in the same statement. */
async function readCountedState() {
  const result = await db.execute(sql`select ${stateColumns},
      (select count(*) from device_row where not deleted) as live_rows
    from device_feed_state s where s.singleton`)
  return CountedStateSchema.parse(result.rows[0])
}

/**
 * The feed's state (DEVICE-06). With `rows`, also the live rows of every
 * entity, read with the state so the count and `seq` agree.
 */
export async function readDeviceFeedState(
  rows = false,
): Promise<DeviceFeedState> {
  if (!rows) return toFeedState(await readStoredState())
  const state = await readCountedState()
  return { ...toFeedState(state), rows: state.live_rows }
}

const toFeedState = (state: StoredState): DeviceFeedState => ({
  ready: isReady(state),
  epoch: state.epoch,
  seq: state.seq,
  minSeq: state.min_seq,
  rowVersion: DEVICE_ROW_VERSION,
})

/**
 * Runs `work` in a transaction that holds the feed's write lock (DEVICE-01),
 * so rows commit in `seq` order. Without `wait`, a held lock skips the work.
 * Returns undefined when the lock was not taken in time.
 */
async function withFeedLock<T>(
  options: { wait: boolean; deadline: number },
  work: (tx: Transaction) => Promise<T>,
): Promise<T | undefined> {
  const remainingMs = String(Math.max(1, options.deadline - Date.now()))
  try {
    return await db.transaction(async (tx) => {
      const lock = sql`hashtextextended(current_schema() || ':device_row', 0)`
      const result = await tx.execute(sql`select
        set_config('lock_timeout', ${remainingMs}, true),
        set_config('statement_timeout', ${remainingMs}, true),
        ${options.wait ? sql`pg_advisory_xact_lock(${lock}) is not null` : sql`pg_try_advisory_xact_lock(${lock})`} as locked`)
      if (!LockRowSchema.parse(result.rows[0]).locked) return undefined
      return work(tx)
    })
  } catch (error) {
    // 55P03: the lock was not granted before the deadline.
    if (
      options.wait &&
      z.object({ code: z.literal('55P03') }).safeParse(error).success
    )
      return undefined
    throw error
  }
}

/**
 * Stores the rendered rows of `ids`: a payload whose hash differs from the
 * stored one gets the next `seq`; a stored live row whose ID was not rendered
 * becomes a tombstone. Returns how many rows were written.
 */
async function writeRenderedRows(
  tx: Transaction,
  entity: DeviceEntity,
  ids: readonly string[],
  rendered: ReadonlyMap<string, JsonValue>,
) {
  const live = ids.flatMap((id) => {
    const payload = rendered.get(id)
    return payload === undefined
      ? []
      : [{ id, payload, hash: deviceRowHash(payload) }]
  })
  const absent = ids.filter((id) => !rendered.has(id))
  let written = 0
  if (live.length > 0) {
    const result = await tx.execute(sql`
      with input as (
        select row->>'id' as id, row->'payload' as payload, row->>'hash' as hash
        from jsonb_array_elements(${JSON.stringify(live)}::jsonb) row
      ), changed as (
        select input.* from input
        left join device_row stored
          on stored.entity = ${entity} and stored.id = input.id
        where stored.id is null or stored.deleted
          or stored.hash is distinct from input.hash
        order by input.id
      )
      insert into device_row (entity, id, payload, hash, seq, deleted, size, rendered_at)
      select ${entity}, id, payload, hash, nextval('device_row_seq'), false,
        octet_length(payload::text), now()
      from changed
      on conflict (entity, id) do update set payload = excluded.payload,
        hash = excluded.hash, seq = excluded.seq, deleted = false,
        size = excluded.size, rendered_at = excluded.rendered_at
      returning seq`)
    written += SeqRowsSchema.parse(result.rows).length
  }
  if (absent.length > 0)
    written += await tombstone(
      tx,
      entity,
      sql`
    id = any(${sql.param(absent)}::text[])`,
    )
  return written
}

/** Turns the stored live rows of `entity` that match `where` into tombstones. */
async function tombstone(tx: Transaction, entity: DeviceEntity, where: SQL) {
  const result = await tx.execute(sql`
    update device_row set deleted = true, payload = null, hash = null, size = 0,
      seq = nextval('device_row_seq'), rendered_at = now()
    where entity = ${entity} and not deleted and ${where}
    returning seq`)
  return SeqRowsSchema.parse(result.rows).length
}

/** Rows that could not be rendered, counted by entity, with no ID or content. */
export type DeviceRenderFailures = Partial<Record<DeviceEntity, number>>

function addFailures(
  failures: DeviceRenderFailures,
  more: DeviceRenderFailures,
) {
  for (const entity of DeviceEntitySchema.options) {
    const count = more[entity]
    if (count) failures[entity] = (failures[entity] ?? 0) + count
  }
}

const ErrorCodeSchema = z.object({ code: z.string() })

export type DeviceFeedInterruption =
  | 'lock-timeout'
  | 'query-cancelled'
  | 'missing-relation'
  | 'insufficient-privilege'
  | 'read-only'
  | 'transaction-conflict'

function databaseInterruption(
  error: unknown,
): DeviceFeedInterruption | undefined {
  const code =
    ErrorCodeSchema.safeParse(error).data?.code ??
    (error instanceof Error
      ? ErrorCodeSchema.safeParse(error.cause).data?.code
      : undefined)
  switch (code) {
    case '55P03':
      return 'lock-timeout'
    case '57014':
      return 'query-cancelled'
    case '42P01':
      return 'missing-relation'
    case '42501':
      return 'insufficient-privilege'
    case '25006':
      return 'read-only'
    case '40001':
    case '40P01':
      return 'transaction-conflict'
  }
}

/** An error of the database or its connection, not of one row's data. */
function isDatabaseError(error: unknown) {
  return (
    error instanceof DrizzleQueryError ||
    ErrorCodeSchema.safeParse(error).success ||
    (error instanceof Error && ErrorCodeSchema.safeParse(error.cause).success)
  )
}

type SettingAside = {
  rendered: Map<string, JsonValue>
  /** IDs isolated alone whose render failed: set aside. */
  failed: string[]
  /** IDs of a failing part that the deadline left unsplit: marked again. */
  unresolved: string[]
}

/**
 * Renders `ids`, setting aside the rows that cannot be rendered (DEVICE-04).
 * When a render throws anything but a database error, the IDs are halved
 * until each failing ID is alone, and that ID is set aside: it keeps its
 * stored row and the sweep renders it again. A failing part of more than one
 * ID that fails past `deadline` is not split further: its IDs are unresolved,
 * neither rendered nor set aside.
 */
async function renderSettingAside(
  renderer: DeviceRowRenderer,
  entity: DeviceEntity,
  ids: readonly string[],
  deadline: number,
  reader?: DeviceRowReader,
): Promise<SettingAside> {
  try {
    return {
      rendered: await renderer.render(entity, ids, reader),
      failed: [],
      unresolved: [],
    }
  } catch (error) {
    if (isDatabaseError(error)) throw error
    if (ids.length === 1)
      return { rendered: new Map(), failed: [...ids], unresolved: [] }
    if (Date.now() >= deadline)
      return { rendered: new Map(), failed: [], unresolved: [...ids] }
    const middle = Math.ceil(ids.length / 2)
    const first = await renderSettingAside(
      renderer,
      entity,
      ids.slice(0, middle),
      deadline,
      reader,
    )
    const second = await renderSettingAside(
      renderer,
      entity,
      ids.slice(middle),
      deadline,
      reader,
    )
    return {
      rendered: new Map([...first.rendered, ...second.rendered]),
      failed: [...first.failed, ...second.failed],
      unresolved: [...first.unresolved, ...second.unresolved],
    }
  }
}

/**
 * Renders `ids` and writes what changed: a stored row whose ID rendered
 * nothing becomes a tombstone, and a row set aside stays as it is. An
 * unresolved row also stays as it is and is marked again, behind every mark
 * already queued, so the marks after it are rendered first and a later run
 * splits it further.
 */
async function renderAndWrite(
  tx: Transaction,
  renderer: DeviceRowRenderer,
  entity: DeviceEntity,
  ids: readonly string[],
  deadline: number,
  reader?: DeviceRowReader,
) {
  const { rendered, failed, unresolved } = await renderSettingAside(
    renderer,
    entity,
    ids,
    deadline,
    reader,
  )
  const notWritten = new Set([...failed, ...unresolved])
  const written = await writeRenderedRows(
    tx,
    entity,
    ids.filter((id) => !notWritten.has(id)),
    rendered,
  )
  if (unresolved.length > 0)
    await tx.execute(sql`insert into device_dirty (entity, id)
      select ${entity}, id from unnest(${sql.param(unresolved)}::text[]) id`)
  const failures: DeviceRenderFailures = failed.length
    ? { [entity]: failed.length }
    : {}
  return { written, failures }
}

/**
 * One render batch (DEVICE-04): reads up to `limit` marks, oldest first,
 * renders their rows, writes what changed and deletes only the marks it
 * read, so a mark made while it renders stays. A row the deadline left
 * unresolved is marked again behind the others. Undefined when another
 * writer holds the lock.
 */
async function renderDirtyBatch(
  renderer: DeviceFeedRenderer,
  options: { wait: boolean; deadline: number; limit: number },
) {
  return withFeedLock(options, async (tx) => {
    const reader = tx
    const failed: DeviceRenderFailures = {}
    if (!isCurrent(await readStoredState(tx)))
      return { read: 0, rendered: 0, written: 0, failed, remaining: false }
    const marks = MarkRowsSchema.parse(
      (
        await tx.execute(sql`select key, entity, id from device_dirty
          order by key limit ${options.limit + 1}`)
      ).rows,
    )
    // The extra mark tells the caller whether to open another transaction.
    // It stays queued with the marks that arrived during this batch.
    const batch = groupDeviceMarks(marks.slice(0, options.limit))
    let rendered = 0
    let written = 0
    for (const { entity, ids } of batch.entities) {
      const all = renderer.expand
        ? withExpandedIds(ids, await renderer.expand(entity, ids, reader))
        : ids
      const result = await renderAndWrite(
        tx,
        renderer,
        entity,
        all,
        options.deadline,
        reader,
      )
      rendered += all.length
      written += result.written
      addFailures(failed, result.failures)
    }
    if (batch.keys.length > 0)
      await tx.execute(sql`delete from device_dirty
        where key = any(${sql.param(batch.keys)}::bigint[])`)
    return {
      read: batch.keys.length,
      rendered,
      written,
      failed,
      remaining: marks.length > options.limit,
    }
  })
}

type RenderOptions = {
  wait: boolean
  deadline: number
  limit?: number
  first?: number
  /** No batch is started once this many rows were rendered. */
  maxRows?: number
}

/**
 * Renders marked rows in batches until none remain or `deadline` passes.
 * The first batch reads `first` marks (`limit` by default); each later one
 * reads as many as the time per mark so far fits in the time left, up to
 * twice the last batch and at most `limit`, and none is started when not one
 * mark fits. With a small first batch, a slow render overruns the deadline
 * by about one small batch, and a run that finds marks always renders some.
 * `busy` says another writer held the lock; `failed` counts the rows set
 * aside; `marks` counts the marks processed, `rendered` the rows rendered
 * with the IDs a renderer adds, and `remaining` says more marks may wait.
 */
async function renderMarks(
  renderer: DeviceFeedRenderer,
  options: RenderOptions,
) {
  const limit = options.limit ?? maintenanceMarkBatch
  const maxRows = options.maxRows ?? Infinity
  let size = Math.min(limit, options.first ?? limit, maxRows)
  let timed = 0
  const started = Date.now()
  let marks = 0
  let rendered = 0
  let written = 0
  const failed: DeviceRenderFailures = {}
  let interruption: DeviceFeedInterruption | undefined
  while (size > 0 && Date.now() < options.deadline) {
    const batch = await renderDirtyBatch(renderer, {
      ...options,
      limit: size,
    }).catch((error: unknown) => {
      interruption = databaseInterruption(error)
      if (!interruption) throw error
      return undefined
    })
    if (interruption) break
    if (!batch)
      return {
        written,
        busy: true,
        failed,
        marks,
        rendered,
        remaining: false,
      }
    marks += batch.read
    rendered += batch.rendered
    written += batch.written
    addFailures(failed, batch.failed)
    if (!batch.remaining)
      return { written, busy: false, failed, marks, rendered, remaining: false }
    timed += batch.read
    const msPerMark = Math.max(1, Date.now() - started) / timed
    const fits = Math.floor((options.deadline - Date.now()) / msPerMark)
    size = Math.min(limit, 2 * size, fits, maxRows - rendered)
  }
  return {
    written,
    busy: false,
    failed,
    marks,
    rendered,
    remaining: true,
    interruption,
  }
}

/** Renders marked rows as `renderMarks` does (DEVICE-04). */
export async function renderDirtyDeviceRows(
  renderer: DeviceFeedRenderer,
  options: { wait: boolean; deadline: number; limit?: number; first?: number },
) {
  const { written, busy, failed } = await renderMarks(renderer, options)
  return { written, busy, failed }
}

/** The entity a sweep walks after `entity`; the first one after null. */
function sweptAfter(entity: DeviceEntity | null): DeviceEntity | undefined {
  return sweepOrder[entity === null ? 0 : sweepOrder.indexOf(entity) + 1]
}

/**
 * Where the next sweep batch starts (DEVICE-05). On a built feed, an entity
 * added since the last completed sweep is built first: the cursor moves to
 * the first entity not covered, abandoning a routine sweep before it. A
 * first build continues where it is, since new entities come last.
 */
function sweepCursor(
  state: Pick<
    StoredState,
    'ready' | 'built_entities' | 'sweep_entity' | 'sweep_after'
  >,
) {
  const unbuilt = sweepOrder[state.built_entities]
  if (
    state.ready &&
    unbuilt &&
    (state.sweep_entity === null ||
      sweepOrder.indexOf(state.sweep_entity) < state.built_entities)
  )
    return { entity: unbuilt, after: null }
  return state.sweep_entity
    ? { entity: state.sweep_entity, after: state.sweep_after }
    : { entity: sweptAfter(null), after: null }
}

type SweepOptions = {
  wait: boolean
  deadline: number
  /** Start a sweep only when one is due: not within the rest after the last. */
  onlyWhenDue?: boolean
}

/**
 * One sweep batch (DEVICE-05): lists the next IDs of the entity at the
 * cursor, renders them, writes rows whose hash differs and tombstones stored
 * rows in the listed range that were not listed. Every ID comparison happens
 * here in SQL, in the collation `listIds` orders by. Completing the last
 * entity marks the feed ready.
 *
 * The cursor never names an entity none of whose IDs it has passed: an
 * entity ends at an empty listing, and the batch goes on with the next
 * entity in the same transaction. A server without an added entity can then
 * read the state until the sweep is within that entity, and not at all
 * while the entity has fewer IDs than a batch.
 */
async function sweepBatchUnderLock(
  renderer: DeviceFeedRenderer,
  options: SweepOptions & { limit: number },
) {
  return withFeedLock(options, async (tx) => {
    const state = await readStoredState(tx)
    // A feed of another row version is restarted before it is swept.
    let { entity, after } = sweepCursor(state)
    if (!isCurrent(state) || !entity) return undefined
    if (options.onlyWhenDue && !state.sweep_due) return undefined
    const failed: DeviceRenderFailures = {}
    let written = 0
    for (;;) {
      const listed = await renderer.listIds(entity, after, options.limit)
      const result =
        listed.length > 0
          ? await renderAndWrite(
              tx,
              renderer,
              entity,
              listed,
              options.deadline,
              options.wait ? tx : undefined,
            )
          : { written: 0, failures: {} }
      written += result.written
      addFailures(failed, result.failures)
      const following = sweptAfter(entity)
      // Past the end of the entity only from an empty listing, or the last.
      const last =
        listed.length < options.limit &&
        (listed.length === 0 || following === undefined)
          ? undefined
          : listed.at(-1)
      // A listed row set aside is in `listed`, so it is not tombstoned.
      written += await tombstone(
        tx,
        entity,
        sql`(${after}::text is null or id > ${after})
          and (${last ?? null}::text is null or id <= ${last ?? null})
          and id <> all(${sql.param(listed)}::text[])`,
      )
      if (last || !following) {
        const next = last ? { entity, after: last } : undefined
        const complete = next === undefined
        await tx.execute(sql`update device_feed_state set
          sweep_entity = ${next?.entity ?? null}, sweep_after = ${next?.after ?? null},
          ready = ready or ${complete},
          swept_at = case when ${complete} then now() else swept_at end,
          built_entities = case when ${complete} then ${sweepOrder.length}
            else built_entities end
          where singleton`)
        return { listed: listed.length, written, complete, failed }
      }
      entity = following
      after = null
    }
  })
}

/**
 * Sweeps up to `maxRows` IDs before `deadline`; `complete` when a sweep
 * finished, `failed` counting the rows set aside, `listed` the IDs swept,
 * and `remaining` says the sweep stopped at `maxRows` or `deadline` with
 * more to do.
 */
async function sweepRows(
  renderer: DeviceFeedRenderer,
  options: SweepOptions & { maxRows?: number; limit?: number },
) {
  const maxRows = options.maxRows ?? sweepRowsPerRun
  const limit = options.limit ?? sweepBatch
  let listed = 0
  let written = 0
  let complete = false
  const failed: DeviceRenderFailures = {}
  let interruption: DeviceFeedInterruption | undefined
  while (!complete && listed < maxRows && Date.now() < options.deadline) {
    const batch = await sweepBatchUnderLock(renderer, {
      ...options,
      limit,
    }).catch((error: unknown) => {
      interruption = options.wait ? databaseInterruption(error) : undefined
      if (!interruption) throw error
      return undefined
    })
    if (interruption) break
    if (!batch) return { written, complete, failed, listed, remaining: false }
    listed += batch.listed
    written += batch.written
    complete = batch.complete
    addFailures(failed, batch.failed)
  }
  return {
    written,
    complete,
    failed,
    listed,
    remaining: !complete,
    interruption,
  }
}

/** Sweeps as `sweepRows` does (DEVICE-05). */
export async function sweepDeviceFeed(
  renderer: DeviceFeedRenderer,
  options: SweepOptions & { maxRows?: number; limit?: number },
) {
  const { written, complete, failed } = await sweepRows(renderer, options)
  return { written, complete, failed }
}

/**
 * Starts the feed again from nothing when the stored row version differs
 * from DEVICE_ROW_VERSION: a new epoch, no rows, not ready, a new sweep.
 * Devices holding the old epoch are told to reset. The marks made before it
 * are removed: the sweep renders every row after them.
 */
export async function startCurrentDeviceFeed(deadline: number) {
  if (isCurrent(await readStoredState())) return false
  const restarted = await withFeedLock({ wait: true, deadline }, async (tx) => {
    if (isCurrent(await readStoredState(tx))) return false
    await tx.execute(sql`
      with removed as (delete from device_row returning seq),
        marks as (delete from device_dirty)
      update device_feed_state set epoch = gen_random_uuid()::text,
        row_version = ${DEVICE_ROW_VERSION}, ready = false,
        sweep_entity = null, sweep_after = null, swept_at = null,
        rebuilt_at = now(),
        min_seq = greatest(min_seq, coalesce((select max(seq) from removed), 0))
      where singleton`)
    return true
  })
  return restarted ?? false
}

/**
 * Removes tombstones older than the retention period and raises `minSeq` past
 * them, so a device that last read before them is told to reset.
 */
export async function pruneDeviceTombstones(deadline: number) {
  const pruned = await withFeedLock({ wait: true, deadline }, async (tx) => {
    const result = await tx.execute(sql`
      with removed as (
        delete from device_row where ctid in (
          select ctid from device_row
          where deleted
            and rendered_at < now() - make_interval(days => ${tombstoneRetentionDays})
          limit ${tombstonesPrunedPerRun})
        returning seq
      ), raised as (
        update device_feed_state
        set min_seq = greatest(min_seq, (select max(seq) from removed))
        where singleton and exists (select 1 from removed)
      )
      select seq from removed`)
    return SeqRowsSchema.parse(result.rows).length
  })
  return pruned ?? 0
}

/**
 * What one maintenance run did, in counts only: marks read, IDs swept, rows
 * rendered (marks with the IDs a renderer adds, and IDs swept), rows written
 * and pruned, and whether it stopped at its time or row ceiling with a
 * backlog left.
 */
export interface DeviceFeedRunCounts {
  marksRead: number
  idsSwept: number
  rowsRendered: number
  rowsWritten: number
  stoppedAtCeiling: boolean
  interruption?: DeviceFeedInterruption
}

export interface DeviceFeedMaintenance {
  published: boolean
  renderFailures: DeviceRenderFailures
  run: DeviceFeedRunCounts
}

/**
 * The five-minute maintenance task: restarts the feed for a new row
 * version, renders marked rows, continues a due sweep and prunes old
 * tombstones. One read decides which of them has work, so a run with none
 * is one statement. It renders for 15 seconds and sweeps until 30 from its
 * own start, however late it starts, as long as a run without a backlog
 * takes. While marks remain after that, or a build is unfinished (a first
 * build, one after a restart, or an entity added since the last completed
 * sweep), it goes on in alternating phases up to its ceiling. A routine
 * sweep of a built feed is no backlog.
 * `published` says whether it changed the feed; `renderFailures` counts the
 * rows set aside.
 */
export async function runDeviceFeedMaintenance(
  options: { renderer?: DeviceFeedRenderer; scheduledTime?: number } = {},
): Promise<DeviceFeedMaintenance> {
  const renderer = options.renderer ?? configuredRenderer
  const start = Date.now()
  const ceiling = Math.min(
    start + backlogBudgetMs,
    options.scheduledTime === undefined
      ? Infinity
      : options.scheduledTime + runEndsAfterTickMs,
  )
  const renderFailures: DeviceRenderFailures = {}
  const run: DeviceFeedRunCounts = {
    marksRead: 0,
    idsSwept: 0,
    rowsRendered: 0,
    rowsWritten: 0,
    stoppedAtCeiling: false,
  }
  let restarted = false
  let renderMs = 0
  /**
   * Renders marks until `deadline`; true when marks may remain. With
   * `fitted`, the first batch reads as many marks as the run's time per mark
   * so far fits before `deadline`.
   */
  const render = async (deadline: number, maxRows?: number, fitted = false) => {
    const began = Date.now()
    const done = await renderMarks(renderer, {
      wait: true,
      deadline,
      maxRows,
      limit: renderer.maintenanceBatchSize,
      first:
        fitted && run.marksRead > 0
          ? Math.max(
              1,
              Math.floor(
                ((deadline - began) * run.marksRead) / Math.max(1, renderMs),
              ),
            )
          : undefined,
    })
    renderMs += Date.now() - began
    run.marksRead += done.marks
    run.rowsRendered += done.rendered
    run.rowsWritten += done.written
    if (done.interruption) run.interruption ??= done.interruption
    addFailures(renderFailures, done.failed)
    return done.remaining
  }
  /** Sweeps until `deadline`; true when the sweep stopped with more to do. */
  const sweep = async (deadline: number, maxRows?: number) => {
    const done = await sweepRows(renderer, {
      wait: true,
      deadline,
      onlyWhenDue: true,
      maxRows,
      limit: renderer.maintenanceBatchSize,
    })
    run.idsSwept += done.listed
    run.rowsRendered += done.listed
    run.rowsWritten += done.written
    if (done.interruption) run.interruption ??= done.interruption
    addFailures(renderFailures, done.failed)
    return done.remaining
  }
  const result = () => ({
    published: restarted || run.rowsWritten > 0,
    renderFailures,
    run,
  })
  try {
    const state = await readMaintenanceState()
    const budgetEnd = start + maintenanceBudgetMs
    restarted = !isCurrent(state) && (await startCurrentDeviceFeed(budgetEnd))
    let marksRemain = state.pending
      ? await render(start + maintenanceRenderBudgetMs)
      : false
    const building = restarted || !isReady(state)
    const sweepRemains =
      restarted || state.sweep_due ? await sweep(budgetEnd) : false
    if (state.prunable)
      run.rowsWritten += await pruneDeviceTombstones(budgetEnd)
    let buildRemains = building && sweepRemains
    const phaseEnd = () => Math.min(Date.now() + backlogPhaseMs, ceiling)
    const underCeiling = () =>
      Date.now() < ceiling && run.rowsRendered < backlogRowsPerRun
    while (
      (marksRemain || buildRemains) &&
      !run.interruption &&
      underCeiling()
    ) {
      marksRemain = await render(
        phaseEnd(),
        backlogRowsPerRun - run.rowsRendered,
        true,
      )
      if (buildRemains && !run.interruption && underCeiling())
        buildRemains = await sweep(
          phaseEnd(),
          backlogRowsPerRun - run.rowsRendered,
        )
    }
    run.stoppedAtCeiling = (marksRemain || buildRemains) && !underCeiling()
    return result()
  } catch (error) {
    // An interrupted database operation leaves the rest of the work to the
    // next tick. What earlier calls committed counts.
    const interruption = databaseInterruption(error)
    if (interruption) {
      run.interruption ??= interruption
      return result()
    }
    throw error
  }
}

/** One maintenance run, as `runDeviceFeedMaintenance` without its counts. */
export async function refreshDeviceFeedForMaintenance(
  renderer: DeviceFeedRenderer = configuredRenderer,
): Promise<{ published: boolean; renderFailures: DeviceRenderFailures }> {
  const { published, renderFailures } = await runDeviceFeedMaintenance({
    renderer,
  })
  return { published, renderFailures }
}

function needsReset(
  state: Pick<StoredState, 'epoch' | 'row_version'>,
  epoch: string,
) {
  return !isCurrent(state) || state.epoch !== epoch
}

/**
 * One page of `device_row` matching `where`, in `seq` order, bounded by rows
 * and by payload bytes, with the feed state it was read in: one statement,
 * so a restart or a prune lands wholly before or after the page.
 * `hasMore` says the rows read went past the page.
 */
async function readPage(where: SQL, limit: number, validState = sql`true`) {
  const result = await db.execute(sql`
    with state as (
      select s.epoch, s.row_version, s.min_seq, ${pendingMarks} as pending
      from device_feed_state s where s.singleton
    ), page as (
      select entity, id, seq, deleted, payload, fetched from (
        select page.*, count(*) over () as fetched,
          sum(size) over (order by seq) - size as before
        from (
          select entity, id, seq, deleted, payload, size from device_row
          where ${where} and exists (select 1 from state where ${validState})
          order by seq limit ${limit + 1}
        ) page
      ) sized
      where before < ${pageByteBudget}
      order by seq limit ${limit}
    )
    select state.*, page.* from state left join page on true
    order by page.seq`)
  const rows = PageRowsSchema.parse(result.rows)
  const [{ epoch, row_version, min_seq, pending, fetched }] = rows
  const pageRows = rows.flatMap(({ entity, id, seq, deleted, payload }) =>
    entity === null || id === null || seq === null || deleted === null
      ? []
      : [{ entity, id, seq, deleted, payload }],
  )
  return {
    state: { epoch, row_version, min_seq, pending },
    rows: pageRows,
    hasMore: (fetched ?? 0) > pageRows.length,
  }
}

/** Live rows of one entity after `after`, in `seq` order (DEVICE-07). */
export async function readDeviceSnapshot(
  query: DeviceSnapshotQuery,
): Promise<DeviceSnapshotResponse> {
  const page = await readPage(
    sql`entity = ${query.entity} and not deleted and seq > ${query.after}`,
    query.limit,
  )
  if (needsReset(page.state, query.epoch)) return { reset: true }
  const rows = page.rows.map((row) => DeviceLiveRowSchema.parse(row))
  return {
    reset: false,
    rows,
    seq: rows.at(-1)?.seq ?? query.after,
    hasMore: page.hasMore,
  }
}

/**
 * Rows and tombstones of every entity after `since`, in `seq` order
 * (DEVICE-07). `pending` says marks remain. The page and its reset check
 * use the same snapshot, including when a restart or prune runs concurrently.
 */
export async function readDeviceChanges(
  query: DeviceChangesQuery,
): Promise<DeviceChangesResponse> {
  const page = await readPage(
    sql`seq > ${query.since}`,
    query.limit,
    sql`epoch = ${query.epoch} and row_version = ${DEVICE_ROW_VERSION}
      and min_seq <= ${query.since}`,
  )
  if (needsReset(page.state, query.epoch) || query.since < page.state.min_seq)
    return { reset: true }
  const rows = page.rows.map((row) => DeviceRowSchema.parse(row))
  return {
    reset: false,
    rows,
    seq: rows.at(-1)?.seq ?? query.since,
    hasMore: page.hasMore,
    pending: page.state.pending,
  }
}

/** Gives pending marks a short render opportunity after a terminal page. */
export async function publishDeviceChanges(
  renderer: DeviceFeedRenderer = configuredRenderer,
) {
  const started = performance.now()
  try {
    const result = await renderMarks(renderer, {
      wait: false,
      deadline: Date.now() + changesRenderBudgetMs,
      limit: requestMarkBatch,
      first: requestFirstMarkBatch,
    })
    writeRequestLog({
      event: 'database.device-feed-on-demand',
      outcome: result.written
        ? 'published'
        : result.interruption
          ? 'deferred'
          : 'skipped',
      durationMs: performance.now() - started,
      rowsWritten: result.written,
      ...(result.interruption && { interruption: result.interruption }),
      ...(Object.keys(result.failed).length > 0 && {
        renderFailures: result.failed,
      }),
    })
  } catch {
    writeRequestLog({
      event: 'database.device-feed-on-demand',
      outcome: 'failed',
      durationMs: performance.now() - started,
    })
  }
}
