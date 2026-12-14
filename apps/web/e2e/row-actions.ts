import { expect, type Locator } from '@playwright/test'
import { phoneLayout } from './browse-pages'

/** Open the phone sheet for this row, keeping any sibling row out of scope. */
export async function openRowMore(row: Locator) {
  const menu = row.getByRole('menu', { name: /^More actions for / })
  if (!(await menu.isVisible())) {
    await row.getByRole('button', { name: /More actions for / }).tap()
    await expect(menu).toBeVisible()
  }
  return menu
}

export async function closeRowMore(row: Locator) {
  if (!phoneLayout(row.page())) return
  const menu = row.getByRole('menu', { name: /^More actions for / })
  // Target the menu itself. Escape on the page can also close its inspector.
  await menu.getByRole('menuitem', { disabled: false }).first().press('Escape')
  await expect(menu).toBeHidden()
}

/** A disabled desktop button appends its reason to the accessible name. */
export async function rowQueue(row: Locator, title: string, exact = true) {
  const direct = row.getByRole('button', {
    name: `Add ${title} to queue`,
    exact,
  })
  if (!phoneLayout(row.page())) return direct
  await expect(direct).toHaveCount(0)
  const menu = await openRowMore(row)
  await expect(menu).toHaveAccessibleName(`More actions for ${title}`)
  const first = menu.getByRole('menuitem').first()
  await expect(first).toHaveAccessibleName('Add to queue')
  return first
}

export async function rowSearch(row: Locator, title: string) {
  const direct = row.getByRole('button', { name: `Match ${title} to Spotify` })
  if (!phoneLayout(row.page())) return direct
  await expect(direct).toHaveCount(0)
  const menu = await openRowMore(row)
  await expect(menu).toHaveAccessibleName(`More actions for ${title}`)
  return menu.getByRole('menuitem', { name: 'Match to Spotify', exact: true })
}

export async function expectNoRowSearch(row: Locator, title: string) {
  await expect(await rowSearch(row, title)).toHaveCount(0)
  await closeRowMore(row)
}
