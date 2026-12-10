'use client'

import type { ReactNode } from 'react'
import { ResultButton, ResultSortPicker } from './result-feedback'
import {
  ArrowDown,
  ArrowUp,
  Columns3,
  Filter,
  Settings2,
  Tag,
} from 'lucide-react'
import { Button } from '@repo/ui/components/ui/button'
import {
  FilterLine,
  Toolbar,
  ToolbarCount,
  ToolbarEnd,
} from '@repo/ui/components/ds/toolbar'
import type { BrowseView, GridDensity } from '@/utils/media-grid'
import { libraryScopeFilterCount } from '@/utils/library-scope'
import { BrowseDensitySwitch, BrowseViewSwitch } from './browse-controls'
import BrowseFilterPanel, { FilterPanelSection } from './browse-filter-panel'
import { ColumnFilterOptions, type ColumnFilterProps } from './secondary-table'
import {
  LibraryScopeSections,
  LibraryScopeToggle,
  type LibraryScopeControl,
} from './library-scope-controls'

export type BrowseSort<Key extends string> = {
  key: Key
  direction?: 'asc' | 'desc'
  options: readonly { key: Key; label: string }[]
  onChange: (key: Key) => void
  onDirectionChange: (direction: 'asc' | 'desc') => void
}

/** The column picker in the Filters drawer: one checkbox per column. */
export function BrowseColumnsSection({ children }: { children: ReactNode }) {
  return children ? (
    <FilterPanelSection
      title="Columns"
      icon={<Columns3 className="ds-i" data-size="sm" aria-hidden />}
    >
      <div className="browse-check-list">{children}</div>
    </FilterPanelSection>
  ) : null
}

export function BrowseColumnFilterSection<Value extends string>(
  props: ColumnFilterProps<Value>,
) {
  return (
    <FilterPanelSection
      title={props.label}
      icon={<Filter className="ds-i" data-size="sm" aria-hidden />}
    >
      <ColumnFilterOptions {...props} showLegend={false} />
    </FilterPanelSection>
  )
}

type BrowseDensity = {
  value: GridDensity
  onChange: (density: GridDensity) => void
}

/**
 * The View section, first in the Filters drawer: grid size while the Grid
 * view is on, then the list's own options. Nothing when it has neither.
 */
export function BrowseViewSection({
  view,
  density,
  children,
}: {
  view: BrowseView
  density?: BrowseDensity
  children?: ReactNode
}) {
  const gridSize = density && view === 'grid'
  if (!gridSize && !children) return null
  return (
    <FilterPanelSection
      title="View"
      icon={<Settings2 className="ds-i" data-size="sm" aria-hidden />}
      defaultOpen
    >
      <div className="browse-form browse-view-options">
        {gridSize && (
          <BrowseDensitySwitch
            density={density.value}
            onChange={density.onChange}
          />
        )}
        {children}
      </div>
    </FilterPanelSection>
  )
}

/**
 * The browse toolbar. Order: actions, search, sort, direction, view, library
 * scope, Tags panel, the Filters button, count, `countAction`, end. Grid size
 * is the first control of the View section in the Filters drawer, followed by
 * `viewOptions`.
 *
 * With `compact`, for a list inside a detail, the Filters button is the icon
 * with its count. A compact list with `end` or `activeFilters` has a line
 * under the toolbar that holds the active filters, the count and `end`.
 */
export default function BrowseToolbar<Key extends string>({
  actions,
  addActions,
  search,
  sort,
  filters,
  filterCount = 0,
  view,
  onViewChange,
  density,
  viewOptions,
  count,
  countAction,
  end,
  compact = false,
  activeFilters,
  libraryScope,
  tagsPanel,
}: {
  actions?: ReactNode
  /** Library additions share the search row on phones. */
  addActions?: ReactNode
  /** Absent for a list with no search of its own, such as a library playlist. */
  search?: ReactNode
  /** Absent for a list kept in one order. */
  sort?: BrowseSort<Key>
  /** The sections of the Filters drawer after View. */
  filters?: ReactNode
  filterCount?: number
  view: BrowseView
  /** Absent on a list fixed to one view, which shows no view switch. */
  onViewChange?: (view: BrowseView) => void
  /** Card size, offered in the Filters drawer while the Grid view is active. */
  density?: BrowseDensity
  /** The list's own controls of the View section, after grid size. */
  viewOptions?: ReactNode
  count?: ReactNode
  /** An action on the whole result, after the count: Select all matching. */
  countAction?: ReactNode
  /** Links that leave the list, such as Show in Tracks inside a detail. */
  end?: ReactNode
  /** Inside a detail. */
  compact?: boolean
  /** With `compact`: the active filter pills and Clear all. */
  activeFilters?: ReactNode
  libraryScope?: LibraryScopeControl
  /**
   * The Tags panel button of a Browse page: after the library scope toggle,
   * pressed while the panel is open; at 700px and below it ends the search
   * row and opens the sheet.
   */
  tagsPanel?: { open: boolean; onToggle: () => void; onOpenSheet: () => void }
}) {
  const nextDirection = sort?.direction === 'asc' ? 'desc' : 'asc'
  const directionLabel =
    nextDirection === 'asc' ? 'Sort ascending' : 'Sort descending'
  const hasView = Boolean((density && view === 'grid') || viewOptions)
  const line = compact && Boolean(end || activeFilters)
  const find = <div className="browse-find">{search}</div>
  const tagsButton = (place: 'bar' | 'search') =>
    tagsPanel && (
      <Button
        type="button"
        icon
        className="browse-tags-button"
        data-place={place}
        aria-label="Tags panel"
        title="Tags of these results"
        aria-pressed={place === 'bar' ? tagsPanel.open : undefined}
        aria-haspopup={place === 'search' ? 'dialog' : undefined}
        onClick={place === 'bar' ? tagsPanel.onToggle : tagsPanel.onOpenSheet}
      >
        <Tag className="ds-i" data-size="sm" aria-hidden />
      </Button>
    )

  return (
    <>
      <Toolbar>
        {actions}
        {addActions || tagsPanel ? (
          <div className="browse-toolbar-start">
            {addActions}
            {find}
            {tagsButton('search')}
          </div>
        ) : (
          find
        )}
        {sort && (
          <ResultSortPicker
            value={sort.key}
            options={sort.options}
            onChange={sort.onChange}
          />
        )}
        {sort?.direction && (
          <ResultButton
            control="sort-direction"
            type="button"
            icon
            aria-label={directionLabel}
            title={directionLabel}
            onClick={() => sort.onDirectionChange(nextDirection)}
          >
            {sort.direction === 'asc' ? (
              <ArrowUp className="ds-i" data-size="sm" aria-hidden />
            ) : (
              <ArrowDown className="ds-i" data-size="sm" aria-hidden />
            )}
          </ResultButton>
        )}
        {onViewChange && (
          <BrowseViewSwitch view={view} onChange={onViewChange} />
        )}
        {libraryScope && <LibraryScopeToggle {...libraryScope} />}
        {tagsButton('bar')}
        {(hasView || Boolean(filters) || libraryScope) && (
          <BrowseFilterPanel
            count={
              filterCount +
              (libraryScope ? libraryScopeFilterCount(libraryScope.value) : 0)
            }
            short={compact}
          >
            <BrowseViewSection view={view} density={density}>
              {viewOptions}
            </BrowseViewSection>
            {libraryScope && <LibraryScopeSections {...libraryScope} />}
            {filters}
          </BrowseFilterPanel>
        )}
        {!line && count != null && <ToolbarCount>{count}</ToolbarCount>}
        {!line && countAction}
        {!line && end && <ToolbarEnd>{end}</ToolbarEnd>}
      </Toolbar>
      {line && (
        <FilterLine>
          {activeFilters}
          {count != null && <ToolbarCount>{count}</ToolbarCount>}
          {countAction}
          {end}
        </FilterLine>
      )}
    </>
  )
}
