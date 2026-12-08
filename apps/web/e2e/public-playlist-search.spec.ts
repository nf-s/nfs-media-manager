import { expect, test, type Route } from '@playwright/test'
import { webOrigin } from './preview'

const directory = `${webOrigin}/playlists?mediaType=track`
const spotifyPlaylistId = 'A'.repeat(22)
const playlistId = 'fixture-public-playlist'
const playlistName = 'Fixture Electronic Playlist'

function ok(route: Route, data: unknown) {
  return route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
}

test('selects a public followed playlist even on a short touch screen', async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 844, height: 390 })
  await page.route('**/api/v1/spotify/status', (route) =>
    ok(route, {
      configured: true,
      connected: true,
      expiresAt: null,
      scope: null,
      redirectUri: null,
      playback: false,
      playlists: true,
      playlistChanges: true,
    }),
  )
  await page.route('**/api/v1/spotify/playlists', (route) => {
    expect(route.request().method()).toBe('GET')
    return ok(route, {
      total: 1,
      listedAt: '2026-01-02T00:00:00.000Z',
      job: null,
      playlists: [
        {
          spotifyId: spotifyPlaylistId,
          catalogId: playlistId,
          name: playlistName,
          ownerName: null,
          importable: true,
          requiresPublicSource: true,
          trackTotal: 3,
          artworkUrl: null,
          stored: null,
          current: false,
          job: null,
        },
      ],
    })
  })
  const submitted: unknown[] = []
  await page.route('**/api/v1/spotify/playlists/import', (route) => {
    submitted.push(route.request().postDataJSON()?.playlists)
    return ok(route, {
      batchId: 'fixture-import-job',
      queued: 1,
      skipped: 0,
      warnings: [],
    })
  })
  await page.goto(`${webOrigin}/imports/spotify-playlists?mediaType=track`)
  const row = page.getByRole('checkbox', {
    name: `Select ${playlistName}`,
    exact: true,
  })
  if (isMobile) await row.tap()
  else await row.check()
  await expect(row).toBeChecked()
  if (isMobile) {
    await row.evaluate((element) => {
      const page = element.closest('.sec-page')
      if (page) page.scrollTop = 0
    })
    await row.tap()
    await expect(row).not.toBeChecked()
    await row.tap()
    await expect(row).toBeChecked()
  }
  const action = page.getByRole('button', {
    name: 'Import selected',
    exact: true,
  })
  if (isMobile) await action.tap()
  else await action.click()
  await expect
    .poll(() => submitted)
    .toEqual([[{ spotifyId: spotifyPlaylistId, name: playlistName }]])
})

test('searches only the submitted provider and opens the selected public Spotify playlist', async ({
  page,
}) => {
  const searches: unknown[] = []
  const opens: unknown[] = []
  await page.route('**/api/v1/spotify/public-playlists/search', (route) => {
    searches.push(route.request().postDataJSON())
    return searches.length === 1
      ? ok(route, {
          jobId: 'fixture-social-search',
          provider: 'social-fetch',
          playlists: [],
        })
      : ok(route, {
          jobId: 'fixture-ground-search',
          provider: 'groundsocial',
          playlists: [
            {
              spotifyPlaylistId,
              name: playlistName,
              url: `https://open.spotify.com/playlist/${spotifyPlaylistId}`,
              artworkUrl: null,
            },
          ],
        })
  })
  await page.route('**/api/v1/spotify/public-playlists/open', (route) => {
    opens.push(route.request().postDataJSON())
    return ok(route, { playlistId })
  })

  await page.goto(directory)
  await page.getByRole('link', { name: 'Find public playlists' }).click()
  await expect(
    page.getByRole('heading', { name: 'Find public Spotify playlists' }),
  ).toBeVisible()

  const name = page.getByRole('searchbox', { name: 'Playlist name' })
  const provider = page.getByRole('combobox', { name: 'Search provider' })
  const search = page.getByRole('button', { name: 'Search', exact: true })
  await expect(provider).toHaveValue('social-fetch')
  await expect(search).toBeDisabled()
  await name.fill('Electronic')
  expect(searches).toHaveLength(0)
  await name.press('Enter')
  await expect(page.getByText('No playlists found')).toBeVisible()
  await provider.selectOption('groundsocial')
  expect(searches).toHaveLength(1)
  await search.click()

  await expect(page.getByText(playlistName)).toBeInViewport()
  await expect(
    page.getByRole('link', { name: 'Search evidence' }),
  ).toHaveAttribute('href', /fixture-ground-search/)
  const open = page.getByRole('button', { name: `Open ${playlistName}` })
  await expect(open).toBeInViewport()
  await open.click()
  await expect(page).toHaveURL(
    new RegExp(`/playlists/public/${playlistId}\\?mediaType=track`),
  )
  expect(searches).toEqual([
    { provider: 'social-fetch', query: 'Electronic' },
    { provider: 'groundsocial', query: 'Electronic' },
  ])
  expect(opens).toEqual([{ jobId: 'fixture-ground-search', spotifyPlaylistId }])
})

test('shows the selected provider while waiting and offers a manual retry on failure', async ({
  page,
}) => {
  let finishRequest: () => void = () => undefined
  const pending = new Promise<void>((resolve) => {
    finishRequest = resolve
  })
  let requests = 0
  await page.route(
    '**/api/v1/spotify/public-playlists/search',
    async (route) => {
      requests++
      if (requests === 1) {
        await pending
        return route.fulfill({
          status: 503,
          json: { message: 'Social Fetch is temporarily unavailable.' },
        })
      }
      return ok(route, {
        jobId: 'fixture-retry',
        provider: 'social-fetch',
        playlists: [],
      })
    },
  )

  await page.goto(`${webOrigin}/playlists/search?mediaType=track`)
  await page
    .getByRole('searchbox', { name: 'Playlist name' })
    .fill('Electronic')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(page.getByText('Searching with Social Fetch…')).toBeVisible()
  finishRequest()
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: 'Social Fetch is temporarily unavailable.' }),
  ).toBeVisible()
  expect(requests).toBe(1)
  await page.getByRole('button', { name: 'Retry search' }).click()
  await expect(page.getByText('No playlists found')).toBeVisible()
  expect(requests).toBe(2)
})
