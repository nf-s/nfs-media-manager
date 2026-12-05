import { expect, test } from '@playwright/test'
import { idAt } from '../../server/integration/fixtures/browse-range-selection'

test.skip(
  process.env.BROWSE_RANGE_FIXTURE !== '1',
  'Requires the Browse range preview fixture',
)

const tables: ('tracks' | 'albums' | 'artists')[] = [
  'tracks',
  'albums',
  'artists',
]
for (const table of tables) {
  test(`review, commit and undo an explicit ${table} range`, async ({
    page,
  }) => {
    const artist = table === 'artists'
    const kind = table.slice(0, -1)
    const mergePath = '/api/v1/library-changes/' + kind + '-merges'
    const ids = [idAt(table, 2), idAt(table, 3)]
    await page.goto(
      `/${table}?view=table&q=Range+fixture&direction=asc&sortBy=${artist ? 'name' : 'title'}&groupRecordings=false`,
    )
    await page.getByRole('checkbox', { name: /^Select row 3, / }).click()
    await page
      .getByRole('checkbox', { name: /^Select row 4, / })
      .click({ modifiers: ['Shift'] })
    const writes: unknown[] = []
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        new URL(request.url()).pathname === mergePath
      )
        writes.push(request.postDataJSON())
    })
    const open = page.getByRole('button', { name: 'Merge', exact: true })
    await open.click()
    const review = page.getByRole('dialog', {
      name: 'Merge ' + table,
      exact: true,
    })
    const keep = review.getByRole('combobox', {
      name: table === 'albums' ? 'Primary edition' : 'Shown as',
    })
    await expect(keep).toHaveValue(ids[0] ?? '')
    await review.getByText('Selected IDs (2)', { exact: true }).click()
    for (const id of ids)
      await expect(
        review.getByRole('cell', { name: id, exact: true }),
      ).toBeVisible()
    await review.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(writes).toEqual([])
    await open.click()
    await keep.selectOption(ids[1] ?? '')
    await review.getByRole('button', { name: 'Merge', exact: true }).click()
    const undo = page.getByRole('button', { name: 'Undo', exact: true })
    const safety = page.getByRole('dialog', { name: /^Merge 2 / })
    await expect(safety.or(undo).first()).toBeVisible()
    if (await safety.isVisible()) {
      const acknowledgement = safety.getByRole('checkbox', {
        name: /I confirm/,
      })
      if (await acknowledgement.isVisible()) await acknowledgement.check()
      await safety.getByRole('button', { name: 'Merge', exact: true }).click()
    }
    await expect(undo).toBeVisible()
    expect(writes.at(-1)).toMatchObject({
      [kind + 'Ids']: ids,
      targetId: ids[1],
    })
    await undo.click()
    await expect(
      page.getByRole('button', { name: 'Redo', exact: true }),
    ).toBeVisible()
  })
}
