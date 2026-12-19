/** Space from a detail list to the bottom of its drawer or standalone page. */
export function observeDetailListSpace(
  element: HTMLElement,
  onHeight: (height: number) => void,
) {
  const frame = element.closest<HTMLElement>('.inspector-scroll, .app-main')
  if (!frame) return

  const parents: HTMLElement[] = []
  for (let box = element.parentElement; box; box = box.parentElement) {
    parents.push(box)
    if (box === frame) break
  }
  let lastHeight: number | undefined
  const measure = () => {
    // Use the list's unscrolled position. Scrolling to another section must
    // not grow the list above it or change a restored scroll position.
    const listTop = element.getBoundingClientRect().top + frame.scrollTop
    const frameBottom =
      frame.getBoundingClientRect().top + frame.clientTop + frame.clientHeight
    const padding = parents.reduce(
      (sum, box) => sum + parseFloat(getComputedStyle(box).paddingBottom),
      0,
    )
    const height = Math.max(0, Math.floor(frameBottom - listTop - padding))
    if (height !== lastHeight) {
      lastHeight = height
      onHeight(height)
    }
  }
  measure()
  if (typeof ResizeObserver === 'undefined') return

  let pending = 0
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(pending)
    pending = requestAnimationFrame(measure)
  })
  // Header text, filters and controls above the list can wrap or load later.
  for (const box of [element, ...parents]) {
    observer.observe(box)
    if (box === frame) break
    for (
      let sibling = box.previousElementSibling;
      sibling;
      sibling = sibling.previousElementSibling
    ) {
      observer.observe(sibling)
    }
  }
  return () => {
    observer.disconnect()
    cancelAnimationFrame(pending)
  }
}

/**
 * One scroll for a list inside a detail. The list is as tall as the visible
 * drawer or standalone page, below any sticky tabs. Until the list reaches the
 * top, the drawer or page scrolls and the list does not (`data-panel-scroll`);
 * once there, the list scrolls and fills the view with its selection bar.
 */
export function fitDetailList(element: HTMLElement) {
  const frame = element.closest<HTMLElement>('.inspector-scroll, .app-main')
  if (!frame) return

  const parents: HTMLElement[] = []
  for (let box = element.parentElement; box; box = box.parentElement) {
    parents.push(box)
    if (box === frame) break
  }
  const tabs =
    element
      .closest('.dtl-tabs')
      ?.querySelector<HTMLElement>(':scope > :is(.ds-tabstrip, .ds-tabs)') ??
    null
  // Sticky tabs cover the top of the view once the list scrolls under them.
  const cover = () =>
    tabs && getComputedStyle(tabs).position === 'sticky'
      ? tabs.getBoundingClientRect().height
      : 0

  let lastHeight: number | undefined
  const measure = () => {
    const padding = parents.reduce(
      (sum, box) => sum + parseFloat(getComputedStyle(box).paddingBottom),
      0,
    )
    const height = Math.max(
      0,
      Math.floor(frame.clientHeight - padding - cover()),
    )
    if (height !== lastHeight) {
      lastHeight = height
      element.style.setProperty('--detail-list-space', `${height}px`)
    }
  }
  let lastTop: number | undefined
  let lastReached = false
  const place = (scrolled: boolean) => {
    let top =
      element.getBoundingClientRect().top -
      (frame.getBoundingClientRect().top + frame.clientTop) -
      cover()
    // A scroll that carries the list's top past the top of the view stops
    // there, so the list takes the next scroll. Leaving a reached list (its
    // own scroll handed on at either end) does not stop.
    const crossed =
      lastTop !== undefined &&
      ((lastTop > 2 && top < -2) || (lastTop < -2 && top > 2))
    const list = element.classList.contains('dtl-browse-frame')
      ? (element.querySelector<HTMLElement>(
          '.dtl-browse-entries, .dtl-entries',
        ) ?? element)
      : element
    // A list that fits has nothing of its own to scroll, so the page goes on.
    const scrolls = list.scrollHeight > list.clientHeight + 1
    if (scrolled && crossed && scrolls && !lastReached) {
      frame.scrollTop += top
      top = 0
    }
    const atEnd = frame.scrollTop + frame.clientHeight >= frame.scrollHeight - 2
    // A fast gesture can carry the drawer past the table while its next
    // rows load. Keep those rows scrollable even after the header passes
    // the sticky tabs. Otherwise neither scroll area can move down.
    const reached = top <= 2 || atEnd
    element.toggleAttribute('data-panel-scroll', !reached)
    lastTop = top
    lastReached = reached
  }
  measure()
  place(false)

  let pending = 0
  let scrolled = false
  const update = () => {
    cancelAnimationFrame(pending)
    pending = requestAnimationFrame(() => {
      measure()
      place(scrolled)
      scrolled = false
    })
  }
  const onScroll = () => {
    scrolled = true
    update()
  }
  frame.addEventListener('scroll', onScroll, { passive: true })
  const observer =
    typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
  // The view's height, the tabs and the content above or below can change.
  for (const box of [frame, element, ...frame.children]) {
    observer?.observe(box)
  }
  if (tabs) observer?.observe(tabs)
  return () => {
    frame.removeEventListener('scroll', onScroll)
    observer?.disconnect()
    cancelAnimationFrame(pending)
    element.style.removeProperty('--detail-list-space')
    element.removeAttribute('data-panel-scroll')
  }
}
