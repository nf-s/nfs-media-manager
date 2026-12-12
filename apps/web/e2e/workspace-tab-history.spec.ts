import { expect, test, type Page } from '@playwright/test'

// Back and Forward are shared by every workspace tab. Each history entry
// belongs to the tab that made it, so Back never shows one tab's page under
// another tab or writes that page's Browse query into it.

type Stored = { href: string; browse: Record<string, string> }

async function open(page: Page, href: string) {
  await page.evaluate(`window.next.router.push(${JSON.stringify(href)})`)
  await expect(page).toHaveURL(href, { timeout: 30_000 })
}

async function start(page: Page, href: string) {
  await page.goto(href)
  await expect(page.getByRole('tab', { selected: true })).toBeVisible()
  // The server renders a tab before the workspace has attached its router.
  await expect.poll(async () => (await tabs(page)).active).toBe(0)
  // A new document would drop this marker.
  await page.evaluate('window.workspaceHistoryMarker = true')
}

async function stillSameDocument(page: Page) {
  expect(await page.evaluate('window.workspaceHistoryMarker')).toBe(true)
}

/** The stored tabs, in order, and the index of the selected one. */
async function tabs(page: Page): Promise<{ active: number; tabs: Stored[] }> {
  return page.evaluate(() => {
    const raw = sessionStorage.getItem('media-manager:workspace-tabs') ?? '{}'
    const { state } = JSON.parse(raw)
    if (!state) return { active: -1, tabs: [] }
    return {
      active: state.tabs.findIndex(
        (tab: { id: string }) => tab.id === state.activeId,
      ),
      tabs: state.tabs.map((tab: Stored) => ({
        href: tab.href,
        browse: tab.browse,
      })),
    }
  })
}

async function newTab(page: Page) {
  await page.getByRole('button', { name: 'New tab' }).click()
  await expect(page).toHaveURL(/\/search$/)
}

/** Waits for `href` to show in the tab at `active`. */
async function at(page: Page, href: string, active: number) {
  await expect(page).toHaveURL(new RegExp(`${href.replace(/[?.]/g, '\\$&')}$`))
  await expect.poll(async () => (await tabs(page)).active).toBe(active)
}

test('Back into an entry another open tab made selects that tab and leaves this tab alone', async ({
  page,
}) => {
  await start(page, '/tracks')
  await open(page, '/tracks?q=rain')
  await open(page, '/albums?sort=title')
  await newTab(page)
  await open(page, '/albums?q=blue')
  await page.goBack()
  await at(page, '/search', 1)
  await page.goBack()
  await at(page, '/albums?sort=title', 0)
  await page.goBack()
  await expect(page).toHaveURL(/\/tracks\?q=rain$/)
  await expect(page.getByRole('tab', { selected: true })).toContainText('rain')
  await expect
    .poll(() => tabs(page))
    .toEqual({
      active: 0,
      tabs: [
        {
          href: '/tracks?q=rain',
          browse: {
            tracks: 'q=rain',
            albums: 'sort=title',
            'browse-query:albums': 'sort=title',
          },
        },
        {
          href: '/search',
          browse: { albums: 'q=blue', 'browse-query:albums': 'q=blue' },
        },
      ],
    })
  await page.goForward()
  await at(page, '/albums?sort=title', 0)
  await page.goForward()
  await expect(page).toHaveURL(/\/search$/)
  await expect
    .poll(() => tabs(page))
    .toEqual({
      active: 1,
      tabs: [
        {
          href: '/albums?sort=title',
          browse: {
            tracks: 'q=rain',
            albums: 'sort=title',
            'browse-query:albums': 'sort=title',
          },
        },
        {
          href: '/search',
          browse: { albums: 'q=blue', 'browse-query:albums': 'q=blue' },
        },
      ],
    })
  await stillSameDocument(page)
})

test('Back after a reload keeps each entry with the tab that made it', async ({
  page,
}) => {
  await start(page, '/tracks')
  await open(page, '/tracks?q=rain')
  await open(page, '/albums?q=blue')
  await newTab(page)
  await open(page, '/films')
  await page.reload()
  // The initial document also says Films. Wait for the saved tabs to return.
  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect(page.getByRole('tab', { selected: true })).toContainText('Films')
  await page.evaluate('window.workspaceHistoryMarker = true')
  await page.goBack()
  await at(page, '/search', 1)
  // Tab 2 has stored the page before the next Back.
  await expect
    .poll(async () => (await tabs(page)).tabs[1]?.href)
    .toBe('/search')
  await page.goBack()
  await expect(page).toHaveURL(/\/albums\?q=blue$/)
  await expect
    .poll(() => tabs(page))
    .toMatchObject({
      active: 0,
      tabs: [{ href: '/albums?q=blue' }, { href: '/search', browse: {} }],
    })
  await stillSameDocument(page)
})

test('an entry replaced with the same address stays with the tab that made it', async ({
  page,
}) => {
  await start(page, '/tracks')
  await open(page, '/albums?q=blue')
  await page.evaluate("window.next.router.replace('/albums?q=blue')")
  await page.evaluate("history.replaceState(null, '', '/albums?q=blue')")
  await newTab(page)
  await page.goBack()
  await expect(page).toHaveURL(/\/albums\?q=blue$/)
  await expect
    .poll(() => tabs(page))
    .toMatchObject({
      active: 0,
      tabs: [{ href: '/albums?q=blue' }, { href: '/search', browse: {} }],
    })
  await stillSameDocument(page)
})

test('Back passes over the entries of a closed tab', async ({ page }) => {
  await start(page, '/tracks')
  await open(page, '/tracks?q=rain')
  await open(page, '/albums?q=blue')
  await open(page, '/films')
  await newTab(page)
  await page.getByRole('button', { name: /^Close Films/ }).click()
  await expect.poll(() => tabs(page)).toMatchObject({ tabs: [{}] })
  await page.goBack()
  // Every earlier entry was the closed tab's, so Back stays where it was.
  await expect(page).toHaveURL(/\/search$/)
  await expect
    .poll(() => tabs(page))
    .toEqual({
      active: 0,
      tabs: [{ href: '/search', browse: {} }],
    })
  await stillSameDocument(page)
})

test('Back between two tabs’ entries at the same address switches tabs', async ({
  page,
}) => {
  await start(page, '/search')
  await newTab(page)
  await expect(page.getByRole('tab', { selected: true })).toHaveText('Search')
  await page.goBack()
  await expect(page).toHaveURL(/\/search$/)
  await expect
    .poll(() => tabs(page))
    .toMatchObject({
      active: 0,
      tabs: [{ href: '/search' }, { href: '/search' }],
    })
  await expect(page.getByRole('tab', { selected: true })).toHaveCount(1)
  await stillSameDocument(page)
})

test('switching tabs keeps the app shell and loads no new document', async ({
  page,
}) => {
  await start(page, '/tracks')
  await page.evaluate(
    "document.querySelector('.app-shell').dataset.workspaceHistory = 'kept'",
  )
  await newTab(page)
  await page.getByRole('tab', { name: 'Tracks' }).click()
  await at(page, '/tracks', 0)
  await page.goBack()
  await at(page, '/search', 1)
  await page.goForward()
  await at(page, '/tracks', 0)
  expect(
    await page.evaluate(
      "document.querySelector('.app-shell')?.dataset.workspaceHistory",
    ),
  ).toBe('kept')
  await stillSameDocument(page)
})

test('Back and Forward go through every page each tab showed, in order', async ({
  page,
}) => {
  await start(page, '/tracks')
  await open(page, '/tracks?q=rain')
  await open(page, '/jobs')
  await newTab(page)
  await open(page, '/albums?q=blue')
  const shown: [string, number][] = [
    ['/tracks', 0],
    ['/tracks?q=rain', 0],
    ['/jobs', 0],
    ['/search', 1],
    ['/albums?q=blue', 1],
  ]
  for (const [href, active] of shown.slice(0, -1).reverse()) {
    await page.goBack()
    await at(page, href, active)
  }
  for (const [href, active] of shown.slice(1)) {
    await page.goForward()
    await at(page, href, active)
  }
  await stillSameDocument(page)
})

test('Back out of the app and Forward into it again keeps every tab', async ({
  page,
}) => {
  await page.goto('data:text/html,<title>Before</title>')
  await start(page, '/tracks')
  await open(page, '/tracks?q=rain')
  await newTab(page)
  await open(page, '/films')
  while (!page.url().startsWith('data:')) {
    // Each page is stored on its tab before the next Back.
    const shown = new URL(page.url())
    await expect
      .poll(async () => {
        const { active, tabs: stored } = await tabs(page)
        return stored[active]?.href
      })
      .toBe(shown.pathname + shown.search)
    await page.goBack()
  }
  await page.goForward()
  await expect(page).toHaveURL(/\/tracks$/)
  await expect
    .poll(() => tabs(page))
    .toMatchObject({
      active: 0,
      // Back through tab 2's pages left it at its first.
      tabs: [{ browse: { tracks: 'q=rain' } }, { href: '/search' }],
    })
  await expect(page.getByRole('tab')).toHaveCount(2)
  while (!page.url().endsWith('/films')) await page.goForward()
  await at(page, '/films', 1)
})
