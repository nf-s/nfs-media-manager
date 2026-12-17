import { expect, test, type Request } from '@playwright/test'
import { urlFilters } from './preview'

test('playlist rows appear while the exact count is still loading', async ({
  page,
}) => {
  const countPath = '/api/v1/playlists/browse-count'
  const isCount = (request: Request) =>
    request.method() === 'GET' && new URL(request.url()).pathname === countPath
  let release = () => {}
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(`**${countPath}?*`, async (route) => {
    if (isCount(route.request())) await hold
    await route.continue()
  })
  try {
    await Promise.all([
      page.waitForRequest(isCount),
      page.goto('/playlists?mediaType=track'),
    ])
    await expect(
      page.getByRole('table', { name: 'Playlists' }).getByRole('link', {
        name: 'Morning Commute',
        exact: true,
      }),
    ).toBeVisible()
    const countFinished = page.waitForResponse((response) =>
      isCount(response.request()),
    )
    release()
    expect((await countFinished).ok()).toBe(true)
  } finally {
    release()
    await page.unrouteAll({ behavior: 'wait' })
  }
})

test('Albums playlist headers and Filters share a query that survives reload', async ({
  page,
}) => {
  // Keep the ordinary playlist inside the first virtual window alongside collections.
  await page.goto('/playlists?mediaType=album&sortBy=name&direction=desc')
  const table = page.getByRole('table', { name: 'Playlists' })
  const smart = table.getByRole('link', { name: 'Dream Pop, Newest First' })
  const ordinary = table.getByRole('link', { name: 'Rainy Sundays' })
  await expect(ordinary).toBeVisible()
  await table.getByRole('button', { name: 'Filter Type', exact: true }).click()
  const header = page.getByRole('dialog', { name: 'Filter Type', exact: true })
  await header.getByRole('checkbox', { name: 'Smart' }).check()
  await header.press('Escape')
  await expect(smart).toBeVisible()
  await expect(ordinary).toHaveCount(0)

  const showFilters = page.getByRole('button', {
    name: /^Filters, columns and grid size/,
  })
  await showFilters.click()
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await expect(drawer.getByRole('checkbox', { name: 'Smart' })).toBeChecked()
  const column = drawer.getByRole('combobox', { name: 'Column', exact: true })
  await column.selectOption('savedView')
  await drawer
    .getByRole('searchbox', { name: 'Saved view contains' })
    .fill('Dream Pop · Added, newest first')
  await drawer.getByRole('button', { name: 'Apply', exact: true }).click()
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(page.getByText('1 playlist', { exact: true })).toBeVisible()
  await expect(smart).toBeVisible()
  await page.reload()
  await expect(smart).toBeVisible()
  await expect(page.getByText('1 playlist', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Remove Saved view filter' }).click()
  await page.getByRole('button', { name: 'Remove Type filter' }).click()
  await expect(ordinary).toBeVisible()
})

test('hidden columns can narrow the directory alongside an album count range', async ({
  page,
}) => {
  await page.goto('/playlists?mediaType=album&sortBy=name&direction=desc')
  const table = page.getByRole('table', { name: 'Playlists' })
  await expect(
    table.getByRole('link', { name: 'Morning Commute', exact: true }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: /^Filters, columns and grid size/ })
    .click()
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  const column = drawer.getByRole('combobox', { name: 'Column', exact: true })
  await expect(column.locator('option')).toHaveText([
    'Playlist',
    'Type',
    'Series type',
    'Source',
    'Albums',
    'Saved view',
    'Updated',
    'Owner',
    'Tracks',
    'In album library',
    'Imported albums',
    'Duration',
    'Imported',
    'Schedule',
    'Last checked',
    'Added to library',
    'Description',
    'Next import',
  ])
  await column.selectOption('owner')
  await drawer
    .getByRole('searchbox', { name: 'Owner contains' })
    .fill('preview owner')
  await drawer.getByRole('button', { name: 'Apply', exact: true }).click()
  await column.selectOption('count')
  await drawer.getByRole('spinbutton', { name: 'Albums minimum' }).fill('0')
  await drawer.getByRole('button', { name: 'Apply range' }).click()
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(page.getByText('1 playlist', { exact: true })).toBeVisible()
  await expect(
    table.getByRole('link', { name: 'Morning Commute', exact: true }),
  ).toBeVisible()
  await expect(
    table.getByRole('button', { name: 'Filter Owner', exact: true }),
  ).toHaveCount(0)
  await page.getByRole('button', { name: 'Remove Owner filter' }).click()
  await expect(table.getByRole('link', { name: 'Rainy Sundays' })).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Remove Albums filter' }),
  ).toBeVisible()
})

for (const [scope, library, playlist] of [
  ['album', 'Albums', 'Rainy Sundays'],
  ['track', 'Tracks', 'Late Shift'],
] as const) {
  test(`saved playlist contents opens scoped ${library} Browse`, async ({
    page,
  }) => {
    await page.goto(`/playlists?mediaType=${scope}&sortBy=name&direction=desc`)
    await page
      .getByRole('table', { name: 'Playlists' })
      .getByRole('link', { name: playlist })
      .click()
    await page
      .getByRole('complementary', { name: 'Playlist details' })
      .getByRole('button', { name: 'Filter options' })
      .click()
    const show = page.getByRole('menuitem', {
      name: `Show in ${library}`,
      exact: true,
    })
    await expect(show).toBeVisible()
    await show.click()
    await expect(page).toHaveURL(
      (url) => url.pathname === `/${library.toLowerCase()}`,
    )
    await expect(
      page.getByRole('combobox', { name: 'Search and filter library' }),
    ).toBeVisible()
    expect(urlFilters(page)).toEqual([
      { field: 'libraryPlaylist', value: expect.any(String), mode: 'required' },
    ])
  })
}

test('a saved series keeps its destination across the redirected Grid, List and Table views', async ({
  page,
}) => {
  await page.goto('/collections?mediaType=album&view=grid&libraryScope=all')
  await expect(page).toHaveURL(/\/playlists\?/)
  const link = page.getByRole('link', {
    name: 'Harbour Sessions Series',
    exact: true,
  })
  await expect(link).toBeVisible()
  const destination = await link.getAttribute('data-workspace-href')
  if (!destination) throw new Error('Missing series destination')
  expect(destination).toMatch(/^\/playlists\/collections\//)
  for (const view of ['List', 'Table']) {
    await page
      .getByRole('button', { name: `${view} view`, exact: true })
      .click()
    await expect(link).toHaveAttribute('data-workspace-href', destination)
    await expect
      .poll(() => new URL(page.url()).searchParams.get('view'))
      .toBe(view.toLowerCase())
  }
  await page.goto(
    destination.replace('/playlists/collections/', '/collections/'),
  )
  await expect(page).toHaveURL(new URL(destination, page.url()).href)
  await expect(
    page.getByRole('tab', { name: 'Series', exact: true }),
  ).toBeVisible()
})

test('the Films playlist toolbar fits a 375px screen with collection filters', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/collections?mediaType=film&libraryScope=all')
  await expect(page).toHaveURL(/\/playlists\?/)
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await expect(search).toBeInViewport({ ratio: 1 })
  await expect(
    page.getByRole('button', { name: /^Filters, columns and grid size/ }),
  ).toBeInViewport({ ratio: 1 })
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(375)
})
