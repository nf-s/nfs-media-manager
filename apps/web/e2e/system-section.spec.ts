import { expect, test, type Page } from '@playwright/test'

/** Counts as large as a busy library's, so the controls that show them are wide. */
async function busyActivity(page: Page) {
  await page.route('**/api/v1/scrape/jobs/activity', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          queued: 123_456,
          running: 1_234,
          failed: 16_602,
          imports: 0,
          completed: 0,
          completedImports: 0,
          libraries: [],
        },
      },
    }),
  )
}

test('the System count stays on the System icon in a short bottom bar', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'The bottom bar is the phone layout')
  // Three pages: Albums, Artists and Search.
  test.setTimeout(180_000)
  await busyActivity(page)
  const nav = page.getByRole('navigation', { name: 'Main navigation' })
  // From the icon's centre to the count's left edge, and the count's right
  // edge inside the bar.
  const offset = async (path: string) => {
    await page.goto(path)
    const count = nav.getByRole('button', { name: /^Job activity:/ })
    await expect(count).toBeVisible()
    const icon = nav
      .getByRole('link', { name: 'System' })
      .locator('svg')
      .boundingBox()
    const badge = await count.boundingBox()
    const iconBox = await icon
    if (!iconBox || !badge) throw new Error('System icon or count not laid out')
    return {
      fromIcon: Math.round(badge.x - (iconBox.x + iconBox.width / 2)),
      inBar: badge.x + badge.width <= (page.viewportSize()?.width ?? 0),
    }
  }
  const full = await offset('/albums')
  // Artists has Browse and System; Search has System alone.
  for (const path of ['/artists', '/search']) {
    const short = await offset(path)
    expect(short.inBar).toBe(true)
    expect(Math.abs(short.fromIcon - full.fromIcon)).toBeLessThanOrEqual(3)
  }
})

test('the Jobs controls after the search keep to one line on a phone', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'The one-line controls are the phone layout')
  await busyActivity(page)
  await page.goto('/jobs')
  await expect(
    page.getByRole('button', { name: /^Needs attention/ }),
  ).toContainText('16,602')
  const search = page.getByRole('searchbox', { name: 'Search jobs' })
  const toolbar = page.locator('.ds-toolbar').filter({ has: search })
  // Every control after the search sits on the same line; those that do not
  // fit scroll sideways rather than wrap onto more lines.
  const middles = await toolbar.evaluate((element) => {
    const searchBox = element.querySelector('.ds-search')
    const below = searchBox?.getBoundingClientRect().bottom ?? 0
    return [...element.querySelectorAll('button, select, [role="status"]')]
      .filter((control) => !searchBox?.contains(control))
      .map((control) => control.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.top >= below)
      .map((box) => Math.round(box.top + box.height / 2))
  })
  expect(middles.length).toBeGreaterThan(4)
  expect(new Set(middles).size).toBe(1)
})
