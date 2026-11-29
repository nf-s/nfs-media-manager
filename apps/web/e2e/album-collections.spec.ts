import { expect, test, type Locator, type Page } from '@playwright/test'

const fixtureId = 'synthetic-album-collection'
const jobId = 'synthetic-collection-scan'
const count = 600
const date = '2025-01-01T00:00:00.000Z'
const collection = (index: number) => ({
  id: index === 0 ? fixtureId : `collection-${index}`,
  name: `Collection ${String(index + 1).padStart(3, '0')}`,
  albumCount: count,
  createdAt: date,
  sourceLinks: [],
})
const album = (index: number) => ({
  id: `synthetic-member-${index}`,
  title: `Album ${String(index + 1).padStart(3, '0')}`,
  position: index + 1,
  artworkUrl: null,
  releaseDate: null,
  source: null,
  dateAdded: null,
  artists: ['Fixture Artist'],
  durationSec: null,
})
const film = (index: number) => ({
  ...album(index),
  id: `synthetic-film-${index}`,
  title: `Film ${String(index + 1).padStart(3, '0')}`,
  runtimeMinutes: null,
  watched: false,
})

function response<T>(data: T) {
  return { statusCode: 200, message: 'OK', data }
}

async function collectionFixture(page: Page) {
  const requestedPages = new Set<number>()
  const submissions: unknown[] = []
  await page.route(
    '**/api/v1/{album-collections,collections}/**',
    async (route) => {
      const url = new URL(route.request().url())
      const last = url.pathname.split('/').at(-1)
      const films = url.pathname.startsWith('/api/v1/collections/')
      if (last === 'browse-count')
        return route.fulfill({ json: response({ totalCount: count }) })

      if (last === 'scan') {
        if (route.request().method() === 'GET')
          return route.fulfill({
            json: response({
              providers: [{ id: 'fixture', label: 'Fixture Provider' }],
            }),
          })
        submissions.push(route.request().postDataJSON())
        return submissions.length === 1
          ? route.fulfill({
              status: 503,
              json: { statusCode: 503, message: 'Fixture queue unavailable.' },
            })
          : route.fulfill({ json: response({ jobId }) })
      }

      const pageNumber = Number(url.searchParams.get('page') ?? 1)
      const size = Number(url.searchParams.get('size') ?? 100)
      const start = (pageNumber - 1) * size
      const length = Math.max(0, Math.min(size, count - start))

      if (last === 'browse-page')
        return route.fulfill({
          json: response({
            items: Array.from({ length }, (_, offset) =>
              collection(start + offset),
            ),
            page: pageNumber,
            size,
            hasMore: start + length < count,
          }),
        })

      if (last !== fixtureId) return route.fallback()
      if (url.searchParams.get('includeSources') === 'false')
        requestedPages.add(pageNumber)
      return route.fulfill({
        json: response({
          ...collection(0),
          ...(films ? { filmCount: count } : {}),
          items: {
            items: Array.from({ length }, (_, offset) =>
              (films ? film : album)(start + offset),
            ),
            page: pageNumber,
            size,
            pageCount: Math.ceil(count / size),
            totalCount: count,
          },
        }),
      })
    },
  )
  return { requestedPages, submissions }
}

async function jumpToEnd(region: Locator) {
  await region.evaluate((element) =>
    element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }),
  )
}

test('the collection directory and drawer scroll within their own viewports', async ({
  page,
}) => {
  const { requestedPages } = await collectionFixture(page)
  await page.goto('/collections?mediaType=album')
  const directory = page.getByRole('region', {
    name: 'Album collections',
    exact: true,
  })
  const first = directory.getByRole('link', { name: 'Collection 001' })
  await expect(first).toBeVisible()
  await directory.press('End')
  await expect(
    directory.getByRole('link', { name: 'Collection 600' }),
  ).toBeVisible()
  await directory.press('Home')
  await first.click()

  const members = page.getByRole('region', {
    name: 'Collection albums',
    exact: true,
  })
  await expect(members.getByRole('link', { name: 'Album 001' })).toBeVisible()
  await jumpToEnd(members)
  const last = members.getByRole('link', { name: 'Album 600' })
  await expect(last).toBeVisible()
  expect(requestedPages.has(3)).toBe(false)
  const end = await members.evaluate((el) => el.scrollTop)
  expect(end).toBeGreaterThan(0)
  await last.click()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(last).toBeVisible()
  await expect
    .poll(() => members.evaluate((el) => el.scrollTop))
    .toBeGreaterThanOrEqual(end - 2)
})

for (const view of ['grid', 'list', 'table']) {
  test(`standalone collection ${view} loads distant members on scroll`, async ({
    page,
  }) => {
    const { requestedPages } = await collectionFixture(page)
    await page.goto(`/collections/${fixtureId}?mediaType=album&view=${view}`)
    const members = page.getByRole('region', {
      name: 'Collection albums',
      exact: true,
    })
    await expect(members.getByRole('link', { name: 'Album 001' })).toBeVisible()
    await jumpToEnd(members)
    await expect(members.getByRole('link', { name: 'Album 600' })).toBeVisible()
    expect(requestedPages.has(3)).toBe(false)
    expect(await members.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    if (view === 'table') {
      const header = members.getByRole('columnheader').first()
      await expect(header).toBeInViewport()
      const headerBox = await header.boundingBox()
      const membersBox = await members.boundingBox()
      expect(Math.abs((headerBox?.y ?? 0) - (membersBox?.y ?? 0))).toBeLessThan(
        2,
      )
      const width = await members.evaluate((element) => ({
        viewport: element.clientWidth,
        scroll: element.scrollWidth,
      }))
      if (width.scroll > width.viewport) {
        await members.evaluate((element) =>
          element.scrollTo({ left: element.scrollWidth, behavior: 'instant' }),
        )
        expect(
          await members.evaluate((element) => element.scrollLeft),
        ).toBeGreaterThan(0)
      }
    }
  })
}

test('film collection Grid uses the same member viewport', async ({ page }) => {
  const { requestedPages } = await collectionFixture(page)
  await page.goto(`/collections/${fixtureId}?mediaType=film&view=grid`)
  const members = page.getByRole('region', {
    name: 'Collection films',
    exact: true,
  })
  await expect(members.getByRole('link', { name: 'Film 001' })).toBeVisible()
  await jumpToEnd(members)
  await expect(members.getByRole('link', { name: 'Film 600' })).toBeVisible()
  expect(requestedPages.has(3)).toBe(false)
  await expect(
    page.getByRole('button', { name: 'Scan collection', exact: true }),
  ).toHaveCount(0)
})

test('collection scan shows a queue error and links to the queued job on retry', async ({
  page,
}) => {
  const { submissions } = await collectionFixture(page)
  await page.goto(`/collections/${fixtureId}?mediaType=album`)
  const scan = page.getByRole('button', {
    name: 'Scan collection',
    exact: true,
  })
  await scan.click()
  await page.getByRole('menuitem', { name: 'Fixture Provider' }).click()
  await expect(
    page.getByRole('alert').getByText('Fixture queue unavailable.'),
  ).toBeVisible()
  await scan.click()
  await page.getByRole('menuitem', { name: 'Fixture Provider' }).click()
  await expect(page.getByText('Collection scan queued.')).toBeVisible()
  const open = page.getByRole('link', { name: 'Open job', exact: true })
  await expect(open).toHaveAttribute('data-workspace-href', `/jobs/${jobId}`)
  await expect(open).toHaveAttribute('href', new RegExp(`inspect=.*${jobId}`))
  expect(submissions).toEqual([
    { provider: 'fixture' },
    { provider: 'fixture' },
  ])
})
