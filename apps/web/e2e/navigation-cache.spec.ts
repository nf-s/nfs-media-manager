import { expect, test, type Request } from '@playwright/test'

const playlistPage = '/api/v1/playlists/browse-page'
const isPlaylistPage = (request: Request) =>
  request.method() === 'GET' && new URL(request.url()).pathname === playlistPage

test('the first Playlists visit and the return to Browse can use saved rows with reads held', async ({
  page,
  isMobile,
}) => {
  const nav = page.getByRole('navigation', { name: 'Main navigation' })
  const tracks = page
    .getByRole('region', { name: 'tracks table' })
    .locator('a[data-workspace-href^="/tracks/"]')
    .first()
  const playlist = page
    .getByRole('table', { name: 'Playlists' })
    .getByRole('link', {
      name: 'Morning Commute',
      exact: true,
    })
  const first = page.waitForResponse(
    (response) => isPlaylistPage(response.request()) && response.ok(),
    { timeout: 30000 },
  )
  await page.goto('/tracks')
  await expect(tracks).toBeVisible()
  await (await first).finished()
  let release = () => {}
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const rowReads: string[] = []
  await page.route(
    '**/api/v1/{playlists,tracks}/browse-page?*',
    async (route) => {
      const { pathname, searchParams } = new URL(route.request().url())
      // The listening meter can restart its one-row lookup after leaving
      // Tracks. Hold it too, but only count reads for the lists themselves.
      if (pathname === playlistPage || searchParams.get('size') !== '1')
        rowReads.push(pathname)
      await hold
      await route.continue()
    },
  )
  try {
    for (const name of ['Playlists', 'Browse', 'Playlists']) {
      const link = nav.getByRole('link', { name, exact: true })
      if (isMobile && name === 'Browse') {
        // The Next development indicator overlaps the centre of this link.
        const box = await link.boundingBox()
        if (!box) throw new Error('Browse is not visible')
        await link.tap({ position: { x: box.width - 8, y: 16 } })
      } else await link.click()
      await expect(name === 'Browse' ? tracks : playlist).toBeVisible()
    }
    expect(rowReads).toEqual([])
  } finally {
    release()
    await page.unrouteAll({ behavior: 'wait' })
  }
})

test('a failed preload stays quiet and opening Playlists retries it without idle callback support', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'requestIdleCallback', { value: undefined })
  })
  const message = 'Preview playlist preload failed'
  await page.route(
    '**/api/v1/playlists/browse-page?*',
    (route) =>
      route.fulfill({
        status: 503,
        json: { message },
      }),
    { times: 1 },
  )
  const failed = page.waitForResponse(
    (response) =>
      isPlaylistPage(response.request()) && response.status() === 503,
  )
  await page.goto('/tracks')
  await failed
  const nav = page.getByRole('navigation', { name: 'Main navigation' })
  await expect(
    page
      .getByRole('region', { name: 'tracks table' })
      .locator('a[data-workspace-href^="/tracks/"]')
      .first(),
  ).toBeVisible()
  await expect(page.getByText(message)).toHaveCount(0)
  await nav.getByRole('link', { name: 'Playlists', exact: true }).click()
  await expect(
    page
      .getByRole('table', { name: 'Playlists' })
      .getByRole('link', { name: 'Morning Commute', exact: true }),
  ).toBeVisible()
})

test('Playlists retains rows through a failed refresh and replaces them on Retry', async ({
  page,
}) => {
  await page.goto('/playlists?mediaType=track')
  const table = page.getByRole('table', { name: 'Playlists' })
  const playlist = table.getByRole('link', {
    name: 'Morning Commute',
    exact: true,
  })
  await expect(playlist).toBeVisible()
  await page.route(
    '**/api/v1/playlists/browse-page?*',
    (route) =>
      route.fulfill({ status: 503, json: { message: 'Preview unavailable' } }),
    { times: 1 },
  )
  await page.getByRole('button', { name: 'Refresh cached data' }).click()
  const error = page.getByText('Could not load playlists.', { exact: true })
  await expect(error).toBeVisible()
  await expect(playlist).toBeVisible()
  const retry = page.waitForResponse(
    (response) => isPlaylistPage(response.request()) && response.ok(),
  )
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await retry
  await expect(error).toBeHidden()
  await expect(playlist).toBeVisible()
})
