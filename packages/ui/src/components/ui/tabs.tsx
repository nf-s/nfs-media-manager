'use client'

import * as React from 'react'
import * as TabsPrimitive from '@radix-ui/react-tabs'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '../../lib/utils'
import { Button } from './button'

/**
 * Underlined tabs switch panels. To switch how one panel is shown (view,
 * range), use `Segmented` from `../ds/segmented` instead.
 */
export const Tabs = TabsPrimitive.Root

type TabsListProps = React.ComponentPropsWithoutRef<
  typeof TabsPrimitive.List
> & {
  /**
   * For a row that may not fit, such as the tabs of a detail: an edge
   * control on each side that has tabs out of view, and the selected tab
   * kept in view. Off by default.
   */
  edges?: boolean
}

export const TabsList = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  TabsListProps
>(({ className, edges = false, ...props }, ref) =>
  edges ? (
    <TabStrip ref={ref} className={className} {...props} />
  ) : (
    <TabsPrimitive.List
      ref={ref}
      className={cn('ds-tabs', className)}
      {...props}
    />
  ),
)
TabsList.displayName = TabsPrimitive.List.displayName

/** Scrolls a tab into view inside its row, clear of the row's scroll padding. */
function revealTab(list: HTMLElement, tab: Element) {
  const style = getComputedStyle(list)
  const start = parseFloat(style.scrollPaddingInlineStart) || 0
  const end = parseFloat(style.scrollPaddingInlineEnd) || 0
  const row = list.getBoundingClientRect()
  const item = tab.getBoundingClientRect()
  if (item.left < row.left + start) {
    list.scrollLeft += item.left - row.left - start
  } else if (item.right > row.right - end) {
    list.scrollLeft += item.right - row.right + end
  }
}

/**
 * The tablist in a `ds-tabstrip`, with the two edge controls. It watches the
 * row's scroll position and size to mark the sides with tabs out of view, and
 * brings the selected tab into view when it mounts and whenever the
 * selection changes. The controls are for pointer and touch only: they are
 * not Tab stops and are hidden from screen readers, which reach every tab
 * through the tablist.
 */
const TabStrip = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, children, ...props }, ref) => {
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const [more, setMore] = React.useState({ start: false, end: false })
  const tabCount = React.Children.count(children)

  const setListRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      listRef.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref],
  )

  React.useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const measure = () => {
      const max = list.scrollWidth - list.clientWidth
      const start = list.scrollLeft > 1
      const end = list.scrollLeft < max - 1
      setMore((current) =>
        current.start === start && current.end === end
          ? current
          : { start, end },
      )
    }
    const revealSelected = () => {
      const tab = list.querySelector('[role="tab"][aria-selected="true"]')
      if (tab) revealTab(list, tab)
      measure()
    }
    revealSelected()
    list.addEventListener('scroll', measure, { passive: true })
    const resize = new ResizeObserver(measure)
    resize.observe(list)
    for (const tab of Array.from(list.children)) resize.observe(tab)
    const selection = new MutationObserver(revealSelected)
    selection.observe(list, {
      subtree: true,
      attributeFilter: ['aria-selected'],
    })
    return () => {
      list.removeEventListener('scroll', measure)
      resize.disconnect()
      selection.disconnect()
    }
  }, [tabCount])

  function step(side: 'start' | 'end') {
    const list = listRef.current
    if (!list) return
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    list.scrollBy({
      left: (side === 'end' ? 1 : -1) * list.clientWidth * 0.75,
      behavior: still ? 'auto' : 'smooth',
    })
  }

  const edge = (side: 'start' | 'end') => {
    const label = side === 'start' ? 'Show earlier tabs' : 'Show later tabs'
    const Icon = side === 'start' ? ChevronLeft : ChevronRight
    return (
      <Button
        type="button"
        variant="ghost"
        icon
        className="ds-tabstrip-edge"
        data-side={side}
        tabIndex={-1}
        aria-hidden="true"
        title={label}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => step(side)}
      >
        <Icon className="ds-i" data-size="sm" aria-hidden="true" />
      </Button>
    )
  }

  return (
    <div
      className="ds-tabstrip"
      data-more-start={more.start ? '' : undefined}
      data-more-end={more.end ? '' : undefined}
    >
      <TabsPrimitive.List
        ref={setListRef}
        className={cn('ds-tabs', className)}
        {...props}
      >
        {children}
      </TabsPrimitive.List>
      {edge('start')}
      {edge('end')}
    </div>
  )
})
TabStrip.displayName = 'TabStrip'

export const TabsTrigger = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Trigger
    ref={ref}
    className={cn('ds-tab', className)}
    {...props}
  />
))
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName

export const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn('ds-tabpanel', className)}
    {...props}
  />
))
TabsContent.displayName = TabsPrimitive.Content.displayName
