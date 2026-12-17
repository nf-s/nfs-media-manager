import { expect, test } from '@playwright/test'

for (const [playlist, tableName] of [
  ['Liked Songs', 'Playlist tracks'],
  ['Late Shift', 'Tracks'],
] as const) {
  test(`${playlist} uses Tracks Browse actions in the panel and on its page`, async ({
    page,
  }) => {
    await page.goto('/playlists?mediaType=track')
    const link = page
      .getByRole('table', { name: 'Playlists' })
      .getByRole('link', { name: playlist, exact: true })
    await link.click()
    const table = page.getByRole('table', { name: tableName, exact: true })
    await expect(table).toBeVisible()
    const boxes = table.locator('tbody input.ds-check')
    const bar = page.locator('.ds-selection-footer')
    await boxes.first().check()
    await expect(
      bar.getByRole('button', { name: '1 selected', exact: true }),
    ).toBeInViewport()
    await bar.getByRole('button', { name: 'Select range' }).click()
    await boxes.nth(2).click()
    const count = bar.getByRole('button', { name: '3 selected', exact: true })
    await expect(count).toBeVisible()
    await expect(
      bar.getByRole('button', { name: 'Merge', exact: true }),
    ).toBeEnabled()
    await expect(bar.getByRole('button', { name: 'Scrape…' })).toBeVisible()
    await expect(
      bar.getByRole('button', { name: 'Add to playlist' }),
    ).toBeVisible()
    const titles = (
      await table.locator('tbody a.ds-cell-title').allTextContents()
    ).slice(0, 3)
    expect(titles).toHaveLength(3)
    await count.click()
    const dialog = page.getByRole('dialog', { name: '3 selected' })
    await expect(dialog.locator('tbody tr')).toHaveCount(3)
    for (const title of titles)
      if (title)
        await expect(
          dialog.getByText(title, { exact: true }).first(),
        ).toBeVisible()
    await dialog.getByRole('button', { name: 'Close' }).click()
    await bar.getByRole('button', { name: 'Scrape…' }).click()
    const scrape = page.getByRole('dialog', { name: 'Scrape tracks' })
    await expect(scrape.getByText('3 tracks selected')).toBeVisible()
    await scrape.getByRole('button', { name: 'Close' }).click()
    await bar.getByRole('button', { name: 'Merge', exact: true }).click()
    const merge = page.getByRole('dialog', { name: 'Merge tracks' })
    await expect(merge.getByLabel('Shown as').locator('option')).toHaveCount(3)
    await merge.getByRole('button', { name: 'Cancel' }).click()
    await bar.getByRole('button', { name: 'Add to playlist' }).click()
    const add = page.getByRole('dialog', {
      name: 'Add 3 tracks to a playlist',
      exact: true,
    })
    const search = add.getByRole('searchbox', {
      name: 'Find a playlist or folder',
    })
    await expect(search).toBeVisible()
    await search.press('Escape')
    await expect(add).toBeHidden()
    await bar.getByRole('button', { name: 'Clear selection' }).click()
    await expect(bar).toHaveCount(0)
    const inspector = page.locator('.media-inspector')
    await inspector
      .getByRole('button', { name: 'More actions', exact: true })
      .first()
      .click()
    const standalone = inspector.getByRole('menuitem', { name: 'Open page' })
    await standalone.click()
    await expect(inspector).toHaveCount(0)
    await expect(table).toBeVisible()
    if (playlist === 'Late Shift') {
      await expect(
        page.getByRole('button', { name: 'Select all matching', exact: true }),
      ).toHaveCount(0)
      await boxes.first().check()
      await bar.getByRole('button', { name: 'Select range' }).click()
      await page
        .getByRole('region', { name: tableName, exact: true })
        .evaluate((element) => (element.scrollTop = element.scrollHeight))
      await table.locator('tr[aria-rowindex="28"] input.ds-check').click()
      // Three of the 27 entries repeat earlier tracks.
      await expect(
        bar.getByRole('button', { name: '24 selected', exact: true }),
      ).toBeVisible()
      await bar.getByRole('button', { name: 'Clear selection' }).click()
    }
    await table.getByRole('checkbox', { name: 'Select visible rows' }).check()
    await expect(bar.getByRole('button', { name: 'Scrape…' })).toBeVisible()
    await bar.getByRole('button', { name: 'Clear selection' }).click()
  })
}
