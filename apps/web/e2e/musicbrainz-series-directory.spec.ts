import { test, expect } from '@playwright/test'
test('search the complete series catalogue, filter by type and follow either direction of a relationship', async ({
  page,
}) => {
  await page.goto('/collections?mediaType=album')
  await page.getByRole('link', { name: 'MusicBrainz series catalogue' }).click()
  const table = page.getByRole('table', {
    name: 'MusicBrainz series',
    exact: true,
  })
  await expect(table.getByText('Lantern Sessions Archive')).toBeVisible()
  await page
    .getByLabel('Series type', { exact: true })
    .selectOption('Release group award')
  await expect(table.getByText('Lantern Sessions Series')).toBeVisible()
  await expect(table.getByText('Lantern Sessions Archive')).toHaveCount(0)
  await page.getByLabel('Series type', { exact: true }).selectOption('')
  await page.getByLabel('Search series').fill('Lantern Sessions Archive')
  await table.getByRole('link', { name: 'Lantern Sessions Archive' }).click()
  const related = page.getByRole('table', { name: 'Related series' })
  await expect(related.getByText('Child ·', { exact: false })).toHaveCount(2)
  await related.getByRole('link', { name: 'Harbour Sessions Series' }).click()
  await expect(related.getByText('Parent ·', { exact: false })).toBeVisible()
  await related.getByRole('link', { name: 'Lantern Sessions Archive' }).click()
  await related.getByRole('link', { name: 'Lantern Sessions Series' }).click()
  await expect(related.getByText('Parent ·', { exact: false })).toBeVisible()
})
