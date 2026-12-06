'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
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

type Evidence = { ids: string[]; titles?: Record<string, string> }

export type BrowseSelectionReceipt = Evidence & {
  message: string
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
}) {
  const { apiBaseUrl } = useConfig()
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
  // A playlist can contain repeated recordings and non-track entries. Actions use distinct IDs.
  const [resolvedCount, setResolvedCount] = useState<{
    ranges: BrowseInterval[]
    count: number
  }>()
  const count =
    resolvedCount?.ranges === state.ranges ? resolvedCount.count : positionCount
  const whole = state.matching && countBrowsePositions(state.ranges) === total
  const all = Boolean(
    visible &&
    state.ranges.some(
      ([first, last]) => first <= visible[0] && last >= visible[1],
    ),
  )
  const some = Boolean(
    visible &&
    !all &&
    state.ranges.some(
      ([first, last]) => first <= visible[1] && last >= visible[0],
    ),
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
    if (!ranges.length && !previous.children.length) {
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
      const ids = [...new Set([...records.values(), ...cached.children])]
      if (!ids.length && readPositions) {
        update(emptySelection())
        throw new Error('No tracks in the selected rows.')
      }
      if (
        !readPositions &&
        ids.length !== positions.length + cached.children.length
      )
        throw new Error(
          'A release is already selected in Browse. Clear the selection and try again.',
        )
      if (ids.length <= 101) {
        for (const [index, id] of records)
          resolvedRows.current.set(id, { index, id })
      }
      if (readPositions)
        setResolvedCount({ ranges: state.ranges, count: ids.length })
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

  const local = Boolean(readPositions)
  const resolveCurrent = useRef(resolve)
  useLayoutEffect(() => {
    resolveCurrent.current = resolve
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
    positionsResolved: !positionCount || resolvedCount?.ranges === state.ranges,
    all,
    some,
    matching: state.matching,
    canSelectMatching: total !== undefined && total > 0 && !whole,
    canRange: state.ranges.length > 0,
    offerMatching:
      total !== undefined && count > 0 && count < total && !state.matching,
    rangeMode: state.rangeMode,
    receipt: stored.receipt,
    has(index: number, id?: string) {
      const frozen = id ? knownIds(state)?.get(index) : undefined
      return (
        hasBrowsePosition(state.ranges, index) &&
        (frozen === undefined || frozen === id)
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
      const checked =
        previous.rangeMode || !hasBrowsePosition(previous.ranges, index)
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
    selectMatching() {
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
    },
    resolve,
    replace(ids: readonly string[]) {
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
    },
    clear() {
      update(emptySelection())
    },
    complete(receipt: BrowseSelectionReceipt) {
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
