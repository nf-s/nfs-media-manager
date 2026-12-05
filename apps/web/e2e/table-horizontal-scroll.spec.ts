import { expect, test } from '@playwright/test'

for (const path of [
  '/films/ratings',
  '/albums/ratings',
  '/films?view=table',
  'artist albums',
]) {
  test(`selection and title follow horizontal scroll on mobile at ${path}`, async ({
    page,
    isMobile,
  }) => {
    for (const viewport of [
      { width: 375, height: 812 },
      { width: 844, height: 390 },
    ]) {
      await page.setViewportSize(viewport)
      if (path === 'artist albums') {
        await page.goto('/albums?view=table')
        const artist = page
          .locator('a[data-workspace-href^="/artists/"]')
          .first()
        await expect(artist).toBeVisible()
        const href = await artist.getAttribute('data-workspace-href')
        if (!href) throw new Error('Expected a linked fixture artist')
        await page.goto(href + '?tab=albums&view=table')
      } else await page.goto(path)
      const library = path.startsWith('/films') ? 'films' : 'albums'
      const region = page.getByRole('region', { name: library + ' table' })
      const row = region.locator('tbody tr[data-item-index="0"]')
      await expect(row.getByRole('link').first()).toBeVisible()
      const displacement = await region.evaluate((scroller) => {
        const cells = Array.from(
          scroller.querySelectorAll(
            'thead tr:first-child th:nth-child(-n+2), tbody tr[data-item-index="0"] td:nth-child(-n+2)',
          ),
        )
        scroller.scrollLeft = 0
        const header = cells[0]
        if (!header) throw new Error('Expected a selection header')
        const start = cells.map((cell) => ({
          cell,
          left: cell.getBoundingClientRect().left,
        }))
        scroller.scrollLeft = 200
        return {
          scroll: scroller.scrollLeft,
          cells: start.map(
            ({ cell, left }) => left - cell.getBoundingClientRect().left,
          ),
          headerTop: getComputedStyle(header).top,
          focusInset: getComputedStyle(scroller).scrollPaddingInlineStart,
        }
      })
      expect(displacement.scroll).toBeGreaterThan(40)
      expect(displacement.cells).toHaveLength(4)
      const unpinned = isMobile || viewport.width <= 700
      for (const moved of displacement.cells) {
        expect(moved).toBeCloseTo(unpinned ? displacement.scroll : 0, 0)
      }
      expect(displacement.headerTop).toBe('0px')
      if (unpinned) expect(['auto', '0px']).toContain(displacement.focusInset)
    }
  })
}
