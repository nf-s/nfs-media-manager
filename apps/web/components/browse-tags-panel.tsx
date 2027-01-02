'use client'

import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { ChevronDown, ChevronRight, Maximize2 } from 'lucide-react'
import { useMutation } from '@tanstack/react-query'
import { Notice, State, Skeleton } from '@repo/ui/components/ds/feedback'
import { Pill, Pills, type PillMode } from '@repo/ui/components/ds/pill'
import { SidePane, WorkArea } from '@repo/ui/components/ds/side-pane'
import {
  CountShare,
  TagModeButtons,
  TagNameButton,
} from '@repo/ui/components/ds/tag-mode'
import { Button } from '@repo/ui/components/ui/button'
import {
  TableBody,
  TableCell,
  TableColumns,
  TableHead,
  TableHeader,
  TableRow,
  TableScroll,
  TableSortButton,
  TableState,
  columnsWidth,
} from '@repo/ui/components/ui/table'
import { formatCount, formatShare } from '@repo/ui/lib/format'
import {
  TagCountItemIdsSchema,
  type TagCountEvidence,
} from '@repo/schemas/tag-counts'
import { useConfig } from '@/components/providers'
import type { BrowseTagPanel } from '@/hooks/useBrowseTagPanel'
import { useEvidenceTableRows, useVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import {
  libraryTagCountParams,
  narrowFilters,
  readTagPanelWidths,
  removeTagFilter,
  storeTagPanelWidths,
  tagCellFilter,
  tagCellQuery,
  tagColumnLabel,
  tagColumnTitle,
  tagEvidenceFrom,
  tagEvidenceHeading,
  tagEvidenceMatchedLabel,
  tagEvidenceNames,
  tagEvidenceOtherLocations,
  tagEvidenceReason,
  tagEvidenceSentence,
  tagLocationLabel,
  tagLocations,
  tagNumberLabel,
  tagPanelWideWidths,
  tagPanelWidths,
  tagTreeStep,
  toggleTagFilter,
  type TagLocation,
  type TagPanelColumn,
  type TagPanelLibrary,
  type TagPanelRow,
  type TagPanelStoredWidths,
} from '@/utils/browse-tags'
import { errorMessage } from './lastfm-sync'
import { FilterDialog } from './browse-filter-panel'
import { ReadButton } from './read-button'
import { SecondaryTableSearch, SecondaryVirtualRows } from './secondary-table'

const panelLabel = 'Tags of these results'
const groupedMessage = 'Tags are not counted while recordings are grouped.'
const none = '—'

/** The items behind one number, a page at a time. */
export type TagEvidencePage<Item> = {
  rows: Item[]
  evidence: TagCountEvidence[]
  total: number
}

export type TagEvidenceLoader<Item> = (
  query: URLSearchParams,
  signal: AbortSignal,
) => Promise<TagEvidencePage<Item>>

export type EvidenceSpec = {
  row: TagPanelRow
  column: TagPanelColumn
  /** The number the panel showed when it was opened. */
  value: number
}

/**
 * A Browse page's results in the work area beside the tags panel. A list
 * inside a detail has no panel: its results are left as they are.
 */
export function BrowseTagsResults<Item extends { id: string }>({
  panel,
  children,
  ...props
}: {
  panel?: BrowseTagPanel
  children: ReactNode
  loadItems: TagEvidenceLoader<Item>
  renderItem: (item: Item) => ReactNode
  itemLabel: string
}) {
  if (!panel) return children
  return (
    <WorkArea>
      <BrowseTagsWorkArea panel={panel} results={children} {...props} />
    </WorkArea>
  )
}

/**
 * The tags panel of a Browse page: docked left of the results above 700px,
 * a sheet at 700px and below, and the drawer that lists the items behind a
 * number. `results` is the page's own scroll area, which stays mounted
 * whether or not the panel is open.
 */
export function BrowseTagsWorkArea<Item extends { id: string }>({
  panel,
  results,
  loadItems,
  renderItem,
  itemLabel,
}: {
  panel: BrowseTagPanel
  results: ReactNode
  loadItems: TagEvidenceLoader<Item>
  renderItem: (item: Item) => ReactNode
  /** The item column's heading: Track, Album or Film. */
  itemLabel: string
}) {
  const [evidence, setEvidence] = useState<EvidenceSpec>()
  return (
    <>
      {panel.docked && (
        <TagsSidePane library={panel.library} wide={panel.state.wide}>
          <BrowseTagsContent
            panel={panel}
            sheet={false}
            onEvidence={setEvidence}
          />
        </TagsSidePane>
      )}
      {results}
      {panel.sheet && (
        <FilterDialog
          open
          inspector
          label={panelLabel}
          title={`Tags of these ${panel.library}`}
          closeLabel="Close"
          bodyClassName="browse-tags-sheet"
          onClose={panel.closeSheet}
        >
          <BrowseTagsContent panel={panel} sheet onEvidence={setEvidence} />
        </FilterDialog>
      )}
      {evidence && (
        <TagEvidenceDrawer
          panel={panel}
          spec={evidence}
          loadItems={loadItems}
          renderItem={renderItem}
          itemLabel={itemLabel}
          onClose={() => setEvidence(undefined)}
          onOpenItem={() => {
            setEvidence(undefined)
            panel.closeSheet()
          }}
        />
      )}
    </>
  )
}

/**
 * The docked panel and its divider. The width is kept for each form, for
 * every library, in browser storage as the detail drawer keeps its own.
 */
function TagsSidePane({
  library,
  wide,
  children,
}: {
  library: TagPanelLibrary
  wide: boolean
  children: ReactNode
}) {
  const [widths, setWidths] = useState<TagPanelStoredWidths>({})
  useLayoutEffect(() => setWidths(readTagPanelWidths()), [])
  const form = wide ? 'wide' : 'docked'
  return (
    <SidePane
      aria-label={panelLabel}
      width={widths[form]}
      usual={wide ? tagPanelWideWidths[library] : undefined}
      dividerLabel="Resize tags panel"
      onWidthChange={(width) => {
        const next = { ...widths, [form]: width }
        setWidths(next)
        storeTagPanelWidths(next)
      }}
    >
      {children}
    </SidePane>
  )
}

/** Find a tag and the panel's buttons over the scrolling table. */
function BrowseTagsContent({
  panel,
  sheet,
  onEvidence,
}: {
  panel: BrowseTagPanel
  sheet: boolean
  onEvidence: (spec: EvidenceSpec) => void
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const [scrolled, setScrolled] = useState(false)
  const coarse = useEvidenceTableRows(true).dataTouch !== undefined
  // A narrow Tag column indents less, so the deepest names keep their room.
  // The step is set only when it changes: it restyles every row.
  useLayoutEffect(() => {
    const element = scroller.current
    const column = element?.querySelector('th')
    if (!element || !column || typeof ResizeObserver === 'undefined') return
    let current = 0
    const fit = () => {
      const step = tagTreeStep(column.offsetWidth)
      if (step === current || !column.offsetWidth) return
      current = step
      element.style.setProperty('--ds-tree-step', `${step}px`)
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(column)
    return () => observer.disconnect()
  }, [])
  // Another layout, page or Ratings view starts the panel at the top, and so
  // does a change to Find a tag, whose first matches are there.
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0, left: 0 })
  }, [panel.scrollIdentity, panel.find])
  return (
    <>
      <BrowseTagsHead panel={panel} sheet={sheet} />
      <TableScroll
        ref={scroller}
        className="browse-tags-scroll"
        role="region"
        aria-label={panelLabel}
        onScroll={(event) => {
          const sideways = event.currentTarget.scrollLeft > 0
          if (sideways !== scrolled) setScrolled(sideways)
        }}
      >
        <BrowseTagsTable
          panel={panel}
          sheet={sheet}
          touch={sheet || coarse}
          scrolled={!sheet && scrolled}
          onEvidence={onEvidence}
        />
      </TableScroll>
    </>
  )
}

/** Find a tag, Expand all and, in the docked panel, the wide form. */
export function BrowseTagsHead({
  panel,
  sheet,
}: {
  panel: Pick<
    BrowseTagPanel,
    'state' | 'find' | 'setFind' | 'expandedAll' | 'toggleAll' | 'widen'
  >
  sheet: boolean
}) {
  return (
    <div className="browse-tags-head">
      <SecondaryTableSearch
        label="Find a tag"
        value={panel.find}
        onChange={panel.setFind}
      />
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled={Boolean(panel.find.trim())}
        onClick={panel.toggleAll}
      >
        {panel.expandedAll ? 'Collapse all' : 'Expand all'}
      </Button>
      {!sheet && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          icon
          aria-pressed={panel.state.wide}
          aria-label="Counts per tag location and in the library"
          title="Counts per tag location and in the library"
          onClick={panel.widen}
        >
          <Maximize2 className="ds-i" data-size="sm" aria-hidden />
        </Button>
      )}
    </div>
  )
}

/** What the table reads of the panel. */
export type BrowseTagsTableState = Pick<
  BrowseTagPanel,
  | 'state'
  | 'library'
  | 'rows'
  | 'total'
  | 'counting'
  | 'countError'
  | 'retry'
  | 'grouped'
  | 'filters'
  | 'changeFilters'
  | 'toggleRow'
  | 'find'
  | 'sort'
>

function tagColumns(library: TagPanelLibrary, wide: boolean): TagPanelColumn[] {
  return wide ? ['count', ...tagLocations(library), 'library'] : ['count']
}

type TagRowActions = {
  toggleRow: (id: string) => void
  toggleFilter: (change: { row: TagPanelRow; mode: PillMode }) => void
  removeFilter: (row: TagPanelRow) => void
}

/**
 * The tag rows. They are drawn again only when what they show changes, not
 * each time the page renders, as it does at every step of a drag.
 */
const TagRows = memo(function TagRows({
  rows,
  library,
  wide,
  pinned,
  touch,
  total,
  actions,
  onEvidence,
}: {
  rows: readonly TagPanelRow[]
  library: TagPanelLibrary
  wide: boolean
  pinned: boolean
  touch: boolean
  total: number
  actions: TagRowActions
  onEvidence: (spec: EvidenceSpec) => void
}) {
  const columns = tagColumns(library, wide)

  function number(row: TagPanelRow, column: TagPanelColumn) {
    const value = row.cells[column]
    if (value === undefined)
      return <Skeleton width="60%" height={10} className="browse-tags-none" />
    if (!value) return <span className="ds-muted browse-tags-none">{none}</span>
    const label = tagNumberLabel(value, library, row, column)
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="browse-tags-number"
        aria-label={label}
        title={label}
        onClick={() => onEvidence({ row, column, value })}
      >
        {formatCount(value)}
      </Button>
    )
  }

  function tagCell(row: TagPanelRow) {
    return (
      <span className="ds-cell-id">
        {row.subtags > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            icon
            aria-expanded={row.expanded}
            aria-label={`${row.expanded ? 'Hide' : 'Show'} subtags of ${row.name}`}
            onClick={() => actions.toggleRow(row.id)}
          >
            {row.expanded ? (
              <ChevronDown className="ds-i" aria-hidden="true" />
            ) : (
              <ChevronRight className="ds-i" aria-hidden="true" />
            )}
          </Button>
        ) : (
          <span className="sec-tree-spacer" aria-hidden="true" />
        )}
        {row.kind === 'tag' ? (
          <TagNameButton
            name={row.name}
            mode={row.mode}
            title={
              row.mode
                ? 'Remove this filter'
                : `Match any: show ${library} with ${row.name}`
            }
            onClick={() =>
              row.mode
                ? actions.removeFilter(row)
                : actions.toggleFilter({ row, mode: 'any' })
            }
          />
        ) : (
          <span className="ds-tag-name">{row.name}</span>
        )}
        {row.subtags > 0 && (
          <span
            className="ds-cell-note ds-num"
            title={`${formatCount(row.subtags)} subtags in these results`}
          >
            {formatCount(row.subtags)}
          </span>
        )}
      </span>
    )
  }

  function share(row: TagPanelRow) {
    return (
      <CountShare
        count={number(row, 'count')}
        share={formatShare(row.cells.count, total)}
        touch={touch}
        actions={
          row.kind === 'tag' && (
            <TagModeButtons
              name={row.name}
              mode={row.mode}
              onRequire={() => actions.toggleFilter({ row, mode: 'required' })}
              onExclude={() => actions.toggleFilter({ row, mode: 'exclude' })}
            />
          )
        }
      />
    )
  }

  return rows.map((row) => (
    <TableRow
      key={row.id}
      summary={row.kind === 'with' || row.kind === 'without'}
      context={row.context}
    >
      <TableCell
        level={row.depth}
        sticky={pinned ? 0 : undefined}
        stickyEdge={pinned}
      >
        {tagCell(row)}
      </TableCell>
      {columns.map((column) => (
        <TableCell key={column} align="end">
          {column === 'count' ? share(row) : number(row, column)}
        </TableCell>
      ))}
    </TableRow>
  ))
})

/** The table of the panel and of the sheet. */
export function BrowseTagsTable({
  panel,
  sheet,
  touch,
  scrolled = false,
  onEvidence,
}: {
  panel: BrowseTagsTableState
  sheet: boolean
  /** Rows at the touch height, with Require and Exclude always shown. */
  touch: boolean
  scrolled?: boolean
  onEvidence: (spec: EvidenceSpec) => void
}) {
  const { state, library, rows, total } = panel
  const nouns = library
  const wide = sheet || state.wide
  const locations = wide ? tagLocations(library) : []
  const columns = tagColumns(library, wide)
  const pinned = !sheet
  const widths = tagPanelWidths
  const others = [
    ...locations.map(() => widths.location),
    ...(wide ? [widths.library] : []),
  ]
  const beyond = others.reduce((sum, width) => sum + width, 0)
  const sortDirection = (key: TagPanelColumn | 'name') =>
    state.sort === key ? state.direction : undefined
  const ariaSort = (key: TagPanelColumn | 'name') =>
    state.sort === key
      ? state.direction === 'asc'
        ? 'ascending'
        : 'descending'
      : undefined

  const latest = useRef(panel)
  latest.current = panel
  const [actions] = useState<TagRowActions>(() => ({
    toggleRow: (id) => latest.current.toggleRow(id),
    toggleFilter: ({ row, mode }) =>
      latest.current.changeFilters(
        toggleTagFilter(latest.current.filters, row, mode),
      ),
    removeFilter: (row) =>
      latest.current.changeFilters(
        removeTagFilter(latest.current.filters, row.key),
      ),
  }))

  return (
    <table
      className="ds-table browse-tags-table"
      data-density="compact"
      data-layout="fixed"
      data-scrolled={scrolled ? '' : undefined}
      data-touch={touch ? '' : undefined}
      aria-label={`Tags of the matching ${nouns}`}
      aria-busy={panel.counting || undefined}
      // The sheet's first two columns take the screen; the others follow.
      style={{
        width: sheet ? `calc(100% + ${beyond}px)` : '100%',
        minWidth: widths.tag + widths.count + beyond,
      }}
    >
      <TableColumns widths={[undefined, widths.count, ...others]} />
      <TableHeader>
        <TableRow>
          <TableHead
            sticky={pinned ? 0 : undefined}
            stickyEdge={pinned}
            aria-sort={ariaSort('name')}
          >
            <TableSortButton
              direction={sortDirection('name')}
              onClick={() => panel.sort('name')}
            >
              Tag
            </TableSortButton>
          </TableHead>
          {columns.map((column) => (
            <TableHead key={column} align="end" aria-sort={ariaSort(column)}>
              <TableSortButton
                direction={sortDirection(column)}
                title={tagColumnTitle(column, nouns)}
                onClick={() => panel.sort(column)}
              >
                {tagColumnLabel(column, nouns)}
              </TableSortButton>
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {panel.grouped ? (
          <TableState colSpan={columns.length + 1}>
            <State size="sm" title={groupedMessage} />
          </TableState>
        ) : panel.countError && !rows ? (
          <TableState colSpan={columns.length + 1} error>
            Could not count tags.{' '}
            <ReadButton size="xs" read={panel.retry}>
              Retry
            </ReadButton>
          </TableState>
        ) : !rows ? (
          <TableState colSpan={columns.length + 1}>
            <Skeleton width={120} height={12} />
          </TableState>
        ) : !rows.length ? (
          <TableState colSpan={columns.length + 1}>
            <State size="sm" title="No tags match." />
          </TableState>
        ) : (
          <TagRows
            rows={rows}
            library={library}
            wide={wide}
            pinned={pinned}
            touch={touch}
            total={total ?? 0}
            actions={actions}
            onEvidence={onEvidence}
          />
        )}
        {panel.countError && rows && (
          <TableState colSpan={columns.length + 1} error>
            Could not count tags.{' '}
            <ReadButton size="xs" read={panel.retry}>
              Retry
            </ReadButton>
          </TableState>
        )}
      </TableBody>
    </table>
  )
}

const evidencePageSize = 50

/** The items behind one number, with the tags that matched or are missing. */
function TagEvidenceDrawer<Item extends { id: string }>({
  panel,
  spec,
  loadItems,
  renderItem,
  itemLabel,
  onClose,
  onOpenItem,
}: {
  panel: BrowseTagPanel
  spec: EvidenceSpec
  loadItems: TagEvidenceLoader<Item>
  renderItem: (item: Item) => ReactNode
  itemLabel: string
  onClose: () => void
  onOpenItem: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const { row, column } = spec
  const nouns = panel.library
  const inLibrary = column === 'library'
  const base = inLibrary ? libraryTagCountParams(panel.params) : panel.params
  const cell = tagCellQuery(row, column)
  const query = new URLSearchParams(base)
  query.set('row', cell.row)
  if (cell.tag) query.set('tag', cell.tag)
  query.set('column', cell.column)
  const queryString = query.toString()
  const items = useVirtualTable({
    queryKey: [panel.library, 'tag-count-items', queryString],
    pageSize: evidencePageSize,
    loadPage: async (page, size, signal) => {
      const request = new URLSearchParams(query)
      request.set('page', String(page))
      request.set('size', String(size))
      const result = await loadItems(request, signal)
      const evidence = new Map(result.evidence.map((item) => [item.id, item]))
      return {
        items: result.rows.map((item) => ({
          item,
          evidence: evidence.get(item.id),
        })),
        totalCount: result.total,
      }
    },
  })
  const select = useMutation({
    mutationFn: () =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/${panel.library}/tag-counts/item-ids?${queryString}`,
        TagCountItemIdsSchema,
      ),
    onSuccess: ({ ids }) => {
      panel.select(ids)
      onClose()
    },
  })
  const matches = items.hasTotal ? items.total : spec.value
  const pool = (inLibrary ? panel.libraryTotal : panel.total) ?? 0
  const filter = tagCellFilter(row, column)
  const without = row.kind === 'without'
  const others = without ? tagEvidenceOtherLocations(panel.library, column) : []
  const reason =
    without && panel.library === 'tracks' && column !== 'count' && !inLibrary
  const from = !without && panel.library !== 'films'
  const widths = [
    200,
    ...(without ? [] : from ? [180, 180] : [180]),
    ...(reason ? [168] : []),
    ...others.map(() => 150),
  ]
  const colSpan = widths.length
  const pills = (names: readonly string[] | undefined) =>
    names?.length ? (
      <Pills max={2}>
        {names.map((name) => (
          <Pill key={name}>{name}</Pill>
        ))}
      </Pills>
    ) : (
      <span className="ds-muted">{none}</span>
    )
  const otherTags = (
    evidence: TagCountEvidence | undefined,
    location: TagLocation,
  ) => evidence?.others?.[location]

  return (
    <FilterDialog
      open
      inspector
      label="Items behind a tag count"
      title={tagEvidenceHeading(row, column)}
      closeLabel="Close"
      bodyClassName="ds-inspector-body browse-tags-evidence"
      onClose={onClose}
    >
      <p className="ds-help">
        {tagEvidenceSentence({ row, column, matches, pool, plural: nouns })}
      </p>
      <div className="ds-actions">
        {inLibrary ? (
          filter && (
            <Button
              type="button"
              onClick={() => {
                panel.replaceFilters(filter)
                onClose()
              }}
            >
              Replace filters with this tag
            </Button>
          )
        ) : (
          <>
            {filter && (
              <Button
                type="button"
                variant="primary"
                onClick={() => {
                  panel.changeFilters(narrowFilters(panel.filters, filter))
                  onClose()
                }}
              >
                Narrow results to these
              </Button>
            )}
            <Button
              type="button"
              disabled={select.isPending}
              onClick={() => select.mutate()}
            >
              {`Select these ${formatCount(matches)}`}
            </Button>
          </>
        )}
      </div>
      {select.isError && (
        <Notice tone="danger">
          {errorMessage(select.error, 'Could not read the items.')}
        </Notice>
      )}
      {items.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={items.retry}>
              Retry
            </ReadButton>
          }
        >
          Could not load the items.
        </Notice>
      )}
      <TableScroll
        ref={items.scroller}
        onScroll={items.onScroll}
        className="browse-tags-items"
        role="region"
        aria-label={tagEvidenceHeading(row, column)}
        aria-busy={items.isFetching}
        onClickCapture={(event) => {
          if (event.target instanceof Element && event.target.closest('a'))
            onOpenItem()
        }}
      >
        <table
          className="ds-table"
          data-density="compact"
          data-layout="fixed"
          aria-label={tagEvidenceHeading(row, column)}
          style={{ width: columnsWidth(widths) }}
        >
          <TableColumns widths={widths} />
          <TableHeader>
            <TableRow>
              <TableHead>{itemLabel}</TableHead>
              {!without && (
                <TableHead>{tagEvidenceMatchedLabel(row, column)}</TableHead>
              )}
              {from && <TableHead>From</TableHead>}
              {reason && <TableHead>Reason</TableHead>}
              {others.map((location) => (
                <TableHead key={location}>
                  {tagLocationLabel(location)}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            <SecondaryVirtualRows
              window={items}
              colSpan={colSpan}
              renderRow={({ item, evidence }) => {
                const matched = evidence?.matched ?? []
                const source = tagEvidenceFrom(matched)
                const gap = tagEvidenceReason(evidence?.reason)
                return (
                  <TableRow key={item.id}>
                    <TableCell>{renderItem(item)}</TableCell>
                    {!without && (
                      <TableCell>{pills(tagEvidenceNames(matched))}</TableCell>
                    )}
                    {from && (
                      <TableCell title={source || undefined}>
                        {source || <span className="ds-muted">{none}</span>}
                      </TableCell>
                    )}
                    {reason && (
                      <TableCell title={gap}>
                        {gap ?? <span className="ds-muted">{none}</span>}
                      </TableCell>
                    )}
                    {others.map((location) => (
                      <TableCell key={location}>
                        {pills(otherTags(evidence, location))}
                      </TableCell>
                    ))}
                  </TableRow>
                )
              }}
            />
          </TableBody>
        </table>
      </TableScroll>
    </FilterDialog>
  )
}
