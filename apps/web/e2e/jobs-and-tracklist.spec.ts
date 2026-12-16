import { expect, test } from '@playwright/test'

test('Jobs exposes the reason and keeps the original error in the log', async ({
  page,
  isMobile,
}) => {
  if (!isMobile) await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/jobs?status=attention')
  const table = page.getByRole('table', { name: 'Jobs' })
  const reason = 'The provider denied access'
  const row = table.getByRole('row').filter({ hasText: reason }).first()
  if (isMobile) {
    const first = table
      .locator('tbody tr')
      .filter({ has: page.locator('.ds-job') })
      .first()
    for (const width of [360, 375, 390, 844]) {
      await page.setViewportSize({ width, height: width === 844 ? 390 : 812 })
      await expect(first.locator('.ds-job')).toBeInViewport({ ratio: 1 })
      const displacement = await first.evaluate((element) => {
        const table = element.closest('table')
        const scroller = table?.parentElement
        if (!table || !scroller) throw new Error('Missing Jobs table')
        const cells = [
          ...table.querySelectorAll('th'),
          ...element.querySelectorAll('td'),
        ]
        const start = cells.map((cell) => cell.getBoundingClientRect().left)
        scroller.scrollLeft = 160
        const moved = cells.map((cell, i) =>
          Math.round((start[i] ?? 0) - cell.getBoundingClientRect().left),
        )
        scroller.scrollLeft = 0
        return [...new Set(moved)]
      })
      expect(displacement).toEqual([160])
    }
    await page.setViewportSize({ width: 375, height: 812 })
  } else {
    await expect(row.getByText(reason)).toBeInViewport({ ratio: 1 })
  }
  await row.locator('.ds-job').click()
  const inspector = page.getByRole('complementary', { name: 'Job details' })
  await expect(inspector.getByText(reason)).toBeVisible()
  await inspector.getByRole('tab', { name: /^Logs/ }).click()
  await expect(inspector.getByRole('list', { name: 'Job log' })).toContainText(
    'ProviderRequestError: Discogs denied access',
  )
  await page.keyboard.press('Escape')
  await table.locator('[title="Sort by Result"]').click()
  await expect(table.locator('th[aria-sort="ascending"]')).toContainText(
    'Result',
  )
  await expect(table.locator('tbody tr td:nth-child(5)').first()).toHaveText(
    'Cancelled by user',
  )
})

test('a narrow album drawer reveals Edit on a wide touch or mouse screen', async ({
  page,
  isMobile,
}) => {
  await page.setViewportSize(
    isMobile ? { width: 844, height: 390 } : { width: 1440, height: 900 },
  )
  await page.goto('/albums?view=table')
  await page
    .locator('a[data-workspace-href^="/albums/pv-album-"]:visible')
    .first()
    .click()
  const drawer = page.getByRole('complementary', { name: 'Album details' })
  const tabs = drawer.getByRole('tablist', { name: 'Album details' })
  const edit = tabs.getByRole('tab', { name: 'Edit' })
  const later = drawer.getByTitle('Show later tabs', { exact: true })
  const earlier = drawer.getByTitle('Show earlier tabs', { exact: true })
  const handle = drawer.getByRole('separator', { name: 'Resize details panel' })
  async function expectEditRevealed() {
    await expect(earlier).toBeVisible()
    await expect(later).toBeHidden()
    // The tab overlaps the strip's bottom border. Check both horizontal edges.
    await expect(edit).toBeInViewport()
    const exposed = await edit.evaluate((tab) => {
      const box = tab.getBoundingClientRect()
      return [box.left + 1, box.right - 1].every((x) =>
        tab.contains(document.elementFromPoint(x, box.top + box.height / 2)),
      )
    })
    expect(exposed).toBe(true)
  }
  await expect(edit).toBeVisible()
  await expect(later).toBeHidden()
  await handle.press('Home')
  await expect(handle).toHaveAttribute('aria-valuenow', '360')
  await expect(later).toBeVisible()
  const size = isMobile ? '40px' : '32px'
  await expect(later).toHaveCSS('width', size)
  await expect(tabs).toHaveCSS('scroll-padding-inline-start', size)
  if (isMobile) await later.tap()
  else await later.click()
  await expectEditRevealed()
  await edit.click()
  await expect(edit).toHaveAttribute('aria-selected', 'true')
  await handle.press('End')
  await expect(earlier).toBeHidden()
  await handle.press('Home')
  await expectEditRevealed()
  // Returning to the same width before the next paint can still reset scrollLeft.
  await handle.press('End')
  await handle.press('Home')
  await expect(edit).toHaveAttribute('aria-selected', 'true')
  await expectEditRevealed()
})

test('the album drawer fits Scrobbles and remembers column resizing', async ({
  page,
  isMobile,
}) => {
  await page.setViewportSize(
    isMobile ? { width: 360, height: 812 } : { width: 1440, height: 900 },
  )
  await page.goto('/albums?view=table')
  const album = page
    .locator('a[data-workspace-href^="/albums/pv-album-"]:visible')
    .first()
  await album.click()
  const tracks = page.getByRole('table', { name: 'Album tracks' })
  const scrobbles = tracks.getByRole('button', {
    name: 'Scrobbles',
    exact: true,
  })
  await expect(scrobbles).toBeVisible()
  if (isMobile) await scrobbles.scrollIntoViewIfNeeded()
  await expect(scrobbles).toBeInViewport({ ratio: 1 })
  await scrobbles.click()
  await expect(tracks.locator('th[aria-sort]')).toContainText('Scrobbles')
  const handle = tracks.getByRole('separator', { name: 'Resize Scrobbles' })
  const width = Number(await handle.getAttribute('aria-valuenow'))
  await handle.press('ArrowRight')
  await expect(handle).toHaveAttribute('aria-valuenow', String(width + 10))
  await page.reload()
  await expect(handle).toHaveAttribute('aria-valuenow', String(width + 10))
})
