'use client'

import { useTableBrowseSelection } from '@/hooks/useTableBrowseSelection'
import {
  BrowseSelectAllMatching,
  BrowseSelectRow,
  BrowseSelectVisible,
  BrowseSelectionFooter,
  browseSelectableRow,
} from '@/components/browse-selection'
import { rowSelectionWidth } from '@/components/merge-bar'

import { ResultFeedbackScope } from './result-feedback'
import { ReadButton } from '@/components/read-button'
import { useDeferredValue, useEffect, useState, type ReactNode } from 'react'
import type { z } from 'zod'
import { Notice } from '@repo/ui/components/ds/feedback'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { formatCount, formatDate, formatDateTime } from '@repo/ui/lib/format'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { useVirtualTable, type CardTagsLine } from '@/hooks/useVirtualTable'
import { useNestedGridDensity } from '@/hooks/useGridDensity'
import { fetchApiData } from '@/utils/api'
import type { DetailTarget } from '@/utils/detail-inspector'
import { embeddedScrollClass } from '@/utils/embedded-browse'
import {
  libraryScopeQuery,
  libraryScopeUpdates,
  readLibraryScope,
} from '@/utils/library-scope'
import {
  defaultBrowseView,
  parseBrowseView,
  type BrowseView,
  type GridDensity,
} from '@/utils/media-grid'
import { useDetailInspector, useDetailView } from './detail-inspector-context'
import { DetailLink } from './detail-link'
import BrowseToolbar, { BrowseColumnsSection } from './browse-toolbar'
import { NestedMediaCards, useNestedMediaView } from './nested-media-view'
import { useConfig } from './providers'
import {
  SecondaryCell,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryTableSearch,
  SecondaryTableToolbar,
  SecondaryVirtualRows,
  useTableColumns,
  type ColumnLayout,
  type TableColumn,
} from './secondary-table'

export type CreatorLibraryColumn<Row> = TableColumn &
  Pick<ColumnLayout, 'align'> & {
    render: (row: Row) => ReactNode
    /** The cell's tooltip, as the kind's Browse table gives it. */
    title?: (row: Row) => string | undefined
    className?: string
    sortable?: false
    filter?: ReactNode
  }

type CreatorLibraryPage<Row> = {
  items: Row[]
  totalCount: number
  page: number
  pageCount: number
}

/** Where Grid or List draws an item. */
export type CreatorLibraryItemLayout = {
  view: 'grid' | 'list'
  index: number
  /** A compact grid card, which has no tags line or second value (BROWSE-10). */
  compact: boolean
  /** The active sort, whose value a Browse card can show. */
  sortBy: string
}

/**
 * Grid and List: each item drawn with its kind's Browse card and list row
 * (BROWSE-03d), under the kind's Browse list labels.
 */
export type CreatorLibraryItems<Row> = {
  render: (row: Row, layout: CreatorLibraryItemLayout) => ReactNode
  /** The List's column labels, as the kind's Browse list shows them. */
  listHead?: ReactNode
  /** Which grid cards have a tags line, as in the kind's Browse grid. */
  tagsLine?: CardTagsLine
}

export function CreatorLibraryTable<Row extends { id: string }>({
  kind,
  queryKey,
  path,
  schema,
  columns,
  label,
  defaultSort,
  workspace = false,
  selectionTitle,
  filters,
  filterPanel,
  items,
}: {
  kind: DetailTarget['kind']
  queryKey: string[]
  path: string
  schema: z.ZodType<CreatorLibraryPage<Row>>
  columns: CreatorLibraryColumn<Row>[]
  label: string
  defaultSort: { key: string; direction: 'asc' | 'desc' }
  workspace?: boolean
  selectionTitle?: (row: Row) => string
  filters?: Record<string, string>
  filterPanel?: { controls: ReactNode; count: number }
  /** Grid and List; a list without them has only the table. */
  items?: CreatorLibraryItems<Row>
}) {
  const { apiBaseUrl } = useConfig()
  const view = useDetailView()
  const libraryScope = kind === 'person' ? readLibraryScope(view.params) : null
  const scopeControls = libraryScope
    ? {
        value: libraryScope,
        onChange: (next: typeof libraryScope) => {
          const params = new URLSearchParams(view.params)
          for (const [key, value] of Object.entries(
            libraryScopeUpdates(next),
          )) {
            if (value) params.set(key, value)
            else params.delete(key)
          }
          view.replace(params)
        },
      }
    : undefined
  const scope = `creator-library-${kind}`
  const table = useTableColumns(scope, columns, { reorder: true })
  // Lists without cards have only the table.
  const defaultPresentation = items ? defaultBrowseView(kind) : 'table'
  const [savedPresentation, setSavedPresentation] = useNestedMediaView(
    scope,
    defaultPresentation,
  )
  const urlPresentation = view.params.get('view')
  const presentation = parseBrowseView(urlPresentation, savedPresentation)
  // Keep restored layouts in the copied detail URL as well as explicit changes.
  useEffect(() => {
    if (
      !items ||
      presentation === defaultPresentation ||
      urlPresentation === presentation
    )
      return
    const params = new URLSearchParams(view.params)
    params.set('view', presentation)
    view.replace(params)
  }, [items, defaultPresentation, presentation, urlPresentation, view])
  const mediaType = kind === 'film' || kind === 'subscription' ? kind : 'album'
  const [density, setSavedDensity] = useNestedGridDensity(
    mediaType,
    view.params.get('density'),
  )
  const q = view.params.get('q')?.slice(0, 200) ?? ''
  const [draft, setDraft] = useState(q)
  useEffect(() => setDraft(q), [q])
  const search = useDeferredValue(q.trim())
  const activeSort = view.params.get('sortBy')
  const sortable = columns.filter((column) => column.sortable !== false)
  const sortBy =
    sortable.find((column) => column.key === activeSort)?.key ?? defaultSort.key
  const paramDirection = view.params.get('direction')
  const direction =
    paramDirection === 'asc' || paramDirection === 'desc'
      ? paramDirection
      : defaultSort.direction
  const params = new URLSearchParams({
    size: '50',
    sortBy,
    direction,
    ...(search ? { q: search } : {}),
    ...filters,
    ...(libraryScope ? libraryScopeQuery(libraryScope) : {}),
  })
  const query = useVirtualTable({
    queryKey: [...queryKey, params.toString()],
    pageSize: 50,
    presentation: items
      ? {
          view: presentation,
          mediaType,
          density,
          tagsLine: items.tagsLine,
          listHead: Boolean(items.listHead),
        }
      : undefined,
    fitDetail: !workspace,
    loadPage: (index, _size, signal) => {
      const page = new URLSearchParams(params)
      page.set('page', String(index))
      return fetchApiData(apiBaseUrl, `${path}?${page}`, schema, { signal })
    },
  })
  const selection = useTableBrowseSelection(
    'films/people',
    params,
    query,
    presentation,
  )
  const checkWidth = selectionTitle ? rowSelectionWidth : 0
  const inspector = useDetailInspector()
  const selectedId =
    workspace && inspector?.root?.kind === kind ? inspector.root.id : undefined
  const total = query.hasTotal ? query.total : undefined
  const visible = table
    .order(columns)
    .filter((column) => table.visible(column.key))
  const layout = table.layout([
    ...(selectionTitle ? [rowSelectionWidth] : []),
    ...visible.map((column) => column.key),
  ])
  const narrowed = Boolean(
    search ||
    (filters && Object.keys(filters).length) ||
    libraryScope?.scope === 'outside' ||
    libraryScope?.sources.length,
  )
  const empty = narrowed ? `No matching ${label}.` : `No ${label} stored.`

  function setSort(key: string, nextDirection: 'asc' | 'desc') {
    view.params.set('sortBy', key)
    view.params.set('direction', nextDirection)
    view.replace(view.params)
  }

  function setPresentation(next: BrowseView) {
    setSavedPresentation(next)
    const params = new URLSearchParams(view.params)
    params.set('view', next)
    view.replace(params)
  }

  function setDensity(next: GridDensity) {
    setSavedDensity(next)
    const params = new URLSearchParams(view.params)
    params.set('density', next)
    view.replace(params)
  }

  const searchControl = (
    <SecondaryTableSearch
      label={`Search ${label}`}
      value={draft}
      maxLength={200}
      onChange={(next) => {
        setDraft(next)
        if (next) view.params.set('q', next)
        else view.params.delete('q')
        view.replace(view.params)
      }}
    />
  )
  const count =
    total === undefined
      ? undefined
      : `${formatCount(total)} ${total === 1 ? 'result' : 'results'}`
  const columnOptions = presentation === 'table' ? table.options : null

  return (
    <ResultFeedbackScope identity={params.toString()} result={query}>
      {items ? (
        <BrowseToolbar
          search={searchControl}
          sort={{
            key: sortBy,
            direction,
            options: sortable,
            onChange: (key) => setSort(key, direction),
            onDirectionChange: (value) => setSort(sortBy, value),
          }}
          view={presentation}
          onViewChange={setPresentation}
          density={{ value: density, onChange: setDensity }}
          filterCount={filterPanel?.count}
          filters={
            (columnOptions || filterPanel) && (
              <>
                <BrowseColumnsSection>{columnOptions}</BrowseColumnsSection>
                {filterPanel?.controls}
              </>
            )
          }
          count={count}
          compact={!workspace}
          libraryScope={scopeControls}
        />
      ) : (
        <SecondaryTableToolbar
          search={searchControl}
          count={count}
          countAction={
            selectionTitle && (
              <BrowseSelectAllMatching
                selection={selection}
                noun={{ one: 'person', other: 'people' }}
              />
            )
          }
          columns={table.controls}
          libraryScope={scopeControls}
        />
      )}
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton type="button" size="xs" read={query.retry}>
              Retry
            </ReadButton>
          }
        >
          Could not load {label}.
        </Notice>
      )}
      {items && presentation !== 'table' ? (
        <NestedMediaCards
          window={query}
          view={presentation}
          mediaType={mediaType}
          label={label}
          className={workspace ? 'min-h-0 flex-1' : embeddedScrollClass}
          empty={empty}
          busy={query.isFetching}
          browseList
          head={items.listHead}
          renderItem={(row, index) =>
            items.render(row, {
              view: presentation,
              index,
              compact: density === 'compact',
              sortBy,
            })
          }
        />
      ) : (
        <SecondaryTableScroll
          ref={query.scroller}
          onScroll={query.onScroll}
          data-inspector-scroll={!workspace || undefined}
          className={workspace ? 'min-h-0 flex-1' : embeddedScrollClass}
          role="region"
          aria-label={label}
          aria-busy={query.isFetching}
        >
          <table
            className="ds-table"
            aria-label={label}
            aria-rowcount={total === undefined ? undefined : total + 1}
            {...layout.table}
          >
            {layout.colgroup}
            <TableHeader>
              <TableRow>
                {selectionTitle && (
                  <TableHead sticky={0}>
                    <BrowseSelectVisible selection={selection} />
                  </TableHead>
                )}
                {visible.map((column, index) =>
                  column.sortable === false ? (
                    <TableHead
                      key={column.key}
                      className={column.className}
                      align={column.align}
                      sticky={index === 0 ? checkWidth : undefined}
                      stickyEdge={index === 0}
                      resizer={table.resizer(column.key)}
                    >
                      {column.label}
                    </TableHead>
                  ) : (
                    <SecondaryTableHead
                      key={column.key}
                      sortKey={column.key}
                      label={column.label}
                      sortBy={sortBy}
                      direction={direction}
                      onSort={(key) =>
                        setSort(
                          key,
                          sortBy === key
                            ? direction === 'asc'
                              ? 'desc'
                              : 'asc'
                            : column.align === 'end'
                              ? 'desc'
                              : 'asc',
                        )
                      }
                      className={column.className}
                      align={column.align}
                      sticky={index === 0 ? checkWidth : undefined}
                      stickyEdge={index === 0}
                      filter={column.filter}
                      resizer={table.resizer(column.key)}
                    />
                  ),
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {total === 0 && (
                <TableState
                  colSpan={visible.length + Number(Boolean(selectionTitle))}
                >
                  {empty}
                </TableState>
              )}
              <SecondaryVirtualRows
                window={query}
                colSpan={visible.length + Number(Boolean(selectionTitle))}
                renderRow={(row, index) => (
                  <TableRow
                    key={row.id}
                    data-selected={row.id === selectedId || undefined}
                    {...(selectionTitle &&
                      browseSelectableRow(selection, index, row.id))}
                    selected={
                      row.id === selectedId ||
                      Boolean(selectionTitle && selection.has(index, row.id))
                    }
                    aria-rowindex={index + 2}
                  >
                    {selectionTitle && (
                      <TableCell sticky={0}>
                        <BrowseSelectRow
                          selection={selection}
                          index={index}
                          id={row.id}
                          title={selectionTitle(row)}
                        />
                      </TableCell>
                    )}
                    {visible.map((column, columnIndex) => (
                      <TableCell
                        key={column.key}
                        className={column.className}
                        align={column.align}
                        sticky={columnIndex === 0 ? checkWidth : undefined}
                        stickyEdge={columnIndex === 0}
                        title={column.title?.(row)}
                      >
                        {column.render(row)}
                      </TableCell>
                    ))}
                  </TableRow>
                )}
              />
            </TableBody>
          </table>
        </SecondaryTableScroll>
      )}
      {selectionTitle && presentation === 'table' && (
        <BrowseSelectionFooter selection={selection} identityLabel="Person" />
      )}
    </ResultFeedbackScope>
  )
}

export function CreatorLibraryTitle({
  kind,
  id,
  title,
  context,
  action,
}: DetailTarget & { title: string; context?: string; action?: ReactNode }) {
  const text = (
    <SecondaryCell text={context ? `${title} · ${context}` : title}>
      <DetailLink className="ds-cell-title" kind={kind} id={id}>
        {title}
      </DetailLink>
      {context && <span className="ds-muted"> · {context}</span>}
    </SecondaryCell>
  )
  return action ? (
    <span className="ds-cell-id">
      {text}
      {action}
    </span>
  ) : (
    text
  )
}

export function CreatorLibraryDate({
  value,
  withTime = false,
}: {
  value?: string | null
  withTime?: boolean
}) {
  if (!value) return <EmptyValue />
  return (
    <time dateTime={value}>
      {value.length === 10 && /^\d{4}-\d{2}-\d{2}$/.test(value)
        ? formatDate(value)
        : withTime
          ? formatDateTime(value)
          : formatDate(value)}
    </time>
  )
}
