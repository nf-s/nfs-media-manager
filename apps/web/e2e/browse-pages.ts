import { expect, type Page } from '@playwright/test'

// Steps shared by the Browse and Ratings specs. Above 700px the Ratings views
// are a segmented group and the library pages are sidebar items; at 700px and
// below the views are a select and the pages are the Page select beside the
// library select.

export type RatingsView = 'Ranking' | 'Sources' | 'Agreement' | 'Compare'
export type LibraryPage = 'Browse' | 'Ratings'

/** Console errors and failed requests during a test, except cancelled reads. */
export function watchFailures(page: Page) {
  const failures: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(message.text())
  })
  page.on('pageerror', (error) => failures.push(error.message))
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? ''
    if (!/ERR_ABORTED|NS_BINDING_ABORTED|cancel/i.test(reason))
      failures.push(`${request.url()} ${reason}`)
  })
  page.on('response', (response) => {
    if (response.url().includes('/api/') && response.status() >= 400)
      failures.push(`${response.status()} ${response.url()}`)
  })
  return failures
}

/** True when the page shows the phone layout (700px wide or less). */
export function phoneLayout(page: Page) {
  return (page.viewportSize()?.width ?? 1280) <= 700
}

/**
 * The segmented button of a Ratings view. At phone width it is hidden behind
 * the select but still carries the view's pressed and feedback state. While
 * it shows feedback its name starts with that feedback, `Loading… · Compare`.
 */
export function ratingsViewButton(page: Page, view: RatingsView) {
  return page
    .getByRole('group', { name: 'Ratings view', includeHidden: true })
    .getByRole('button', {
      name: new RegExp(`^(.+ · )?${view}$`),
      includeHidden: true,
    })
}

/** The Ratings view select shown at phone width. */
export function ratingsViewSelect(page: Page) {
  return page.getByRole('combobox', { name: 'Ratings view' })
}

/** Chooses a Ratings view with the control the width shows. */
export async function chooseRatingsView(page: Page, view: RatingsView) {
  if (phoneLayout(page))
    await ratingsViewSelect(page).selectOption({ label: view })
  else await ratingsViewButton(page, view).click()
}

/** Checks the Ratings view that is chosen, at either width. */
export async function expectRatingsView(page: Page, view: RatingsView) {
  if (phoneLayout(page))
    await expect(ratingsViewSelect(page)).toHaveValue(view.toLowerCase())
  else
    await expect(ratingsViewButton(page, view)).toHaveAttribute(
      'aria-pressed',
      'true',
    )
}

/** The Options button of the Ratings header (a `<summary>`). */
export function ratingsOptionsButton(page: Page) {
  return page.locator('summary[title="Scoring and display"]')
}

/** The Options popover of the Ratings header. */
export function ratingsOptions(page: Page) {
  return page.getByRole('dialog', { name: 'Scoring and display' })
}

/** Opens the Options popover unless it is open, and returns it. */
export async function openRatingsOptions(page: Page) {
  const options = ratingsOptions(page)
  if (!(await options.isVisible())) await ratingsOptionsButton(page).click()
  await expect(options).toBeVisible()
  return options
}

/** Closes the Options popover if it is open. */
export async function closeRatingsOptions(page: Page) {
  const options = ratingsOptions(page)
  if (await options.isVisible()) await ratingsOptionsButton(page).click()
  await expect(options).toBeHidden()
}

/** Opens Scoring settings through Options and returns the Scoring dialog. */
export async function openScoring(page: Page) {
  const options = await openRatingsOptions(page)
  await options
    .getByRole('button', { name: 'Scoring settings', exact: true })
    .click()
  const scoring = page.getByRole('dialog', { name: 'Scoring', exact: true })
  await expect(scoring).toBeVisible()
  return scoring
}

/** The Page select beside the library select at phone width. */
export function pageSelect(page: Page) {
  return page.getByRole('combobox', { name: 'Page', exact: true })
}

/**
 * Moves between Browse and Ratings of the open library the way a person
 * does: by the sidebar item, or by the Page select at phone width.
 */
export async function goToLibraryPage(page: Page, destination: LibraryPage) {
  const library = new URL(page.url()).pathname.split('/')[1]
  const path = destination === 'Browse' ? `/${library}` : `/${library}/ratings`
  if (phoneLayout(page))
    await pageSelect(page).selectOption({ label: destination })
  else
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: destination, exact: true })
      .click()
  await expect(page).toHaveURL((url) => url.pathname === path)
}
