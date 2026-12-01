import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  QueueAlbumCollectionSpotifyJobsSchema,
  type QueueAlbumCollectionSpotifyJobs,
} from '@repo/schemas/album-collections'

const fixtureId = 'synthetic-album-collection'
const jobId = 'synthetic-collection-scan'
const count = 600
const date = '2025-01-01T00:00:00.000Z'
const sources = [
  {
    provider: 'fixture',
    providerLabel: 'Fixture Provider',
    name: 'Fixture Collection',
    url: 'https://fixture.invalid/collection',
  },
  {
    provider: 'unverified',
    providerLabel: 'Other Source',
    name: 'Other Collection',
    url: 'https://fixture.invalid/other-collection',
  },
]

test('saved collection sources and series types work across the directory and detail', async ({
  page,
}) => {
  await page.goto('/collections?mediaType=album')
  const table = page.getByRole('table', { name: 'Album collections' })
  const core = table.getByRole('link', { name: 'Harbour Sessions Series' })
  const live = table.getByRole('link', { name: 'Lantern Sessions Series' })
  const filters = page.getByRole('button', {
    name: /^Filters, columns and grid size/,
  })
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await expect(core).toBeVisible()
  await expect(live).toBeVisible()
  await expect(
    page.getByRole('link', { name: 'MusicBrainz series catalogue' }),
  ).toHaveAttribute('href', '/collections/musicbrainz-series')

  await filters.click()
  await drawer.getByText('Source', { exact: true }).click()
  await drawer.getByRole('checkbox', { name: 'MusicBrainz Core' }).check()
  await drawer.getByText('Series type', { exact: true }).click()
  await drawer
    .getByRole('combobox', { name: 'Series type' })
    .selectOption('Release group series')
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(core).toBeVisible()
  await expect(live).toHaveCount(0)
  await expect(page.getByText('1 collection', { exact: true })).toBeVisible()
  await page.reload()
  await expect(core).toBeVisible()
  await expect(live).toHaveCount(0)
  await expect(
    page.getByRole('button', { name: 'Remove MusicBrainz Core source filter' }),
  ).toBeVisible()

  await core.click()
  await expect(
    page.getByRole('link', {
      name: 'Open on MusicBrainz Core: Harbour Sessions Series (opens in a new tab)',
    }),
  ).toBeVisible()
  await expect(
    page
      .getByRole('link', { name: 'Release group series', exact: true })
      .last(),
  ).toHaveAttribute(
    'href',
    '/collections/musicbrainz-series/11111111-1111-4111-8111-111111111101',
  )

  await page.goto('/collections?mediaType=album')
  const search = page.getByRole('searchbox', { name: 'Search collections' })
  await search.fill('MusicBrainz live')
  await expect(live).toBeVisible()
  await expect(core).toHaveCount(0)
  await expect(page.getByText('1 collection', { exact: true })).toBeVisible()
  await page.reload()
  await expect(search).toHaveValue('MusicBrainz live')
  await expect(live).toBeVisible()
  await expect(core).toHaveCount(0)
})

test('Film Collections can be filtered by their saved sources', async ({
  page,
}) => {
  await page.goto('/collections?mediaType=film&libraryScope=all')
  const table = page.getByRole('table', { name: 'Film collections' })
  await expect(table.getByRole('row').nth(1)).toBeVisible()
  await page
    .getByRole('button', { name: /^Filters, columns and grid size/ })
    .click()
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await drawer.getByText('Source', { exact: true }).click()
  await drawer.getByRole('checkbox', { name: 'TMDb' }).check()
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(table.getByRole('row').nth(1)).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Remove TMDb source filter' }),
  ).toBeVisible()
  await page.reload()
  await expect(
    page.getByRole('button', { name: 'Remove TMDb source filter' }),
  ).toBeVisible()
  await expect(table.getByRole('row').nth(1)).toBeVisible()
})

test('a saved collection opens the complete ranked source roster and can undo an inferred match', async ({
  page,
}) => {
  const series = '11111111-1111-4111-8111-111111111101'
  const sourceAlbum = '11111111-1111-4111-8111-111111111110'
  const requestedPages: number[] = []
  let undone = false
  await page.route(
    `**/api/v1/musicbrainz-core/series/${series}/members/count`,
    (route) => route.fulfill({ json: response({ total: 51 }) }),
  )
  await page.route(
    `**/api/v1/musicbrainz-core/series/${series}/members?page=*`,
    (route) => {
      const number = Number(
        new URL(route.request().url()).searchParams.get('page'),
      )
      requestedPages.push(number)
      const member = {
        relationId: 1,
        entityType: 'release_group',
        id: sourceAlbum,
        title: 'Synthetic Source Album',
        artist: 'The Lantern Choir feat. Studio Quartet',
        number: '2a',
        sourceOrder: 1,
        ended: false,
        savedAlbumId: undone ? null : 'synthetic-saved-album',
        matchId: undone ? null : 'fixture-match',
        ...(!undone && { matchReason: 'Unique title and credited artist.' }),
      }
      return route.fulfill({
        json: response({
          seriesId: series,
          total: 51,
          page: number,
          pageSize: 50,
          revision: 'fixture',
          snapshotDate: '2026-01-01',
          members:
            number === 1
              ? [
                  member,
                  ...Array.from({ length: 49 }, (_, index) => ({
                    ...member,
                    relationId: index + 2,
                    title: `Source album ${index + 2}`,
                    savedAlbumId: null,
                    matchId: null,
                    matchReason: undefined,
                  })),
                ]
              : [
                  {
                    ...member,
                    relationId: 51,
                    entityType: 'recording',
                    title: 'Final source recording',
                    number: '51',
                    savedAlbumId: null,
                    matchId: null,
                    matchReason: undefined,
                  },
                ],
        }),
      })
    },
  )
  await page.route(
    '**/api/v1/musicbrainz-series-matches/fixture-match/undo',
    (route) => {
      expect(route.request().method()).toBe('POST')
      undone = true
      return route.fulfill({ json: response({ undone: true }) })
    },
  )

  await page.goto('/collections?mediaType=album&libraryScope=all')
  await page
    .getByRole('link', { name: 'Harbour Sessions Series', exact: true })
    .click()
  const sourceList = page.getByRole('link', {
    name: 'View complete source list (51 entries)',
  })
  await expect(page.getByText('1 linked album', { exact: true })).toBeVisible()
  await expect(sourceList).toBeVisible()
  expect(requestedPages).toEqual([])
  await sourceList.click()
  await expect(page.getByText('51 entries', { exact: true })).toBeVisible()
  const table = page.getByRole('table', { name: 'MusicBrainz source entries' })
  const row = table
    .getByRole('row')
    .filter({ hasText: 'Synthetic Source Album' })
  await expect(row.getByText('2a', { exact: true })).toBeVisible()
  await expect(
    row.getByText('The Lantern Choir feat. Studio Quartet'),
  ).toBeVisible()
  await expect(
    row.getByRole('link', { name: 'Synthetic Source Album' }),
  ).toHaveAttribute(
    'href',
    `https://musicbrainz.org/release-group/${sourceAlbum}`,
  )
  await expect(
    row.getByRole('link', { name: 'Open linked album' }),
  ).toHaveAttribute('href', '/albums/synthetic-saved-album')
  await expect(row.getByText('Unique title and credited artist.')).toBeVisible()
  await row.getByRole('button', { name: 'Undo match' }).click()
  await expect(row.getByText('Match open')).toBeVisible()
  await expect(
    row.getByRole('link', { name: 'Synthetic Source Album' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(
    table.getByRole('link', { name: 'Final source recording' }),
  ).toHaveAttribute('href', `https://musicbrainz.org/recording/${sourceAlbum}`)
  await expect(page.getByText('Page 2 of 2')).toBeVisible()
  await page.reload()
  await expect(page.getByText('Page 2 of 2')).toBeVisible()
  await page.getByRole('button', { name: 'Previous', exact: true }).click()
  await expect(row.getByText('Match open')).toBeVisible()
})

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
  const lookups: QueueAlbumCollectionSpotifyJobs[] = []
  const unexpectedProviderRequests: string[] = []
  await page.route(
    /^https:\/\/(?:[^/]+\.)?(?:spotify\.com|fixture\.invalid)\//,
    (route) => {
      unexpectedProviderRequests.push(new URL(route.request().url()).hostname)
      return route.abort()
    },
  )
  await page.route('**/api/v1/{jobs,spotify}/**', (route) => {
    const request = route.request()
    if (request.method() === 'GET' || request.method() === 'OPTIONS')
      return route.fallback()
    unexpectedProviderRequests.push(new URL(request.url()).pathname)
    return route.abort()
  })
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

      if (last === 'spotify-jobs' && route.request().method() === 'POST') {
        expect(url.pathname).toBe(
          `/api/v1/album-collections/${fixtureId}/spotify-jobs`,
        )
        const lookup = QueueAlbumCollectionSpotifyJobsSchema.parse(
          route.request().postDataJSON(),
        )
        lookups.push(lookup)
        return route.fulfill({
          json: response({
            batchId: lookup.batchId,
            queued: lookup.expectedCount,
            skipped: 0,
            warnings: [],
          }),
        })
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
      const includeSources = url.searchParams.get('includeSources') === 'true'
      if (!includeSources) requestedPages.add(pageNumber)
      const query = url.searchParams.get('q')?.toLowerCase()
      const missing = url.searchParams.get('spotifyLink') === 'missing'
      const scope = url.searchParams.get('libraryScope')
      // Album 001 has a confirmed link. Album 002 has a rejected link, so
      // it remains eligible along with albums without a saved link.
      const matches = Array.from({ length: count }, (_, index) => index).filter(
        (index) =>
          (films || !missing || index !== 0) &&
          (scope !== 'outside' || index % 2 === 1) &&
          (!query ||
            (films ? film : album)(index).title.toLowerCase().includes(query)),
      )
      return route.fulfill({
        json: response({
          ...collection(0),
          ...(films ? { filmCount: count } : {}),
          ...(includeSources && !films ? { sourceLinks: sources } : {}),
          items: {
            items: matches.slice(start, start + size).map(films ? film : album),
            page: pageNumber,
            size,
            pageCount: Math.ceil(matches.length / size),
            totalCount: matches.length,
          },
        }),
      })
    },
  )
  return { requestedPages, submissions, lookups, unexpectedProviderRequests }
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
  await directory.evaluate((element) =>
    element.scrollTo({ top: 0, behavior: 'instant' }),
  )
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
      await expect
        .poll(() =>
          members.evaluate((element) => {
            const firstHeader = element.querySelector('th')
            return firstHeader
              ? Math.abs(
                  firstHeader.getBoundingClientRect().top -
                    element.getBoundingClientRect().top,
                )
              : Infinity
          }),
        )
        .toBeLessThan(2)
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
    page.getByRole('button', { name: /^(?:Scan|Scrape) collection/ }),
  ).toHaveCount(0)
})

test('only the verified collection source can be scraped and a queue failure can be retried', async ({
  page,
}) => {
  const { submissions, lookups, unexpectedProviderRequests } =
    await collectionFixture(page)
  await page.goto(`/collections/${fixtureId}?mediaType=album`)
  await expect(page.getByRole('link', { name: 'Album 001' })).toBeVisible()
  await expect(
    page.getByRole('button', { name: /^(?:Scan|Scrape) collection/ }),
  ).toHaveCount(0)
  await page.getByRole('tab', { name: 'Sources' }).click()
  const scan = page.getByRole('button', {
    name: 'Scrape collection with Fixture Provider',
    exact: true,
  })
  await expect(scan).toBeVisible()
  await expect(page.getByText('Other Source', { exact: true })).toBeVisible()
  await expect(
    page.getByRole('button', { name: /^Scrape collection/ }),
  ).toHaveCount(1)
  expect(submissions).toEqual([])
  expect(lookups).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])

  await scan.click()
  await expect(
    page.getByRole('alert').getByText('Fixture queue unavailable.'),
  ).toBeVisible()
  await scan.click()
  await expect(page.getByText('Collection scan queued.')).toBeVisible()
  const open = page.getByRole('link', { name: 'Open job', exact: true })
  await expect(open).toHaveAttribute('data-workspace-href', `/jobs/${jobId}`)
  await expect(open).toHaveAttribute('href', new RegExp(`inspect=.*${jobId}`))
  await open.click()
  await expect(page).toHaveURL(new RegExp(`inspect=.*${jobId}`))
  expect(submissions).toEqual([
    { provider: 'fixture' },
    { provider: 'fixture' },
  ])
  expect(lookups).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])
})

test('the missing Spotify link filter permits a single album lookup and reports its batch', async ({
  page,
}) => {
  const { submissions, lookups, unexpectedProviderRequests } =
    await collectionFixture(page)
  await page.goto(`/collections/${fixtureId}?mediaType=album&view=grid`)
  const members = page.getByRole('region', {
    name: 'Collection albums',
    exact: true,
  })
  await expect(members.getByRole('link', { name: 'Album 001' })).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Select all matching' }),
  ).toHaveCount(0)
  await page.getByRole('button', { name: /^Filters(?:,|$)/ }).click()
  const filters = page.getByRole('dialog', { name: 'Filters and view' })
  await filters.getByText('Spotify link', { exact: true }).click()
  await filters
    .getByRole('checkbox', { name: 'No confirmed Spotify link' })
    .check()
  await filters.getByRole('button', { name: 'Close filters' }).click()
  await expect(page).toHaveURL(/spotifyLink=missing/)
  await expect(members.getByRole('link', { name: 'Album 001' })).toHaveCount(0)
  const rejected = members.getByRole('checkbox', { name: 'Select Album 002' })
  await rejected.check()
  await expect(page.getByText(/^1 selected of 599\b/)).toBeVisible()
  expect(submissions).toEqual([])
  expect(lookups).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])

  await page.getByRole('button', { name: 'Look up on Spotify' }).click()
  const receipt = page.getByRole('link', { name: 'View lookup jobs' })
  await expect(receipt).toBeVisible()
  await expect(
    page.getByText('Spotify album lookups: 1 queued · 0 skipped.'),
  ).toBeVisible()
  expect(lookups).toEqual([
    {
      query: {},
      selection: { kind: 'explicit', ids: [album(1).id] },
      expectedCount: 1,
      confirmBroadRun: false,
      batchId: expect.any(String),
    },
  ])
  await expect(receipt).toHaveAttribute(
    'href',
    new RegExp(`batchId=${lookups[0]?.batchId}`),
  )
  expect(submissions).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])
})

test('scoped select-all keeps unloaded albums and exclusions and waits for confirmation', async ({
  page,
}) => {
  const { requestedPages, submissions, lookups, unexpectedProviderRequests } =
    await collectionFixture(page)
  await page.goto(
    `/collections/${fixtureId}?mediaType=album&view=list&libraryScope=outside&spotifyLink=missing`,
  )
  const members = page.getByRole('region', {
    name: 'Collection albums',
    exact: true,
  })
  const rejected = members.getByRole('checkbox', { name: 'Select Album 002' })
  await expect(rejected).toBeVisible()
  await page.getByRole('button', { name: 'Select all matching' }).click()
  await expect(rejected).toBeChecked()
  await expect(page.getByText(/^300 selected of 300\b/)).toBeVisible()
  await rejected.uncheck()
  await expect(page.getByText(/^299 selected of 300\b/)).toBeVisible()
  expect(requestedPages.has(3)).toBe(false)

  await page.getByRole('button', { name: 'Table view', exact: true }).click()
  await expect(
    members.getByRole('table', { name: 'Collection albums' }),
  ).toBeVisible()
  await expect(rejected).not.toBeChecked()
  await jumpToEnd(members)
  await expect(
    members.getByRole('checkbox', { name: 'Select Album 600' }),
  ).toBeChecked()
  expect(
    await members.evaluate((element) => element.scrollTop),
  ).toBeGreaterThan(0)
  await expect(page.getByText(/^299 selected of 300\b/)).toBeVisible()
  expect(submissions).toEqual([])
  expect(lookups).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])

  await page.getByRole('button', { name: 'Look up on Spotify' }).click()
  const dialog = page.getByRole('dialog', {
    name: 'Look up 299 albums on Spotify?',
  })
  const confirm = dialog.getByRole('button', { name: 'Queue lookups' })
  await expect(confirm).toBeVisible()
  expect(lookups).toEqual([])
  await confirm.click()
  await expect(
    page.getByRole('link', { name: 'View lookup jobs' }),
  ).toBeVisible()
  expect(lookups).toEqual([
    {
      query: { libraryScope: 'outside' },
      selection: { kind: 'matching', excludedIds: [album(1).id] },
      expectedCount: 299,
      confirmBroadRun: true,
      batchId: expect.any(String),
    },
  ])
  expect(submissions).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])
})
