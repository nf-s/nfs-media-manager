'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Maximize2, X } from 'lucide-react'
import { useMutation } from '@tanstack/react-query'
import { Notice, State, Skeleton } from '@repo/ui/components/ds/feedback'
import { Meter } from '@repo/ui/components/ds/meter'
import {
  Pill,
  PillLabel,
  PillModeGlyph,
  Pills,
} from '@repo/ui/components/ds/pill'
import { SidePane, WorkArea } from '@repo/ui/components/ds/side-pane'
import { TagModeButtons } from '@repo/ui/components/ds/tag-mode'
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
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import {
  libraryTagCountParams,
  narrowFilters,
  removeTagFilter,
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
  tagPanelWidths,
  toggleAllTags,
  toggleTagFilter,
  toggleTagRow,
  type TagLocation,
  type TagPanelColumn,
  type TagPanelRow,
} from '@/utils/browse-tags'
import { errorMessage } from './lastfm-sync'
import { FilterDialog } from './browse-filter-panel'
import { ReadButton } from './read-button'
import { SecondaryVirtualRows } from './secondary-table'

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
  const pane = useRef<HTMLDivElement>(null)
  const [scrolled, setScrolled] = useState(false)
  // Another layout, page or Ratings view starts the panel at the top.
  useEffect(() => {
    pane.current?.scrollTo({ top: 0, left: 0 })
  }, [panel.scrollIdentity])
  const table = (sheet: boolean, pinned: boolean) => (
    <BrowseTagsTable
      panel={panel}
      sheet={sheet}
      pinned={pinned}
      scrolled={pinned && scrolled}
      onEvidence={setEvidence}
    />
  )
  return (
    <>
      {panel.docked && (
        <SidePane aria-label={panelLabel} wide={panel.state.wide}>
          <TableScroll
            ref={pane}
            className="browse-tags-scroll"
            role="region"
            aria-label={panelLabel}
            onScroll={(event) => {
              const sideways = event.currentTarget.scrollLeft > 0
              if (sideways !== scrolled) setScrolled(sideways)
            }}
          >
            {table(false, true)}
          </TableScroll>
        </SidePane>
      )}
      {results}
      {panel.sheet && (
        <FilterDialog
          open
          inspector
          label={panelLabel}
          title={`Tags of these ${panel.library}`}
          closeLabel="Close"
          bodyClassName="browse-tags-sheet ds-table-wrap"
          onClose={panel.closeSheet}
        >
          {table(true, false)}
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

/** The table of the panel and of the sheet. */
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
  | 'expansion'
  | 'setExpansion'
  | 'sort'
  | 'widen'
>

export function BrowseTagsTable({
  panel,
  sheet,
  pinned,
  scrolled = false,
  onEvidence,
}: {
  panel: BrowseTagsTableState
  sheet: boolean
  pinned: boolean
  scrolled?: boolean
  onEvidence: (spec: EvidenceSpec) => void
}) {
  const { state, library, rows, total } = panel
  const nouns = library
  const wide = sheet || state.wide
  const locations = wide ? tagLocations(library) : []
  const columns: TagPanelColumn[] = wide
    ? ['count', ...locations, 'library']
    : ['count']
  const widths = tagPanelWidths
  const columnWidths = [
    widths.tag,
    widths.count,
    ...locations.map(() => widths.location),
    ...(wide ? [widths.library] : []),
  ]
  const sortDirection = (key: TagPanelColumn | 'name') =>
    state.sort === key ? state.direction : undefined
  const ariaSort = (key: TagPanelColumn | 'name') =>
    state.sort === key
      ? state.direction === 'asc'
        ? 'ascending'
        : 'descending'
      : undefined

  function number(row: TagPanelRow, column: TagPanelColumn) {
    const value = row.cells[column]
    if (value === undefined)
      return <Skeleton width="60%" height={10} className="browse-tags-none" />
    if (!value) return <span className="ds-muted browse-tags-none">{none}</span>
    const label = tagNumberLabel(value, nouns, row, column)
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

  function changeFilters(next: ReturnType<typeof toggleTagFilter>) {
    panel.changeFilters(next)
  }

  function tagCell(row: TagPanelRow) {
    if (row.kind === 'with' || row.kind === 'without')
      return (
        <span className="ds-cell-id">
          <span className="sec-tree-spacer" aria-hidden="true" />
          <span className="ds-cell-title">{row.name}</span>
        </span>
      )
    const tag = { key: row.key, name: row.name }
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
            onClick={() =>
              panel.setExpansion((expansion) => toggleTagRow(expansion, row.id))
            }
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
        {row.kind === 'outside' ? (
          <span className="ds-cell-title">{row.name}</span>
        ) : row.mode ? (
          <Pill asChild mode={row.mode} size="md">
            <button
              type="button"
              title="Remove this filter"
              onClick={() =>
                changeFilters(removeTagFilter(panel.filters, row.key))
              }
            >
              <PillModeGlyph mode={row.mode} />
              <PillLabel>{row.name}</PillLabel>
              <X className="ds-i" aria-hidden="true" />
            </button>
          </Pill>
        ) : (
          <button
            type="button"
            className="ds-cell-title browse-tags-name"
            title={`Match any: show ${nouns} with ${row.name}`}
            onClick={() =>
              changeFilters(toggleTagFilter(panel.filters, tag, 'any'))
            }
          >
            {row.name}
          </button>
        )}
        {row.subtags > 0 && (
          <span
            className="ds-muted ds-num"
            title={`${formatCount(row.subtags)} subtags in these results`}
          >
            {formatCount(row.subtags)}
          </span>
        )}
        {row.kind === 'tag' && (
          <TagModeButtons
            name={row.name}
            mode={row.mode}
            onRequire={() =>
              changeFilters(toggleTagFilter(panel.filters, tag, 'required'))
            }
            onExclude={() =>
              changeFilters(toggleTagFilter(panel.filters, tag, 'exclude'))
            }
          />
        )}
      </span>
    )
  }

  function share(row: TagPanelRow) {
    const pool = total ?? 0
    const percent = pool > 0 ? (row.cells.count / pool) * 100 : 0
    return (
      <span className="browse-tags-share">
        {number(row, 'count')}
        <Meter value={Number(percent.toFixed(1))} />
        <span className="ds-cell-note ds-num">
          {formatShare(row.cells.count, pool)}
        </span>
      </span>
    )
  }

  return (
    <table
      className="ds-table browse-tags-table"
      data-density="compact"
      data-layout="fixed"
      data-scrolled={scrolled ? '' : undefined}
      aria-label={`Tags of the matching ${nouns}`}
      aria-busy={panel.counting || undefined}
      style={{ width: columnsWidth(columnWidths) }}
    >
      <TableColumns widths={columnWidths} />
      <TableHeader>
        <TableRow>
          <TableHead
            sticky={pinned ? 0 : undefined}
            stickyEdge={pinned}
            aria-sort={ariaSort('name')}
          >
            <span className="browse-tags-head">
              <TableSortButton
                direction={sortDirection('name')}
                onClick={() => panel.sort('name')}
              >
                Tag
              </TableSortButton>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => panel.setExpansion(toggleAllTags)}
              >
                {panel.expansion.all ? 'Collapse all' : 'Expand all'}
              </Button>
              {!sheet && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  icon
                  aria-pressed={state.wide}
                  aria-label="Counts per tag location and in the library"
                  title="Counts per tag location and in the library"
                  onClick={panel.widen}
                >
                  <Maximize2 className="ds-i" data-size="sm" aria-hidden />
                </Button>
              )}
            </span>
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
        ) : (
          rows.map((row) => (
            <TableRow
              key={row.id}
              depth={row.depth}
              summary={row.kind === 'with' || row.kind === 'without'}
            >
              <TableCell sticky={pinned ? 0 : undefined} stickyEdge={pinned}>
                {tagCell(row)}
              </TableCell>
              {columns.map((column) => (
                <TableCell key={column} align="end">
                  {column === 'count' ? share(row) : number(row, column)}
                </TableCell>
              ))}
            </TableRow>
          ))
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
