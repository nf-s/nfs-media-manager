import { expect, test, type Page } from '@playwright/test'
import type { ResourceSearchResponse } from '@repo/schemas/resource-search'

const title = 'Night Titles'

for (const [mediaType, name] of [
  ['album', 'Dream Pop, Newest First'],
  ['track', title],
]) {
  test(`smart ${mediaType} playlist details use the saved results on each tab`, async ({
    page,
  }) => {
    test.slow()
    await page.goto(
      `/playlists?mediaType=${mediaType}&view=table&q=${encodeURIComponent(name ?? '')}`,
    )
    const link = page
      .getByRole('table', { name: 'Playlists' })
      .getByRole('link', { name, exact: true })
    const href = await link.getAttribute('data-workspace-href')
    if (!href) throw new Error('Missing playlist page')
    await link.click()
    const panel = playlistPanel(page)
    const open = (tab: string) =>
      panel.getByRole('tab', { name: tab, exact: true }).click()
    await expect(
      panel.getByRole('tab', { name: 'Overview', exact: true }),
    ).toHaveAttribute('aria-selected', 'true')
    await expect(
      panel.getByRole('combobox', { name: 'Search and filter library' }),
    ).toBeVisible()
    await open('Explore')
    const mode = panel.getByRole('group', { name: 'Explore mode' })
    if (mediaType === 'album') {
      await mode.getByRole('button', { name: 'Lists', exact: true }).click()
      await expect(
        panel.getByRole('table', { name: 'Album lists' }),
      ).toBeVisible()
      await mode.getByRole('button', { name: 'Tracks' }).click()
    } else
      await expect(mode.getByRole('button', { name: 'Albums' })).toHaveCount(0)
    await expect(
      panel.getByRole('button', { name: 'Read TIDAL' }),
    ).toBeVisible()
    await mode.getByRole('button', { name: 'Playlists' }).click()
    await expect(
      panel.getByRole('button', { name: 'Find Spotify playlists' }),
    ).toBeVisible()
    await open('Listening')
    await expect(
      panel.getByRole('tabpanel', { name: 'Listening' }),
    ).toContainText(/scrobbles/i)
    await open('Coverage')
    const coverage = panel.getByRole('tabpanel', { name: 'Coverage' })
    const saved = coverage.getByRole('link')
    await expect(saved).toHaveAttribute('href', /smartPlaylist=/)
    await expect(saved).toHaveText(/^[1-9]/)
    const count = await saved.innerText()
    const destination = await saved.getAttribute('href')
    await open('Sources')
    await expect(
      panel
        .getByRole('tabpanel', { name: 'Sources' })
        .getByRole('link', { name: 'Open in Browse' }),
    ).toHaveAttribute('href', destination ?? '')
    await page.goto(href + '?tab=coverage')
    await expect(
      page.getByRole('tabpanel', { name: 'Coverage' }).getByRole('link'),
    ).toHaveText(count)
    await page.getByRole('tab', { name: 'Overview', exact: true }).click()
    await expect(
      page.getByRole('combobox', { name: 'Search and filter library' }),
    ).toBeVisible()
  })
}

function playlistPanel(page: Page) {
  return page.getByRole('complementary', { name: 'Playlist details' })
}

async function checkTracks(page: Page) {
  const panel = playlistPanel(page)
  await expect(
    panel.getByRole('heading', { name: title, exact: true }),
  ).toBeVisible()
  await expect(
    panel.getByRole('link', { name: 'Open in Browse' }),
  ).toHaveAttribute('href', /\/tracks\?.*smartPlaylist=/)
  const rows = panel.locator('tbody a.ds-cell-title')
  await expect(rows.first()).toBeVisible()
  return rows
}

test('a Browse suggestion opens saved matches without replacing the search or selection', async ({
  page,
}) => {
  await page.goto('/tracks?view=table&q=the&sortBy=title&direction=desc')
  const selected = page
    .getByRole('table', { name: 'Tracks' })
    .locator('tbody input.ds-check')
    .first()
  await selected.check()
  const original = page.url()
  await page
    .getByRole('combobox', { name: 'Search and filter library' })
    .fill(title)
  await page
    .getByRole('option')
    .filter({ hasText: 'Smart playlist: Night Titles' })
    .click()
  const rows = await checkTracks(page)
  expect(new URL(page.url()).searchParams.get('q')).toBe('the')
  const first = await rows.first().innerText()
  await rows.first().click()
  await expect(
    page.getByRole('complementary', { name: 'Track details' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(rows.first()).toHaveText(first)
  const panel = playlistPanel(page)
  const search = panel.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill('nomatchsyntheticphrase')
  await search.press('Enter')
  await expect(panel.getByText('No tracks match')).toBeVisible()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(panel.getByText('No tracks match')).toBeVisible()
  await panel.getByRole('button', { name: 'Close details' }).click()
  await expect(page).toHaveURL(original)
})

test('Details in Filters preserves Browse, and applying the saved view stays available', async ({
  page,
}) => {
  await page.goto('/tracks?view=table&sortBy=title&direction=desc')
  const selected = page
    .getByRole('table', { name: 'Tracks' })
    .locator('tbody input.ds-check')
    .first()
  await selected.check()
  const original = page.url()
  await page
    .getByRole('button', { name: /^Filters, columns and grid size/ })
    .click()
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await drawer.locator('summary').filter({ hasText: 'Smart playlists' }).click()
  await drawer.getByRole('link', { name: 'Details for Night Titles' }).click()
  await expect(drawer).toBeHidden()
  await checkTracks(page)
  await playlistPanel(page)
    .getByRole('button', { name: 'Close details' })
    .click()
  await expect(page).toHaveURL(original)
  await expect(selected).toBeChecked()
  await page
    .getByRole('button', { name: /^Filters, columns and grid size/ })
    .click()
  await drawer.getByRole('button', { name: title, exact: true }).click()
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.has('smartPlaylist') &&
      url.searchParams.get('q') === 'Night',
  )
  await page.getByRole('link', { name: 'Details', exact: true }).click()
  await checkTracks(page)
})

test('playlist names, directory suggestions and Search open details with retry and a standalone page', async ({
  page,
}) => {
  test.slow()
  const panel = playlistPanel(page)
  const close = panel.getByRole('button', { name: 'Close details' })
  const link = page.getByRole('link', { name: title, exact: true })
  await page.goto('/playlists?mediaType=track&view=table&q=Night')
  const detail = /\/api\/v1\/library-playlists\/(?!folders\b)[^/?]+(\?.*)?$/
  await page.route(detail, (route) =>
    route.fulfill({ status: 503, json: { error: 'Unavailable' } }),
  )
  await link.click()
  const retry = panel.getByRole('button', { name: 'Retry', exact: true })
  await expect(retry).toBeVisible()
  await page.unroute(detail)
  await retry.click()
  await checkTracks(page)
  await close.click()
  for (const view of ['List', 'Grid']) {
    await page
      .getByRole('button', { name: view + ' view', exact: true })
      .click()
    await link.click()
    await checkTracks(page)
    await close.click()
  }
  await page.getByPlaceholder('Search playlists', { exact: true }).fill(title)
  await page
    .getByRole('option')
    .filter({ hasText: 'Night Titles · Smart' })
    .click()
  await checkTracks(page)
  await panel.getByRole('link', { name: 'Open in Browse' }).click()
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/tracks' &&
      url.searchParams.get('q') === 'Night' &&
      url.searchParams.get('direction') === 'asc',
  )
  // A fresh preview has no search-index worker. Use its real playlist for
  // the result, then load the detail and matches from the preview as usual.
  const id = new URL(page.url()).searchParams.get('smartPlaylist')
  if (!id) throw new Error('Missing smart playlist in Browse')
  const response: ResourceSearchResponse = {
    query: title,
    libraryScope: 'library',
    indexing: false,
    groups: [
      {
        kind: 'playlist',
        total: 1,
        outsideTotal: 0,
        results: [
          {
            kind: 'playlist',
            id,
            title,
            creators: [],
            artworkUrl: null,
            inLibrary: true,
            matchedName: null,
            playlistType: 'smart',
            library: 'tracks',
            view: { q: 'Night', sortBy: 'title', direction: 'asc' },
            ownerName: null,
            source: null,
            itemCount: null,
          },
        ],
      },
    ],
  }
  await page.route('**/api/v1/search?*', (route) =>
    route.fulfill({ json: { statusCode: 200, message: 'OK', data: response } }),
  )
  await page.goto('/search')
  await page.getByLabel('Search everything').fill(title)
  const artwork = page.getByRole('link', {
    name: 'Open details for Night Titles',
  })
  await expect(artwork).toBeVisible()
  await artwork.click()
  await checkTracks(page)
  await close.click()
  await link.first().click()
  await checkTracks(page)
  const openPage = panel.locator('a.dtl-bar-open')
  if (await openPage.isVisible()) await openPage.click()
  else {
    await panel
      .getByRole('button', { name: 'More actions', exact: true })
      .first()
      .click()
    await panel.getByRole('menuitem', { name: 'Open page' }).click()
  }
  await expect(page).toHaveURL(/\/playlists\/library\//)
  await expect(panel).toHaveCount(0)
  await expect(page.locator('tbody a.ds-cell-title').first()).toBeVisible()
})
