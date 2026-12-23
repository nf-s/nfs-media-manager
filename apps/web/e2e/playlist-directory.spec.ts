import { expect, test, type Request } from '@playwright/test'
import { LibraryPlaylistCreatedSchema } from '@repo/schemas/library-playlists'
import {
  PlaylistFolderResultSchema,
  type PlaylistFolderChange,
} from '@repo/schemas/playlist-folders'
import { z } from 'zod'
import { apiOrigin, urlFilters, webOrigin } from './preview'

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

test('folder counts wait for their links to scroll into view', async ({
  page,
}) => {
  const folders = Array.from({ length: 48 }, (_, index) => ({
    id: 'folder' + index,
    name: 'Folder ' + String(index).padStart(2, '0'),
    library: 'tracks',
    parentId: null,
    updatedAt: '2026-10-01T00:00:00.000Z',
  }))
  const reads = new Set<string>()
  await page.route('**/api/v1/library-playlists/folders?*', (route) =>
    route.fulfill({
      json: { statusCode: 200, message: 'OK', data: { folders, members: [] } },
    }),
  )
  await page.route(
    '**/api/v1/library-playlists/folders/evidence?*',
    (route) => {
      const id = new URL(route.request().url()).searchParams.get('folderId')
      if (id) reads.add(id)
      return route.fulfill({
        json: {
          statusCode: 200,
          message: 'OK',
          data: { itemCount: 0, entryCount: 0, playlists: [] },
        },
      })
    },
  )
  await page.goto(
    '/playlists?mediaType=track&view=grid&sortBy=name&direction=asc',
  )
  const links = page.getByRole('link', { name: /^Browse tracks in Folder / })
  await expect(links.first()).toHaveText('0 tracks')
  // The last mounted link is in the extra rows kept for scrolling.
  const heading = page
    .locator('[data-directory-folder]')
    .filter({ has: links })
    .last()
  await expect(heading).not.toBeInViewport()
  const id = await heading.getAttribute('data-directory-folder')
  if (!id) throw new Error('Missing folder heading')
  expect(reads.has(id)).toBe(false)
  const target = page.locator(`[data-directory-folder="${id}"]`)
  await target.scrollIntoViewIfNeeded()
  await expect(target.getByRole('link')).toHaveText('0 tracks')
  expect(reads.has(id)).toBe(true)
})

test('Albums playlist headers and Filters share a query that survives reload', async ({
  page,
}) => {
  // Keep the ordinary playlist inside the first virtual window.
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

test('a saved series keeps its destination across the Collections & series views', async ({
  page,
}) => {
  await page.goto('/playlists?mediaType=album&view=grid')
  await expect(
    page.getByRole('link', { name: 'Harbour Sessions Series' }),
  ).toHaveCount(0)
  await page.getByRole('link', { name: 'Collections & series' }).click()
  await expect(page).toHaveURL(/\/playlists\?.*directory=collections/)
  await expect(
    page.getByRole('heading', { name: 'Collections & series' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Grid view', exact: true }).click()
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

test('playlist folders expand inline across views and include collapsed playlists in matching selection', async ({
  page,
  isMobile,
}, info) => {
  const name = `Folder check ${info.project.name} ${Date.now()}`
  const rootName = `${name} parent`
  const folderName = `${name} nested`
  const playlistName = `${name} playlist`
  const collection = `${apiOrigin}/api/v1/library-playlists`
  const headers = { Origin: webOrigin }
  const folderIds: string[] = []
  let playlistId: string | undefined
  async function changeFolder(change: PlaylistFolderChange) {
    const response = await page.request.post(`${collection}/folders`, {
      data: { library: 'tracks', change },
      headers,
    })
    expect(response.ok()).toBe(true)
    return z
      .object({ data: PlaylistFolderResultSchema })
      .parse(await response.json()).data.tree
  }
  async function addFolder(name: string, parentId: string | null) {
    const result = await changeFolder({ action: 'create', name, parentId })
    const id = result.folders.find((folder) => folder.name === name)?.id
    if (!id) throw new Error('Missing folder fixture')
    folderIds.unshift(id)
    return id
  }
  try {
    const parentId = await addFolder(rootName, null)
    const folderId = await addFolder(folderName, parentId)
    const response = await page.request.post(collection, {
      data: {
        library: 'tracks',
        type: 'playlist',
        name: playlistName,
        folderId,
      },
      headers,
    })
    expect(response.ok()).toBe(true)
    playlistId = z
      .object({ data: LibraryPlaylistCreatedSchema })
      .parse(await response.json()).data.playlist.id
    await page.goto('/playlists?mediaType=track&view=table')
    const expandRoot = page.getByRole('button', {
      name: `Expand ${rootName}`,
      exact: true,
    })
    const expandChild = page.getByRole('button', {
      name: `Expand ${folderName}`,
      exact: true,
    })
    const collapseRoot = page.getByRole('button', {
      name: `Collapse ${rootName}`,
      exact: true,
    })
    const link = page.getByRole('link', { name: playlistName, exact: true })
    await expect(expandRoot).toBeVisible()
    await expect(link).toHaveCount(0)
    await page
      .getByRole('button', { name: 'Select all matching', exact: true })
      .click()
    if (isMobile) await expandRoot.tap()
    else await expandRoot.hover()
    await expect(expandChild).toBeVisible()
    await expandChild.press('Enter')
    await expect(link).toBeVisible()
    await expect(
      page.getByRole('checkbox', {
        name: new RegExp(`Select row \\d+, ${playlistName}`),
      }),
    ).toBeChecked()
    await collapseRoot.press('Enter')
    await expect(link).toHaveCount(0)
    if (!isMobile) {
      // Keep the pointer over the arrow beyond its 420 ms hover delay.
      await page.waitForTimeout(600)
      await expect(expandRoot).toBeVisible()
      await expect(link).toHaveCount(0)
    }
    for (const view of ['Grid', 'List']) {
      await page
        .getByRole('button', { name: `${view} view`, exact: true })
        .click()
      await expect(expandRoot).toBeVisible()
      await expandRoot.press('Enter')
      await expect(link).toBeVisible()
      await collapseRoot.press('Enter')
      await expect(link).toHaveCount(0)
    }
    await page.goto(`/playlists?mediaType=track&view=table&folder=${folderId}`)
    await expect(link).toBeVisible()
    await expect(
      page.getByRole('link', {
        name: `Browse tracks in ${rootName} / ${folderName}`,
      }),
    ).toBeVisible()
  } finally {
    if (playlistId)
      await page.request.delete(`${collection}/${playlistId}`, { headers })
    for (const id of folderIds) await changeFolder({ action: 'remove', id })
  }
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
