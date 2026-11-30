import { expect, test } from '@playwright/test'

test('opens the library chosen while the Search page is starting', async ({
  page,
}) => {
  let releaseScripts = () => {}
  const scripts = new Promise<void>((resolve) => {
    releaseScripts = resolve
  })
  await page.route('**/_next/static/**/*.js*', async (route) => {
    await scripts
    await route.continue()
  })

  const library = page.getByRole('combobox', { name: 'Library', exact: true })
  try {
    await page.goto('/search', { waitUntil: 'commit' })
    await expect(library).toHaveValue('all')
    await library.selectOption('track')
  } finally {
    releaseScripts()
  }

  await expect(page).toHaveURL(/\/tracks(?:\?|$)/)
  await expect(library).toHaveValue('track')
  await expect(
    page.getByRole('combobox', { name: 'Search and filter library' }),
  ).toBeVisible()
  await library.selectOption('all')
  await expect(
    page.getByRole('searchbox', { name: 'Search everything' }),
  ).toBeVisible()
})
