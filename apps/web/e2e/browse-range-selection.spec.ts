import { expect, test, type Page, type Response } from '@playwright/test'
import { z } from 'zod'
import {
  BrowseSelectionResultSchema,
  BrowseSelectionTableSchema,
  type BrowseSelectionTable,
} from '@repo/schemas/browse-selection'
import { idAt } from '../../server/integration/fixtures/browse-range-selection'
import {
  browseRow as row,
  browseTableScroller,
  scrollToBrowseRow,
} from './browse-range-table'

// These cases use the enlarged synthetic fixture instead of the usual preview seed.
test.skip(
  process.env.BROWSE_RANGE_FIXTURE !== '1',
  'Requires the Browse range preview fixture',
)

const textQuery = 'q=Range+fixture'
const primaryQuery = `${textQuery}&view=table&sortBy=title&direction=asc`
const pages: Record<BrowseSelectionTable, string> = {
  tracks: `/tracks?${primaryQuery}&groupRecordings=false`,
  albums: `/albums?${primaryQuery}`,
  artists: `/artists?${textQuery}&view=table&sortBy=name&direction=asc`,
  films: `/films?${primaryQuery}`,
  'films/people': `/people?${textQuery}`,
  subscriptions: `/subscriptions?${primaryQuery}`,
  mixes: `/mixes?${primaryQuery}`,
  'subscriptions/channels': `/subscriptions/channels?${textQuery}`,
  'mixes/shows': `/mixes/shows?${textQuery}`,
  'tracks/playlists': '/playlists?mediaType=track',
  'albums/playlists': '/playlists?mediaType=album',
  'films/playlists': '/playlists?mediaType=film',
  'subscriptions/playlists': '/playlists?mediaType=subscription',
  'mixes/playlists': '/playlists?mediaType=mix',
  'albums/collections': `/collections?mediaType=album&${textQuery}`,
  'films/collections': `/collections?mediaType=film&${textQuery}`,
  'albums/tags': `/tags/all?mediaType=album&${textQuery}`,
  'films/tags': `/tags/all?mediaType=film&${textQuery}`,
}

const rowNumber = (number: number) => number.toLocaleString('en')
const selectionResponse = z.object({ data: BrowseSelectionResultSchema })

const searchBoxes: Partial<Record<BrowseSelectionTable, string>> = {
  'films/people': 'Search people',
  'albums/collections': 'Search collections',
  'films/collections': 'Search collections',
  'albums/tags': 'Search tags',
  'films/tags': 'Search tags',
  'subscriptions/channels': 'Filter by name',
  'mixes/shows': 'Filter by name',
}

async function narrowResults(page: Page, table: BrowseSelectionTable) {
  const label = table.endsWith('/playlists')
    ? 'Search playlists'
    : searchBoxes[table]
  if (label) {
    await page
      .getByRole('searchbox', { name: label })
      .fill('No matching synthetic titles')
    return
  }
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill('No matching synthetic titles')
  await search.press('Enter')
}

async function expectNoPersistentControls(page: Page) {
  await expect(
    page.getByRole('button', { name: 'Go to row', exact: true }),
  ).toHaveCount(0)
  await expect(page.getByText(/^Rows \d[\d,]*[–-]\d/)).toHaveCount(0)
  await expect(page.getByText(/^Tick a row, then Shift-click/)).toHaveCount(0)
}

async function expectIdleSelection(page: Page) {
  await expectNoPersistentControls(page)
  await expect(page.locator('.ds-selection-footer')).toHaveCount(0)
  await expect(
    page.getByRole('button', { name: 'Clear selection', exact: true }),
  ).toHaveCount(0)
}

async function inspectSelection(
  page: Page,
  count: number,
  responses: Response[],
) {
  const label = `${rowNumber(count)} selected`
  await page.getByRole('button', { name: label, exact: true }).click()
  const inspector = page.getByRole('dialog', { name: label })
  await expect(inspector.getByRole('table')).toBeVisible()
  const response = responses.at(-1)
  if (!response)
    throw new Error(
      'The selected rows were not resolved through the Browse API',
    )
  expect(response.ok()).toBe(true)
  const {
    data: { ids },
  } = selectionResponse.parse(await response.json())
  await expect(inspector.getByText(ids[0] ?? '', { exact: true })).toBeVisible()
  await expect(inspector.getByText(/range fixture/i).first()).toBeVisible()
  await inspector.getByRole('button', { name: 'Close', exact: true }).click()
  return ids
}

function mergeLimit(table: BrowseSelectionTable): [string, number] | undefined {
  if (table === 'tracks') return ['tracks', 50]
  if (table === 'albums') return ['albums', 50]
  if (table === 'artists') return ['artists', 50]
  if (table === 'albums/tags' || table === 'films/tags') return ['tags', 101]
}

for (const table of BrowseSelectionTableSchema.options) {
  test(`${table} selects the same ordered IDs after its anchor unmounts`, async ({
    page,
    isMobile,
  }) => {
    test.setTimeout(90_000)
    const resolved: Response[] = []
    page.on('response', (response) => {
      if (response.url().includes('/api/v1/browse-selection/resolve'))
        resolved.push(response)
    })
    await page.goto(pages[table])
    if (table.endsWith('/playlists'))
      await page
        .getByRole('searchbox', { name: 'Search playlists' })
        .fill('Range fixture')
    const anchor = row(page, 1)
    const end = row(page, 1001)
    await expect(anchor).toHaveAccessibleName(/range fixture/i)
    await expect(
      page.getByRole('button', { name: 'Select all matching', exact: true }),
    ).toBeEnabled()
    await expectIdleSelection(page)
    const scroller = browseTableScroller(page)
    const scrollHeight = () =>
      scroller.evaluate((element) => element.clientHeight)
    const idleHeight = await scrollHeight()
    if (isMobile) {
      await anchor.tap()
      await page
        .getByRole('button', { name: 'Select range', exact: true })
        .tap()
      await expect(
        page.getByText('Tap the last row of the range.', { exact: true }),
      ).toBeVisible()
    } else {
      await anchor.click()
    }
    await expect(
      page.getByRole('button', { name: '1 selected', exact: true }),
    ).toBeVisible()
    await expectNoPersistentControls(page)
    await expect.poll(scrollHeight).toBeLessThan(idleHeight)
    await scrollToBrowseRow(page, 1001, isMobile)
    await expect(anchor).toHaveCount(0)
    if (isMobile) await end.tap()
    else await end.click({ modifiers: ['Shift'] })
    await expect(
      page.getByText('Tap the last row of the range.', { exact: true }),
    ).toHaveCount(0)
    const expected = Array.from({ length: 1001 }, (_, i) => idAt(table, i))
    expect(await inspectSelection(page, 1001, resolved)).toEqual(expected)

    const limit = mergeLimit(table)
    if (limit) {
      const [noun, max] = limit
      await page.getByRole('button', { name: 'Merge', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: `Merge ${noun}` })
      await expect(
        dialog.getByText(
          `Merge accepts up to ${max} ${noun} at once. Narrow the selection to continue.`,
        ),
      ).toBeVisible()
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    }

    await scrollToBrowseRow(page, 501, isMobile)
    if (isMobile) await row(page, 501).tap()
    else await row(page, 501).click()
    expect(await inspectSelection(page, 1000, resolved)).toEqual(
      expected.filter((_, i) => i !== 500),
    )

    await page
      .getByRole('button', { name: 'Clear selection', exact: true })
      .click()
    await expectIdleSelection(page)
    await expect.poll(scrollHeight).toBe(idleHeight)
    await scrollToBrowseRow(page, 1001, isMobile)
    await end.click()
    if (isMobile)
      await page
        .getByRole('button', { name: 'Select range', exact: true })
        .tap()
    await scrollToBrowseRow(page, 1, isMobile)
    await expect(end).toHaveCount(0)
    if (isMobile) await anchor.tap()
    else await anchor.click({ modifiers: ['Shift'] })
    expect(await inspectSelection(page, 1001, resolved)).toEqual(expected)

    const activeSort = page
      .locator('th[aria-sort="ascending"] button.ds-th-sort')
      .first()
    await activeSort.click()
    await expect(
      page.getByRole('button', { name: '1,001 selected', exact: true }),
    ).toHaveCount(0)
    await expectIdleSelection(page)
    await anchor.click()
    await expect(
      page.getByRole('button', { name: '1 selected', exact: true }),
    ).toBeVisible()
    await narrowResults(page, table)
    await expect(
      page.getByRole('button', { name: '1 selected', exact: true }),
    ).toHaveCount(0)
    await expectIdleSelection(page)
  })
}

const eligibleTables: BrowseSelectionTable[] = [
  'tracks',
  'albums',
  'artists',
  'films',
  'mixes',
  'albums/collections',
  'tracks/playlists',
  'albums/playlists',
]

for (const table of eligibleTables) {
  test(`${table} applies the source eligibility filter to the real page query`, async ({
    page,
  }) => {
    await page.goto(pages[table])
    await row(page, 1).click()
    await page
      .getByRole('button', { name: /^Filters, columns and grid size/ })
      .click()
    const response = page.waitForResponse((entry) => {
      const url = new URL(entry.url())
      return (
        url.pathname.endsWith('/browse-page') &&
        url.searchParams.get('eligibleOnly') === 'true'
      )
    })
    await page
      .getByRole('checkbox', { name: 'Eligible for at least one source' })
      .check()
    expect((await response).ok()).toBe(true)
    await page.getByRole('button', { name: 'Close filters' }).click()
    await expect(
      page.getByRole('button', { name: '1 selected', exact: true }),
    ).toHaveCount(0)
    await expect
      .poll(() => new URL(page.url()).searchParams.get('eligibleOnly'))
      .toBe('true')
    await page
      .getByRole('button', {
        name: 'Remove Eligible for at least one source filter',
      })
      .click()
    await expect
      .poll(() => new URL(page.url()).searchParams.has('eligibleOnly'))
      .toBe(false)
    await expect(row(page, 1)).toBeVisible()
  })
}

test('select all matching resolves unloaded tracks and changing the presentation clears it', async ({
  page,
}) => {
  const responses: Response[] = []
  page.on('response', (response) => {
    if (response.url().includes('/api/v1/browse-selection/resolve'))
      responses.push(response)
  })
  await page.goto(pages.tracks)
  await expect(row(page, 1)).toBeVisible()
  await expect(row(page, 1002)).toHaveCount(0)
  await page
    .getByRole('button', { name: 'Select all matching', exact: true })
    .click()
  expect(await inspectSelection(page, 1002, responses)).toEqual(
    Array.from({ length: 1002 }, (_, index) => idAt('tracks', index)),
  )
  await page.getByRole('button', { name: 'Grid view', exact: true }).click()
  await page.getByRole('button', { name: 'Table view', exact: true }).click()
  await expect(row(page, 1)).toBeVisible()
  await expect(row(page, 1)).not.toBeChecked()
  await expect(
    page.getByRole('button', { name: '1,002 selected', exact: true }),
  ).toHaveCount(0)
})
