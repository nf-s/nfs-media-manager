export const phoneMediaQuery = '(max-width: 700px)'
export const touchMediaQuery = `${phoneMediaQuery}, (pointer: coarse)`

/** Check at focus time, including before hydration and on landscape phones. */
export function shouldAutoFocusText() {
  return !window.matchMedia(touchMediaQuery).matches
}

/** A suggestion can open an inspector with its search field as the trigger. */
export function restoreFocus(target: Element | null) {
  if (!(target instanceof HTMLElement) || !target.isConnected) return
  if (
    target.matches(
      'input:not([type="checkbox"], [type="radio"]), textarea, [contenteditable="true"]',
    ) &&
    !shouldAutoFocusText()
  )
    return
  target.focus({ preventScroll: true })
}
