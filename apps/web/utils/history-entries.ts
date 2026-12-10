/**
 * The browser's own history entries, through the Navigation API. An entry's
 * key stays the same when the entry's URL or state is replaced, so it can say
 * which workspace tab made the entry even after Next or the inspector rewrite
 * `history.state`. Browsers without the API keep one shared Back and Forward.
 */
export type HistoryEntry = { key: string; index: number }

type Traversal = { committed: Promise<unknown>; finished: Promise<unknown> }

interface NavigationHistory extends EventTarget {
  readonly currentEntry: HistoryEntry | null
  entries(): HistoryEntry[]
  traverseTo(key: string): Traversal
}

declare global {
  interface Window {
    navigation?: NavigationHistory
  }
}

export function currentHistoryEntry(): HistoryEntry | null {
  const entry = window.navigation?.currentEntry
  return entry ? { key: entry.key, index: entry.index } : null
}

export function historyEntries(): HistoryEntry[] {
  return (
    window.navigation
      ?.entries()
      .map((entry) => ({ key: entry.key, index: entry.index })) ?? []
  )
}

export function traverseHistory(key: string) {
  const traversal = window.navigation?.traverseTo(key)
  // A newer navigation can interrupt the traversal; nothing is left to undo.
  traversal?.committed.catch(() => undefined)
  traversal?.finished.catch(() => undefined)
}

/** Calls `listener` whenever the current entry changes, including Back to the same URL. */
export function onHistoryEntryChange(listener: () => void) {
  const navigation = window.navigation
  navigation?.addEventListener('currententrychange', listener)
  return () => navigation?.removeEventListener('currententrychange', listener)
}

export type HistoryEntryDecision =
  /** The entry is the showing tab's, or was made before tabs recorded entries. */
  | { kind: 'own' }
  /** Another open tab made the entry: show that tab. */
  | { kind: 'select'; tabId: string }
  /** A closed tab made the entry: move on to `key` instead. */
  | { kind: 'skip'; key: string }

/**
 * What Back or Forward into `current` means for the workspace. `owners` maps
 * entry keys to the tab that made them; `previous` is the entry shown before.
 * A closed tab's entries are passed over in the direction of travel. When
 * none is left that way, the traversal returns to `previous`.
 */
export function historyEntryDecision({
  current,
  previous,
  owners,
  openTabIds,
  activeId,
  entries,
}: {
  current: HistoryEntry
  previous: HistoryEntry | null
  owners: Record<string, string>
  openTabIds: readonly string[]
  activeId: string
  entries: readonly HistoryEntry[]
}): HistoryEntryDecision {
  const owner = owners[current.key]
  if (owner === undefined || owner === activeId) return { kind: 'own' }
  if (openTabIds.includes(owner)) return { kind: 'select', tabId: owner }
  if (!previous || previous.key === current.key) return { kind: 'own' }
  const step = current.index < previous.index ? -1 : 1
  const byIndex = new Map(entries.map((entry) => [entry.index, entry]))
  for (let index = current.index + step; byIndex.has(index); index += step) {
    const entry = byIndex.get(index)
    if (!entry) break
    const entryOwner = owners[entry.key]
    if (entryOwner === undefined || openTabIds.includes(entryOwner))
      return { kind: 'skip', key: entry.key }
  }
  return { kind: 'skip', key: previous.key }
}

/** The owners of entries still in this browser tab's history, with `key` given to `tabId`. */
export function recordHistoryEntry(
  owners: Record<string, string>,
  key: string,
  tabId: string,
  live: readonly HistoryEntry[],
) {
  const keys = new Set(live.map((entry) => entry.key))
  keys.add(key)
  return Object.fromEntries([
    ...Object.entries(owners).filter(([entry]) => keys.has(entry)),
    [key, tabId],
  ])
}
