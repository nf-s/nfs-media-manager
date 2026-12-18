import { expect, test } from '@playwright/test'

test('opens the library chosen while the Search page is starting', async ({
  page,
  isMobile,
}) => {
  let releaseScripts = () => {}
  const scripts = new Promise<void>((resolve) => {
    releaseScripts = resolve
  })
  await page.route('**/_next/static/**/*.js*', async (route) => {
    await scripts
    await route.continue()
  })

  const library = page.getByRole('combobox', { name: 'Library', exact: true })
  try {
    await page.goto('/search', { waitUntil: 'commit' })
    await expect(library).toHaveValue('all')
    await library.selectOption('track')
  } finally {
    releaseScripts()
  }

  await expect(page).toHaveURL(/\/tracks(?:\?|$)/)
  await expect(library).toHaveValue('track')
  await expect(
    page.getByRole('combobox', { name: 'Search and filter library' }),
  ).toBeVisible()
  await library.selectOption('all')
  const search = page.getByRole('searchbox', { name: 'Search everything' })
  await expect(search).toBeVisible()
  if (isMobile) {
    await expect(search).not.toBeFocused()
    await search.tap()
  }
  await expect(search).toBeFocused()
})

test('Search checks recent sources in one batch and opens a title without playing', async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (location.pathname !== '/search') return
    const albums = ['pv-album-01', 'missing'].map((itemId) => ({
      kind: 'album',
      itemId,
      key: 'album:' + itemId,
      title: itemId === 'missing' ? 'Old album' : 'Recent album',
      href: '/albums/' + itemId,
      artworkUrl: null,
      detail: null,
      mix: null,
      replay: null,
      playedAt: new Date().toISOString(),
    }))
    localStorage.setItem(
      'media-manager:recently-played-from',
      JSON.stringify(albums),
    )
  })
  const batches: string[] = []
  const playback: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/api/v1/recent-sources/resolve')
      batches.push(url.searchParams.get('sources') ?? '')
    if (/\/player\/(play|queue|next|pause)$/.test(url.pathname))
      playback.push(url.pathname)
  })
  await page.goto('/search')
  await expect(
    page.getByText('Recently played from', { exact: true }),
  ).toBeVisible()
  await expect(page.getByText(/Removed from the library/)).toBeVisible()
  await expect(page.getByRole('link', { name: 'Old album' })).toHaveCount(0)
  expect(batches.map((batch) => JSON.parse(batch))).toEqual([
    [
      { kind: 'album', itemId: 'pv-album-01' },
      { kind: 'album', itemId: 'missing' },
    ],
  ])
  await page.getByRole('link', { name: 'Recent album', exact: true }).click()
  await expect(page).toHaveURL(/\/albums\/pv-album-01(?:\?|$)/)
  expect(playback).toEqual([])
})
