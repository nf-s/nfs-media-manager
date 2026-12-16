import { expect, test } from '@playwright/test'
import { applyFieldFilter, readCount, selectRows, urlFilters } from './preview'

const trackCount = /^[\d,]+ tracks$/

for (const library of ['album', 'film']) {
  test(`Metadata uses Browse titles and actions beside ${library} selection`, async ({
    page,
    isMobile,
  }) => {
    await page.goto(`/jobs/metadata?mediaType=${library}`)
    const table = page.getByRole('table', {
      name: library === 'album' ? 'Albums to scrape' : 'Films to scrape',
    })
    const row = table
      .locator('tbody tr')
      .filter({ has: page.locator('a.browse-thumb-link') })
      .first()
    const title = row.locator('a.ds-cell-title')
    await expect(title).toBeVisible()
    const href = await title.getAttribute('href')
    if (!href) throw new Error('Missing detail link')
    await expect(row.locator('a.browse-thumb-link')).toHaveAttribute(
      'href',
      href,
    )
    if (!isMobile) await title.hover()
    await expect(row.locator('[data-place="row"]')).toBeVisible()
    const checkbox = row.getByRole('checkbox')
    await checkbox.check()
    await expect(checkbox).toBeChecked()
    const review = page.getByRole('button', {
      name: /^Review [\d,]+ metadata jobs$/,
    })
    await expect(review).toBeVisible()
    await checkbox.uncheck()
    await expect(review).toBeHidden()
  })
}

test('Metadata suggestions dismiss from Record search and still support keyboard selection', async ({
  page,
}) => {
  await page.goto('/jobs/metadata?mediaType=track')
  const input = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  const list = page.getByRole('listbox', { name: 'Filter suggestions' })
  const record = page.getByRole('button', { name: 'Record search' })
  await expect(record).toBeEnabled()
  await input.fill('Ines Marlowe')
  await expect(list.getByText('Artists: Ines Marlowe')).toBeVisible()
  await expect(page.locator('.browse-menu')).toBeInViewport({ ratio: 1 })
  await input.press('Tab')
  await expect(record).toBeFocused()
  await record.press('Escape')
  await expect(list).toBeHidden()
  await input.focus()
  await input.press('ArrowDown')
  await expect(list.getByRole('option', { selected: true })).toContainText(
    'Artists: Ines Marlowe',
  )
  await input.press('Enter')
  await expect(
    page.getByRole('button', { name: 'Remove Ines Marlowe filter' }),
  ).toBeVisible()
})

test('Metadata selection filters tracks by a field, selects rows and keeps the filter on reload', async ({
  page,
}) => {
  await page.goto('/jobs/metadata?mediaType=track')
  await expect(page.getByText(trackCount)).toBeVisible()
  const [before = 0] = await readCount(page, trackCount)

  await applyFieldFilter(page, 'Ines', 'Artists: Ines Marlowe')
  await expect(
    page.getByRole('button', { name: 'Remove Ines Marlowe filter' }),
  ).toBeVisible()
  expect(urlFilters(page)).toEqual([{ field: 'artist', value: 'Ines Marlowe' }])
  await expect
    .poll(async () => (await readCount(page, trackCount))[0])
    .toBeLessThan(before)
  const [matching = 0] = await readCount(page, trackCount)
  expect(matching).toBeGreaterThan(1)

  await selectRows(page, 2)
  for (const name of [
    'Add to playlist',
    'Scrape…',
    'Merge',
    'Search Spotify tracks',
  ])
    await expect(
      page
        .locator('.ds-selection-footer')
        .getByRole('button', { name, exact: true }),
    ).toBeVisible()

  await page.reload()
  expect(new URL(page.url()).searchParams.get('mediaType')).toBe('track')
  expect(urlFilters(page)).toEqual([{ field: 'artist', value: 'Ines Marlowe' }])
  await expect(
    page.getByRole('button', { name: 'Remove Ines Marlowe filter' }),
  ).toBeVisible()
  await expect(
    page.getByText(`${matching.toLocaleString('en')} tracks`),
  ).toBeVisible()
  await selectRows(page, 1)
})
