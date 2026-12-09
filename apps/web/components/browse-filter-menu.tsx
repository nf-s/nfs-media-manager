'use client'

import { Filter } from 'lucide-react'
import type { BrowseFilter } from '@repo/schemas/browse'
import { Button } from '@repo/ui/components/ui/button'
import { ActionMenu } from './action-menu'

type BrowseFilterMenuItem =
  | { label: string; href: string }
  | { label: string; onSelect: () => void }

type BrowseFilterMenuProps = {
  /** Opens Browse filtered to the playlist or collection. */
  show?: { label: string; href: string }
  /** The playlist's or collection's own Browse filter. */
  filter: BrowseFilter
  /** Adds `filter` to the Browse page behind the inspector. */
  addFilter?: (filter: BrowseFilter) => void
}

/** The menu's items: Show in … and Add as filter, each when it is offered. */
export function browseFilterMenuItems({
  show,
  filter,
  addFilter,
}: BrowseFilterMenuProps): BrowseFilterMenuItem[] {
  return [
    ...(show ? [show] : []),
    ...(addFilter
      ? [{ label: 'Add as filter', onSelect: () => addFilter(filter) }]
      : []),
  ]
}

/**
 * A playlist's or collection's filter button: **Show in …** opens Browse
 * filtered to it, and **Add as filter** adds it to the filters of the Browse
 * page behind the inspector. Nothing shows without either.
 */
export function BrowseFilterMenu(props: BrowseFilterMenuProps) {
  const items = browseFilterMenuItems(props)
  if (!items.length) return null
  return (
    <ActionMenu
      items={items}
      label="Filter options"
      className="dtl-more-pop"
      trigger={(trigger) => (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          icon
          aria-label="Filter options"
          title="Filter options"
          {...trigger}
        >
          <Filter className="ds-i" data-size="sm" aria-hidden />
        </Button>
      )}
    />
  )
}
