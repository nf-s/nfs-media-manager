import { expect, test, type Page, type Route } from '@playwright/test'
import { webOrigin } from './preview'

const directory = `${webOrigin}/playlists?mediaType=track`
const searchPage = `${webOrigin}/playlists/search?mediaType=track`
const spotifyPlaylistId = 'A'.repeat(22)
const playlistId = 'fixture-public-playlist'
const playlistName = 'Fixture Electronic Playlist'
const playlistUrl = `https://open.spotify.com/playlist/${spotifyPlaylistId}`
const openedPlaylistUrl = `${webOrigin}/playlists/public/${playlistId}?mediaType=track`
const searchField = 'Playlist name or Spotify URL'

function ok(route: Route, data: unknown) {
  return route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
}

async function mockUnloadedPlaylist(page: Page) {
  let trackLoads = 0
  await page.route(`**/api/v1/playlists/${playlistId}?*`, (route) =>
    ok(route, {
      id: playlistId,
      name: playlistName,
      inLibrary: false,
      ownerName: null,
      source: null,
      spotifyUrl: playlistUrl,
      description: null,
      artworkUrl: null,
      importedAt: null,
      trackCount: 0,
      linkedTrackCount: 0,
      albumCount: 0,
      durationSec: 0,
      publicSnapshot: true,
      items: { page: 1, size: 1, totalCount: 0, pageCount: 0, items: [] },
    }),
  )
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot**`,
    (route) => {
      if (route.request().method() === 'POST') trackLoads++
      return ok(route, {
        configured: true,
        stale: true,
        job: null,
        selectedProvider: 'groundsocial',
        providers: [
          { provider: 'groundsocial', unavailableReason: null },
          { provider: 'social-fetch', unavailableReason: null },
        ],
        source: {
          playlistId,
          name: playlistName,
          platform: 'spotify',
          storefront: null,
          curator: null,
          artworkUrl: null,
          sourceUrl: playlistUrl,
        },
        placement: null,
        snapshot: null,
      })
    },
  )
  return () => trackLoads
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
  const destinations: unknown[] = []
  await page.route('**/api/v1/library-playlists/folders?*', (route) =>
    ok(route, {
      folders: [
        {
          id: 'parent',
          library: 'tracks',
          parentId: null,
          name: 'Archive',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          id: 'child',
          library: 'tracks',
          parentId: 'parent',
          name: 'Radio',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      members: [],
    }),
  )
  await page.route('**/api/v1/spotify/playlists/import', (route) => {
    destinations.push(route.request().postDataJSON()?.destination)
    if (destinations.length === 1)
      return route.fulfill({
        status: 409,
        json: {
          statusCode: 409,
          message: 'Import unavailable for this test.',
          data: null,
        },
      })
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
  const destination = page.getByRole('dialog', { name: 'Import selected' })
  await expect(
    destination.getByRole('radio', { name: 'Playlists', exact: true }),
  ).toBeChecked()
  const radio = destination.getByRole('radio', { name: 'Radio', exact: true })
  await radio.check()
  await destination.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(
    destination.getByText('Import unavailable for this test.'),
  ).toBeVisible()
  await expect(radio).toBeChecked()
  await destination.getByRole('button', { name: 'Import', exact: true }).click()
  await expect
    .poll(() => submitted)
    .toEqual([[{ spotifyId: spotifyPlaylistId, name: playlistName }]])
  await expect(destination).toHaveCount(0)
  expect(destinations).toEqual(
    Array(2).fill({ library: 'tracks', folderId: 'child' }),
  )
})

test('searches Groundsocial by default and opens the playlist without loading tracks', async ({
  page,
  isMobile,
}) => {
  const searches: unknown[] = []
  const opens: unknown[] = []
  const trackLoads = await mockUnloadedPlaylist(page)
  await page.route('**/api/v1/spotify/public-playlists/search', (route) => {
    searches.push(route.request().postDataJSON())
    return ok(route, {
      jobId: 'fixture-ground-search',
      provider: 'groundsocial',
      playlists: [
        {
          spotifyPlaylistId,
          name: playlistName,
          url: playlistUrl,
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

  const name = page.getByRole('searchbox', { name: searchField })
  const provider = page.getByRole('combobox', { name: 'Search provider' })
  const search = page.getByRole('button', { name: 'Search', exact: true })
  await expect(provider).toHaveValue('groundsocial')
  await expect(search).toBeDisabled()
  await name.fill('Electronic')
  expect(searches).toHaveLength(0)
  if (isMobile) await search.tap()
  else await name.press('Enter')

  await expect(page.getByText(playlistName)).toBeInViewport()
  await expect(
    page.getByRole('link', { name: 'Search evidence' }),
  ).toHaveAttribute('href', /fixture-ground-search/)
  const open = page.getByRole('button', { name: `Open ${playlistName}` })
  await expect(open).toBeInViewport()
  if (isMobile) await open.tap()
  else await open.click()
  await expect(page).toHaveURL(openedPlaylistUrl)
  await page.getByRole('tab', { name: 'Sources', exact: true }).click()
  await expect(
    page.getByRole('button', { name: 'Refresh', exact: true }),
  ).toBeEnabled()
  expect(searches).toEqual([{ provider: 'groundsocial', query: 'Electronic' }])
  expect(opens).toEqual([{ jobId: 'fixture-ground-search', spotifyPlaylistId }])
  expect(trackLoads()).toBe(0)
})

test('sorts all loaded Soundcharts matches, skips duplicate rows and pages without Spotify matches', async ({
  page,
  isMobile,
}) => {
  const searches: unknown[] = []
  const opens: unknown[] = []
  const trackLoads = await mockUnloadedPlaylist(page)
  function hit(letter: string, name: string, subscriberCount: number | null) {
    const id = letter.repeat(22)
    return {
      spotifyPlaylistId: id,
      name: `Fixture ${name}`,
      url: `https://open.spotify.com/playlist/${id}`,
      artworkUrl: null,
      subscriberCount,
    }
  }
  const small = hit('A', 'Small', 7)
  const unknown = hit('B', 'Unknown', null)
  const zero = hit('C', 'Zero', 0)
  const large = hit('D', 'Large', 2300)
  const tied = hit('E', 'Tied', 2300)
  await page.route('**/api/v1/spotify/public-playlists/search', (route) => {
    const body = route.request().postDataJSON()
    searches.push(body)
    const offset = body?.offset ?? 0
    return ok(route, {
      jobId: `fixture-soundcharts-${offset}`,
      provider: 'soundcharts',
      nextOffset: offset < 40 ? offset + 20 : null,
      playlists:
        offset === 0
          ? [small, unknown, zero]
          : offset === 40
            ? [large, small, tied]
            : [],
    })
  })
  await page.route('**/api/v1/spotify/public-playlists/open', (route) => {
    opens.push(route.request().postDataJSON())
    return ok(route, { playlistId })
  })

  const hits = page.getByRole('button', { name: /^Open Fixture / })
  const order = (...names: string[]) =>
    expect
      .poll(() =>
        hits.evaluateAll((buttons) =>
          buttons.map((button) => button.getAttribute('aria-label')),
        ),
      )
      .toEqual(names.map((name) => `Open Fixture ${name}`))

  await page.goto(searchPage)
  await page
    .getByRole('combobox', { name: 'Search provider' })
    .selectOption('soundcharts')
  await page.getByRole('searchbox', { name: searchField }).fill('Electronic')
  expect(searches).toHaveLength(0)
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await order('Small', 'Zero', 'Unknown')
  await expect(
    page.getByText(/Subscriber sorting covers loaded results/),
  ).toBeVisible()
  const more = page.getByRole('button', { name: 'Load more', exact: true })
  await more.click()
  await expect(
    page.getByRole('link', { name: 'Search evidence' }),
  ).toHaveAttribute('href', /fixture-soundcharts-20/)
  await order('Small', 'Zero', 'Unknown')
  await more.click()
  await order('Large', 'Tied', 'Small', 'Zero', 'Unknown')
  await expect(more).toHaveCount(0)
  await expect(
    page.getByText(/Subscriber sorting covers loaded results/),
  ).toHaveCount(0)
  await expect(
    page.getByRole('link', { name: '7 subscribers', exact: true }),
  ).toHaveAttribute('href', /fixture-soundcharts-0/)
  await expect(
    page.getByRole('link', { name: '0 subscribers', exact: true }),
  ).toBeVisible()

  if (isMobile) await page.setViewportSize({ width: 844, height: 390 })
  await page
    .getByRole('button', { name: 'Sort ascending', exact: true })
    .click()
  await order('Zero', 'Small', 'Large', 'Tied', 'Unknown')
  await page.getByRole('button', { name: 'Sort by: Subscribers' }).click()
  await page.getByRole('option', { name: 'Relevance', exact: true }).click()
  await order('Small', 'Unknown', 'Zero', 'Large', 'Tied')
  expect(searches).toEqual([
    { provider: 'soundcharts', query: 'Electronic' },
    { provider: 'soundcharts', query: 'Electronic', offset: 20 },
    { provider: 'soundcharts', query: 'Electronic', offset: 40 },
  ])
  expect(opens).toHaveLength(0)
  expect(trackLoads()).toBe(0)

  const open = page.getByRole('button', { name: `Open ${small.name}` })
  if (isMobile) await open.tap()
  else await open.click()
  await expect(page).toHaveURL(openedPlaylistUrl)
  await page.getByRole('tab', { name: 'Sources', exact: true }).click()
  await expect(
    page.getByRole('button', { name: 'Refresh', exact: true }),
  ).toBeEnabled()
  expect(opens).toEqual([{ jobId: 'fixture-soundcharts-0', spotifyPlaylistId }])
  expect(trackLoads()).toBe(0)
})

test('opens a copied Spotify playlist URL directly and lets the user import it', async ({
  page,
  isMobile,
}) => {
  const trackLoads = await mockUnloadedPlaylist(page)
  let searches = 0
  const opens: unknown[] = []
  const imports: unknown[] = []
  await page.route('**/api/v1/spotify/public-playlists/search', (route) => {
    searches++
    return route.abort()
  })
  await page.route('**/api/v1/spotify/public-playlists/open-url', (route) => {
    opens.push(route.request().postDataJSON())
    return ok(route, { playlistId })
  })
  await page.route('**/api/v1/spotify/public-playlists/import', (route) => {
    imports.push(route.request().postDataJSON())
    return ok(route, {
      batchId: 'fixture-existing-import',
      queued: 0,
      skipped: 1,
      warnings: ['Playlist already imported.'],
    })
  })
  await page.goto(searchPage)
  const provider = page.getByRole('combobox', { name: 'Search provider' })
  await expect(provider).toHaveValue('groundsocial')
  const input = page.getByRole('searchbox', { name: searchField })
  for (const invalid of [
    `https://other.example/playlist/${spotifyPlaylistId}`,
    `https://open.spotify.com/track/${spotifyPlaylistId}`,
    'https://open.spotify.com/playlist/short',
  ]) {
    await input.fill(invalid)
    await expect(input).toHaveAttribute('aria-invalid', 'true')
    await expect(
      page.getByText('Enter a valid Spotify playlist link.'),
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Search', exact: true }),
    ).toBeDisabled()
    await input.press('Enter')
  }
  expect(searches).toBe(0)
  expect(opens).toHaveLength(0)
  const url = `https://open.spotify.com/intl-en/playlist/${spotifyPlaylistId}?si=fixture`
  await input.fill(url)
  await expect(input).not.toHaveAttribute('aria-invalid')
  const open = page.getByRole('button', { name: 'Open playlist', exact: true })
  if (isMobile) await open.tap()
  else await open.click()
  await expect(page).toHaveURL(openedPlaylistUrl)
  await page.getByRole('tab', { name: 'Sources', exact: true }).click()
  const importPlaylist = page.getByRole('button', {
    name: 'Import playlist',
    exact: true,
  })
  if (isMobile) await importPlaylist.tap()
  else await importPlaylist.click()
  await page
    .getByRole('dialog', { name: 'Import playlist' })
    .getByRole('button', { name: 'Import', exact: true })
    .click()
  await expect(page.getByText('Playlist already imported.')).toBeVisible()
  expect(imports).toEqual([{ playlistId }])
  expect(opens).toEqual([{ provider: 'groundsocial', url }])
  expect(searches).toBe(0)
  expect(trackLoads()).toBe(0)
})

test('retries only the selected provider and allows explicitly searching Social Fetch', async ({
  page,
}) => {
  let finishRequest: () => void = () => undefined
  const pending = new Promise<void>((resolve) => {
    finishRequest = resolve
  })
  const requests: unknown[] = []
  await page.route(
    '**/api/v1/spotify/public-playlists/search',
    async (route) => {
      const body = route.request().postDataJSON()
      requests.push(body)
      if (requests.length === 1) {
        await pending
        return route.fulfill({
          status: 503,
          json: { message: 'Groundsocial is temporarily unavailable.' },
        })
      }
      return ok(route, {
        jobId: 'fixture-retry',
        provider: body.provider,
        playlists: [],
      })
    },
  )

  await page.goto(searchPage)
  const provider = page.getByRole('combobox', { name: 'Search provider' })
  const search = page.getByRole('button', { name: 'Search', exact: true })
  await page.getByRole('searchbox', { name: searchField }).fill('Electronic')
  await search.click()
  await expect(page.getByText('Searching with Groundsocial…')).toBeVisible()
  finishRequest()
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: 'Groundsocial is temporarily unavailable.' }),
  ).toBeVisible()
  expect(requests).toHaveLength(1)
  await page.getByRole('button', { name: 'Retry search' }).click()
  await expect(page.getByText('0 playlists via Groundsocial')).toBeVisible()
  await provider.selectOption('social-fetch')
  expect(requests).toHaveLength(2)
  await search.click()
  await expect(page.getByText('0 playlists via Social Fetch')).toBeVisible()
  expect(requests).toEqual([
    { provider: 'groundsocial', query: 'Electronic' },
    { provider: 'groundsocial', query: 'Electronic' },
    { provider: 'social-fetch', query: 'Electronic' },
  ])
})
