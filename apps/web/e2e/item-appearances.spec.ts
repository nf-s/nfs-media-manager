import { expect, test } from '@playwright/test'
import {
  ItemAppearancePageSchema,
  type ItemAppearancePage,
} from '@repo/schemas/appearances'

const trackId = 'track_3c533604ddc8e1666b42'
const artistId = 'artist_b1bb0af101554be25bf8'
const total = 160
const size = 50

test('the artist playlist count opens the stored library and public appearances', async ({
  page,
}) => {
  await page.goto(`/artists/${artistId}`)
  const total = page.getByRole('link', { name: /\b\d+ playlists?$/ })
  await total.scrollIntoViewIfNeeded()
  await expect(total).toBeInViewport()
  await total.click()

  await expect(page.getByRole('tab', { name: 'Appears in' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(
    page.getByRole('button', { name: 'Include outside library' }),
  ).toHaveAttribute('aria-pressed', 'true')
  const table = page.getByRole('table', { name: 'Appears in' })
  const libraryPlaylist = table.getByRole('link', {
    name: 'Morning Commute',
    exact: true,
  })
  const publicPlaylist = table.getByRole('link', {
    name: 'Night Transit',
    exact: true,
  })
  await expect(libraryPlaylist).toBeInViewport()
  await expect(publicPlaylist).toBeInViewport()
  await publicPlaylist.click()
  await expect(
    page.getByRole('heading', { name: 'Night Transit', exact: true }),
  ).toBeVisible()
})

test('keeps the Appears in table one view tall while it loads and reads further pages only when scrolled to', async ({
  page,
}) => {
  const pages: number[] = []
  let firstPage: ItemAppearancePage | undefined
  await page.route(
    `**/api/v1/tracks/${trackId}/appearances?*`,
    async (route) => {
      const index = Number(
        new URL(route.request().url()).searchParams.get('page'),
      )
      pages.push(index)
      // Later synthetic pages extend the preview's single page of rows.
      if (!firstPage) {
        const response = await route.fetch()
        const { data } = await response.json()
        firstPage = ItemAppearancePageSchema.parse(data)
      }
      const template = firstPage.items[0]
      if (!template) throw new Error('The preview track has no appearance')
      // A slow network: each page arrives well after it was asked for.
      await new Promise((resolve) => setTimeout(resolve, 600))
      const start = (index - 1) * size
      const items = Array.from(
        { length: Math.max(0, Math.min(size, total - start)) },
        (_, offset) => {
          const number = String(start + offset + 1).padStart(3, '0')
          return {
            ...template,
            id: `synthetic-appearance-${number}`,
            name: `Synthetic list ${number}`,
          }
        },
      )
      await route.fulfill({
        json: {
          statusCode: 200,
          message: 'OK',
          data: {
            ...firstPage,
            page: index,
            size,
            totalCount: total,
            pageCount: Math.ceil(total / size),
            items,
          },
        },
      })
    },
  )

  await page.goto(`/tracks/${trackId}?tab=appearances`)
  const region = page.getByRole('region', { name: 'Appears in' })
  const table = page.getByRole('table', { name: 'Appears in' })
  await expect(table.getByText('Synthetic list 001')).toBeVisible()
  await expect(
    table.getByRole('row').filter({ hasText: 'Synthetic list 001' }),
  ).toHaveCSS('height', '32px')
  const measure = () =>
    region.evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      columns: [...element.querySelectorAll('thead th')].map(
        (cell) => cell.getBoundingClientRect().width,
      ),
    }))
  const loaded = await measure()
  // Long enough for the other three pages to have arrived, had they been read.
  await page.waitForTimeout(3000)
  expect(await measure()).toEqual(loaded)
  expect(loaded.height).toBeLessThan(page.viewportSize()?.height ?? 0)
  expect([...new Set(pages)]).toEqual([1])

  for (let next = 2; next <= Math.ceil(total / size); next += 1) {
    await region.evaluate((element) =>
      element.scrollTo({ top: element.scrollHeight }),
    )
    const first = String((next - 1) * size + 1).padStart(3, '0')
    await expect(table.getByText(`Synthetic list ${first}`)).toBeVisible()
  }
  await expect(table.getByText('Synthetic list 160')).toBeVisible()
  expect(pages).toContain(4)
})
