import { test, expect } from '@playwright/test'
test('search the complete series catalogue, filter by type and follow either direction of a relationship', async ({
  page,
}) => {
  await page.goto('/collections?mediaType=album')
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/playlists' &&
      url.searchParams.get('libraryScope') === 'all',
  )
  const table = page.getByRole('table', { name: 'Playlists' })
  const archive = 'Lantern Sessions Archive'
  const award = 'Lantern Sessions Series'
  const entry = table.getByRole('link', { name: archive, exact: true })
  await expect(entry).toBeVisible()
  await page
    .getByRole('button', { name: /^Filters, columns and grid size/ })
    .click()
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await drawer
    .getByRole('combobox', { name: 'Column', exact: true })
    .selectOption('seriesType')
  await drawer.getByRole('checkbox', { name: 'Release group award' }).check()
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(table.getByRole('link', { name: award })).toBeVisible()
  await expect(entry).toHaveCount(0)
  await page.getByRole('button', { name: 'Remove Series type filter' }).click()
  await expect(entry).toBeVisible()
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill(archive)
  await search.press('Enter')
  await expect(table.getByRole('link', { name: award })).toHaveCount(0)
  await entry.click()
  const details = page.getByRole('complementary', {
    name: 'Album collection details',
  })
  const series = details.getByRole('tab', { name: 'Series', exact: true })
  const related = details.getByRole('list', {
    name: 'Related series',
    exact: true,
  })
  for (const child of ['Harbour Sessions Series', award]) {
    await series.click()
    await expect(related.getByText(/^Child series ·/)).toHaveCount(2)
    await related.getByRole('link', { name: child, exact: true }).click()
    await expect(
      details.getByRole('heading', { name: child, exact: true }),
    ).toBeVisible()
    await series.click()
    await expect(related.getByText(/^Parent series ·/)).toBeVisible()
    await related.getByRole('link', { name: archive, exact: true }).click()
    await expect(
      details.getByRole('heading', { name: archive, exact: true }),
    ).toBeVisible()
  }
})
