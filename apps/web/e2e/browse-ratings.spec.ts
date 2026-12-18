import { expect, test, type Page } from '@playwright/test'
import { z } from 'zod'
import { BrowseSelectionMatchRequestSchema } from '@repo/schemas/browse-selection'
import { RatingsSourcesPageSchema } from '@repo/schemas/ratings-explorer'
import { applyFieldFilter, selectRows } from './preview'
import {
  chooseRatingsView,
  closeRatingsOptions,
  goToLibraryPage,
  openRatingsOptions,
  pageSelect,
  phoneLayout,
  watchFailures,
  type LibraryPage,
} from './browse-pages'

// Ratings under Browse: navigation, one query shared by Browse and Ratings,
// the one-row Ratings header and the height above the results
// (docs/requirements/browse-tags-panel.md, TAGP-30 onward) on the synthetic
// preview library.

type Library = 'albums' | 'films'

const libraries = {
  albums: {
    title: 'Albums',
    filters: ['Rock', 'Pop'],
    range: { field: 'Tracks', key: 'trackCount', pill: 'Tracks: 1 to *' },
    column: 'Scrobbles',
    rating: { column: 'RYM', sortBy: 'ratingRymValue' },
  },
  films: {
    title: 'Films',
    filters: ['Thriller', 'Drama'],
    range: { field: 'Runtime', key: 'runtimeMinutes', pill: 'Runtime: 1 to *' },
    column: 'Watched',
    rating: { column: 'IMDb', sortBy: 'ratingImdbValue' },
  },
} satisfies Record<Library, unknown>

const sources = z.object({ data: RatingsSourcesPageSchema })

test.beforeEach(async ({ page }) => {
  // Each test starts without a remembered Browse; a reload keeps what the
  // test itself has remembered.
  await page.addInitScript(() => {
    if (window.sessionStorage.getItem('browse-ratings-e2e')) return
    window.localStorage.clear()
    window.sessionStorage.setItem('browse-ratings-e2e', 'cleared')
  })
})

/** The keys Browse and Ratings share, with JSON values parsed. */
function sharedQuery(page: Page) {
  const params = new URL(page.url()).searchParams
  return {
    q: params.get('q'),
    filters: JSON.parse(params.get('filters') ?? '[]'),
    ranges: JSON.parse(params.get('ranges') ?? '[]'),
    tagPanel: params.get('tagPanel'),
    tagPanelWide: params.get('tagPanelWide'),
  }
}

/** The keys that belong to one page. */
function pageKeys(page: Page) {
  const params = new URL(page.url()).searchParams
  return {
    view: params.get('view'),
    sortBy: params.get('sortBy'),
    direction: params.get('direction'),
    columns: params.get('columns'),
  }
}

function browseView(page: Page, view: 'Grid' | 'List' | 'Table') {
  return page
    .getByRole('group', { name: 'Browse views' })
    .getByRole('button', { name: `${view} view`, exact: true })
}

/**
 * The results table's column names (not the tags panel's), read from the
 * resize handles: a sort button's text changes while it shows its feedback.
 */
function headers(page: Page, library: Library) {
  return page
    .getByRole('region', { name: `${library} table` })
    .locator('thead [role="separator"][aria-label^="Resize "]')
    .evaluateAll((handles) =>
      handles.map((handle) =>
        (handle.getAttribute('aria-label') ?? '').replace(/^Resize /, ''),
      ),
    )
}

/** The toolbar count, `21 of 59 albums`. */
function countText(page: Page, library: Library) {
  return page
    .locator('.ds-toolbar-count')
    .filter({ hasText: new RegExp(`^[\\d,]+( of [\\d,]+)? ${library}$`) })
}

async function count(page: Page, library: Library) {
  const text = countText(page, library)
  await expect(text).toBeVisible()
  const [shown = NaN, total = shown] = ((await text.textContent()) ?? '')
    .match(/[\d,]+/g)
    ?.map((value) => Number(value.replaceAll(',', ''))) ?? [NaN]
  return { shown, total }
}

function selected(page: Page, value: number) {
  return page.getByRole('button', {
    name: `${value.toLocaleString('en')} selected`,
    exact: true,
  })
}

/** Each rendered table row's record and whether it is ticked. */
function rowTicks(page: Page) {
  return page.locator('table tbody tr[data-item-index]').evaluateAll((rows) =>
    rows.flatMap((row) => {
      const box = row.querySelector('input.ds-check')
      const link = row.querySelector('a[data-workspace-href]')
      const id = link?.getAttribute('data-workspace-href')
      return box instanceof HTMLInputElement && id
        ? [{ id, checked: box.checked }]
        : []
    }),
  )
}

/** Every rendered row is ticked exactly when it is one of `ids`. */
async function expectTicked(page: Page, ids: string[]) {
  await expect(
    page.locator('table tbody tr[data-item-index]').first(),
  ).toBeVisible()
  await expect
    .poll(async () =>
      (await rowTicks(page)).filter(
        ({ id, checked }) => checked !== ids.includes(id),
      ),
    )
    .toEqual([])
}

function tagsButton(page: Page) {
  return page.getByRole('button', { name: 'Tags panel' })
}

function dockedPanel(page: Page) {
  return page.getByRole('complementary', { name: 'Tags of these results' })
}

function pills(page: Page, library: Library) {
  const { filters, range } = libraries[library]
  return [
    page.getByRole('button', { name: 'Remove search', exact: true }),
    ...filters.map((tag) =>
      page.getByRole('button', { name: `Remove ${tag} filter`, exact: true }),
    ),
    page.getByRole('button', {
      name: `Remove range ${range.pill}`,
      exact: true,
    }),
  ]
}

async function openFilters(page: Page) {
  await page
    .getByRole('button', { name: /^Filters, columns and grid size/ })
    .click()
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await expect(drawer).toBeVisible()
  return drawer
}

/** Search text, two field filters and a range, as a person sets them. */
async function setQuery(page: Page, library: Library) {
  const { filters, range } = libraries[library]
  for (const tag of filters) await applyFieldFilter(page, tag, `Tags: ${tag}`)
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill('a')
  await search.press('Enter')
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'a')
  const drawer = await openFilters(page)
  await drawer
    .getByRole('combobox', { name: 'Range field' })
    .selectOption({ label: range.field })
  await drawer.getByRole('spinbutton', { name: 'Minimum' }).fill('1')
  await drawer.getByRole('button', { name: 'Apply range' }).click()
  await expect(page).toHaveURL((url) => url.searchParams.has('ranges'))
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  expect(sharedQuery(page).filters).toHaveLength(2)
  for (const pill of pills(page, library)) await expect(pill).toBeVisible()
}

for (const library of ['albums', 'films'] satisfies Library[]) {
  const { title, column, rating } = libraries[library]

  test(`${title} Ratings is the second-level item under Browse`, async ({
    page,
  }) => {
    const failures = watchFailures(page)
    const nav = page.getByRole('navigation', { name: 'Main navigation' })
    const ratings = nav.getByRole('link', { name: 'Ratings', exact: true })
    const browse = nav.getByRole('link', { name: 'Browse', exact: true })
    await page.goto(`/${library}/ratings`)
    await expect(page.locator('.browse-scroller').first()).toBeVisible()
    if (phoneLayout(page)) {
      // The bottom navigation lists no second-level item; the Page select
      // beside the library select chooses Browse or Ratings.
      await expect(ratings).toHaveCount(0)
      await expect(browse).toBeVisible()
      const select = pageSelect(page)
      await expect(select).toBeVisible()
      await expect(select.getByRole('option')).toHaveText(['Browse', 'Ratings'])
      await expect(select).toHaveValue(`/${library}/ratings`)
      await page.goto(`/${library}`)
      await expect(select).toHaveValue(`/${library}`)
    } else {
      await expect(pageSelect(page)).toBeHidden()
      const names = await nav
        .getByRole('link')
        .evaluateAll((links) =>
          links.map((link) => link.querySelector('span')?.textContent ?? ''),
        )
      expect(names.indexOf('Ratings')).toBe(names.indexOf('Browse') + 1)
      await expect(ratings).toHaveAttribute('data-level', '2')
      expect(await browse.getAttribute('data-level')).toBeNull()
      await expect(ratings.locator('.ds-i')).toBeHidden()
      const [ratingsLabel, browseLabel] = await Promise.all([
        ratings.locator('span').first().boundingBox(),
        browse.locator('span').first().boundingBox(),
      ])
      expect(ratingsLabel?.x).toBeCloseTo(browseLabel?.x ?? NaN, 0)
      await expect(ratings).toHaveAttribute('aria-current', 'page')
      expect(await browse.getAttribute('aria-current')).toBeNull()
      await goToLibraryPage(page, 'Browse')
      await expect(browse).toHaveAttribute('aria-current', 'page')
      expect(await ratings.getAttribute('aria-current')).toBeNull()
    }
    expect(failures).toEqual([])
  })

  test(`${title} Browse and Ratings share the query, selection and tags panel`, async ({
    page,
  }) => {
    test.setTimeout(120_000)
    const failures = watchFailures(page)
    await page.goto(`/${library}`)
    await setQuery(page, library)
    await browseView(page, 'Table').click()
    await expect(browseView(page, 'Table')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    const drawer = await openFilters(page)
    await drawer.getByText('Columns', { exact: true }).click()
    await drawer.getByRole('checkbox', { name: column, exact: true }).uncheck()
    await drawer.getByRole('button', { name: 'Close filters' }).click()
    await page
      .getByRole('columnheader')
      .getByRole('button', { name: rating.column, exact: true })
      .click()
    // Sorted by a rating, the first rows have a score and so show on Ratings.
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('sortBy') === rating.sortBy,
    )
    if (phoneLayout(page)) {
      // The sheet is not part of the URL: open and close it.
      await tagsButton(page).click()
      const sheet = page.getByRole('dialog', { name: 'Tags of these results' })
      await expect(sheet).toBeVisible()
      await sheet.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(sheet).toBeHidden()
    } else {
      await tagsButton(page).click()
      await expect(dockedPanel(page)).toBeVisible()
      await dockedPanel(page)
        .getByRole('button', {
          name: 'Counts per tag location and in the library',
        })
        .click()
      await expect(page).toHaveURL(/tagPanelWide=true/)
    }
    await selectRows(page, 3)
    const ticked = (await rowTicks(page))
      .filter(({ checked }) => checked)
      .map(({ id }) => id)
    expect(ticked).toHaveLength(3)
    const browseQuery = sharedQuery(page)
    const browseKeys = pageKeys(page)
    const browseHeaders = await headers(page, library)
    expect(browseHeaders).not.toContain(column)

    await goToLibraryPage(page, 'Ratings')
    await expect(page.locator('table tbody tr').first()).toBeVisible()
    await expect.poll(() => sharedQuery(page)).toEqual(browseQuery)
    for (const pill of pills(page, library)) await expect(pill).toBeVisible()
    await expect(selected(page, 3)).toBeVisible()
    await expectTicked(page, ticked)
    expect(
      (await rowTicks(page)).filter(({ checked }) => checked).length,
    ).toBeGreaterThan(0)
    if (!phoneLayout(page)) {
      await expect(tagsButton(page)).toHaveAttribute('aria-pressed', 'true')
      await expect(
        dockedPanel(page).getByRole('columnheader', {
          name: 'Library',
          exact: true,
        }),
      ).toBeVisible()
    }
    // Ratings keeps its own columns and order.
    const ratingsKeys = pageKeys(page)
    expect(ratingsKeys.sortBy).not.toBe(browseKeys.sortBy)
    expect(ratingsKeys.columns).not.toBe(browseKeys.columns)
    const ratingsHeaders = await headers(page, library)
    expect(ratingsHeaders).toContain('Score')
    expect(ratingsHeaders).not.toEqual(browseHeaders)

    // A filter changed on Ratings clears the selection, which stays empty.
    const [, removed] = libraries[library].filters
    await page
      .getByRole('button', { name: `Remove ${removed} filter`, exact: true })
      .click()
    await expect.poll(() => sharedQuery(page).filters).toHaveLength(1)
    await expect(selected(page, 3)).toHaveCount(0)
    const changed = sharedQuery(page)

    await goToLibraryPage(page, 'Browse')
    await expect(page.locator('table tbody tr').first()).toBeVisible()
    await expect.poll(() => sharedQuery(page)).toEqual(changed)
    expect(pageKeys(page)).toEqual(browseKeys)
    await expect.poll(() => headers(page, library)).toEqual(browseHeaders)
    await expect(browseView(page, 'Table')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(
      page.getByRole('button', { name: 'Clear selection', exact: true }),
    ).toHaveCount(0)
    await expect
      .poll(async () => (await rowTicks(page)).length)
      .toBeGreaterThan(0)
    expect((await rowTicks(page)).filter(({ checked }) => checked)).toEqual([])
    expect(failures).toEqual([])
  })

  test(`${title} Browse and Ratings restore the query, panel and columns after reload`, async ({
    page,
  }) => {
    test.setTimeout(120_000)
    const failures = watchFailures(page)
    const { filters, range } = libraries[library]
    const params = new URLSearchParams({
      q: 'a',
      view: 'table',
      columns: 'title,releaseDate,genre',
      filters: JSON.stringify([{ field: 'genre', value: filters[0] }]),
      ranges: JSON.stringify([
        { field: range.key, min: 1, includeMissing: false },
      ]),
      ...(phoneLayout(page) ? {} : { tagPanel: 'true', tagPanelWide: 'true' }),
    })
    await page.goto(`/${library}?${params}`)
    const shared = sharedQuery(page)
    const reloadPages: LibraryPage[] = ['Browse', 'Ratings']
    for (const destination of reloadPages) {
      if (destination === 'Ratings') await goToLibraryPage(page, 'Ratings')
      await expect(page.locator('table tbody tr').first()).toBeVisible()
      await expect.poll(() => sharedQuery(page)).toEqual(shared)
      const url = page.url()
      const shownHeaders = await headers(page, library)
      const shownCount = await countText(page, library).textContent()
      await page.reload()
      await expect(page.locator('table tbody tr').first()).toBeVisible()
      expect(page.url()).toBe(url)
      await expect.poll(() => headers(page, library)).toEqual(shownHeaders)
      await expect(countText(page, library)).toHaveText(shownCount ?? '')
      for (const pill of pills(page, library).filter((_, index) => index !== 2))
        await expect(pill).toBeVisible()
      if (!phoneLayout(page)) {
        await expect(tagsButton(page)).toHaveAttribute('aria-pressed', 'true')
        await expect(
          dockedPanel(page).getByRole('columnheader', {
            name: 'Library',
            exact: true,
          }),
        ).toBeVisible()
      }
    }
    expect(failures).toEqual([])
  })

  test(`${title} Ratings link with a query brings it to Browse`, async ({
    page,
  }) => {
    const failures = watchFailures(page)
    const [first] = libraries[library].filters
    const query = new URLSearchParams({
      q: 'a',
      filters: JSON.stringify([{ field: 'genre', value: first }]),
    })
    await page.goto(`/${library}/ratings?${query}`)
    await expect(page.locator('table tbody tr').first()).toBeVisible()
    const shared = sharedQuery(page)
    expect(shared.q).toBe('a')
    await goToLibraryPage(page, 'Browse')
    await expect.poll(() => sharedQuery(page)).toEqual(shared)
    await expect(
      page.getByRole('button', { name: `Remove ${first} filter`, exact: true }),
    ).toBeVisible()
    expect(failures).toEqual([])
  })

  test(`${title} Select all matching carries between Browse and Ratings`, async ({
    page,
  }) => {
    const failures = watchFailures(page)
    const carriedReads: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname.endsWith('/browse-selection/matching'))
        carriedReads.push(pathname)
    })
    const matching = page.getByRole('button', {
      name: 'Select all matching',
      exact: true,
    })
    await page.goto(`/${library}`)
    await browseView(page, 'Table').click()
    const browseTotal = (await count(page, library)).shown
    await matching.click()
    await expect(selected(page, browseTotal)).toBeVisible()

    await goToLibraryPage(page, 'Ratings')
    const ratingsTotal = (await count(page, library)).shown
    await expect(selected(page, ratingsTotal)).toBeVisible()
    await expect(matching).toBeDisabled()

    await page
      .getByRole('button', { name: 'Clear selection', exact: true })
      .click()
    await expect(selected(page, ratingsTotal)).toHaveCount(0)
    await matching.click()
    await expect(selected(page, ratingsTotal)).toBeVisible()
    await goToLibraryPage(page, 'Browse')
    await expect(selected(page, browseTotal)).toBeVisible()
    await expect(matching).toBeDisabled()
    expect(carriedReads).toEqual([])
    expect(failures).toEqual([])
  })

  test(`${title} rating range from a Ratings chart filters Browse`, async ({
    page,
  }) => {
    const failures = watchFailures(page)
    await page.goto(`/${library}/ratings`)
    await expect(page.locator('table tbody tr').first()).toBeVisible()
    const options = await openRatingsOptions(page)
    await options
      .getByRole('checkbox', { name: /^Hide .*without a score$/ })
      .uncheck()
    await closeRatingsOptions(page)
    await expect(countText(page, library)).toHaveText(
      new RegExp(`^[\\d,]+ ${library}$`),
    )
    const full = await count(page, library)

    const [response] = await Promise.all([
      page.waitForResponse(
        (entry) =>
          new URL(entry.url()).pathname === '/api/v1/ratings/sources' &&
          entry.request().method() === 'POST',
      ),
      chooseRatingsView(page, 'Sources'),
    ])
    const histogram = sources
      .parse(await response.json())
      .data.histograms.find(({ dimension }) => dimension === 'score')
    if (!histogram) throw new Error('Expected the fixture score distribution')
    const index = histogram.bins.findIndex(
      ({ count }) => count > 0 && count < full.total,
    )
    expect(index).toBeGreaterThanOrEqual(0)
    await page
      .getByRole('group', { name: 'Score distribution', exact: true })
      .getByRole('button')
      .nth(index)
      .click()
    const pill = page
      .locator('.ds-filterline')
      .getByRole('button', { name: /^Clear Score / })
    await expect(pill).toBeVisible()
    const name = (await pill.getAttribute('aria-label')) ?? ''
    await chooseRatingsView(page, 'Ranking')
    await expect(page.locator('table tbody tr').first()).toBeVisible()
    await expect
      .poll(async () => (await count(page, library)).shown)
      .toBe(histogram.bins[index]?.count)
    const ranged = await count(page, library)

    await goToLibraryPage(page, 'Browse')
    const browsePill = page
      .locator('.ds-filterline')
      .getByRole('button', { name, exact: true })
    await expect(browsePill).toBeVisible()
    await expect.poll(() => count(page, library)).toEqual(ranged)
    await browsePill.click()
    await expect(browsePill).toHaveCount(0)
    await expect(countText(page, library)).toHaveText(
      `${full.total.toLocaleString('en')} ${library}`,
    )

    await goToLibraryPage(page, 'Ratings')
    await expect(page.locator('table tbody tr').first()).toBeVisible()
    await expect(
      page.getByRole('button', { name: /^Clear Score / }),
    ).toHaveCount(0)
    expect(
      [...new URL(page.url()).searchParams.keys()].filter((key) =>
        key.startsWith('ratingRange.'),
      ),
    ).toEqual([])
    expect(failures).toEqual([])
  })

  test(`${title} Ratings has one header row and Options holds its controls`, async ({
    page,
  }) => {
    const failures = watchFailures(page)
    await page.goto(`/${library}/ratings`)
    await expect(page.locator('table tbody tr').first()).toBeVisible()
    const layout = await page.locator('.browse-column').evaluate((column) => {
      const children = [...column.children]
      const toolbar = column.querySelector(':scope > .ds-toolbar')
      const above = children.slice(0, toolbar ? children.indexOf(toolbar) : 0)
      const shown = above.filter((element) => {
        const box = element.getBoundingClientRect()
        return box.width > 1 && box.height > 1
      })
      const controls = shown.flatMap((row) =>
        [...row.children].filter((child) => child.getClientRects().length > 0),
      )
      const headings = [
        ...column.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]'),
      ].filter((heading) => {
        const box = heading.getBoundingClientRect()
        const end = toolbar?.getBoundingClientRect().bottom ?? 0
        return box.top < end && box.width > 1 && box.height > 1
      })
      return {
        rows: shown.map((element) => element.className),
        tops: new Set(
          controls.map((control) =>
            Math.round(control.getBoundingClientRect().top),
          ),
        ).size,
        controls: controls.length,
        visibleHeadings: headings.length,
      }
    })
    expect(layout.rows).toEqual(['ratings-controls'])
    expect(layout.controls).toBe(2)
    expect(layout.tops).toBe(1)
    expect(layout.visibleHeadings).toBe(0)

    const options = await openRatingsOptions(page)
    await expect(
      options
        .getByRole('group', { name: 'Rating columns show' })
        .getByRole('button'),
    ).toHaveText(['Source values', 'Adjusted 0–100'])
    await expect(
      options.getByRole('checkbox', { name: /^Hide .*without a score$/ }),
    ).toBeVisible()
    await expect(options.locator('.ratings-legend')).toHaveText(
      /20\+ above score\s*20\+ below\s*Struck = left out/,
    )
    await expect(
      options.getByRole('button', { name: 'Scoring settings', exact: true }),
    ).toBeVisible()
    await closeRatingsOptions(page)

    await chooseRatingsView(page, 'Sources')
    const sourcesOptions = await openRatingsOptions(page)
    await expect(sourcesOptions.getByRole('button')).toHaveText([
      'Scoring settings',
    ])
    await expect(sourcesOptions.getByRole('checkbox')).toHaveCount(0)
    await expect(sourcesOptions.locator('.ratings-legend')).toHaveCount(0)
    await sourcesOptions
      .getByRole('button', { name: 'Scoring settings', exact: true })
      .click()
    const scoring = page.getByRole('dialog', { name: 'Scoring', exact: true })
    await expect(scoring).toBeVisible()
    await expect(sourcesOptions).toBeHidden()
    await scoring.getByRole('button', { name: 'Close scoring' }).click()
    await expect(scoring).toBeHidden()
    expect(failures).toEqual([])
  })
}

test('each Browse and Ratings page has one hidden h1', async ({ page }) => {
  const failures = watchFailures(page)
  for (const [path, name] of [
    ['/albums/ratings', 'Albums · Ratings'],
    ['/films/ratings', 'Films · Ratings'],
    ['/albums', 'Albums · Browse'],
    ['/films', 'Films · Browse'],
    ['/tracks', 'Tracks · Browse'],
  ] satisfies [string, string][]) {
    await page.goto(path)
    const heading = page.locator('h1')
    await expect(heading).toHaveCount(1)
    await expect(heading).toHaveText(name)
    await expect(
      page.getByRole('heading', { level: 1, name, exact: true }),
    ).toHaveCount(1)
    const box = await heading.boundingBox()
    expect((box?.width ?? 0) <= 1 && (box?.height ?? 0) <= 1).toBe(true)
  }
  expect(failures).toEqual([])
})

test('Tracks has no Ratings link or Page select', async ({ page }) => {
  await page.goto('/tracks')
  await expect(page.locator('.browse-scroll').first()).toBeVisible()
  await expect(
    page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Ratings', exact: true }),
  ).toHaveCount(0)
  await expect(pageSelect(page)).toHaveCount(0)
})

function phoneNavigationLabels(page: Page) {
  return page
    .locator('select[aria-label="Library"], select[aria-label="Page"]')
    .evaluateAll((elements) => {
      const context = document.createElement('canvas').getContext('2d')
      if (!context) throw new Error('Canvas unavailable')
      return elements.map((element) => {
        const style = getComputedStyle(element)
        if (!(element instanceof HTMLSelectElement))
          throw new Error('Phone navigation select missing')
        context.font = [
          style.fontStyle,
          style.fontWeight,
          style.fontSize,
          style.fontFamily,
        ].join(' ')
        const available =
          element.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight)
        const needed = context.measureText(
          element.selectedOptions[0]?.text ?? '',
        ).width
        return {
          name: element.getAttribute('aria-label'),
          available,
          needed,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        }
      })
    })
}

test('the results start right under the header', async ({ page }, info) => {
  test.setTimeout(120_000)
  const failures = watchFailures(page)
  const phone = phoneLayout(page)
  const limits: Record<string, number> = phone
    ? {
        '/albums': 162,
        '/films': 162,
        '/tracks': 180,
        '/albums/ratings': 211,
        '/films/ratings': 211,
      }
    : {
        '/albums': 88,
        '/films': 88,
        '/tracks': 88,
        '/albums/ratings': 132,
        '/films/ratings': 132,
      }
  const measured: string[] = []
  for (const width of phone ? [375, 320] : [1280]) {
    if (width === 320) await page.setViewportSize({ width, height: 812 })
    for (const [path, limit] of Object.entries(limits)) {
      await page.goto(path)
      const selector =
        path === '/tracks' ? '.browse-scroll' : '.browse-scroller'
      const results = page.locator(selector).first()
      await expect(results).toBeVisible()
      await expect(page.locator('.ds-toolbar-count').first()).toBeVisible()
      if (path === '/tracks')
        await expect(
          page.getByRole('button', {
            name: 'Select all matching',
            exact: true,
          }),
        ).toBeVisible()
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      const { top, withinWorkspace } = await results.evaluate((element) => {
        const top = element.getBoundingClientRect().top
        const panel = element.closest('.workspace-panel')
        if (!panel) throw new Error('Workspace panel missing')
        return { top, withinWorkspace: top - panel.getBoundingClientRect().top }
      })
      measured.push(
        `${width} ${path}: ${top} viewport, ${withinWorkspace} workspace`,
      )
      if (width !== 320) expect.soft(top, path).toBeLessThanOrEqual(limit)
      if (!phone) continue
      const labels = await phoneNavigationLabels(page)
      expect
        .soft(labels.map(({ name }) => name))
        .toEqual(path === '/tracks' ? ['Library'] : ['Library', 'Page'])
      for (const label of labels) {
        expect.soft(label.overflow, path).toBeLessThanOrEqual(0)
        expect
          .soft(label.available, `${path} ${label.name} label`)
          .toBeGreaterThanOrEqual(label.needed)
        measured.push(
          `${width} ${path} ${label.name} label: ${label.available}px available, ${label.needed}px needed`,
        )
      }
    }
  }
  info.annotations.push({
    type: 'Results top',
    description: measured.join(', '),
  })
  expect(failures).toEqual([])
})

test('the album count stays beside the controls above the first phone cover', async ({
  page,
  isMobile,
}, info) => {
  test.skip(!isMobile, 'Phone grid layout')
  page.on('console', (message) => {
    if (message.type() === 'warning')
      info.annotations.push({
        type: 'Console warning',
        description: message.text(),
      })
  })
  const failures = watchFailures(page)
  await page.goto('/albums')
  const dismiss = page
    .locator('.player-dock')
    .getByRole('button', { name: 'Dismiss', exact: true })
  await expect(dismiss).toBeVisible()
  const cover = page.locator('.ds-card .ds-art').first()
  await expect(cover).toBeVisible()
  await expect(page.locator('.ds-toolbar-count').first()).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  for (const prompt of [true, false]) {
    if (!prompt) {
      await dismiss.tap()
      await expect(
        page.getByRole('button', { name: 'Show player' }),
      ).toBeVisible()
    }
    for (const width of [360, 375, 390]) {
      await page.setViewportSize({ width, height: 812 })
      await expect
        .poll(
          () =>
            cover.evaluate((element) => {
              const box = element.getBoundingClientRect()
              return [box.top, Math.round(box.width)]
            }),
          { message: `First cover at ${width}px, prompt ${prompt}` },
        )
        .toEqual([166, Math.round((width - 40) / 2)])
      const labels = await phoneNavigationLabels(page)
      expect(labels.map(({ name }) => name)).toEqual(['Library', 'Page'])
      for (const label of labels) {
        expect(label.overflow).toBeLessThanOrEqual(0)
        expect(
          label.available,
          `${width}px ${label.name} label`,
        ).toBeGreaterThanOrEqual(label.needed)
      }
      const overflow = await page
        .locator('.ds-toolbar')
        .first()
        .evaluate((toolbar) => toolbar.scrollWidth - toolbar.clientWidth)
      expect(overflow, `${width}px toolbar`).toBeLessThanOrEqual(0)
    }
  }
  expect(failures).toEqual([])
})

test('the carried selection is intersected with the arriving results in both directions', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const failures = watchFailures(page)
  const candidateIds: string[][] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/browse-selection/matching'))
      candidateIds.push(
        BrowseSelectionMatchRequestSchema.parse(request.postDataJSON()).ids,
      )
  })
  const params = new URLSearchParams({
    q: 'a',
    filters: JSON.stringify(
      libraries.albums.filters.map((value) => ({ field: 'genre', value })),
    ),
  })
  await page.goto(`/albums?${params}`)
  await browseView(page, 'Table').click()
  await selectRows(page, 3)
  const [first, scored, third] = (await rowTicks(page)).filter(
    (row) => row.checked,
  )
  expect([first?.id, scored?.id, third?.id]).toEqual(
    ['pv-album-36', 'pv-album-19', 'pv-album-35'].map((id) => '/albums/' + id),
  )
  await goToLibraryPage(page, 'Ratings')
  // The arriving page needs its result count before it can intersect the selection.
  await expect(countText(page, 'albums')).toBeVisible({ timeout: 60_000 })
  await expect(selected(page, 1)).toBeVisible()
  await goToLibraryPage(page, 'Browse')
  await expect(countText(page, 'albums')).toBeVisible({ timeout: 60_000 })
  await expect(selected(page, 1)).toBeVisible()
  // The selection's evidence identifies the record in any Browse layout.
  await selected(page, 1).click()
  const evidence = page.getByRole('dialog', { name: '1 selected', exact: true })
  await expect(
    evidence.getByRole('cell', { name: 'pv-album-19', exact: true }),
  ).toBeVisible()
  await evidence.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(browseView(page, 'Table')).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expectTicked(page, ['/albums/pv-album-19'])
  expect(candidateIds).toEqual([
    ['pv-album-36', 'pv-album-19', 'pv-album-35'],
    ['pv-album-19'],
  ])
  expect(failures).toEqual([])
})

test('the shared query and carried selection stay in their own workspace tab', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const failures = watchFailures(page)
  await page.goto('/albums?q=a')
  await browseView(page, 'Table').click()
  // The first album has no score and is excluded on Ratings.
  await page
    .locator('table tbody tr[data-item-index]')
    .filter({
      has: page.locator('a[data-workspace-href="/albums/pv-album-19"]'),
    })
    .getByRole('checkbox')
    .check()
  await expect(selected(page, 1)).toBeVisible()
  await page.getByRole('button', { name: 'New tab' }).click()
  await expect(page).toHaveURL(/\/search$/)
  // Open Browse without reloading the workspace that owns the two tabs.
  await page.evaluate('window.next.router.push("/albums")')
  await expect(page).toHaveURL((url) => url.pathname === '/albums')
  await goToLibraryPage(page, 'Ratings')
  await expect(countText(page, 'albums')).toBeVisible()
  expect(sharedQuery(page).q).toBeNull()
  await expect(selected(page, 1)).toHaveCount(0)

  await page.getByRole('tab', { name: 'Albums · a', exact: true }).click()
  await expect(page).toHaveURL(
    (url) => url.pathname === '/albums' && url.searchParams.get('q') === 'a',
  )
  await expect(selected(page, 1)).toBeVisible()
  await goToLibraryPage(page, 'Ratings')
  await expect.poll(() => sharedQuery(page).q).toBe('a')
  await expect(selected(page, 1)).toBeVisible()
  await goToLibraryPage(page, 'Browse')
  await expect(selected(page, 1)).toBeVisible()

  await page.evaluate('window.next.router.push("/search")')
  await expect(page).toHaveURL(/\/search$/)
  await page.evaluate('window.next.router.push("/albums?q=a&view=table")')
  await expect(page).toHaveURL(/\/albums\?q=a&view=table$/)
  await expect(
    page.locator('table tbody tr[data-item-index]').first(),
  ).toBeVisible()
  await expect(selected(page, 1)).toHaveCount(0)
  expect(failures).toEqual([])
})

test('an open smart playlist follows the shared Browse query', async ({
  page,
}) => {
  const failures = watchFailures(page)
  const name = 'Dream Pop, Newest First'
  await page.goto('/albums')
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill('Dream Pop')
  await page
    .getByRole('listbox', { name: 'Filter suggestions' })
    .getByRole('option')
    .filter({ hasText: name })
    .click()
  const panel = page.getByRole('complementary', { name: 'Playlist details' })
  await expect(panel.getByRole('heading', { name, exact: true })).toBeVisible()
  expect(new URL(page.url()).searchParams.has('smartPlaylist')).toBe(false)
  await panel.getByRole('link', { name: 'Open in Browse' }).click()
  await expect(page).toHaveURL((url) => url.searchParams.has('smartPlaylist'))
  const params = new URL(page.url()).searchParams
  const smartId = params.get('smartPlaylist')
  const filters = params.get('filters')
  const destinations: LibraryPage[] = ['Ratings', 'Browse']
  for (const destination of destinations) {
    await goToLibraryPage(page, destination)
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('smartPlaylist') === smartId &&
        url.searchParams.get('filters') === filters,
    )
    await expect(page.getByText(name, { exact: true })).toBeVisible()
  }
  expect(failures).toEqual([])
})
