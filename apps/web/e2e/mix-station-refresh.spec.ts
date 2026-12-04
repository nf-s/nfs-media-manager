import { expect, test } from '@playwright/test'
import { BrowsePageSliceSchema } from '@repo/schemas/browse'
import { SubscriptionItemSchema } from '@repo/schemas/subscriptions'
import { webOrigin } from './preview'

test('refreshes one mix, reports a cooldown, and reloads its detail and Browse row', async ({
  page,
}) => {
  const id = 'rinse.pv-lantern-club-1'
  const title = 'Lantern Club warm-up'
  const description = 'Updated description from the synthetic station.'
  const tag = 'Synthetic station tag'
  const path = `${webOrigin}/api/v1/subscriptions/${id}`
  let attempts = 0
  let refreshed = false
  let complete = () => {}
  const updating = new Promise<void>((resolve) => {
    complete = resolve
  })

  await page.route(`${path}/refresh-metadata`, async (route) => {
    expect(route.request().method()).toBe('POST')
    if (++attempts === 1) {
      await route.fulfill({
        status: 429,
        json: {
          statusCode: 429,
          message: 'Rinse FM is cooling down',
          data: null,
        },
      })
      return
    }
    await updating
    refreshed = true
    await route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: { jobId: 'fixture', updated: true },
      },
    })
  })
  await page.route(path, async (route) => {
    if (!refreshed) return route.continue()
    const response = await route.fetch()
    const envelope = await response.json()
    const item = SubscriptionItemSchema.parse(envelope.data)
    await route.fulfill({
      response,
      json: { ...envelope, data: { ...item, description, tags: [tag] } },
    })
  })
  await page.route(
    `${webOrigin}/api/v1/subscriptions/browse-page?*`,
    async (route) => {
      if (!refreshed) return route.continue()
      const response = await route.fetch()
      const envelope = await response.json()
      const data = BrowsePageSliceSchema(SubscriptionItemSchema).parse(
        envelope.data,
      )
      const items = data.items.map((item) =>
        item.id === id ? { ...item, tags: [tag] } : item,
      )
      await route.fulfill({
        response,
        json: { ...envelope, data: { ...data, items } },
      })
    },
  )

  await page.goto('/mixes?view=table&columns=genre')
  await page.getByRole('link', { name: title, exact: true }).click()
  const detail = page.getByRole('complementary', { name: 'Mix details' })
  const more = detail.getByRole('button', { name: /More actions/ })
  const refresh = page.getByRole('menuitem', {
    name: 'Refresh station metadata',
  })
  expect(attempts).toBe(0)
  await more.click()
  await refresh.click()
  await expect(detail.getByRole('alert')).toHaveText('Rinse FM is cooling down')
  await more.click()
  await refresh.click()
  try {
    await expect(more).toHaveAttribute('aria-busy', 'true')
    await expect(more).toHaveAccessibleName(/Refreshing from Rinse FM/)
  } finally {
    complete()
  }
  await expect(detail.getByText(description, { exact: true })).toBeVisible()
  await expect(detail.getByText(tag, { exact: true })).toBeVisible()
  await expect(more).toHaveAccessibleName(/Station metadata updated/)
  await detail.getByRole('button', { name: 'Close details' }).click()
  await expect(
    page.getByRole('row').filter({ hasText: title }).getByText(tag),
  ).toBeVisible()
  expect(attempts).toBe(2)
})
