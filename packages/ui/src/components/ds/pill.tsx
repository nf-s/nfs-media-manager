import {
  Children,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type ReactNode,
} from 'react'
import { Slot } from '@radix-ui/react-slot'
import { Globe2, Minus, Plus, X } from 'lucide-react'
import { cn } from '../../lib/utils'
import { EMPTY_VALUE } from '../../lib/format'

export type PillMode = 'any' | 'required' | 'exclude'

/** For asChild pills, place this before the label inside the child. */
export function PillModeGlyph({ mode }: { mode?: PillMode }) {
  if (mode === 'required')
    return <Plus className="ds-i" data-size="sm" aria-hidden />
  if (mode === 'exclude')
    return <Minus className="ds-i" data-size="sm" aria-hidden />
  return null
}

/**
 * One pill shape for tags, filters and small labels. Pass `asChild` to make
 * a link or button the pill itself; wrap its text in `PillLabel` so a long
 * label shortens with an ellipsis. A pill whose whole label opens its
 * evidence is a button with `hit="touch"`: on a phone its pressable area is
 * 40px tall and its look does not change.
 */
export function Pill({
  mode,
  tone,
  size,
  hit,
  icon,
  removable = false,
  asChild = false,
  className,
  children,
  ...props
}: HTMLAttributes<HTMLElement> & {
  mode?: PillMode
  tone?: 'attention' | 'outline'
  size?: 'md'
  hit?: 'touch'
  icon?: ReactNode
  removable?: boolean
  asChild?: boolean
}) {
  const shared = {
    className: cn('ds-pill', className),
    'data-mode': mode,
    'data-tone': tone,
    'data-size': size,
    'data-hit': hit,
    ...props,
  }
  if (asChild) return <Slot {...shared}>{children}</Slot>
  return (
    <span {...shared}>
      {icon ?? <PillModeGlyph mode={mode} />}
      <PillLabel>{children}</PillLabel>
      {removable && <X className="ds-i" aria-hidden="true" />}
    </span>
  )
}

export function PillLabel({
  className,
  ...props
}: HTMLAttributes<HTMLSpanElement>) {
  return <span className={cn('ds-pill-label', className)} {...props} />
}

/**
 * A row of pills that is never clipped: the first `max` and a `+N` counter.
 * With `wrap` every pill is shown and the row wraps.
 */
export function Pills({
  children,
  max,
  moreTitle,
  wrap = false,
  className,
  label,
}: {
  children: ReactNode
  max?: number
  moreTitle?: string
  wrap?: boolean
  className?: string
  label?: string
}) {
  const items = Children.toArray(children)
  const shown = max === undefined || wrap ? items : items.slice(0, max)
  const rest = items.length - shown.length
  return (
    <span
      className={cn('ds-pills', className)}
      data-wrap={wrap ? '' : undefined}
      role={label ? 'group' : undefined}
      aria-label={label}
    >
      {shown}
      {rest > 0 && (
        <span className="ds-more" title={moreTitle ?? `${rest} more`}>
          +{rest}
        </span>
      )}
    </span>
  )
}

/**
 * A short count. `label` is read in place of the visible text, for a count
 * shortened to fit (`1K` read as "1,300 jobs need attention").
 */
export function Count({
  children,
  tone,
  label,
}: {
  children: ReactNode
  tone?: 'attention' | 'danger'
  label?: string
}) {
  return (
    <span className="ds-count" data-tone={tone}>
      {label === undefined ? (
        children
      ) : (
        <>
          <span aria-hidden="true">{children}</span>
          <span className="sr-only">{label}</span>
        </>
      )}
    </span>
  )
}

/**
 * A provider's logo in the muted ink, drawn from the shape of its logo file
 * (`src`), or a globe for a provider without one. `hidden` keeps it out of the
 * accessibility tree where a link or text beside it already names the
 * provider.
 */
export function ProviderMark({
  name,
  src,
  size,
  hidden = false,
}: {
  name: string
  src?: string
  size?: 'sm'
  hidden?: boolean
}) {
  const label = hidden
    ? { 'aria-hidden': true }
    : { role: 'img', 'aria-label': name, title: name }
  if (!src)
    return (
      <span className="ds-logo" data-none="" data-size={size} {...label}>
        <Globe2 className="ds-i" data-size="sm" aria-hidden />
      </span>
    )
  const shape: Record<string, string> = { '--ds-logo': `url("${src}")` }
  return (
    <span
      className="ds-logo"
      data-size={size}
      style={{ ...shape }}
      {...label}
    />
  )
}

/** The en dash shown for a value that is not known. */
export function EmptyValue() {
  return <span className="ds-empty-value">{EMPTY_VALUE}</span>
}

/**
 * A score with its source: a short neutral label and the value in the
 * monospace face. `sorted` marks the rating the list is ordered by.
 */
export function Rating({
  source,
  value,
  sorted = false,
  title,
}: {
  source: string
  value: ReactNode | null | undefined
  sorted?: boolean
  title?: string
}) {
  if (value === null || value === undefined || value === '')
    return <EmptyValue />
  return (
    <span
      className="ds-rating"
      data-sorted={sorted ? '' : undefined}
      title={title}
    >
      <i>{source}</i>
      {value}
    </span>
  )
}

/**
 * A score that opens the field it comes from, in the item's field evidence.
 * It wraps the score as it shows without the button: the mono value in a
 * table cell, or a `Rating` on a card. Pass `asChild` to make a link the
 * button itself. Name it with the rating and what it opens, such as "RYM
 * rating: 3.71 out of 5. 4,218 votes. Opens its field evidence." A missing
 * score is never wrapped: it stays `EmptyValue`.
 */
export function RatingButton({
  asChild = false,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }) {
  const shared = { className: cn('ds-rating-button', className), ...props }
  if (asChild) return <Slot {...shared} />
  return <button type="button" {...shared} />
}
