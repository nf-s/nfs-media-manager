import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils'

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
 * the results. It is `--ds-rail` × 1.9 wide; `wide` sizes it to its content,
 * at most 60% of the work area. It has no heading or close button of its
 * own: the toolbar button that opens it closes it. It is not shown at 700px
 * and below, where the same content opens as a sheet.
 */
export function SidePane({
  wide = false,
  className,
  ...props
}: Omit<ComponentProps<'aside'>, 'aria-label'> & {
  'aria-label': string
  wide?: boolean
}) {
  return (
    <aside
      className={cn('ds-sidepane', className)}
      data-wide={wide ? '' : undefined}
      {...props}
    />
  )
}
