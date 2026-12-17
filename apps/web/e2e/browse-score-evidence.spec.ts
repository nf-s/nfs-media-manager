import { expect, test } from '@playwright/test'

for (const [library, field, label] of [
  ['albums', 'ratingRymValue', 'RYM rating'],
  ['films', 'ratingImdbValue', 'IMDb rating'],
] satisfies [string, string, string][]) {
  test(`${library} scores open their field and return to the same Browse result`, async ({
    page,
    isMobile,
  }) => {
    test.setTimeout(180_000)
    await page.goto(`/${library}?view=table&sortBy=${field}&density=standard`, {
      waitUntil: 'domcontentloaded',
    })
    const views = page.getByRole('group', { name: 'Browse views' })
    // Narrow lists omit the entire metadata column.
    for (const view of isMobile
      ? ['Table', 'Grid']
      : ['Table', 'List', 'Grid']) {
      await views.getByRole('button', { name: view + ' view' }).click()
      const results = page.getByRole('region', {
        name: library + ' ' + view.toLowerCase(),
      })
      const scores = results.getByRole('link', {
        name: new RegExp('^' + label + ':'),
      })
      // Moving the phone player below the drawer must not shift the last rows.
      const atEnd = isMobile && library === 'films' && view === 'Table'
      const score = atEnd ? scores.last() : scores.first()
      await expect(score).toBeVisible({ timeout: 60_000 })
      const href = await score.getAttribute('data-workspace-href')
      await score.scrollIntoViewIfNeeded()
      if (atEnd)
        await results.evaluate((area) => (area.scrollTop = area.scrollHeight))
      const scroll = () =>
        results.evaluate((element) => [element.scrollTop, element.scrollLeft])
      const before = await scroll()
      if (atEnd) expect(before[0]).toBeGreaterThan(0)
      if (isMobile) await score.tap()
      else await score.press(view === 'List' ? 'Space' : 'Enter')
      const fields = page.getByRole('table', { name: 'All fields' })
      const selected = fields.locator('tr[aria-selected="true"]')
      await expect(selected.locator('td').first()).toHaveText(label, {
        timeout: 60_000,
      })
      await expect(selected).toBeInViewport()
      if (library === 'albums')
        await expect(
          fields.locator('tr[aria-selected="true"] + tr td:first-child'),
        ).toHaveText('RYM votes')
      // The next score for this item should override a prior inspector position.
      await page
        .locator('.inspector-scroll')
        .evaluate((area) => area.scrollTo(0, 0))
      await expect(selected).not.toBeInViewport()
      if (library === 'albums' && view === 'Table') {
        // Back preserves where the reader left the album, unlike a new score link.
        const artist = page
          .locator(
            '.inspector-scroll .ds-detail-by a[data-workspace-href^="/artists/"]',
          )
          .first()
        if (isMobile) await artist.tap()
        else await artist.press('Enter')
        const details = page.getByRole('complementary', {
          name: 'Artist details',
        })
        await details.getByRole('button', { name: 'Back', exact: true }).click()
        await expect(selected).toBeVisible()
        await expect(artist).toBeInViewport()
        await expect(selected).not.toBeInViewport()
      }
      await page
        .getByRole('button', { name: 'Close details', exact: true })
        .click()
      await expect(score).toBeFocused()
      expect(await score.getAttribute('data-workspace-href')).toBe(href)
      expect(new URL(page.url()).searchParams.get('sortBy')).toBe(field)
      expect(await scroll()).toEqual(before)
    }
  })
}
