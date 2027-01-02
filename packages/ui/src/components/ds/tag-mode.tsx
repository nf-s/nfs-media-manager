import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { Minus, Plus, X } from 'lucide-react'
import { Button } from '../ui/button'
import { PillLabel, PillModeGlyph, type PillMode } from './pill'

/**
 * A tag's name in a row that builds a Tags filter. Out of the filter it reads
 * as the row's title; in it, it is the tag's chip in the colour of its mode.
 * It is one button in both states, so choosing it keeps the focus. A long
 * name goes on to more lines in both and is never cut.
 */
export function TagNameButton({
  name,
  mode,
  ...props
}: Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'className' | 'type'
> & {
  name: string
  /** The tag's mode in the current filter; leave out when it is not in it. */
  mode?: PillMode
}) {
  return (
    <button
      type="button"
      className={mode ? 'ds-pill' : 'ds-tag-name'}
      data-mode={mode}
      data-size={mode && 'md'}
      data-wrap={mode && ''}
      {...props}
    >
      {mode ? (
        <>
          <PillModeGlyph mode={mode} />
          <PillLabel>{name}</PillLabel>
          <X className="ds-i" aria-hidden="true" />
        </>
      ) : (
        name
      )}
    </button>
  )
}

/**
 * A row's count, then one slot that holds its share of the total at rest and
 * the row's actions while the row is pointed at or holds the focus, so
 * neither takes width from the name. With `touch` the actions always show
 * and the share goes under the count.
 */
export function CountShare({
  count,
  share,
  actions,
  touch = false,
}: {
  count: ReactNode
  share: string
  actions?: ReactNode
  touch?: boolean
}) {
  const value = <span className="ds-count-share-value ds-num">{share}</span>
  return (
    <span
      className="ds-count-share"
      data-actions={actions ? '' : undefined}
      data-touch={touch ? '' : undefined}
    >
      <span className="ds-count-share-number">
        {count}
        {touch && value}
      </span>
      <span className="ds-count-share-slot">
        {!touch && value}
        {actions}
      </span>
    </span>
  )
}

/**
 * Require and Exclude for one tag, in the slot after its row's first count.
 * Plus always requires the tag and minus always excludes it. A pressed
 * button shows the tag's current mode; pressing a pressed button removes
 * the filter, which the caller does in `onRequire` or `onExclude`.
 */
export function TagModeButtons({
  name,
  mode,
  onRequire,
  onExclude,
}: {
  name: string
  /** The tag's mode in the current filter; leave out when it is not in it. */
  mode?: PillMode
  onRequire: () => void
  onExclude: () => void
}) {
  return (
    <span className="ds-cell-actions">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        icon
        aria-pressed={mode === 'required'}
        aria-label={`Require ${name}`}
        title={`Require ${name}`}
        onClick={onRequire}
      >
        <Plus className="ds-i" data-size="sm" aria-hidden />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        icon
        aria-pressed={mode === 'exclude'}
        aria-label={`Exclude ${name}`}
        title={`Exclude ${name}`}
        onClick={onExclude}
      >
        <Minus className="ds-i" data-size="sm" aria-hidden />
      </Button>
    </span>
  )
}
