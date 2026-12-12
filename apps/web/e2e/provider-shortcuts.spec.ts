import { expect, test } from '@playwright/test'
import { openRowMore } from './row-actions'

test('open provider pages from consecutive albums and keep the Browse filter', async ({
  page,
  context,
  isMobile,
}) => {
  const filters = [{ field: 'provider', value: 'discogs' }]
  await context.route('https://www.discogs.com/**', (route) =>
    route.fulfill({ contentType: 'text/plain', body: 'Fixture provider page' }),
  )
  for (const view of ['grid', 'list', 'table']) {
    const params = new URLSearchParams({
      view,
      filters: JSON.stringify(filters),
    })
    await page.goto(`/albums?${params}`)
    const inMenu = isMobile && view !== 'grid'
    const groups = page.locator('.ds-play').filter({
      has: page.locator('a[href*="www.discogs.com/"]'),
    })
    for (const index of [0, 1]) {
      const group = groups.nth(index)
      const direct = group.getByRole('link', { name: /^Open on Discogs:/ })
      // Hover the containing result before testing the actual hit target.
      if (!isMobile)
        await group.locator('xpath=ancestor::*[@data-item-index][1]').hover()
      const link = inMenu
        ? (await openRowMore(group)).getByRole('menuitem', {
            name: 'Open on Discogs',
            exact: true,
          })
        : direct
      await expect(link).toBeVisible()
      if (inMenu) {
        await expect(direct).toHaveCount(0)
        await expect(group.getByRole('menuitem').first()).toHaveAccessibleName(
          'Add to queue',
        )
      } else {
        const buttons = link.locator('xpath=preceding-sibling::button')
        await expect(buttons.nth(1)).toHaveAccessibleName(/^Add .* to queue/)
        await expect(buttons.nth(2)).toHaveAccessibleName(/^More actions for /)
      }
      const url = await link.getAttribute('href')
      expect(url).toMatch(/^https:\/\/www\.discogs\.com\/(master|release)\//)
      const opened = page.waitForEvent('popup')
      await link.click()
      const tab = await opened
      try {
        await expect(tab).toHaveURL(url ?? '')
        expect(new URL(page.url()).searchParams.get('filters')).toBe(
          JSON.stringify(filters),
        )
      } finally {
        await tab.close()
      }
    }
  }
  await page
    .getByRole('button', { name: /Remove Discogs filter/i })
    .filter({ visible: true })
    .first()
    .click()
  await expect(page.locator('tr[data-item-index]').first()).toBeVisible()
  await expect(page.locator('.ds-play a')).toHaveCount(0)
})
