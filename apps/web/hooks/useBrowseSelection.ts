'use client'

import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { formatCount } from '@repo/ui/lib/format'
import { CatalogScopeQuerySchema } from '@repo/schemas/catalog'
import {
  BROWSE_SELECTION_MAX,
  BrowseSelectionResultSchema,
  type BrowseSelectionRequest,
  type BrowseSelectionTable,
} from '@repo/schemas/browse-selection'
import { useConfig } from '@/components/providers'
import { fetchApiData } from '@/utils/api'
import {
  countBrowsePositions,
  hasBrowsePosition,
  setBrowseInterval,
  type BrowseInterval,
} from '@/utils/browse-selection'
import {
  carriedSelection,
  carrySelection,
  resolveCarriedSelection,
  sharedBrowseIdentity,
} from '@/utils/shared-browse'
import { WorkspaceBrowseNavigation } from '@/components/workspace-tab-context'

type Evidence = { ids: string[]; titles?: Record<string, string> }

export type BrowseSelectionReceipt = Evidence & {
  message: string
  playlist?: { id: string; undo: () => Promise<void | string> }
  batchId?: string
  table?: BrowseSelectionTable
  identityLabel?: string
  sources?: { label: string; ids: string[] }[]
  warnings?: string[]
}

type Row = { index: number; id: string }

type Selection = {
  ranges: BrowseInterval[]
  children: readonly string[]
  anchor: number | null
  witnesses: ReadonlyMap<number, Row>
  knownIds?: ReadonlyMap<number, string>
  matching: boolean
  rangeMode: boolean
}

type Resolution = {
  ranges: BrowseInterval[]
  children: Selection['children']
  witnesses: Selection['witnesses']
  result?: Promise<string[]>
  records?: ReadonlyMap<number, string>
}

type StoredSelection = {
  identity: string
  selection: Selection
  receipt: BrowseSelectionReceipt | null
}

function emptySelection(): Selection {
  return {
    ranges: [],
    children: [],
    anchor: null,
    witnesses: new Map(),
    matching: false,
    rangeMode: false,
  }
}

/** Stores positions in one query and freezes range IDs as soon as a range is chosen. */
export function useBrowseSelection({
  identity,
  visible,
  total,
  request,
  rows = [],
  readPositions,
  offerMatching = true,
  carry,
}: {
  identity: string
  /** The first and last visible data positions, omitting overscan. */
  visible: BrowseInterval | null
  total?: number
  request: Pick<BrowseSelectionRequest, 'table' | 'query'>
  rows?: readonly Row[]
  /** Detail tables have their own order, including repeated tracks and non-track entries. */
  readPositions?: (
    ranges: readonly BrowseInterval[],
  ) => Promise<readonly (string | null)[]>
  /** Playlist details do not offer Select all matching in their bar. */
  offerMatching?: boolean
  /**
   * Browse and Ratings of one library carry their selection to each other
   * while their shared query is the same. `page` is the page shown, `search`
   * its URL query, and `ready` is set once its remembered settings are read.
   */
  carry?: { page: string; search: URLSearchParams; ready: boolean }
}) {
  const { apiBaseUrl } = useConfig()
  const { tabId, restored, ownsPage } = useContext(WorkspaceBrowseNavigation)
  const [stored, setStored] = useState<StoredSelection>(() => ({
    identity,
    selection: emptySelection(),
    receipt: null,
  }))
  const current = useRef(stored)
  const resolution = useRef<Resolution>(undefined)
  const resolvedRows = useRef(new Map<string, Row>())
  if (stored.identity !== identity) {
    setStored({ identity, selection: emptySelection(), receipt: null })
  }
  useLayoutEffect(() => {
    if (current.current.identity !== stored.identity) {
      resolvedRows.current.clear()
      resolution.current = undefined
    }
    current.current = stored
  }, [stored])

  const state = stored.selection
  const catalogScope = CatalogScopeQuerySchema.safeParse(request.query).data
  const positionCount =
    countBrowsePositions(state.ranges) + state.children.length
  // A playlist can contain repeated recordings and non-track entries, and
  // IDs chosen without a position can fall inside a range. Actions use
  // distinct IDs.
  const [resolvedCount, setResolvedCount] = useState<{
    ranges: BrowseInterval[]
    children: readonly string[]
    count: number
  }>()
  const resolved =
    resolvedCount?.ranges === state.ranges &&
    resolvedCount.children === state.children
  // Until the range resolves, its overlap with those IDs is unknown.
  const count = resolved
    ? resolvedCount.count
    : state.ranges.length && state.children.length && total !== undefined
      ? Math.min(positionCount, total)
      : positionCount
  const whole = state.matching && countBrowsePositions(state.ranges) === total
  const [arrival] = useState(() => {
    if (!carry) return null
    const tab = restored.current
    const destination = tab && new URL(tab.href, 'https://media.invalid')
    // The route can render before the browser commits the tab switch.
    return carriedSelection(
      tabId,
      carry.page,
      tab?.id === tabId &&
        destination?.pathname === '/' + carry.page &&
        destination.searchParams.toString() === carry.search.toString(),
    )
  })
  const arrived = useRef(false)
  // The identity the other page's selection waits to arrive in.
  const arriving = useRef<string>(undefined)
  // IDs chosen without a position, such as by `replace`, tick the rows that show them.
  const loose = new Set(state.children)
  const shown = visible
    ? rows.filter(({ index }) => index >= visible[0] && index <= visible[1])
    : []
  const all = Boolean(
    visible &&
    (state.ranges.some(
      ([first, last]) => first <= visible[0] && last >= visible[1],
    ) ||
      (loose.size > 0 &&
        shown.length === visible[1] - visible[0] + 1 &&
        shown.every(
          ({ index, id }) =>
            loose.has(id) || hasBrowsePosition(state.ranges, index),
        ))),
  )
  const some = Boolean(
    visible &&
    !all &&
    (state.ranges.some(
      ([first, last]) => first <= visible[1] && last >= visible[0],
    ) ||
      shown.some(({ id }) => loose.has(id))),
  )

  function update(selection: Selection, receipt = current.current.receipt) {
    const next = { identity, selection, receipt }
    current.current = next
    setStored(next)
  }

  function changeRange(
    first: number,
    last: number,
    checked: boolean,
    anchor: number,
    row?: Row,
  ) {
    const previous = current.current.selection
    const ranges = setBrowseInterval(previous.ranges, first, last, checked)
    // A row inside the interval is now selected or cleared by its position.
    const low = Math.min(first, last)
    const high = Math.max(first, last)
    const covered = new Set(
      [...rows, ...(row ? [row] : [])].flatMap(({ index, id }) =>
        index >= low && index <= high ? [id] : [],
      ),
    )
    const children = previous.children.some((id) => covered.has(id))
      ? previous.children.filter((id) => !covered.has(id))
      : previous.children
    if (!ranges.length && !children.length) {
      update(emptySelection())
      return
    }
    const witnesses = new Map(previous.witnesses)
    for (const visibleRow of rows) {
      if (
        (visibleRow.index === first || visibleRow.index === last) &&
        !witnesses.has(visibleRow.index)
      )
        witnesses.set(visibleRow.index, visibleRow)
    }
    if (row && !witnesses.has(row.index)) witnesses.set(row.index, row)
    update({
      ...previous,
      ranges,
      children,
      anchor,
      witnesses,
      knownIds: knownIds(previous),
      matching: row ? previous.matching : false,
      rangeMode: false,
    })
  }

  function isCurrent(cached: Resolution) {
    const { selection } = current.current
    return (
      current.current.identity === identity &&
      cached.ranges === selection.ranges &&
      cached.children === selection.children &&
      cached.witnesses === selection.witnesses
    )
  }

  function knownIds(selection: Selection) {
    const cached = resolution.current
    return cached && isCurrent(cached)
      ? (cached.records ?? selection.knownIds)
      : selection.knownIds
  }

  async function resolve(): Promise<string[]> {
    const previous = resolution.current
    const cached: Resolution =
      previous && isCurrent(previous)
        ? previous
        : {
            ranges: state.ranges,
            children: state.children,
            witnesses: state.witnesses,
          }
    if (!isCurrent(cached)) throw new Error('The selection changed. Try again.')
    if (
      positionCount > BROWSE_SELECTION_MAX ||
      cached.witnesses.size > BROWSE_SELECTION_MAX
    )
      throw new Error(
        `Select up to ${formatCount(BROWSE_SELECTION_MAX)} rows and try again.`,
      )
    if (!cached.ranges.length) return [...cached.children]
    resolution.current = cached

    async function resolveRanges() {
      const positions = readPositions
        ? await readPositions(cached.ranges)
        : (
            await fetchApiData(
              apiBaseUrl,
              '/api/v1/browse-selection/resolve',
              BrowseSelectionResultSchema,
              {
                method: 'POST',
                body: JSON.stringify({
                  ...request,
                  ranges: cached.ranges,
                  witnesses: [...cached.witnesses.values()].map(
                    ({ index, id }) => ({
                      position: index,
                      id,
                    }),
                  ),
                }),
              },
            )
          ).ids
      if (!isCurrent(cached))
        throw new Error('The selection changed. Try again.')
      if (positions.length !== countBrowsePositions(cached.ranges))
        throw new Error(
          'The results changed. Clear the selection and try again.',
        )
      let offset = 0
      const records = new Map<number, string>()
      for (const [start, end] of cached.ranges) {
        for (let index = start; index <= end; index++) {
          const id = positions[offset++]
          const witness = cached.witnesses.get(index)
          if (readPositions && witness && witness.id !== id)
            throw new Error(
              'The results changed. Clear the selection and try again.',
            )
          const knownId = state.knownIds?.get(index)
          if (id === null && !knownId) continue
          if (!id || (knownId && knownId !== id))
            throw new Error(
              'The results changed. Clear the selection and try again.',
            )
          records.set(index, id)
        }
      }
      const covered = new Set(records.values())
      const children = cached.children.filter((id) => !covered.has(id))
      const ids = [...new Set([...records.values(), ...children])]
      if (!ids.length && readPositions) {
        update(emptySelection())
        throw new Error('No tracks in the selected rows.')
      }
      if (!readPositions && ids.length !== positions.length + children.length)
        throw new Error(
          'A release is already selected in Browse. Clear the selection and try again.',
        )
      if (ids.length <= 101) {
        for (const [index, id] of records)
          resolvedRows.current.set(id, { index, id })
      }
      setResolvedCount({
        ranges: cached.ranges,
        children: cached.children,
        count: ids.length,
      })
      cached.records = records
      return ids
    }

    cached.result ??= resolveRanges().catch((failure: unknown) => {
      cached.result = undefined
      throw failure
    })
    const result = await cached.result
    if (!isCurrent(cached)) throw new Error('The selection changed. Try again.')
    return result
  }

  function selectMatching() {
    if (!total) return
    const previous = current.current.selection
    const witnesses = new Map(previous.witnesses)
    for (const row of rows)
      if (!witnesses.has(row.index)) witnesses.set(row.index, row)
    update({
      ...emptySelection(),
      ranges: [[0, total - 1]],
      matching: true,
      witnesses,
      knownIds: knownIds(previous),
    })
  }

  function replace(ids: readonly string[]) {
    if (current.current.identity !== identity) return
    const restored = ids.flatMap((id) => resolvedRows.current.get(id) ?? [])
    const ranges = restored.reduce<BrowseInterval[]>(
      (next, row) => setBrowseInterval(next, row.index, row.index, true),
      [],
    )
    const childIds = new Set(restored.map((row) => row.id))
    update({
      ...emptySelection(),
      ranges,
      children: ids.filter((id) => !childIds.has(id)),
      witnesses: new Map(restored.map((row) => [row.index, row])),
    })
  }

  const local = Boolean(readPositions)
  const resolveCurrent = useRef(resolve)
  const replaceCurrent = useRef(replace)
  useLayoutEffect(() => {
    resolveCurrent.current = resolve
    replaceCurrent.current = replace
  })
  useEffect(() => {
    // The selection made on the other page arrives once this page shows the
    // settings it remembers, under the same shared query and before any
    // choice made here.
    if (!arrival || !carry?.ready || arrived.current || !ownsPage()) return
    arrived.current = true
    const started = current.current
    if (
      started.selection.ranges.length ||
      started.selection.children.length ||
      sharedBrowseIdentity(carry.page, carry.search) !== arrival.shared
    )
      return
    if (arrival.page === carry.page) {
      if (arrival.identity === started.identity)
        update({
          ...emptySelection(),
          ranges: [...arrival.ranges],
          children: arrival.children,
          witnesses: new Map(arrival.witnesses),
          knownIds: new Map(arrival.knownIds),
          matching: arrival.matching,
        })
      return
    }
    arriving.current = started.identity
  })
  useEffect(() => {
    if (!carry?.ready || !ownsPage()) return
    // The tab may have restored its selection in the effect above.
    const selection = current.current.selection
    carrySelection(tabId, carry.page, {
      identity,
      shared: sharedBrowseIdentity(carry.page, carry.search),
      request,
      ranges: selection.ranges,
      children: selection.children,
      witnesses: selection.witnesses,
      knownIds: knownIds(selection) ?? new Map(),
      matching:
        selection.matching && countBrowsePositions(selection.ranges) === total,
    })
  })
  useEffect(() => {
    // It needs this page's count: Select all matching selects this page's
    // results, and carried items are kept only when they are among them.
    const waiting = arriving.current
    if (!arrival || waiting === undefined || total === undefined || !ownsPage())
      return
    arriving.current = undefined
    const opened = current.current
    if (
      waiting !== opened.identity ||
      opened.selection.ranges.length ||
      opened.selection.children.length
    )
      return
    if (arrival.matching) {
      selectMatching()
      return
    }
    void resolveCarriedSelection(
      arrival,
      { request, total },
      async (body) =>
        (
          await fetchApiData(
            apiBaseUrl,
            '/api/v1/browse-selection/resolve',
            BrowseSelectionResultSchema,
            { method: 'POST', body: JSON.stringify(body) },
          )
        ).ids,
      async (body) =>
        (
          await fetchApiData(
            apiBaseUrl,
            '/api/v1/browse-selection/matching',
            BrowseSelectionResultSchema,
            { method: 'POST', body: JSON.stringify(body) },
          )
        ).ids,
    )
      .then((ids) => {
        if (ids?.length && current.current === opened && ownsPage())
          replaceCurrent.current(ids)
      })
      .catch(() => {})
  })
  useEffect(() => {
    if (
      positionCount < (local ? 1 : 2) ||
      positionCount > BROWSE_SELECTION_MAX ||
      !state.ranges.length
    )
      return
    // The inspector and actions await this same promise. Their controls report
    // resolution errors and allow a failed read to be retried.
    void resolveCurrent.current().catch(() => {})
  }, [identity, state.ranges, state.children, positionCount, local])

  return {
    identity,
    table: request.table,
    catalogScope,
    libraryScope: catalogScope?.libraryScope,
    visible,
    total,
    count,
    positionsResolved: !positionCount || (Boolean(readPositions) && resolved),
    all,
    some,
    matching: state.matching,
    canSelectMatching: total !== undefined && total > 0 && !whole,
    canRange: state.ranges.length > 0,
    offerMatching:
      offerMatching &&
      total !== undefined &&
      count > 0 &&
      count < total &&
      !state.matching,
    rangeMode: state.rangeMode,
    receipt: stored.receipt,
    has(index: number, id?: string) {
      const frozen = id ? knownIds(state)?.get(index) : undefined
      return (
        (hasBrowsePosition(state.ranges, index) &&
          (frozen === undefined || frozen === id)) ||
        (id !== undefined && loose.has(id))
      )
    },
    hasChild(id: string) {
      return state.children.includes(id)
    },
    toggleChild(id: string) {
      const previous = current.current.selection
      if (previous.matching) return
      const children = previous.children.includes(id)
        ? previous.children.filter((child) => child !== id)
        : [...previous.children, id]
      update({
        ...previous,
        children,
        knownIds: knownIds(previous),
        rangeMode: false,
      })
    },
    toggle(index: number, id: string, shift: boolean) {
      const previous = current.current.selection
      const extend = shift || previous.rangeMode
      const anchor = extend ? (previous.anchor ?? index) : index
      const selected =
        hasBrowsePosition(previous.ranges, index) ||
        (!extend && previous.children.includes(id))
      const checked = previous.rangeMode || !selected
      changeRange(anchor, index, checked, anchor, { index, id })
    },
    toggleRangeMode() {
      const previous = current.current.selection
      if (previous.ranges.length === 0) return
      update({
        ...previous,
        anchor: previous.anchor ?? previous.ranges[0]?.[0] ?? null,
        rangeMode: !previous.rangeMode,
      })
    },
    setAll(checked: boolean) {
      if (visible) changeRange(visible[0], visible[1], checked, visible[0])
    },
    selectMatching,
    resolve,
    replace,
    clear() {
      update(emptySelection())
    },
    complete(receipt: BrowseSelectionReceipt | null) {
      if (current.current.identity !== identity) return
      const previous = current.current.selection
      update(
        previous.ranges === state.ranges && previous.children === state.children
          ? emptySelection()
          : previous,
        receipt,
      )
    },
    dismissReceipt() {
      update(state, null)
    },
  }
}

export type BrowseSelection = ReturnType<typeof useBrowseSelection>
