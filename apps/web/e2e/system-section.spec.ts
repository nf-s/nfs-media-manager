import { expect, test, type Page } from '@playwright/test'
import { queuedJob } from './fixtures/jobs'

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

test('Jobs counts held jobs by library and reuses the filtered table total', async ({
  page,
}) => {
  const counts: string[] = []
  await page.route('**/api/v1/scrape/jobs/activity', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          queued: 3,
          running: 0,
          failed: 0,
          imports: 0,
          completed: 0,
          completedImports: 0,
          libraries: ['album', 'film'].map((mediaType) => ({
            mediaType,
            queued: mediaType === 'album' ? 3 : 0,
            running: mediaType === 'album' ? 2 : 0,
            failed: mediaType === 'album' ? 2 : 0,
            imports: 0,
          })),
        },
      },
    }),
  )
  await page.route('**/api/v1/scrape/jobs/counts?*', (route) => {
    const params = new URL(route.request().url()).searchParams
    counts.push(params.toString())
    const data =
      params.get('q') === 'none'
        ? { queued: 0, waiting: 0, running: 0, attention: 0 }
        : params.has('providers')
          ? { queued: 1, waiting: 1, running: 1, attention: 1 }
          : { waiting: 2 }
    return route.fulfill({
      json: { statusCode: 200, message: 'OK', data },
    })
  })
  await page.route('**/api/v1/scrape/jobs?*', (route) => {
    const params = new URL(route.request().url()).searchParams
    const rows =
      params.get('q') === 'none'
        ? []
        : params.has('providers')
          ? ['first']
          : ['first', 'second']
    const items = rows.map((id) => ({
      ...queuedJob(id),
      options: { batchId: 'held' },
      waiting: {
        reason: 'paused',
        until: null,
        detail: 'Not in the jobs selected to run',
      },
    }))
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          items,
          totalCount: items.length,
          page: 1,
          size: 25,
          pageCount: 1,
        },
      },
    })
  })
  const waiting = page
    .locator('.ops-toolbar-line')
    .getByRole('button', { name: /^Waiting/ })
  await page.goto('/jobs?mediaType=album')
  await expect(waiting).toContainText('2')
  expect(counts).toEqual(['mediaType=album'])
  await waiting.click()
  await expect(waiting).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.ops-toolbar-line [role="status"]')).toContainText(
    '2 jobs · 3 queued',
  )
  await page.reload()
  await expect(waiting).toContainText('2')
  await page.goto('/jobs?mediaType=film')
  await expect(waiting).toContainText('0')
  expect(counts).toEqual(['mediaType=album'])
  await page.goto(
    '/jobs?mediaType=album&provider=fixture-paused&q=first&batchId=held',
  )
  await expect(waiting).toContainText('1')
  for (const name of [/^Running/, /^Needs attention/]) {
    await expect(
      page.locator('.ops-toolbar-line').getByRole('button', { name }),
    ).toContainText('1')
  }
  await waiting.click()
  await expect(waiting).toHaveAttribute('aria-pressed', 'true')
  await expect(waiting).toContainText('1')
  const count = page.locator('.ops-toolbar-line [role="status"]')
  await expect(count).toHaveText('1 job · 1 queued')
  expect(counts).toHaveLength(2)
  expect(Object.fromEntries(new URLSearchParams(counts[1]))).toEqual({
    mediaType: 'album',
    providers: '["fixture-paused"]',
    q: 'first',
    batchId: 'held',
  })
  const search = page.getByPlaceholder('Search titles or providers')
  await search.fill('none')
  await expect(waiting).toContainText('0')
  await expect(count).toHaveText('0 jobs')
  await search.fill('first')
  await expect(count).toHaveText('1 job · 1 queued')
})

test('System keeps the rail on Tracks and the Tags library in its own links', async ({
  page,
}) => {
  await page.goto('/tracks')
  const rail = page.locator('select.ds-library:visible')
  await expect(rail).toHaveValue('track')
  await page.getByRole('link', { name: 'System', exact: true }).click()
  await expect(
    page.locator('.ops-toolbar-line select[aria-label="Library"]'),
  ).toHaveValue('track')
  const system = page.getByRole('navigation', { name: 'System', exact: true })
  const tags = system.getByRole('link', { name: 'Tags', exact: true })
  await expect(tags).toHaveAttribute('href', '/tags?mediaType=album')
  await tags.click()
  const library = page.locator(
    'select[aria-label="Library"]:not(.ds-library):visible',
  )
  await expect(library).toHaveValue('album')
  await library.selectOption('film')
  const nav = page.getByRole('navigation', { name: 'Tags navigation' })
  const all = nav.getByRole('link', { name: 'All', exact: true })
  await expect(all).toHaveAttribute('href', '/tags/all?mediaType=film')
  await all.click()
  await expect(library).toHaveValue('film')
  await expect(rail).toHaveValue('track')
  await expect(system.getByRole('link', { name: 'Jobs' })).toHaveAttribute(
    'href',
    '/jobs?mediaType=film',
  )
})

test('Activity has its own phone button beside System in full and short bars', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'The bottom bar is the phone layout')
  test.setTimeout(180_000)
  await busyActivity(page)
  const nav = page.getByRole('navigation', { name: 'Main navigation' })
  const system = nav.getByRole('link', { name: 'System', exact: true })
  const activity = nav.getByRole('button', { name: /^Job activity:/ })
  const panel = page.getByRole('region', { name: 'Activity', exact: true })
  // Artists has Browse and System. Search has System alone.
  for (const path of ['/albums', '/artists', '/search']) {
    await page.goto(path)
    await expect(activity).toBeVisible()
    const bar = await nav.boundingBox()
    const tab = await system.boundingBox()
    const button = await activity.boundingBox()
    if (!bar || !tab || !button) throw new Error('Missing navigation control')
    expect(button).toMatchObject({ width: 40, height: 40 })
    expect(button.x).toBeGreaterThanOrEqual(tab.x + tab.width)
    expect(button.x + button.width).toBeLessThanOrEqual(bar.x + bar.width)
    expect(button.y).toBeGreaterThanOrEqual(bar.y)
    expect(button.y + button.height).toBeLessThanOrEqual(bar.y + bar.height)
    await activity.tap({ position: { x: 3, y: 20 } })
    await expect(panel).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(activity).toBeFocused()
    await system.getByText('System', { exact: true }).tap()
    await expect(page).toHaveURL((url) => url.pathname === '/jobs')
    await expect(panel).toBeHidden()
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
