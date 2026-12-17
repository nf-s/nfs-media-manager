'use client'

import { ChevronDown, ChevronRight } from 'lucide-react'
import { useEffect, useRef, type ReactNode } from 'react'
import { Button } from '../ui/button'

/** The arrow expands independently of the folder's own action. */
export function PlaylistFolderDisclosure({
  name,
  expanded,
  onToggle,
  controls,
}: {
  name: string
  expanded: boolean
  onToggle: () => void
  controls?: string
}) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const clear = () => clearTimeout(timer.current)
  useEffect(() => () => clearTimeout(timer.current), [name, expanded])
  return (
    <Button
      className="ds-playlist-disclosure"
      type="button"
      variant="ghost"
      size="xs"
      icon
      hit="touch"
      aria-label={`${expanded ? 'Collapse' : 'Expand'} ${name}`}
      aria-expanded={expanded}
      aria-controls={controls}
      onPointerEnter={(event) => {
        if (!expanded && event.pointerType === 'mouse') {
          clear()
          timer.current = setTimeout(onToggle, 420)
        }
      }}
      onPointerLeave={clear}
      onPointerCancel={clear}
      onClick={(event) => {
        event.stopPropagation()
        clear()
        onToggle()
      }}
    >
      {expanded ? (
        <ChevronDown className="ds-i" aria-hidden />
      ) : (
        <ChevronRight className="ds-i" aria-hidden />
      )}
    </Button>
  )
}

export function PlaylistTree({
  depth,
  children,
}: {
  depth: number
  children: ReactNode
}) {
  const style = { '--ds-folder-levels': Math.max(1, depth), minWidth: 0 }
  return (
    <div className="ds-playlist-tree" style={style}>
      {children}
    </div>
  )
}
