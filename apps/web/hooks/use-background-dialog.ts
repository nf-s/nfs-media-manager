'use client'

import { restoreFocus } from '@repo/ui/lib/focus'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { toast } from '@repo/ui/components/ui/sonner'

/** Keep a submitted form alive when another row opens the same kind of dialog. */
export function useDialogDrafts<T>() {
  const last = useRef(0)
  const [drafts, setDrafts] = useState<{ key: number; value: T }[]>([])
  function open(value: T) {
    const key = ++last.current
    setDrafts((current) => [...current, { key, value }])
  }
  function close(key: number) {
    setDrafts((current) => current.filter((entry) => entry.key !== key))
  }
  return { drafts, open, close, latest: (key: number) => key === last.current }
}

function useProgress(pending: boolean, label: string) {
  useEffect(() => {
    if (!pending || !label) return
    const notice = toast.loading(label)
    return () => {
      toast.dismiss(notice)
    }
  }, [pending, label])
}

// A late failure must not dismiss a newer form. Wait for it to close.
function resume(element: HTMLElement, show: () => void) {
  let other: Element | null
  function open() {
    if (!element.isConnected) return
    other =
      document.activeElement?.closest('dialog[open], [popover]:popover-open') ??
      null
    if (other && !other.contains(element)) {
      other.addEventListener(
        other.tagName === 'DIALOG' ? 'close' : 'toggle',
        open,
        { once: true },
      )
    } else show()
  }
  open()
  return () => {
    other?.removeEventListener('close', open)
    other?.removeEventListener('toggle', open)
  }
}

/**
 * Release the native modal while its final action runs. The form stays mounted
 * with its exact draft. Success removes it, failure or a further decision opens
 * it again. Search, preview and validation do not count as a submission.
 */
export function useBackgroundDialog(
  dialog: RefObject<HTMLDialogElement | null>,
  pending: boolean,
  label: string,
  focusOrigin?: HTMLElement | null,
  enabled = true,
) {
  const submitted = useRef(false)
  useProgress(enabled && pending, label)
  useEffect(() => {
    const element = dialog.current
    if (!element || !enabled) {
      submitted.current = false
      return
    }
    if (pending) {
      submitted.current = true
      return
    }
    let previous: Element | null
    function show() {
      previous = focusOrigin ?? document.activeElement
      if (!element?.open) element?.showModal()
    }
    const cancel = submitted.current ? resume(element, show) : show()
    submitted.current = false
    return () => {
      cancel?.()
      if (!element.open) return
      element.close()
      if (!(previous instanceof HTMLElement) || !previous.isConnected) return
      // Row controls can disappear when focus leaves the row.
      if (
        focusOrigin?.closest('.ds-play[data-place="row"]') &&
        getComputedStyle(previous).visibility === 'hidden'
      )
        previous
          .closest('tr, .ds-row')
          ?.querySelector<HTMLElement>('a[data-workspace-href]')
          ?.focus({ preventScroll: true })
      restoreFocus(previous)
    }
  }, [dialog, pending, enabled, focusOrigin])
}

const saving = new WeakSet<HTMLElement>()

export function backgroundPopover(element: HTMLElement) {
  return saving.has(element)
}

/** A native popover's close event normally discards its form. Keep it for recovery. */
export function useBackgroundPopover(
  panel: RefObject<HTMLElement | null>,
  pending: boolean,
  label: string,
  finished = false,
) {
  const submitted = useRef(false)
  useProgress(pending, label)
  useEffect(() => {
    const element = panel.current
    if (!element) return
    if (!pending) {
      if (finished || !submitted.current) return
      submitted.current = false
      return resume(element, () => element.showPopover())
    }
    submitted.current = true
    saving.add(element)
    const preventReopen = (event: Event) => {
      if (event.cancelable) event.preventDefault()
    }
    element.addEventListener('beforetoggle', preventReopen)
    element.hidePopover()
    return () => {
      saving.delete(element)
      element.removeEventListener('beforetoggle', preventReopen)
    }
  }, [panel, pending, finished])
}
