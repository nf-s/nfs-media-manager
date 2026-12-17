import { expect, test } from '@playwright/test'
import { applyFieldFilter, urlFilters } from './preview'
import { chooseRatingsView } from './browse-pages'

test('Album and artist tags with the same name remain separate in Ratings search', async ({
  page,
}) => {
  await page.route('**/albums/facets?**', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: [
          {
            field: 'albumTag',
            value: 'fixture tag',
            label: 'Album tags: Fixture tag',
            count: 2,
          },
          {
            field: 'artistTag',
            value: 'fixture tag',
            label: 'Artist tags: Fixture tag',
            count: 2,
          },
        ],
      },
    }),
  )
  await page.goto('/albums/ratings')
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill('fixture tag')
  await expect(
    page.getByRole('listbox', { name: 'Filter suggestions' }),
  ).toContainText('Artist tags: Fixture tag')
  expect(urlFilters(page)).toEqual([])
  await applyFieldFilter(page, 'fixture tag', 'Artist tags: Fixture tag')
  // Escape keeps the draft. Reopen the list for the same text.
  await search.press('ArrowDown')
  await applyFieldFilter(page, 'fixture tag', 'Album tags: Fixture tag')
  const filters = urlFilters(page)
  expect(filters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ field: 'albumTag', value: 'fixture tag' }),
      expect.objectContaining({ field: 'artistTag', value: 'fixture tag' }),
    ]),
  )
  await page.reload()
  expect(urlFilters(page)).toEqual(filters)
  const response = page.waitForRequest((r) =>
    r.url().endsWith('/ratings/sources'),
  )
  await chooseRatingsView(page, 'Sources')
  expect(JSON.parse((await response).postDataJSON().browse.filters)).toEqual(
    filters,
  )
})
