import { expect, type Page } from '@playwright/test'

export function browseRow(page: Page, number: number) {
  return page.getByRole('checkbox', {
    name: new RegExp(`^Select row ${number.toLocaleString('en')}, `, 'i'),
  })
}

export function browseTableScroller(page: Page) {
  return page.locator('.ds-table-wrap, .browse-scroller').filter({
    has: page.getByRole('checkbox', { name: 'Select visible rows' }),
  })
}

/** Drive native scrolling so the virtual table can discard the old window. */
export async function scrollToBrowseRow(
  page: Page,
  number: number,
  touch: boolean,
) {
  const scroller = browseTableScroller(page)
  const target = browseRow(page, number)
  const box = await scroller.boundingBox()
  if (!box) throw new Error('The Browse table scroller must be visible')
  const distance = await scroller.evaluate((element, ordinal) => {
    // Evidence tables use taller rows on touch screens.
    const rowHeight = element
      .querySelector('tbody [aria-label^="Select row "]')
      ?.closest('tr')?.offsetHeight
    if (!rowHeight) throw new Error('A selectable row must be visible')
    const centered = (ordinal - 1) * rowHeight - element.clientHeight / 2
    const maximum = element.scrollHeight - element.clientHeight
    const offset = Math.max(0, Math.min(centered, maximum))
    // A touch scroll consumes some movement before scrolling starts. At the
    // ends, scroll past the edge so that the table reaches its real boundary.
    if (offset === 0 && element.scrollTop > 0)
      return -Math.round(element.scrollTop + element.clientHeight)
    if (offset === maximum && element.scrollTop < maximum)
      return Math.round(maximum - element.scrollTop + element.clientHeight)
    return Math.round(offset - element.scrollTop)
  }, number)
  const x = Math.round(box.x + box.width / 2)
  const y = Math.round(box.y + box.height / 2)
  if (distance && touch) {
    const gestures = await page.context().newCDPSession(page)
    try {
      await gestures.send('Input.synthesizeScrollGesture', {
        x,
        y,
        yDistance: -distance,
        speed: 40_000,
        gestureSourceType: 'touch',
        preventFling: true,
      })
    } finally {
      await gestures.detach()
    }
    // A long swipe can leave the target mounted just outside the viewport.
    await target.scrollIntoViewIfNeeded({ timeout: 15_000 })
  } else if (distance) {
    await page.mouse.move(x, y)
    await page.mouse.wheel(0, distance)
  }
  await expect(target).toBeInViewport()
}
