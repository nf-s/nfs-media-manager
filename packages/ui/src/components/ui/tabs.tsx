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

/** A resizable panel can return to its previous width between observer callbacks. */
export const TabStripContainerWidth = React.createContext<number | undefined>(
  undefined,
)

type TabsListProps = React.ComponentPropsWithoutRef<
  typeof TabsPrimitive.List
> & {
  /**
   * For a row that may not fit, such as the tabs of a detail: an edge
   * control on each side that has tabs out of view, and the selected tab
   * kept in view. Off by default.
   */
  edges?: boolean
  /**
   * With `edges` on a controlled `Tabs`, the selected value: the row brings
   * the selected tab into view whenever it changes, including a change made
   * outside the row such as navigation.
   */
  selected?: string
}

export const TabsList = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  TabsListProps
>(({ className, edges = false, selected, ...props }, ref) =>
  edges ? (
    <TabStrip ref={ref} className={className} selected={selected} {...props} />
  ) : (
    <TabsPrimitive.List
      ref={ref}
      className={cn('ds-tabs', className)}
      {...props}
    />
  ),
)
TabsList.displayName = TabsPrimitive.List.displayName

/** Keeps the selected tab clear of the row's edge controls. */
function revealSelectedTab(list: HTMLElement) {
  const tab =
    list.scrollWidth > list.clientWidth
      ? list.querySelector('[role="tab"][aria-selected="true"]')
      : null
  if (!tab) return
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
 * The tablist in a `ds-tabstrip`, with the two edge controls. It marks the
 * sides with tabs out of view after each render, scroll and change of the
 * row's width, and brings the selected tab into view on mount, resize and
 * changes to `selected`. The controls are for pointer and touch only: they are
 * not Tab stops, do not take focus and are hidden from screen readers, which
 * reach every tab through the tablist.
 */
const TabStrip = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  Omit<TabsListProps, 'edges'>
>(({ className, children, selected, onScroll, ...props }, ref) => {
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const containerWidth = React.useContext(TabStripContainerWidth)
  const [more, setMore] = React.useState({ start: false, end: false })

  const setListRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      listRef.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref],
  )

  const measure = React.useCallback(() => {
    const list = listRef.current
    if (!list) return
    const max = list.scrollWidth - list.clientWidth
    const start = list.scrollLeft > 1
    const end = list.scrollLeft < max - 1
    setMore((current) =>
      current.start === start && current.end === end ? current : { start, end },
    )
  }, [])

  React.useLayoutEffect(() => {
    const list = listRef.current
    if (list) revealSelectedTab(list)
  }, [selected, containerWidth])

  // A tab's label or count can change its width on any render.
  React.useLayoutEffect(measure)

  // Resizing the drawer or loading a wider font can hide the selection
  // without firing a scroll event. Font changes need not resize the list.
  React.useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const refresh = () => {
      if (listRef.current !== list) return
      revealSelectedTab(list)
      measure()
    }
    if (document.fonts?.status === 'loading')
      void document.fonts.ready.then(refresh)
    if (typeof ResizeObserver === 'undefined') return
    const resize = new ResizeObserver(refresh)
    resize.observe(list)
    return () => resize.disconnect()
  }, [measure])

  function step(side: 'start' | 'end') {
    const list = listRef.current
    if (!list) return
    list.scrollBy({
      left: (side === 'end' ? 1 : -1) * list.clientWidth * 0.75,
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
        onScroll={(event) => {
          onScroll?.(event)
          measure()
        }}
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
