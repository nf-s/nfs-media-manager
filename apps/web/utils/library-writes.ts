/**
 * Library writes in this tab, for the rows a detail view shows before the
 * API answers (`detail-placeholder.ts`). `fetchApiData` begins one for every
 * request that is not a `GET` or `HEAD` and that `changesLibraryRows` counts,
 * whether or not the device store is installed, and settles it when the
 * request settles. While one is pending no cached row is used, and after it
 * only rows of lists fetched after it settled: a placeholder never shows a
 * value older than the write.
 */
export type LibraryWriteState = {
  /** Writes started and not yet settled. */
  readonly pending: number
  /** `Date.now()` when the last write settled; 0 before the first. */
  readonly settledAt: number
  /** Changes on every start and settle, so a read keyed by it runs again. */
  readonly generation: number
}

let state: LibraryWriteState = { pending: 0, settledAt: 0, generation: 0 }
const listeners = new Set<() => void>()

function publish(next: LibraryWriteState) {
  state = next
  for (const listener of listeners) listener()
}

/** A write is starting; call the returned function once it has settled. Further calls do nothing. */
export function beginLibraryWrite(): () => void {
  publish({
    ...state,
    pending: state.pending + 1,
    generation: state.generation + 1,
  })
  let settled = false
  return () => {
    if (settled) return
    settled = true
    publish({
      pending: state.pending - 1,
      settledAt: Date.now(),
      generation: state.generation + 1,
    })
  }
}

/** The current state; the same object until a write starts or settles. */
export function libraryWriteState(): LibraryWriteState {
  return state
}

/** Calls `listener` when a write starts or settles; returns the unsubscribe. */
export function subscribeLibraryWrites(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
