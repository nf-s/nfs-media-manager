'use client'

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'

export function DockPopover({
  label,
  title,
  trigger: triggerContent,
  action,
  highlighted = false,
  onOpen,
  onOpenChange,
  feedback,
  children,
}: {
  label: string
  title: string
  trigger: ReactNode
  action?: ReactNode
  highlighted?: boolean
  onOpen?: () => void
  onOpenChange?: (open: boolean) => void
  feedback?: ButtonFeedback
  children: (close: () => void, open: boolean) => ReactNode
}) {
  const id = useId()
  const titleId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    panel.current?.focus({ preventScroll: true })
    function position() {
      if (!trigger.current || !panel.current) return
      const rect = trigger.current.getBoundingClientRect()
      const box = panel.current.getBoundingClientRect()
      panel.current.style.left = `${Math.max(8, Math.min(rect.right - box.width, window.innerWidth - box.width - 8))}px`
      panel.current.style.top = `${Math.max(8, rect.top - box.height - 10)}px`
    }
    position()
    const observer = new ResizeObserver(position)
    if (panel.current) observer.observe(panel.current)
    window.addEventListener('resize', position)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
    }
  }, [open])
  function close() {
    panel.current?.hidePopover()
    trigger.current?.focus()
  }
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        ref={trigger}
        className="player-tool"
        popoverTarget={id}
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        data-highlighted={highlighted}
        feedback={feedback}
      >
        {triggerContent}
      </Button>
      <div
        id={id}
        ref={panel}
        popover="auto"
        role="region"
        tabIndex={-1}
        aria-labelledby={titleId}
        className="player-popover"
        onToggle={(event) => {
          const opened = event.newState === 'open'
          setOpen(opened)
          onOpenChange?.(opened)
          if (opened) onOpen?.()
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          close()
        }}
      >
        <div className="player-popover-heading">
          <h2 id={titleId}>{title}</h2>
          {action}
        </div>
        {children(close, open)}
      </div>
    </>
  )
}
