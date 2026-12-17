import { expect, test, type Page } from '@playwright/test'
import { z } from 'zod'
import {
  BrowseCountSchema,
  BrowseFilterSchema,
  BrowsePageSliceSchema,
} from '@repo/schemas/browse'
import { AlbumListItemSchema, FilmListItemSchema } from '@repo/schemas/media'
import { BrowseSelectionResultSchema } from '@repo/schemas/browse-selection'
import { RatingsSourcesPageSchema } from '@repo/schemas/ratings-explorer'
import { normalizeTagName } from '@repo/schemas/tags'
import { BrowserBrowseTimingSchema } from '@repo/schemas/performance'
import { applyFieldFilter, urlFilters } from './preview'
import {
  chooseRatingsView,
  closeRatingsOptions,
  expectRatingsView,
  openRatingsOptions,
  openScoring,
} from './browse-pages'

const slice = z.object({
  data: BrowsePageSliceSchema(
    z.union([AlbumListItemSchema, FilmListItemSchema]),
  ),
})
const count = z.object({ data: BrowseCountSchema })
const summary = z.object({ data: RatingsSourcesPageSchema })
const resolved = z.object({ data: BrowseSelectionResultSchema })

type Library = 'albums' | 'films'
const browseView = (page: Page, view: string) =>
  page
    .getByRole('group', { name: 'Browse views' })
    .getByRole('button', { name: `${view} view`, exact: true })
const column = (page: Page, label: string) =>
  page.getByRole('columnheader').filter({
    has: page.getByRole('button', { name: label, exact: true }),
  })
const rankRows = (page: Page, library: Library) =>
  page
    .getByRole('region', { name: `${library} table` })
    .locator('tr[data-item-index]')
const calculation = (page: Page) =>
  page.getByRole('complementary', { name: 'Rating calculation' })
const closeDetails = (page: Page) =>
  page.getByRole('button', { name: 'Close details', exact: true }).click()

function rankedRead(
  page: Page,
  library: Library,
  read: 'page' | 'count' = 'page',
  ifMatching: (params: URLSearchParams) => boolean = () => true,
) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      url.pathname === `/api/v1/${library}/browse-${read}` &&
      url.searchParams.has('ratings') &&
      ifMatching(url.searchParams)
    )
  })
}

function reportRead(page: Page, report: 'sources' | 'agreement' | 'compare') {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/v1/ratings/${report}` &&
      response.request().method() === 'POST',
  )
}

async function openRanking(page: Page, library: Library) {
  const [response] = await Promise.all([
    rankedRead(page, library),
    page.goto(`/${library}/ratings`),
  ])
  expect(response.ok()).toBe(true)
  await expect(rankRows(page, library).first()).toBeVisible()
  return slice.parse(await response.json()).data.items
}

test('a filter in Sources does not start the next Ranking timer or wait for its count', async ({
  page,
}) => {
  const samples: z.infer<typeof BrowserBrowseTimingSchema>[] = []
  await page.route('**/api/v1/performance/browse', async (route) => {
    const result = BrowserBrowseTimingSchema.safeParse(
      route.request().postDataJSON(),
    )
    if (result.success && result.data.screen === 'film-ratings')
      samples.push(result.data)
    await route.fulfill({ status: 204 })
  })
  await openRanking(page, 'films')
  await expect.poll(() => samples.length).toBeGreaterThan(0)
  const [before] = await Promise.all([
    reportRead(page, 'sources'),
    chooseRatingsView(page, 'Sources'),
  ])
  const histogram = summary
    .parse(await before.json())
    .data.histograms.find(({ dimension }) => dimension === 'score')
  if (!histogram) throw new Error('Expected the fixture score distribution')
  const index = histogram.bins.findIndex(({ count }) => count > 0)
  expect(index).toBeGreaterThanOrEqual(0)
  await Promise.all([
    reportRead(page, 'sources'),
    page
      .getByRole('group', { name: 'Score distribution', exact: true })
      .getByRole('button')
      .nth(index)
      .click(),
  ])
  const previous = samples.length
  let finishCount = () => {}
  const heldCount = new Promise<void>((resolve) => {
    finishCount = resolve
  })
  await page.route('**/api/v1/films/browse-count?*', async (route) => {
    await heldCount
    return route.continue()
  })
  // Exercise the slow-result phases without delaying the exact-count gate.
  await page.route('**/api/v1/films/browse-page?*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1200))
    return route.continue()
  })
  try {
    const [response] = await Promise.all([
      rankedRead(page, 'films'),
      chooseRatingsView(page, 'Ranking'),
    ])
    expect(response.ok()).toBe(true)
    await expect(rankRows(page, 'films').first()).toBeVisible()
    await expect.poll(() => samples.length).toBe(previous + 1)
    expect(samples.at(-1)).toMatchObject({
      action: 'open',
      outcome: 'rows',
      phases: { source: 'request' },
    })
  } finally {
    finishCount()
  }
})

for (const library of ['albums', 'films'] satisfies Library[]) {
  const singular = library === 'albums' ? 'Album' : 'Film'

  test(`${singular} identity, score and More in each Ratings layout`, async ({
    page,
    isMobile,
  }) => {
    const [item] = await openRanking(page, library)
    if (!item?.ratings || item.ratings.score === null)
      throw new Error('Expected a ranked fixture')
    const { title, id } = item
    await expect(browseView(page, 'Table')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(column(page, 'Score')).toHaveAttribute(
      'aria-sort',
      'descending',
    )
    for (const view of ['Table', 'List', 'Grid']) {
      await browseView(page, view).click()
      const region = page.getByRole('region', {
        name: `${library} ${view.toLowerCase()}`,
      })
      const row = region.locator('[data-item-index="0"]')
      const record = row.getByRole('link', { name: title, exact: true })
      await expect(record).toHaveAttribute(
        'data-workspace-href',
        `/${library}/${id}`,
      )
      await record.click()
      await expect(
        page.getByRole('heading', { name: title, exact: true }),
      ).toBeVisible()
      await expect(calculation(page)).toHaveCount(0)
      await closeDetails(page)

      const artwork = row.locator('a.browse-art-link, a.browse-thumb-link')
      await artwork.click()
      await expect(
        page.getByRole('heading', { name: title, exact: true }),
      ).toBeVisible()
      await closeDetails(page)

      const score = row.getByRole('button', {
        name: `Combined score calculation for ${title}`,
      })
      await expect(score).toHaveText(String(Math.round(item.ratings.score)))
      await score.click()
      await expect(
        calculation(page).getByRole('heading', {
          name: 'How the score is worked out',
        }),
      ).toBeVisible()
      if (view === 'Table') {
        await calculation(page)
          .getByRole('link', { name: 'Sources', exact: true })
          .click()
        await expect(page).toHaveURL(
          (url) =>
            url.searchParams.get('inspect')?.includes('tab=sources') === true,
        )
        await expect(
          page.getByRole('heading', { name: title, exact: true }),
        ).toBeVisible()
        await closeDetails(page)
        await expect(calculation(page)).toBeVisible()
      }
      await page
        .getByRole('button', { name: 'Close calculation', exact: true })
        .click()
      await expect(record).toBeVisible()

      await row.hover()
      await row.getByRole('button', { name: /More actions/ }).click()
      const menu = page
        .getByRole('menu')
        .filter({ has: page.getByRole('menuitem', { name: 'Open details' }) })
      await expect(
        menu.getByRole('menuitem', { name: 'Add to playlist…' }),
      ).toBeVisible()
      await menu.getByRole('menuitem', { name: 'Open details' }).click()
      await expect(
        page.getByRole('heading', { name: title, exact: true }),
      ).toBeVisible()
      await closeDetails(page)

      if (view === 'List' && !isMobile) {
        const headings = region.locator('.ds-listhead')
        await expect(headings).toContainText('Score')
        await expect(headings).toContainText(
          library === 'albums' ? 'Scrobbles' : 'Runtime',
        )
        await expect(headings).toContainText('Added')
      }
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true)
  })

  test(`${singular} Browse narrowing and score histogram use the same cohort`, async ({
    page,
  }) => {
    const ranked = await openRanking(page, library)
    const fixture = ranked.find(
      (item) => item.tags.length && item.ratings?.score != null,
    )
    const tag = fixture?.tags[0]?.name
    if (!fixture || !tag)
      throw new Error('Expected a ranked fixture with a tag')
    // Finish Ranking's lower-priority count before observing requests in Sources.
    const [filtered, filteredCount] = await Promise.all([
      rankedRead(page, library),
      rankedRead(page, library, 'count', (params) =>
        Boolean(params.get('filters')?.includes('"genre"')),
      ),
      applyFieldFilter(page, tag, `Tags: ${tag}`),
    ])
    expect(filtered.ok()).toBe(true)
    expect(filteredCount.ok()).toBe(true)
    const filters = z.array(BrowseFilterSchema).parse(urlFilters(page))
    expect(filters).toHaveLength(1)
    expect(filters[0]?.field).toBe('genre')
    expect(normalizeTagName(filters[0]?.value ?? '')).toBe(
      normalizeTagName(tag),
    )
    const items = slice.parse(await filtered.json()).data.items
    expect(items.find(({ id }) => id === fixture.id)?.ratings?.score).toBe(
      fixture.ratings?.score,
    )
    expect(items.every((item) => item.ratings?.score != null)).toBe(true)

    const rankingRequests: string[] = []
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (path.startsWith(`/api/v1/${library}/browse-`))
        rankingRequests.push(path)
    })
    const [before] = await Promise.all([
      reportRead(page, 'sources'),
      chooseRatingsView(page, 'Sources'),
    ])
    expect(before.ok()).toBe(true)
    const sources = summary.parse(await before.json()).data
    const histogram = sources.histograms.find(
      ({ dimension }) => dimension === 'score',
    )
    if (!histogram) throw new Error('Missing score histogram')
    const first = histogram.bins.findIndex(({ count }) => count > 0)
    expect(first).toBeGreaterThanOrEqual(0)
    const second = first === histogram.bins.length - 1 ? first - 1 : first + 1
    const low = Math.min(first, second)
    const high = Math.max(first, second)
    const bars = page
      .getByRole('group', { name: 'Score distribution' })
      .getByRole('button')
    for (const index of [first, second]) {
      const [changed] = await Promise.all([
        reportRead(page, 'sources'),
        bars.nth(index).click(),
      ])
      expect(changed.ok()).toBe(true)
      await expect(bars.nth(index)).toHaveAttribute('aria-pressed', 'true')
    }
    expect(rankingRequests).toEqual([])
    const [after] = await Promise.all([
      rankedRead(page, library, 'count'),
      chooseRatingsView(page, 'Ranking'),
    ])
    expect(after.ok()).toBe(true)
    expect(count.parse(await after.json()).data.totalCount).toBe(
      histogram.bins
        .slice(low, high + 1)
        .reduce((sum, bin) => sum + bin.count, 0),
    )
    expect(urlFilters(page)).toEqual(filters)
    await page.getByRole('button', { name: /^Clear Score / }).click()
    await expect(
      page.getByRole('button', { name: /^Clear Score / }),
    ).toHaveCount(0)
    await page.reload()
    await expect(rankRows(page, library).first()).toBeVisible()
    expect(urlFilters(page)).toEqual(filters)
  })
}

test('Rating sort, column selection and unscored rows use the Browse controls', async ({
  page,
}) => {
  await openRanking(page, 'films')
  const reads: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (
      url.pathname === '/api/v1/films/browse-page' &&
      url.searchParams.has('ratings')
    )
      reads.push(url.href)
  })
  // Source values, Adjusted 0–100 and Hide without a score are in Options.
  const display = async (name: 'Adjusted 0–100' | 'Source values') =>
    (await openRatingsOptions(page)).getByRole('button', { name, exact: true })
  const adjustedDisplay = await display('Adjusted 0–100')
  await adjustedDisplay.click()
  await expect(adjustedDisplay).toHaveAttribute('aria-pressed', 'true')
  const sourceDisplay = await display('Source values')
  await sourceDisplay.click()
  await expect(sourceDisplay).toHaveAttribute('aria-pressed', 'true')
  expect(reads).toHaveLength(0)
  await closeRatingsOptions(page)
  const filtersButton = page.getByRole('button', {
    name: /filters, columns and grid size/i,
  })
  await filtersButton.click()
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await drawer.getByText('Columns', { exact: true }).click()
  await drawer.getByRole('checkbox', { name: 'Rank', exact: true }).check()
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(column(page, '#')).toBeVisible()

  const [native] = await Promise.all([
    rankedRead(page, 'films'),
    column(page, 'IMDb').getByRole('button').click(),
  ])
  expect(native.ok()).toBe(true)
  expect(new URL(native.url()).searchParams.get('sortBy')).toBe(
    'ratingImdbValue',
  )
  const adjustedAgain = await display('Adjusted 0–100')
  const [adjusted] = await Promise.all([
    rankedRead(page, 'films'),
    adjustedAgain.click(),
  ])
  expect(adjusted.ok()).toBe(true)
  expect(new URL(adjusted.url()).searchParams.get('ratings')).toContain(
    '"adjustedSort":true',
  )

  const [unhidden] = await Promise.all([
    rankedRead(
      page,
      'films',
      'count',
      (params) =>
        params.get('ratings')?.includes('"scoredOnly":false') === true,
    ),
    openRatingsOptions(page).then((options) =>
      options
        .getByRole('checkbox', { name: /Hide .*without a score/ })
        .uncheck(),
    ),
  ])
  expect(unhidden.ok()).toBe(true)
  const counts = count.parse(await unhidden.json()).data
  expect(counts.unscored).toBeGreaterThan(0)
  expect(counts.totalCount).toBe(counts.unfilteredCount)
})

test('Agreement and Compare separate record links from scores and return to Ranking for Browse layout controls', async ({
  page,
}) => {
  await openRanking(page, 'films')
  for (const [report, reportName, regionName] of [
    ['agreement', 'Agreement', 'Rating agreement'],
    ['compare', 'Compare', 'Rating comparison'],
  ] satisfies ['agreement' | 'compare', 'Agreement' | 'Compare', string][]) {
    const [response] = await Promise.all([
      reportRead(page, report),
      chooseRatingsView(page, reportName),
    ])
    expect(response.ok()).toBe(true)
    const table = page.getByRole('region', { name: regionName, exact: true })
    const calculationButton = page.getByRole('button', {
      name: /^Rating calculation for/,
    })
    const row = table
      .getByRole('row')
      .filter({ has: calculationButton })
      .first()
    const score = row.getByRole('button', { name: /^Rating calculation for/ })
    const film = row.getByRole('link').first()
    const title = await film.textContent()
    if (!title) throw new Error('Expected a title in the evidence table')
    await score.click()
    await expect(
      calculation(page).getByRole('heading', { name: title, exact: true }),
    ).toBeVisible()
    await page
      .getByRole('button', { name: 'Close calculation', exact: true })
      .click()
    await film.click()
    await expect(
      page.getByRole('heading', { name: title, exact: true }),
    ).toBeVisible()
    await closeDetails(page)
    await expectRatingsView(page, reportName)
  }
  await browseView(page, 'List').click()
  await expectRatingsView(page, 'Ranking')
  await expect(
    page.getByRole('region', { name: 'films list', exact: true }),
  ).toBeVisible()
  await chooseRatingsView(page, 'Compare')
  await page
    .getByRole('button', { name: 'Sort ascending', exact: true })
    .click()
  await expectRatingsView(page, 'Ranking')
  expect(new URL(page.url()).searchParams.get('direction')).toBe('asc')
})

test('Ratings scoring and layouts are remembered separately from each library and Browse', async ({
  page,
}) => {
  await openRanking(page, 'films')
  const closeScoring = page.getByRole('button', {
    name: 'Close scoring',
    exact: true,
  })
  const scale = page.getByRole('button', { name: 'Scale only', exact: true })
  const percentile = page.getByRole('button', {
    name: 'Percentile',
    exact: true,
  })
  await openScoring(page)
  await expect(percentile).toHaveAttribute('aria-pressed', 'true')
  const [changed] = await Promise.all([
    rankedRead(page, 'films'),
    scale.click(),
  ])
  expect(changed.ok()).toBe(true)
  expect(new URL(changed.url()).searchParams.get('ratings')).toContain(
    '"normalization":"scale"',
  )
  await closeScoring.click()
  await browseView(page, 'List').click()
  await page.goto('/films')
  await expect(browseView(page, 'Grid')).toHaveAttribute('aria-pressed', 'true')
  await openRanking(page, 'albums')
  await expect(browseView(page, 'Table')).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await openScoring(page)
  await expect(percentile).toHaveAttribute('aria-pressed', 'true')
  await page.goto('/films/ratings')
  await expect(browseView(page, 'List')).toHaveAttribute('aria-pressed', 'true')
  await openScoring(page)
  await expect(scale).toHaveAttribute('aria-pressed', 'true')
})

test('album Ratings jump to a row and resolve ranged and matching selections in score order', async ({
  page,
  isMobile,
}) => {
  const items = await openRanking(page, 'albums')
  await expect(page.getByText(/^Rows 1–\d+ of \d+$/)).toBeVisible()
  await page.getByRole('button', { name: 'Go to row', exact: true }).click()
  const jump = page.getByRole('dialog', { name: 'Go to row' })
  await jump.getByRole('spinbutton', { name: 'Row number' }).fill('2')
  await jump.getByRole('button', { name: 'Go to row' }).click()
  const rows = rankRows(page, 'albums')
  const target = rows.nth(1).getByRole('checkbox')
  await expect(target).toBeFocused()
  await rows.first().getByRole('checkbox').check()
  if (isMobile)
    await page
      .getByRole('button', { name: 'Select range', exact: true })
      .click()
  const [response] = await Promise.all([
    page.waitForResponse((entry) =>
      entry.url().endsWith('/browse-selection/resolve'),
    ),
    target.click(isMobile ? {} : { modifiers: ['Shift'] }),
  ])
  expect(response.ok()).toBe(true)
  const { ids } = resolved.parse(await response.json()).data
  expect(ids).toEqual(items.slice(0, 2).map(({ id }) => id))
  await page.getByRole('button', { name: '2 selected', exact: true }).click()
  await page
    .getByRole('dialog', { name: '2 selected' })
    .getByRole('button', { name: 'Close', exact: true })
    .click()
  await expect(
    page.getByRole('button', { name: 'Merge', exact: true }),
  ).toBeEnabled()
  await expect(
    page.getByRole('button', { name: 'Add to playlist', exact: true }),
  ).toBeEnabled()
  await page
    .getByRole('button', { name: 'Clear selection', exact: true })
    .click()
  const [all] = await Promise.all([
    page.waitForResponse((entry) =>
      entry.url().endsWith('/browse-selection/resolve'),
    ),
    page
      .getByRole('button', { name: 'Select all matching', exact: true })
      .click(),
  ])
  expect(all.ok()).toBe(true)
  expect(resolved.parse(await all.json()).data.ids).toEqual(
    items.map(({ id }) => id),
  )
  await expect(
    page.getByRole('button', { name: `${items.length} selected`, exact: true }),
  ).toBeVisible()
})
