'use client'

import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type PointerEvent,
} from 'react'
import { cn } from '../../lib/utils'

/** The least width of a pane with a divider, in pixels. */
export const sidePaneMinimum = 320
/** The least width its divider leaves for the results, in pixels. */
export const sidePaneResults = 300

/**
 * The row that holds a `SidePane` and the results beside it. Each side
 * scrolls on its own in both directions; the results take the rest of the
 * width and keep their own scroll container. What spans both, such as the
 * selection bar, goes after the work area.
 */
export function WorkArea({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('ds-workarea', className)} {...props} />
}

/**
 * A pane docked left of the results in a `WorkArea`, such as the tags of
 * the results, with a divider on its right edge that sets its width: drag,
 * the arrow keys (20px, 100px with Shift), Home and End. A double-click
 * returns it to `usual`, the width it has until it is set (`--ds-rail` × 1.9
 * when left out). The pane is at least 320px wide and leaves the results at
 * least 300px; a work area too small for `width` shows less without changing
 * it. `onWidthChange` is called when a drag ends and at each key, with
 * undefined for the usual width.
 *
 * It has no heading or close button of its own: the toolbar button that
 * opens it closes it. It is not shown at 700px and below, where the same
 * content opens as a sheet.
 */
export function SidePane({
  width,
  usual,
  onWidthChange,
  dividerLabel,
  className,
  style,
  ...props
}: Omit<ComponentProps<'aside'>, 'aria-label' | 'ref'> & {
  'aria-label': string
  width?: number
  usual?: string
  onWidthChange: (width: number | undefined) => void
  dividerLabel: string
}) {
  const pane = useRef<HTMLElement>(null)
  const drag = useRef<{ x: number; width: number } | null>(null)
  const [dragged, setDragged] = useState<number>()
  const [resizing, setResizing] = useState(false)
  const [measured, setMeasured] = useState<{ now: number; maximum: number }>()
  useLayoutEffect(() => {
    const element = pane.current
    const area = element?.parentElement
    if (!element || !area || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (!element.offsetWidth) return
      setMeasured({
        now: element.offsetWidth,
        maximum: Math.max(sidePaneMinimum, area.clientWidth - sidePaneResults),
      })
    })
    observer.observe(element)
    observer.observe(area)
    return () => observer.disconnect()
  }, [])
  const maximum = measured?.maximum ?? sidePaneMinimum
  const bounded = (next: number) =>
    Math.round(Math.max(sidePaneMinimum, Math.min(maximum, next)))

  function endDrag() {
    setResizing(false)
    drag.current = null
    // A click without a drag leaves the width as it was.
    if (dragged === undefined) return
    setDragged(undefined)
    onWidthChange(dragged)
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !pane.current) return
    event.preventDefault()
    event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { x: event.clientX, width: pane.current.offsetWidth }
    setResizing(true)
  }

  return (
    <>
      <aside
        {...props}
        ref={pane}
        className={cn('ds-sidepane', className)}
        // Its own width, not a custom property: a property is inherited, so
        // each step of a drag would restyle everything in the pane.
        style={{
          ...style,
          width: dragged ?? width ?? usual,
          minWidth: sidePaneMinimum,
          maxWidth: `max(${sidePaneMinimum}px, 100% - ${sidePaneResults}px)`,
        }}
      />
      <div
        className="ds-sidepane-divider"
        role="separator"
        aria-label={dividerLabel}
        aria-orientation="vertical"
        aria-valuemin={sidePaneMinimum}
        aria-valuemax={maximum}
        aria-valuenow={measured?.now ?? sidePaneMinimum}
        tabIndex={0}
        title="Drag to resize; double-click to reset; use arrow keys when focused"
        data-resizing={resizing || undefined}
        onPointerDown={startDrag}
        onPointerMove={(event) => {
          const start = drag.current
          if (
            !start ||
            !event.currentTarget.hasPointerCapture(event.pointerId) ||
            (dragged === undefined && event.clientX === start.x)
          )
            return
          setDragged(bounded(start.width + event.clientX - start.x))
        }}
        onLostPointerCapture={endDrag}
        onDoubleClick={() => onWidthChange(undefined)}
        onKeyDown={(event) => {
          const now = pane.current?.offsetWidth ?? sidePaneMinimum
          const step = event.shiftKey ? 100 : 20
          if (event.key === 'ArrowLeft') onWidthChange(bounded(now - step))
          else if (event.key === 'ArrowRight')
            onWidthChange(bounded(now + step))
          else if (event.key === 'Home') onWidthChange(sidePaneMinimum)
          else if (event.key === 'End') onWidthChange(maximum)
          else return
          event.preventDefault()
          event.stopPropagation()
        }}
      />
    </>
  )
}
