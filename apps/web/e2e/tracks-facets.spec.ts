import { stdout } from 'node:process'
import { expect, test } from '@playwright/test'
import { TRACK_SUGGESTION_FRESHNESS_HEADER } from '@repo/schemas/browse'
import { TrackFilterOptionSchema } from '@repo/schemas/tracks'
import { z } from 'zod'
import { apiOrigin, urlFilters, webOrigin } from './preview'

const FixtureSchema = z.object({ title: z.string().min(1) })
const FacetResponseSchema = z.object({ data: z.array(TrackFilterOptionSchema) })
const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

test('Tracks identifies cached published suggestions and refreshes them on reopen', async ({
  page,
  isMobile,
}) => {
  let published = true
  await page.route('**/api/v1/tracks/facets?*', (route) => {
    const query = new URL(route.request().url()).searchParams.get('q')
    const usePublished = !query && published
    const value = query
      ? 'Typed Artist'
      : usePublished
        ? 'Published Artist'
        : 'Current Artist'
    return route.fulfill({
      headers: usePublished
        ? { [TRACK_SUGGESTION_FRESHNESS_HEADER]: 'published' }
        : {},
      json: {
        statusCode: 200,
        message: 'OK',
        data: [
          { field: 'artist', value, label: `Artists: ${value}`, count: 1 },
        ],
      },
    })
  })

  await page.goto('/tracks')
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  const list = page.getByRole('listbox', { name: 'Filter suggestions' })
  const notice = page.getByRole('status').filter({
    hasText: 'Showing suggestions from the last refresh.',
  })
  await search.click()
  const oldOption = list.getByRole('option', {
    name: /Artists: Published Artist/,
  })
  await expect(oldOption).toBeVisible()
  await expect(notice).toBeVisible({ timeout: 3_000 })
  await oldOption.click()
  await expect
    .poll(() => urlFilters(page))
    .toMatchObject([{ field: 'artist', value: 'Published Artist' }])

  await search.fill('Typed')
  await expect(
    list.getByRole('option', { name: /Artists: Typed Artist/ }),
  ).toBeVisible()
  await expect(notice).toHaveCount(0)

  await search.fill('')
  await expect(notice).toBeVisible()
  await search.press('Escape')
  await expect(list).toHaveCount(0)
  published = false
  if (isMobile) await search.tap()
  else await search.press('ArrowDown')
  await expect(
    list.getByRole('option', { name: /Artists: Current Artist/ }),
  ).toBeVisible()
  await expect(notice).toHaveCount(0)
})

test('Tracks shows current suggestions before the renamed title is published', async ({
  page,
}, info) => {
  await page.goto('/tracks')
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  const list = page.getByRole('listbox', { name: 'Filter suggestions' })
  await expect(
    page
      .getByRole('region', { name: /^tracks (grid|list|table)$/ })
      .locator('[data-item-index]')
      .first(),
  ).toBeVisible()
  await expect(search).toBeEditable()

  const fixturePath = `${apiOrigin}/preview/track-facet-title`
  const headers = { Origin: webOrigin }
  try {
    const fixture = await page.request.post(fixturePath, { headers })
    expect(fixture.status()).toBe(200)
    const { title } = FixtureSchema.parse(await fixture.json())
    const queries = [
      { shape: 'focus', value: '' },
      { shape: 'prefix', value: 'f' },
      { shape: 'typed', value: title },
    ]

    for (const { shape, value } of queries) {
      const began = performance.now()
      const [response] = await Promise.all([
        page.waitForResponse((candidate) => {
          const url = new URL(candidate.url())
          return (
            candidate.request().method() === 'GET' &&
            url.pathname.endsWith('/api/v1/tracks/facets') &&
            url.searchParams.get('q') === value
          )
        }),
        value ? search.fill(value) : search.click(),
      ])
      expect(response.status()).toBe(200)
      expect(await response.headerValue('x-preview-facet-path')).toBe(
        'title-overlay',
      )
      const { data } = FacetResponseSchema.parse(await response.json())
      const typed = shape === 'typed'
      const displayed = typed
        ? data.filter(
            (facet) => facet.field === 'title' && facet.value === title,
          )
        : data.filter(
            (facet) => facet.field !== 'title' && facet.field !== 'playlist',
          )
      if (typed) expect(displayed).toMatchObject([{ value: title, count: 1 }])
      else expect(displayed.length).toBeGreaterThan(0)

      const pattern = new RegExp(
        typed
          ? '^' + escapeRegExp(title) + '(?: · .*)?$'
          : '^(?:' +
              displayed.map((facet) => escapeRegExp(facet.label)).join('|') +
              ')$',
      )
      // Exclude options that can render before the endpoint, such as the
      // standalone text and AI actions and the smart playlist results.
      const option = list
        .getByRole('option')
        .and(
          page.locator(
            typed
              ? 'button:has(.ds-muted:text-is("Open"))'
              : 'button:has(.browse-filter-mark)',
          ),
        )
        .filter({
          has: page.locator('.ds-truncate').filter({ hasText: pattern }),
        })
        .first()
      await option.waitFor({ state: 'visible', timeout: 15_000 })
      const apiMs = Math.round(response.request().timing().responseEnd)
      const visibleMs = Math.round(performance.now() - began)
      stdout.write(
        JSON.stringify({
          viewport: info.project.name,
          shape,
          apiMs,
          visibleMs,
        }) + '\n',
      )
      expect(apiMs).toBeGreaterThanOrEqual(0)
      expect(apiMs).toBeLessThan(1_500)
      expect(visibleMs).toBeLessThan(2_500)
    }
  } finally {
    const removed = await page.request.delete(fixturePath, { headers })
    expect(removed.status()).toBe(204)
  }
})
