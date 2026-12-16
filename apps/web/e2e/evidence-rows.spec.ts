import { expect, test, type Locator } from '@playwright/test'
import { CollectionSimilarSchema } from '@repo/schemas/collection-similar'
import { TagPageSchema } from '@repo/schemas/tags'

async function checkTarget(button: Locator, touch: boolean, height: number) {
  await button.evaluate((element) =>
    element.scrollIntoView({ block: 'center', inline: 'center' }),
  )
  // Wait for the virtual window to settle before sampling its boundary pixels.
  await button.click({ trial: true })
  await expect(button).toHaveCSS('height', height + 'px')
  await expect
    .poll(() =>
      button.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        const x = rect.x + rect.width / 2
        const y = rect.y + rect.height / 2
        return {
          row: element.closest('tr')?.offsetHeight,
          edges: [-19, 19].map((offset) =>
            element.contains(
              document.elementFromPoint(x, Math.round(y + offset)),
            ),
          ),
        }
      }),
    )
    .toEqual({ row: touch ? 40 : 32, edges: [touch, touch] })
}

test('Similar keeps adjacent shared-list targets separate in both orientations', async ({
  page,
  isMobile,
}) => {
  test.setTimeout(120_000)
  const itemId = 'pv-album-01'
  const data = CollectionSimilarSchema.parse({
    itemId,
    lists: 2,
    computedAt: '2026-01-01T00:00:00.000Z',
    stale: false,
    job: null,
    items: [1, 2].map((index) => ({
      id: 'suggestion-' + index,
      title: 'Suggestion ' + index,
      artists: ['Example artist'],
      releaseDate: '2021-05-01',
      artworkUrl: null,
      inLibrary: false,
      spotifyId: null,
      score: 1,
      shared: 1,
      norm: 1,
      listCount: 1,
      lists: [
        {
          collectionId: 'list-' + index,
          name: 'Shared list ' + index,
          provider: null,
          memberCount: 8,
          weight: 1,
          counted: true,
        },
      ],
    })),
  })
  await page.route(`**/api/v1/albums/${itemId}/similar-lists`, (route) =>
    route.fulfill({ json: { statusCode: 200, message: 'OK', data } }),
  )
  await page.goto(`/albums/${itemId}?tab=similar&similarSource=lists`, {
    waitUntil: 'domcontentloaded',
  })
  await page.getByRole('button', { name: 'Table view' }).click()
  const buttons = page
    .getByRole('table', { name: 'Similar albums' })
    .getByRole('button', { name: /^Sources for Suggestion/ })
  await expect(buttons).toHaveCount(2)
  for (const index of [0, 1]) {
    const button = buttons.nth(index)
    await checkTarget(button, isMobile, 20)
    if (isMobile) {
      const box = await button.boundingBox()
      if (!box) throw new Error('Shared lists pill missing')
      await page.touchscreen.tap(
        box.x + box.width / 2,
        box.y + box.height / 2 + (index === 0 ? 19 : -19),
      )
    } else await button.press('Enter')
    await expect(
      page
        .getByRole('region', { name: 'Suggestion ' + (index + 1) })
        .getByRole('link', { name: 'Shared list ' + (index + 1) }),
    ).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(button).toBeFocused()
  }
  if (isMobile) {
    await page.setViewportSize({ width: 844, height: 390 })
    await checkTarget(buttons.first(), true, 20)
  }
})

test('Tags virtual rows reach the last source and resize with the viewport', async ({
  page,
  isMobile,
}) => {
  test.setTimeout(120_000)
  const totalCount = 260
  await page.route('**/api/v1/tags?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    const page = Number(query.get('page'))
    const size = Number(query.get('size'))
    const start = (page - 1) * size
    const data = TagPageSchema.parse({
      page,
      size,
      pageCount: Math.ceil(totalCount / size),
      totalCount,
      items: Array.from(
        { length: Math.min(size, totalCount - start) },
        (_, index) => ({
          id: 'tag-' + (start + index),
          name: 'Example ' + (start + index + 1),
          mediaType: 'album',
          kind: 'genre',
          mediaCount: 1,
          sourceCount: 1,
          sources: [],
        }),
      ),
    })
    return route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
  })
  await page.goto('/tags/all?mediaType=album', {
    waitUntil: 'domcontentloaded',
  })
  const region = page.getByRole('region', { name: 'Tags table' })
  const source = (n: number) =>
    region.getByRole('button', {
      name: 'Sources for Example ' + n,
      exact: true,
    })
  await checkTarget(source(1), isMobile, 24)
  if (isMobile) {
    const box = await source(1).boundingBox()
    if (!box) throw new Error('Source button missing')
    await page.touchscreen.tap(
      box.x + box.width / 2,
      box.y + box.height / 2 + 19,
    )
    await expect(source(1)).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('Escape')
    await expect(source(1)).toBeFocused()
  }
  await region.evaluate((e) => (e.scrollTop = e.scrollHeight))
  await checkTarget(source(totalCount), isMobile, 24)
  const rowOffset = (height: number) =>
    region.evaluate((e, size) => (e.scrollTop - 28) / size, height)
  const before = await rowOffset(isMobile ? 40 : 32)
  await page.setViewportSize(
    isMobile ? { width: 844, height: 390 } : { width: 375, height: 812 },
  )
  await expect
    .poll(() => region.evaluate((e) => e.scrollHeight))
    .toBe(28 + totalCount * 40)
  // Resizing preserves the top row. Fewer rows can now fit below it.
  await expect.poll(() => rowOffset(40)).toBeCloseTo(before, 1)
  await region.evaluate((e) => (e.scrollTop = e.scrollHeight))
  await checkTarget(source(totalCount), true, 24)
  await region.evaluate((e) => (e.scrollTop = 0))
  await checkTarget(source(1), true, 24)
})

test('Tags virtual rows keep focus in Sources when Retry disappears', async ({
  page,
}) => {
  test.setTimeout(120_000)
  let unavailable = true
  await page.route('**/api/v1/tags/provenance?*', (route) =>
    unavailable
      ? route.fulfill({ status: 503, json: { message: 'Sources unavailable' } })
      : route.fulfill({
          json: {
            statusCode: 200,
            message: 'OK',
            data: {
              mediaType: 'album',
              page: 1,
              size: 25,
              pageCount: 0,
              totalCount: 0,
              items: [],
            },
          },
        }),
  )
  await page.goto('/tags/all?mediaType=album', {
    waitUntil: 'domcontentloaded',
  })
  const trigger = page
    .getByRole('table', { name: 'Tags', exact: true })
    .getByRole('button', { name: /^Sources for / })
    .first()
  await trigger.click()
  const panel = page
    .locator('[popover]:popover-open')
    .filter({ has: page.getByRole('button', { name: /^Close sources for / }) })
  const retry = panel.getByRole('button', { name: /Retry/i })
  await expect(retry).toBeVisible()
  const failedRetry = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/v1/tags/provenance' &&
      response.status() === 503,
  )
  await retry.press('Enter')
  await failedRetry
  await expect(retry).toBeEnabled()
  await expect(panel.getByText('Could not load sources.')).toBeVisible()
  unavailable = false
  await retry.press('Enter')
  await expect(panel.getByText('No source metadata was saved.')).toBeVisible()
  await expect(panel).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
})
