import type { QueryClient, QueryKey } from '@tanstack/react-query'
import type { z } from 'zod'
import {
  LibraryItemSchema,
  type LibraryItemEntity,
} from '@repo/library-source/items'
import { libraryReadPath } from '@repo/library-source/paths'
import { deviceSeam, type DeviceAnswer } from './device-store/seam'
import { deviceStoreStatus } from './device-store/status'
import {
  libraryWriteState,
  requestedGeneration,
  trackListFetches,
} from './library-writes'

/**
 * What the browser already holds for one item, shown by its detail view at
 * once while the API's record loads (the placeholder). It comes from a list
 * row in the query cache or, with Library copy on, from the copy's item read.
 * It never enters the detail's own query: no `setQueryData`, `initialData`
 * or `placeholderData`, because other code reads that key and acts on it.
 * A write never starts from it: a placeholder view has no control that
 * writes.
 *
 * One `PlaceholderKind` per resource, each in its own file under
 * `detail-placeholders/`, read by `useDetailPlaceholder`.
 */

/** A cached query that may hold the resource's rows. */
export type PlaceholderSource = {
  /** A query key prefix, matched as `QueryCache.findAll` matches it. */
  queryKey: QueryKey
  /** The raw rows in one matching query's data; unexpected data gives none. Read it with `property`, `listAt` and `pageItems`. */
  rows: (data: unknown) => readonly unknown[]
}

/** How to find and read one resource's placeholder. */
export type PlaceholderKind<Row extends { id: string }> = {
  /** Names the resource in the copy read's query key. */
  resource: string
  /**
   * Parses one row, cached or from the copy. It must strip every field that
   * depends on the request that listed the row (a sort period's count, a
   * provider filter's links), as the `Device*ItemSchema`s do.
   */
  schema: z.ZodType<Row>
  sources: readonly PlaceholderSource[]
  /** Whether a raw cached row may be used at all; a grouped Tracks row may not. */
  usable?: (raw: unknown) => boolean
  /** Whether a raw cached row is the item the detail opened; by default its `id` equals the detail's. */
  matches?: (raw: unknown, id: string) => boolean
  /** The copy's entity, when the device store holds this resource. */
  entity?: LibraryItemEntity
}

/** One own property of an object; `undefined` for anything else. */
export function property(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined
  return Object.getOwnPropertyDescriptor(value, key)?.value
}

/** An array property of an object; empty for anything else. */
export function listAt(value: unknown, key: string): readonly unknown[] {
  const list = property(value, key)
  return Array.isArray(list) ? list : []
}

/** The `items` of a page (`{ items, page, … }`), as Browse and the virtual tables cache them. */
export function pageItems(data: unknown): readonly unknown[] {
  return listAt(data, 'items')
}

function sameId(raw: unknown, id: string) {
  return property(raw, 'id') === id
}

/** A cached row and the `dataUpdatedAt` of the query whose data holds it. */
export type CachedRow<Row> = { row: Row; dataUpdatedAt: number }

/**
 * The row for `id` in the query cache, parsed with `kind.schema`, with the
 * time its query's data was updated, or `undefined`. Rows are read
 * defensively: a row that does not parse is skipped, never thrown. While a
 * write is pending no row is used. A query is skipped when it is invalidated
 * or has no data, and unless its data came from a fetch that started at the
 * current write generation (after the last write settled, in this tab or
 * another); data with no recorded fetch is used only while no write has
 * settled since the page loaded. The most recently updated query wins.
 */
export function findCachedEntry<Row extends { id: string }>(
  client: QueryClient,
  kind: PlaceholderKind<Row>,
  id: string,
): CachedRow<Row> | undefined {
  trackListFetches(client)
  const writes = libraryWriteState()
  if (writes.pending > 0) return undefined
  const cache = client.getQueryCache()
  const candidates = kind.sources
    .flatMap((source) =>
      cache.findAll({ queryKey: source.queryKey }).map((query) => ({
        rows: source.rows,
        state: query.state,
        requestedAt: requestedGeneration(query),
      })),
    )
    .filter(
      ({ state, requestedAt }) =>
        state.data !== undefined &&
        !state.isInvalidated &&
        (requestedAt === undefined
          ? writes.settledAt === 0
          : requestedAt === writes.generation),
    )
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
  const matches = kind.matches ?? sameId
  for (const { rows, state } of candidates) {
    for (const raw of rows(state.data)) {
      if (!matches(raw, id) || (kind.usable && !kind.usable(raw))) continue
      const parsed = kind.schema.safeParse(raw)
      if (parsed.success)
        return { row: parsed.data, dataUpdatedAt: state.dataUpdatedAt }
    }
  }
  return undefined
}

/** The row for `id` in the query cache, as `findCachedEntry` finds it, or `undefined`. */
export function findCachedRow<Row extends { id: string }>(
  client: QueryClient,
  kind: PlaceholderKind<Row>,
  id: string,
): Row | undefined {
  return findCachedEntry(client, kind, id)?.row
}

/**
 * The copy's row for `id`: the item read when `kind.entity` is set and the
 * device store is installed. `null` when the copy does not answer (setting
 * off, not filled, held after a write, timed out), fails, or answers
 * something the schemas reject or another entity. It throws only the
 * signal's reason when the signal aborts.
 */
export async function readDeviceRow<Row extends { id: string }>(
  kind: PlaceholderKind<Row>,
  id: string,
  signal?: AbortSignal,
): Promise<Row | null> {
  const entity = kind.entity
  const seam = deviceSeam()
  if (!entity || !seam) return null
  let answer: DeviceAnswer
  try {
    // Not an API route: this path only addresses the copy.
    answer = await seam.read(libraryReadPath('item', { entity, id }), signal)
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
  if (!answer) return null
  const item = LibraryItemSchema.safeParse(answer.data)
  if (!item.success || item.data.entity !== entity) return null
  const row = kind.schema.safeParse(item.data.item)
  return row.success ? row.data : null
}

/** The copy's row and the time its last sync completed before the read, `null` when unknown. */
export type DeviceRow<Row> = { row: Row; syncedAt: number | null }

/**
 * `readDeviceRow` with the time the copy's last sync completed, read from
 * the device store's status as the read starts: `null` unless the status is
 * `ready` with a sync time. A sync that completes during the read is not
 * counted, so the time is never later than the copy the row came from.
 */
export async function readDeviceEntry<Row extends { id: string }>(
  kind: PlaceholderKind<Row>,
  id: string,
  signal?: AbortSignal,
): Promise<DeviceRow<Row> | null> {
  const status = deviceStoreStatus()
  const syncedAt = status.state === 'ready' ? status.syncedAt : null
  const row = await readDeviceRow(kind, id, signal)
  return row ? { row, syncedAt } : null
}

/**
 * The placeholder from both sources: the newer wins. The copy's row replaces
 * the cached row only when the copy's last sync completed after the cached
 * row's query data was updated; when the sync time is unknown the cached row
 * stays. Either row alone is used as it is.
 */
export function newerPlaceholder<Row>(
  cached: CachedRow<Row> | undefined,
  device: DeviceRow<Row> | null | undefined,
): Row | undefined {
  if (!device) return cached?.row
  if (!cached) return device.row
  return device.syncedAt !== null && device.syncedAt > cached.dataUpdatedAt
    ? device.row
    : cached.row
}
