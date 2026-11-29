import type { QueryClient } from '@tanstack/react-query'
import { z } from 'zod'

/**
 * Library writes in this browser, for the rows a detail view shows before
 * the API answers (`detail-placeholder.ts`). `fetchApiData` begins one for
 * every request that is not a `GET` or `HEAD` and that `changesLibraryRows`
 * counts, whether or not the device store is installed, and settles it when
 * the request settles. Each tab announces the start and the settling of its
 * writes on the `BroadcastChannel` `media-library-writes`; either message
 * from another tab counts here as a write that has just settled.
 *
 * While a write of this tab is pending no cached row is used. Otherwise a
 * cached row is used only from a query that is not invalidated and whose
 * data came from a fetch that started at the current `generation`, so after
 * the last write of this tab settled and after the last message from another
 * tab; data that no recorded fetch brought (set directly, or fetched before
 * the recording began) is used only while `settledAt` is 0, before any write
 * has settled since the page loaded. A placeholder never shows a value older
 * than the write.
 */
export type LibraryWriteState = {
  /** Writes of this tab started and not yet settled. */
  readonly pending: number
  /** `Date.now()` when the last write settled, here or in another tab; 0 before the first. */
  readonly settledAt: number
  /** Changes on every start and settle and on each message from another tab, so a read keyed by it runs again. */
  readonly generation: number
}

let state: LibraryWriteState = { pending: 0, settledAt: 0, generation: 0 }
const listeners = new Set<() => void>()

function publish(next: LibraryWriteState) {
  state = next
  for (const listener of listeners) listener()
}

const channelName = 'media-library-writes'
const ChannelMessageSchema = z.object({
  type: z.enum(['write-started', 'write-settled']),
})
type ChannelMessage = z.infer<typeof ChannelMessageSchema>

let channel: BroadcastChannel | undefined

/** The tabs' channel, opened on first use in a browser that has one. */
function writesChannel(): BroadcastChannel | undefined {
  if (
    channel ||
    typeof window === 'undefined' ||
    typeof BroadcastChannel !== 'function'
  )
    return channel
  const opened = new BroadcastChannel(channelName)
  opened.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (!ChannelMessageSchema.safeParse(event.data).success) return
    publish({
      ...state,
      settledAt: Date.now(),
      generation: state.generation + 1,
    })
  })
  // Node's channel would keep a process alive; a browser's has no `unref`.
  if ('unref' in opened && typeof opened.unref === 'function') opened.unref()
  channel = opened
  return channel
}

function announce(message: ChannelMessage) {
  writesChannel()?.postMessage(message)
}

/** The write generation at which each query's current fetch started. */
const fetchStarts = new WeakMap<object, number>()
/** The generation at which the fetch that brought each query's current data started. */
const dataRequestedAt = new WeakMap<object, number>()
const trackedClients = new WeakSet<QueryClient>()

/**
 * Records, from the query cache's events, when each query's data was
 * requested: the write generation at the start of the fetch that brought it.
 * Data set directly (`setQueryData`, a hydrated or reverted state) has no
 * recorded start. Also starts listening for other tabs' writes. Call it when
 * the client is made; `findCachedRow` also calls it for a client it has not
 * seen. Further calls do nothing.
 */
export function trackListFetches(client: QueryClient) {
  writesChannel()
  if (trackedClients.has(client)) return
  trackedClients.add(client)
  client.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return
    const { action, query } = event
    if (action.type === 'fetch') fetchStarts.set(query, state.generation)
    else if (action.type === 'success' && !action.manual) {
      const started = fetchStarts.get(query)
      fetchStarts.delete(query)
      if (started === undefined) dataRequestedAt.delete(query)
      else dataRequestedAt.set(query, started)
    } else if (action.type === 'error') fetchStarts.delete(query)
    else if (action.type === 'success' || action.type === 'setState')
      dataRequestedAt.delete(query)
  })
}

/** The generation at which the fetch that brought `query`'s data started; `undefined` when none was recorded. */
export function requestedGeneration(query: object): number | undefined {
  return dataRequestedAt.get(query)
}

/** A write is starting; call the returned function once it has settled. Further calls do nothing. */
export function beginLibraryWrite(): () => void {
  publish({
    ...state,
    pending: state.pending + 1,
    generation: state.generation + 1,
  })
  announce({ type: 'write-started' })
  let settled = false
  return () => {
    if (settled) return
    settled = true
    publish({
      pending: state.pending - 1,
      settledAt: Date.now(),
      generation: state.generation + 1,
    })
    announce({ type: 'write-settled' })
  }
}

/** The current state; the same object until a write starts or settles. */
export function libraryWriteState(): LibraryWriteState {
  return state
}

/** Calls `listener` when a write starts or settles; returns the unsubscribe. */
export function subscribeLibraryWrites(listener: () => void): () => void {
  writesChannel()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
