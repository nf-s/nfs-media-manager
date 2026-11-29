import {
  DEVICE_PAGE_DEFAULT_ROWS,
  DEVICE_ROW_VERSION,
  DeviceChangesResponseSchema,
  DeviceFeedStateSchema,
  DeviceSnapshotResponseSchema,
  type DeviceEntity,
  type DeviceFeedState,
  type DeviceRow,
} from '@repo/schemas/device'
import { applyRows } from './apply'
import type { SqliteDriver, SqliteExecutor } from './driver'
import { createTextFold, isFoldRow, parseTextFold, readFoldRow } from './fold'
import {
  FILL_ORDER,
  countAllStoredRows,
  countStoredRows,
  prepareStore,
  readSyncState,
  rebuildSchema,
  writeSyncState,
  type SyncStateRow,
} from './store'

/**
 * Performs a `GET` of a feed path (`/api/v1/device/state`, `.../snapshot?…`
 * or `.../changes?…`) and returns the parsed JSON body. The host adds the
 * base URL and credentials; the store never sees them (DEVICE-31). A failed
 * request rejects.
 */
export type FeedTransport = (path: string) => Promise<unknown>

export type SyncProgress = {
  /** `snapshot` while a fill pages entities, `changes` while it reads the change feed. */
  phase: 'snapshot' | 'changes'
  /** The entity being paged; null in the change feed, which mixes entities. */
  entity: DeviceEntity | null
  /** Rows applied by this call so far. */
  rowsApplied: number
  /** Set while the call fills the store, until the fill has caught up with the change feed. */
  fill: FillProgress | null
  done: boolean
}

export type FillProgress = {
  /**
   * Feed rows the store holds, counted from its tables: rows saved before
   * an interruption are included. It never falls while snapshots are
   * paged; the change pages that end a fill can remove rows, which the next
   * call's count shows. Zero after the store was rebuilt empty.
   */
  rowsSaved: number
  /** The feed's live rows when this call read its state; null when the server does not say. */
  rowsTotal: number | null
}

export type SyncOptions = {
  onProgress?: (progress: SyncProgress) => void
  /** Rows per page; the server's default when omitted. */
  pageSize?: number
  /** The device clock in epoch milliseconds, for `filledAt` and `syncedAt`. */
  now?: () => number
}

export type SyncResult =
  /** The store is filled and up to date with the feed. */
  | { status: 'synced'; refilled: boolean; rowsApplied: number; seq: number }
  /** The server has not built its feed yet; the store is unchanged. */
  | { status: 'feed-not-ready' }
  /**
   * The store was cleared, on this connection or another, while the call
   * ran; the call wrote nothing after the clear and left the store empty.
   */
  | { status: 'cleared' }

const FEED_PATH = '/api/v1/device'
/** A reset that keeps recurring within one call is a fault, not a race. */
const MAX_RESTARTS = 3

const running = new WeakMap<SqliteDriver, Promise<SyncResult>>()

/**
 * Brings the store up to date with the server feed (DEVICE-08, DEVICE-28).
 *
 * A first fill reads the state, pages every entity's snapshot, then reads
 * changes from the state's `seq`; the store is ready when that completes.
 * Later calls read changes from the cursor. Each page is validated, then
 * applied with its derived rows and the cursor in one transaction, so a
 * reader sees the previous complete state or the next. A `reset`, another
 * epoch, another row version or a changed `fold` row clears the store and
 * fills it again. A failure leaves the last committed page in place and
 * rejects; the next call, on this connection or a later one, resumes from
 * there: the snapshot at the entity and sequence stored with that page,
 * or the change feed when every snapshot page is in. A clear while the
 * call runs ends it with `cleared` before its next write.
 *
 * Calls for the same driver while one is running share its result, except
 * that a call sharing a run that ends with `cleared` starts a new one.
 */
export function syncStore(
  driver: SqliteDriver,
  transport: FeedTransport,
  options: SyncOptions = {},
): Promise<SyncResult> {
  const current = running.get(driver)
  if (current !== undefined)
    return current.then((result) =>
      result.status === 'cleared'
        ? syncStore(driver, transport, options)
        : result,
    )
  const sync = runSync(driver, transport, options)
    .catch((error: unknown): SyncResult => {
      if (error instanceof StoreCleared) return { status: 'cleared' }
      throw error
    })
    .finally(() => running.delete(driver))
  running.set(driver, sync)
  return sync
}

export class FeedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FeedError'
  }
}

/** The store's generation is not the one this sync works on: it was cleared. */
class StoreCleared extends Error {
  constructor() {
    super('The store was cleared during the sync.')
    this.name = 'StoreCleared'
  }
}

/**
 * Runs `work` in one transaction once the store still has `generation`, so
 * nothing is written after a clear from this or another connection.
 */
function write<T>(
  driver: SqliteDriver,
  generation: string,
  work: (tx: SqliteExecutor) => Promise<T>,
): Promise<T> {
  return driver.transaction(async (tx) => {
    const [row] = await tx.all('SELECT generation FROM sync_state WHERE id = 1')
    if (row?.generation !== generation) throw new StoreCleared()
    return work(tx)
  })
}

/** Rebuilds the schema of the store this sync works on; returns the new generation. */
function rebuild(driver: SqliteDriver, generation: string): Promise<string> {
  return write(driver, generation, async (tx) => {
    await rebuildSchema(tx)
    return (await readSyncState(tx)).generation
  })
}

async function runSync(
  driver: SqliteDriver,
  transport: FeedTransport,
  options: SyncOptions,
): Promise<SyncResult> {
  const now = options.now ?? Date.now
  const pageSize = options.pageSize ?? DEVICE_PAGE_DEFAULT_ROWS
  const report = options.onProgress ?? (() => undefined)
  let rowsApplied = 0
  let refilled = false
  let generation = await prepareStore(driver)
  /** The store was rebuilt empty: none of the rows reported before are saved any more. */
  const reportEmptied = () =>
    report({
      phase: 'snapshot',
      entity: null,
      rowsApplied,
      fill: { rowsSaved: 0, rowsTotal: null },
      done: false,
    })

  for (let attempt = 0; attempt <= MAX_RESTARTS; attempt += 1) {
    const stored = await readSyncState(driver)
    if (stored.generation !== generation) throw new StoreCleared()
    // The total is asked for only by a call that fills: an ordinary sync
    // sends the plain state read.
    let feed = await readFeedState(transport, stored.phase !== 'ready')
    if (!feed.ready) return { status: 'feed-not-ready' }
    if (feed.rowVersion !== DEVICE_ROW_VERSION) {
      await rebuild(driver, generation)
      reportEmptied()
      throw new FeedError(
        `The feed sends row version ${feed.rowVersion}; this store reads ${DEVICE_ROW_VERSION}.`,
      )
    }

    let state = await readSyncState(driver)
    if (state.generation !== generation) throw new StoreCleared()
    if (needsRefill(state, feed)) {
      if (feed.rows === undefined) {
        const counted = await readFeedState(transport, true)
        if (counted.ready && counted.rowVersion === DEVICE_ROW_VERSION)
          feed = counted
      }
      state = await startFill(driver, generation, feed)
      generation = state.generation
      refilled = true
    }

    // Rows saved come from the store's tables, so a call that resumes a
    // fill starts from what earlier calls saved.
    const counts =
      state.phase === 'filling' ? await countAllStoredRows(driver) : null
    const fillProgress = (): FillProgress | null =>
      counts === null
        ? null
        : { rowsSaved: sumRows(counts), rowsTotal: feed.rows ?? null }
    if (state.phase === 'filling') {
      report({
        phase: state.fill_entity === null ? 'changes' : 'snapshot',
        entity: state.fill_entity,
        rowsApplied,
        fill: fillProgress(),
        done: false,
      })
    }

    // A fill whose every snapshot page is in has no entity left: it only
    // has the change feed to catch up with.
    if (state.phase === 'filling' && state.fill_entity !== null) {
      const filled = await pageSnapshots(driver, transport, state, {
        pageSize,
        report: (entity, applied, saved) => {
          rowsApplied += applied
          counts?.set(entity, saved)
          report({
            phase: 'snapshot',
            entity,
            rowsApplied,
            fill: fillProgress(),
            done: false,
          })
        },
      })
      if (filled === 'reset') {
        generation = await rebuild(driver, generation)
        reportEmptied()
        continue
      }
      state = filled
    }

    const caughtUp = await pageChanges(driver, transport, state, {
      pageSize,
      now,
      report: (applied) => {
        rowsApplied += applied
        report({
          phase: 'changes',
          entity: null,
          rowsApplied,
          fill: fillProgress(),
          done: false,
        })
      },
    })
    if (caughtUp === 'reset' || caughtUp === 'fold-changed') {
      generation = await rebuild(driver, generation)
      reportEmptied()
      continue
    }
    report({
      phase: 'changes',
      entity: null,
      rowsApplied,
      fill: null,
      done: true,
    })
    return {
      status: 'synced',
      refilled,
      rowsApplied,
      seq: caughtUp.cursor ?? feed.seq,
    }
  }
  throw new FeedError('The feed kept asking for a reset.')
}

/** The feed's state; `withRows` also asks for its count of live rows, the size of a fill. */
async function readFeedState(
  transport: FeedTransport,
  withRows: boolean,
): Promise<DeviceFeedState> {
  return DeviceFeedStateSchema.parse(
    await transport(`${FEED_PATH}/state${withRows ? '?rows=true' : ''}`),
  )
}

function sumRows(counts: ReadonlyMap<DeviceEntity, number>): number {
  let rows = 0
  for (const count of counts.values()) rows += count
  return rows
}

function needsRefill(state: SyncStateRow, feed: DeviceFeedState): boolean {
  if (state.phase === 'empty') return true
  return (
    state.epoch !== feed.epoch ||
    state.row_version !== feed.rowVersion ||
    state.row_version !== DEVICE_ROW_VERSION
  )
}

async function startFill(
  driver: SqliteDriver,
  generation: string,
  feed: DeviceFeedState,
): Promise<SyncStateRow> {
  const first = FILL_ORDER[0]
  if (first === undefined) throw new FeedError('No entities to fill.')
  return write(driver, generation, async (tx) => {
    await rebuildSchema(tx)
    const built = await readSyncState(tx)
    const state: SyncStateRow = {
      generation: built.generation,
      phase: 'filling',
      epoch: feed.epoch,
      row_version: feed.rowVersion,
      snapshot_seq: feed.seq,
      fill_entity: first,
      fill_after: 0,
      cursor: feed.seq,
      filled_at: null,
      synced_at: null,
    }
    await writeSyncState(tx, state)
    return state
  })
}

async function pageSnapshots(
  driver: SqliteDriver,
  transport: FeedTransport,
  start: SyncStateRow,
  options: {
    pageSize: number
    /** `saved` is the entity's rows in the store once the page is committed. */
    report: (entity: DeviceEntity, applied: number, saved: number) => void
  },
): Promise<SyncStateRow | 'reset'> {
  const epoch = start.epoch
  if (epoch === null || start.fill_entity === null) {
    throw new FeedError('The fill has no epoch or entity.')
  }
  let state = start
  let index = FILL_ORDER.indexOf(start.fill_entity)
  let after = start.fill_after ?? 0
  while (index < FILL_ORDER.length) {
    const entity = FILL_ORDER[index]
    if (entity === undefined) break
    const query = new URLSearchParams({
      epoch,
      entity,
      after: String(after),
      limit: String(options.pageSize),
    })
    const page = DeviceSnapshotResponseSchema.parse(
      await transport(`${FEED_PATH}/snapshot?${query}`),
    )
    if (page.reset) return 'reset'
    for (const row of page.rows) {
      if (row.entity !== entity) {
        throw new FeedError(`The ${entity} snapshot holds a ${row.entity} row.`)
      }
    }
    const next = FILL_ORDER[index + 1]
    const finished = !page.hasMore
    const nextState: SyncStateRow = {
      ...state,
      fill_entity: finished ? (next ?? null) : entity,
      fill_after: finished ? 0 : page.seq,
    }
    const saved = await write(driver, state.generation, async (tx) => {
      await applyRows(tx, page.rows)
      await writeSyncState(tx, nextState)
      return countStoredRows(tx, entity)
    })
    state = nextState
    options.report(entity, page.rows.length, saved)
    if (finished) {
      index += 1
      after = 0
    } else {
      if (page.seq <= after) {
        throw new FeedError(`The ${entity} snapshot did not advance.`)
      }
      after = page.seq
    }
  }
  return state
}

/**
 * Whether the page brings a `fold` row that changes the stored mapping: the
 * stored folded values are then stale and the store is filled again.
 */
async function changesFold(
  tx: SqliteExecutor,
  rows: readonly DeviceRow[],
): Promise<boolean> {
  const incoming = rows.filter((row) => isFoldRow(row.entity, row.id)).at(-1)
  if (incoming === undefined) return false
  const stored = await readFoldRow(tx)
  if (stored === undefined || incoming.seq <= stored.seq) return false
  if (incoming.deleted) return true
  if (incoming.entity !== 'meta' || incoming.payload.kind !== 'fold')
    return true
  return (
    createTextFold(incoming.payload).source !==
    parseTextFold(stored.value).source
  )
}

async function pageChanges(
  driver: SqliteDriver,
  transport: FeedTransport,
  start: SyncStateRow,
  options: {
    pageSize: number
    now: () => number
    report: (applied: number) => void
  },
): Promise<SyncStateRow | 'reset' | 'fold-changed'> {
  const epoch = start.epoch
  if (epoch === null || start.cursor === null) {
    throw new FeedError('The store has no epoch or cursor.')
  }
  let state = start
  let since = start.cursor
  for (;;) {
    const query = new URLSearchParams({
      epoch,
      since: String(since),
      limit: String(options.pageSize),
    })
    const page = DeviceChangesResponseSchema.parse(
      await transport(`${FEED_PATH}/changes?${query}`),
    )
    if (page.reset) return 'reset'
    const finished = !page.hasMore
    const time = options.now()
    const nextState: SyncStateRow = {
      ...state,
      cursor: page.seq,
      ...(finished
        ? {
            phase: 'ready',
            fill_entity: null,
            fill_after: null,
            filled_at: state.filled_at ?? time,
            synced_at: time,
          }
        : {}),
    }
    const applied = await write(driver, state.generation, async (tx) => {
      if (await changesFold(tx, page.rows)) return false
      await applyRows(tx, page.rows)
      await writeSyncState(tx, nextState)
      return true
    })
    if (!applied) return 'fold-changed'
    state = nextState
    options.report(page.rows.length)
    if (finished) return state
    if (page.seq <= since) {
      throw new FeedError('The change feed did not advance.')
    }
    since = page.seq
  }
}
