import { Minus, Plus } from 'lucide-react'
import { Button } from '../ui/button'
import type { PillMode } from './pill'

/**
 * Require and Exclude for one tag, at the end of its row's identity cell.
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
    <span className="ds-cell-actions ds-tag-modes">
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
