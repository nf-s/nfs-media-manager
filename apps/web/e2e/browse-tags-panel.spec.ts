import { expect, test, type Locator, type Page } from '@playwright/test'
import { browseRow, scrollToBrowseRow } from './browse-range-table'
import { urlFilters } from './preview'

// The tags panel of Browse and Ratings (docs/requirements/browse-tags-panel.md,
// TAGP-01 to TAGP-19) on the synthetic preview library.

const panelName = 'Tags of these results'

/** Console errors and failed requests during a test, except cancelled reads. */
function watchFailures(page: Page) {
  const failures: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(message.text())
  })
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? ''
    if (!/ERR_ABORTED|NS_BINDING_ABORTED|cancel/i.test(reason))
      failures.push(`${request.url()} ${reason}`)
  })
  page.on('response', (response) => {
    if (response.url().includes('/api/') && response.status() >= 400)
      failures.push(`${response.status()} ${response.url()}`)
  })
  return failures
}

test.beforeEach(async ({ page }) => {
  // Each test starts from its URL, not from a remembered Browse.
  await page.addInitScript(() => window.localStorage.clear())
})

function tagsButton(page: Page) {
  return page.getByRole('button', { name: 'Tags panel' })
}

/** The docked panel above 700px, the sheet at 700px and below. */
function panel(page: Page, isMobile: boolean) {
  return isMobile
    ? page.getByRole('dialog', { name: panelName })
    : page.getByRole('complementary', { name: panelName })
}

async function openPanel(page: Page, isMobile: boolean) {
  // A desktop URL may already hold the panel open.
  if (
    isMobile ||
    (await tagsButton(page).getAttribute('aria-pressed')) !== 'true'
  )
    await tagsButton(page).click()
  const root = panel(page, isMobile)
  await expect(root).toBeVisible()
  if (!isMobile) await expect(page).toHaveURL(/tagPanel=true/)
  await expect(root.getByText('With tags', { exact: true })).toBeVisible()
  return root
}

function resultsTop(page: Page, selector: string) {
  return page
    .locator(selector)
    .first()
    .evaluate((element) => element.getBoundingClientRect().top)
}

function toNumber(text: string | null) {
  return Number((text ?? '').match(/[\d,]+/)?.[0]?.replaceAll(',', '') ?? NaN)
}

/** The first number of the toolbar count, `9 of 59 albums`. */
async function resultsCount(page: Page, noun: string) {
  const count = page
    .locator('.ds-toolbar-count')
    .filter({ hasText: new RegExp(`^[\\d,]+( of [\\d,]+)? ${noun}$`) })
  await expect(count).toBeVisible()
  return toNumber(await count.textContent())
}

/** A number button by its label, and its value. */
async function numberButton(root: Locator, label: RegExp) {
  const button = root.getByRole('button', { name: label }).first()
  await expect(button).toBeVisible()
  return { button, value: toNumber(await button.textContent()) }
}

const drawerName = 'Items behind a tag count'

/** Every item the drawer lists, scrolling through its pages. */
async function listedItems(drawer: Locator) {
  const region = drawer.getByRole('region')
  const seen = new Set<string>()
  for (let step = 0; step < 400; step += 1) {
    // Let the scroll reach the window before reading the rows it shows.
    await region.page().waitForTimeout(250)
    await expect(region.locator('tr.virtual-browse-placeholder')).toHaveCount(0)
    const ids = await region
      .locator('tbody tr')
      .evaluateAll((rows) =>
        rows.flatMap(
          (row) => row.querySelector('a[href]')?.getAttribute('href') ?? [],
        ),
      )
    for (const id of ids) seen.add(id)
    const end = await region.evaluate((element) => {
      const atEnd =
        element.scrollTop + element.clientHeight >= element.scrollHeight - 1
      element.scrollTop += element.clientHeight
      return atEnd
    })
    if (end) break
  }
  return seen.size
}

/**
 * A number equals the drawer's sentence, the rows it lists and the results
 * after Narrow results to these.
 */
async function checkCell(
  page: Page,
  isMobile: boolean,
  url: string,
  label: RegExp,
  noun: string,
) {
  await page.goto(url)
  const root = await openPanel(page, isMobile)
  const { button, value } = await numberButton(root, label)
  expect(value).toBeGreaterThan(0)
  await button.click()
  const drawer = page.getByRole('dialog', { name: drawerName })
  await expect(drawer).toBeVisible()
  expect(toNumber(await drawer.locator('.ds-help').textContent())).toBe(value)
  expect(await listedItems(drawer)).toBe(value)
  await drawer.getByRole('button', { name: 'Narrow results to these' }).click()
  await expect(drawer).toBeHidden()
  await expect
    .poll(() => resultsCount(page, noun), { timeout: 15_000 })
    .toBe(value)
}

test('the Tags panel button adds no height and the panel keeps the results in place', async ({
  page,
  isMobile,
}) => {
  const failures = watchFailures(page)
  for (const { url, selector } of [
    { url: '/albums', selector: '.browse-scroller' },
    { url: '/films', selector: '.browse-scroller' },
    { url: '/tracks', selector: '.browse-scroll' },
    { url: '/albums/ratings', selector: '.browse-scroller' },
    { url: '/films/ratings', selector: '.browse-scroller' },
  ]) {
    await page.goto(url)
    await expect(page.locator(selector).first()).toBeVisible()
    await expect(tagsButton(page)).toHaveCount(1)
    const closed = await resultsTop(page, selector)
    const button = tagsButton(page)
    if (isMobile) {
      // The button ends the search row.
      const search = page.getByRole('combobox', {
        name: 'Search and filter library',
      })
      const [box, row] = await Promise.all([
        button.boundingBox(),
        search.boundingBox(),
      ])
      expect(box && row && Math.abs(box.y - row.y) < row.height).toBe(true)
      await expect(button).toHaveAttribute('aria-haspopup', 'dialog')
    } else {
      await expect(button).toHaveAttribute('aria-pressed', 'false')
    }
    await openPanel(page, isMobile)
    expect(await resultsTop(page, selector)).toBe(closed)
    if (isMobile) {
      await panel(page, isMobile)
        .getByRole('button', { name: 'Close', exact: true })
        .click()
      await expect(panel(page, isMobile)).toBeHidden()
    } else {
      await expect(button).toHaveAttribute('aria-pressed', 'true')
      await panel(page, isMobile)
        .getByRole('button', {
          name: 'Counts per tag location and in the library',
        })
        .click()
      await expect(page).toHaveURL(/tagPanelWide=true/)
      await expect(
        panel(page, isMobile).getByRole('columnheader', {
          name: 'Library',
          exact: true,
        }),
      ).toBeVisible()
      expect(await resultsTop(page, selector)).toBe(closed)
      await button.click()
      await expect(page).not.toHaveURL(/tagPanel=true/)
      await expect(panel(page, isMobile)).toBeHidden()
    }
    expect(await resultsTop(page, selector)).toBe(closed)
  }
  expect(failures).toEqual([])
})

test('each Albums number equals its drawer and the results it narrows to', async ({
  page,
  isMobile,
}) => {
  const failures = watchFailures(page)
  const url = isMobile ? '/albums' : '/albums?tagPanel=true&tagPanelWide=true'
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ albums with Rock · the current results\. Show them\.$/,
    'albums',
  )
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ albums with tags · the current results\. Show them\.$/,
    'albums',
  )
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ albums without tags · the current results\. Show them\.$/,
    'albums',
  )
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ albums with Rock · album tags\. Show them\.$/,
    'albums',
  )
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ albums without tags · artist tags\. Show them\.$/,
    'albums',
  )
  expect(failures).toEqual([])
})

test('a Tracks number equals its drawer and the results it narrows to', async ({
  page,
  isMobile,
}) => {
  const failures = watchFailures(page)
  const url = isMobile ? '/tracks' : '/tracks?tagPanel=true&tagPanelWide=true'
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ tracks with Electronic · the current results\. Show them\.$/,
    'tracks',
  )
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ tracks without tags · track tags\. Show them\.$/,
    'tracks',
  )
  expect(failures).toEqual([])
})

test('each Films number equals its drawer and the results it narrows to', async ({
  page,
  isMobile,
}) => {
  const failures = watchFailures(page)
  const url = isMobile ? '/films' : '/films?tagPanel=true'
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ films with Thriller · the current results\. Show them\.$/,
    'films',
  )
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ films without tags · the current results\. Show them\.$/,
    'films',
  )
  expect(failures).toEqual([])
})

test('With tags and Without tags equal their drawers and the results they narrow to', async ({
  page,
  isMobile,
}) => {
  // Six drawers are read to their end; the range fixture lists 1,000 more rows.
  test.setTimeout(300_000)
  const failures = watchFailures(page)
  const albums = isMobile
    ? '/albums'
    : '/albums?tagPanel=true&tagPanelWide=true'
  for (const label of [
    /^[\d,]+ albums with tags · album tags\. Show them\.$/,
    /^[\d,]+ albums without tags · album tags\. Show them\.$/,
  ])
    await checkCell(page, isMobile, albums, label, 'albums')
  const tracks = isMobile
    ? '/tracks'
    : '/tracks?tagPanel=true&tagPanelWide=true'
  for (const label of [
    /^[\d,]+ tracks with tags · the current results\. Show them\.$/,
    /^[\d,]+ tracks without tags · the current results\. Show them\.$/,
    /^[\d,]+ tracks with tags · track tags\. Show them\.$/,
    /^[\d,]+ tracks without tags · album tags\. Show them\.$/,
  ])
    await checkCell(page, isMobile, tracks, label, 'tracks')
  expect(failures).toEqual([])
})

test('a Library count offers only Replace filters with this tag', async ({
  page,
  isMobile,
}) => {
  const failures = watchFailures(page)
  const query = new URLSearchParams({
    q: 'a',
    filters: JSON.stringify([
      { field: 'genre', value: 'Rock' },
      { field: 'genre', value: 'Electronic', mode: 'exclude' },
    ]),
    ranges: JSON.stringify([{ field: 'trackCount', min: 1 }]),
  })
  if (!isMobile) {
    query.set('tagPanel', 'true')
    query.set('tagPanelWide', 'true')
  }
  await page.goto(`/albums?${query}`)
  const root = await openPanel(page, isMobile)
  const { button, value } = await numberButton(
    root,
    /^[\d,]+ albums with Rock · the library\. Show them\.$/,
  )
  expect(value).toBeGreaterThan(0)
  await button.click()
  const drawer = page.getByRole('dialog', { name: drawerName })
  await expect(drawer).toBeVisible()
  expect(toNumber(await drawer.locator('.ds-help').textContent())).toBe(value)
  await expect(
    drawer.getByRole('button', { name: 'Narrow results to these' }),
  ).toHaveCount(0)
  await expect(
    drawer.getByRole('button', { name: /^Select these/ }),
  ).toHaveCount(0)
  await drawer
    .getByRole('button', { name: 'Replace filters with this tag' })
    .click()
  await expect(drawer).toBeHidden()
  await expect
    .poll(() => urlFilters(page))
    .toEqual([{ field: 'genre', value: 'Rock', mode: 'required' }])
  const params = new URL(page.url()).searchParams
  expect(params.get('q')).toBeNull()
  expect(params.get('ranges')).toBeNull()
  expect(failures).toEqual([])
})

test('name, plus and minus build the Tags filter and both panes recount', async ({
  page,
  isMobile,
}) => {
  const failures = watchFailures(page)
  await page.goto('/albums')
  const root = await openPanel(page, isMobile)
  const total = await resultsCount(page, 'albums')
  const withTags =
    /^[\d,]+ albums with tags · the current results\. Show them\.$/
  const before = (await numberButton(root, withTags)).value

  await root.getByRole('button', { name: 'Electronic', exact: true }).click()
  await expect
    .poll(() => urlFilters(page))
    .toEqual([{ field: 'genre', value: 'Electronic' }])
  const chip = root.getByRole('button', { name: 'Electronic', exact: true })
  await expect(chip).toHaveAttribute('data-mode', 'any')
  await expect(chip).toHaveAttribute('title', 'Remove this filter')
  await expect.poll(() => resultsCount(page, 'albums')).toBeLessThan(total)
  await expect
    .poll(async () => (await numberButton(root, withTags)).value)
    .toBeLessThan(before)
  await expect(panel(page, isMobile)).toBeVisible()

  await root.getByRole('button', { name: 'Require Electronic' }).click()
  await expect
    .poll(() => urlFilters(page))
    .toEqual([{ field: 'genre', value: 'Electronic', mode: 'required' }])
  await expect(
    root.getByRole('button', { name: 'Require Electronic' }),
  ).toHaveAttribute('aria-pressed', 'true')
  await expect(chip).toHaveAttribute('data-mode', 'required')

  await root.getByRole('button', { name: 'Exclude Electronic' }).click()
  await expect
    .poll(() => urlFilters(page))
    .toEqual([{ field: 'genre', value: 'Electronic', mode: 'exclude' }])
  await expect(chip).toHaveAttribute('data-mode', 'exclude')
  // A filter tag that matches nothing stays listed, as its chip.
  await expect(
    root
      .getByRole('row')
      .filter({
        has: page.getByRole('button', { name: 'Electronic', exact: true }),
      })
      .getByText('—', { exact: true })
      .first(),
  ).toBeVisible()
  await expect
    .poll(async () => (await numberButton(root, withTags)).value)
    .toBeLessThan(before)

  await root.getByRole('button', { name: 'Require Electronic' }).click()
  await root.getByRole('button', { name: 'Require Electronic' }).click()
  await expect.poll(() => urlFilters(page)).toEqual([])
  await expect.poll(() => resultsCount(page, 'albums')).toBe(total)
  await expect(panel(page, isMobile)).toBeVisible()
  expect(failures).toEqual([])
})

test('a tag under two parents is listed under each', async ({
  page,
  isMobile,
}) => {
  await page.goto('/albums')
  const root = await openPanel(page, isMobile)
  await root.getByRole('button', { name: 'Expand all' }).click()
  await expect(root.getByRole('button', { name: 'Collapse all' })).toBeVisible()
  await expect(
    root.getByRole('button', { name: 'Require Shoegaze' }),
  ).toHaveCount(2)
  await root.getByRole('button', { name: 'Collapse all' }).click()
  await expect(
    root.getByRole('button', { name: 'Require Shoegaze' }),
  ).toHaveCount(0)
})

test('Select these selects exactly those items for the selection bar', async ({
  page,
  isMobile,
}) => {
  const failures = watchFailures(page)
  await page.goto('/albums')
  const root = await openPanel(page, isMobile)
  const { button, value } = await numberButton(
    root,
    /^[\d,]+ albums with Pop · the current results\. Show them\.$/,
  )
  await button.click()
  const drawer = page.getByRole('dialog', { name: drawerName })
  await drawer
    .getByRole('button', { name: `Select these ${value.toLocaleString('en')}` })
    .click()
  await expect(drawer).toBeHidden()
  if (isMobile) {
    // Only the drawer closes; the sheet stays over the results.
    await expect(panel(page, isMobile)).toBeVisible()
    await panel(page, isMobile)
      .getByRole('button', { name: 'Close', exact: true })
      .click()
  }
  await expect(
    page.getByRole('button', {
      name: `${value.toLocaleString('en')} selected`,
      exact: true,
    }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Clear selection' }).click()
  expect(failures).toEqual([])
})

/** The rows a Table view shows ticked, by their row checkboxes. */
function tickedRows(page: Page) {
  return page.locator('table tbody tr input.ds-check[aria-label^="Select row"]')
}

test('Select these ticks those rows in Table view and one can be unticked', async ({
  page,
  isMobile,
}) => {
  const failures = watchFailures(page)
  for (const { url, label, noun } of [
    {
      url: '/albums?view=table',
      label: /^[\d,]+ albums with Pop · the current results\. Show them\.$/,
      noun: 'albums',
    },
    {
      url: '/films?view=table',
      label: /^[\d,]+ films with tags · the current results\. Show them\.$/,
      noun: 'films',
    },
    {
      url: '/tracks?view=table&groupRecordings=false',
      label:
        /^[\d,]+ tracks with Electronic · the current results\. Show them\.$/,
      noun: 'tracks',
    },
    {
      url: '/albums/ratings?report=ranking&view=table',
      label: /^[\d,]+ albums with Rock · the current results\. Show them\.$/,
      noun: 'albums',
    },
  ]) {
    await page.goto(url)
    await expect(page.locator('table tbody tr').first()).toBeVisible()
    const root = await openPanel(page, isMobile)
    const { button, value } = await numberButton(root, label)
    expect(value).toBeGreaterThan(0)
    await button.click()
    const drawer = page.getByRole('dialog', { name: drawerName })
    await drawer
      .getByRole('button', {
        name: `Select these ${value.toLocaleString('en')}`,
      })
      .click()
    await expect(drawer).toBeHidden()
    if (isMobile)
      await panel(page, isMobile)
        .getByRole('button', { name: 'Close', exact: true })
        .click()
    const selected = (count: number) =>
      page.getByRole('button', {
        name: `${count.toLocaleString('en')} selected`,
        exact: true,
      })
    await expect(selected(value)).toBeVisible()
    // The ticked rows are those the results show of the selection.
    const total = await resultsCount(page, noun)
    const loaded = await page.locator('table tbody tr[data-item-index]').count()
    const ticked = tickedRows(page).and(page.locator(':checked'))
    if (loaded >= total) await expect(ticked).toHaveCount(value)
    else await expect.poll(() => ticked.count()).toBeGreaterThan(0)
    if (value < total)
      await expect(
        page.getByRole('checkbox', { name: 'Select visible rows' }),
      ).not.toBeChecked()
    const name = (await ticked.first().getAttribute('aria-label')) ?? ''
    const row = page.getByRole('checkbox', { name, exact: true })
    await row.uncheck()
    await expect(row).not.toBeChecked()
    if (value > 1) await expect(selected(value - 1)).toBeVisible()
    await page.getByRole('button', { name: 'Clear selection' }).click()
    await expect(ticked).toHaveCount(0)
  }
  expect(failures).toEqual([])
})

test('a range over items selected by Select these holds each item once', async ({
  page,
  isMobile,
}) => {
  test.skip(
    process.env.BROWSE_RANGE_FIXTURE !== '1',
    'Needs more rows than one window: the Browse range preview fixture',
  )
  test.skip(isMobile, 'Shift-click extends a range at desktop width')
  const failures = watchFailures(page)
  await page.goto('/albums?view=table')
  const root = await openPanel(page, false)
  const total = await resultsCount(page, 'albums')
  const { button, value } = await numberButton(
    root,
    /^[\d,]+ albums with Pop · the current results\. Show them\.$/,
  )
  await button.click()
  const drawer = page.getByRole('dialog', { name: drawerName })
  await drawer
    .getByRole('button', { name: `Select these ${value.toLocaleString('en')}` })
    .click()
  await expect(drawer).toBeHidden()
  const first = browseRow(page, 1)
  await expect(first).toBeChecked()
  await first.uncheck()
  await expect(
    page.getByRole('button', {
      name: `${(value - 1).toLocaleString('en')} selected`,
      exact: true,
    }),
  ).toBeVisible()
  await scrollToBrowseRow(page, total, false)
  await browseRow(page, total).click({ modifiers: ['Shift'] })
  // Every result, each once, however many were already selected by ID.
  await expect(
    page.getByRole('button', {
      name: `${total.toLocaleString('en')} selected`,
      exact: true,
    }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const dialog = page.getByRole('dialog', { name: 'Add to playlist' })
  await expect(
    dialog.getByText(`${total.toLocaleString('en')} albums selected`),
  ).toBeVisible()
  await expect(dialog.getByLabel('Destination playlist')).toBeEnabled()
  await expect(dialog.getByText(/already selected in Browse/)).toHaveCount(0)
  expect(failures).toEqual([])
})

test('the phone sheet has every column and keeps its scroll when a tag is tapped', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'The sheet is the phone form of the panel')
  const failures = watchFailures(page)
  await page.goto('/albums')
  const sheet = await openPanel(page, true)
  await expect(
    sheet.getByRole('heading', { name: 'Tags of these albums' }),
  ).toBeVisible()
  for (const name of ['Tag', 'Albums', 'Album tags', 'Artist tags', 'Library'])
    await expect(
      sheet.getByRole('columnheader', { name: new RegExp(`^${name}`) }),
    ).toBeVisible()
  await expect(
    sheet.getByRole('button', {
      name: 'Counts per tag location and in the library',
    }),
  ).toHaveCount(0)
  // The tag and first count columns open whole; the rest are a swipe away.
  const body = sheet.locator('.browse-tags-sheet')
  const whole = await body.evaluate((element) => {
    const right = element.getBoundingClientRect().right
    return [...element.querySelectorAll('th')].map(
      (cell) => cell.getBoundingClientRect().right <= right,
    )
  })
  expect(whole.slice(0, 2)).toEqual([true, true])
  expect(whole.slice(2)).toContain(false)
  await sheet.getByRole('button', { name: 'Expand all' }).click()
  const position = await body.evaluate((element) => {
    element.scrollTop = Math.round(
      (element.scrollHeight - element.clientHeight) / 2,
    )
    element.scrollLeft = 24
    return { top: element.scrollTop, left: element.scrollLeft }
  })
  expect(position.top).toBeGreaterThan(0)
  expect(position.left).toBeGreaterThan(0)
  // A tag name in view near the end of the list.
  const name = await body.evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    const names = [...element.querySelectorAll('button.browse-tags-name')]
    const shown = names.filter((button) => {
      const box = button.getBoundingClientRect()
      return box.top >= bounds.top + 40 && box.bottom <= bounds.bottom
    })
    return shown.at(-1)?.textContent ?? ''
  })
  expect(name).not.toBe('')
  await sheet.getByRole('button', { name, exact: true }).tap()
  await expect
    .poll(() => urlFilters(page))
    .toEqual([{ field: 'genre', value: name }])
  await expect(
    sheet.getByRole('button', { name, exact: true }),
  ).toHaveAttribute('data-mode', 'any')
  await expect(sheet).toBeVisible()
  const after = await body.evaluate((element) => ({
    top: element.scrollTop,
    left: element.scrollLeft,
    // A recount that lists fewer rows can only end the list higher up.
    end: element.scrollHeight - element.clientHeight,
  }))
  expect(after).toEqual({
    top: Math.min(position.top, after.end),
    left: position.left,
    end: after.end,
  })
  expect(after.top).toBeGreaterThan(0)
  expect(failures).toEqual([])
})

test('Albums Ratings counts the ranking and Hide without a score recounts', async ({
  page,
  isMobile,
}) => {
  const failures = watchFailures(page)
  await page.goto('/albums/ratings')
  const root = await openPanel(page, isMobile)
  const withTags =
    /^[\d,]+ albums with tags · the current results\. Show them\.$/
  const shown = (await numberButton(root, withTags)).value
  if (isMobile)
    await root.getByRole('button', { name: 'Close', exact: true }).click()
  const hide = page.getByRole('checkbox', { name: /without a score/ })
  await hide.setChecked(!(await hide.isChecked()))
  const root2 = isMobile ? await openPanel(page, true) : root
  await expect
    .poll(async () => (await numberButton(root2, withTags)).value)
    .not.toBe(shown)
  const url = page.url()
  await checkCell(
    page,
    isMobile,
    url,
    /^[\d,]+ albums with Rock · the current results\. Show them\.$/,
    'albums',
  )
  expect(failures).toEqual([])
})
