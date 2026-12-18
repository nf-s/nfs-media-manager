import { routeQueuedJob } from './fixtures/jobs'
import { expect, test } from '@playwright/test'

test('imports a Discogs list on request and links to the job', async ({
  page,
  isMobile,
}) => {
  const listUrl = 'https://www.discogs.com/lists/Fixture-List/12345'
  const jobId = 'fixture-discogs-list-job'
  await routeQueuedJob(page, jobId)
  const requests: unknown[] = []
  const providerRequests: string[] = []

  await page.route(/^https:\/\/(?:[^/]+\.)?discogs\.com\//, (route) => {
    providerRequests.push(new URL(route.request().url()).hostname)
    return route.abort()
  })
  await page.route('**/api/v1/album-collections/discogs-import', (route) => {
    if (route.request().method() === 'OPTIONS') return route.fallback()
    expect(route.request().method()).toBe('POST')
    requests.push(route.request().postDataJSON())
    if (requests.length === 1) {
      return route.fulfill({
        status: 503,
        json: { statusCode: 503, message: 'Fixture queue unavailable.' },
      })
    }
    return route.fulfill({
      status: 202,
      json: {
        statusCode: 202,
        message: 'Queued',
        data: { jobId, collectionId: 'fixture-discogs-list-collection' },
      },
    })
  })

  const trigger = page.getByRole('button', { name: 'Import Discogs list' })
  await page.goto('/collections?mediaType=film')
  await expect(
    page.getByRole('table', { name: 'Collections & series' }),
  ).toBeVisible()
  await expect(trigger).toHaveCount(0)

  await page.goto('/playlists?mediaType=album')
  await expect(page.getByRole('table', { name: 'Playlists' })).toBeVisible()
  // The server-rendered actions must still target their dialogs after hydration.
  const create = page.getByRole('button', { name: 'New playlist', exact: true })
  await create.click()
  const playlist = page.getByRole('dialog', {
    name: 'New playlist',
    exact: true,
  })
  await expect(
    isMobile ? playlist : playlist.getByLabel('Name', { exact: true }),
  ).toBeFocused()
  await playlist.getByRole('button', { name: 'Cancel' }).click()
  // Reopen from the returned focus before the browser delivers a close event.
  await page.keyboard.press('Enter')
  await expect(
    isMobile ? playlist : playlist.getByLabel('Name', { exact: true }),
  ).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(playlist).toBeHidden()
  await expect(create).toBeFocused()
  await page.goto('/collections?mediaType=album')
  await expect(
    page.getByRole('table', { name: 'Collections & series' }),
  ).toBeVisible()
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Import Discogs list' })
  await expect(dialog).toBeInViewport({ ratio: 1 })
  const url = dialog.getByLabel('Discogs list URL')
  await expect(isMobile ? dialog : url).toBeFocused()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.keyboard.press('Enter')
  await expect(isMobile ? dialog : url).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()

  await trigger.click()
  await url.fill('https://fixture.invalid/lists/Fixture-List/12345')
  const submit = dialog.getByRole('button', { name: 'Import list' })
  await submit.click()
  await expect(dialog.getByRole('alert')).toHaveText(
    'Enter a Discogs list URL.',
  )
  if (isMobile) await expect(url).not.toBeFocused()
  expect(requests).toEqual([])

  await url.fill(listUrl)
  await url.press('Enter')
  await expect(dialog.getByRole('alert')).toHaveText(
    'Fixture queue unavailable.',
  )
  await expect(url).toHaveValue(listUrl)
  await submit.click()
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeDisabled()
  const open = page.getByRole('link', {
    name: 'Queued. Open job: Discogs list import',
    exact: true,
  })
  await expect(open).toHaveAttribute('data-workspace-href', `/jobs/${jobId}`)
  await open.click()
  await expect(page).toHaveURL(new RegExp(`inspect=.*${jobId}`))

  expect(requests).toEqual([{ url: listUrl }, { url: listUrl }])
  expect(providerRequests).toEqual([])
})
