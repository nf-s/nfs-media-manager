import { routeQueuedBatch } from './fixtures/jobs'
import { expect, test } from '@playwright/test'
import { z } from 'zod'
import {
  LibraryPlaylistCreatedSchema,
  LibraryPlaylistEntriesPageSchema,
  LibraryPlaylistEntryAdditionSchema,
} from '@repo/schemas/library-playlists'
import {
  BrowseSourcePreviewSchema,
  BrowseSourceQueueInputSchema,
} from '@repo/schemas/browse-sources'
import { apiOrigin, webOrigin } from './preview'
import { idAt } from '../../server/integration/fixtures/browse-range-selection'
import { browseRow, scrollToBrowseRow } from './browse-range-table'

test.skip(
  process.env.BROWSE_RANGE_FIXTURE !== '1',
  'Requires the Browse range preview fixture',
)

test('add a scrolled range, open its playlist and scrape its actual members', async ({
  page,
  isMobile,
}, info) => {
  test.setTimeout(180_000)
  const name = `AAA Selection journey ${info.project.name} ${Date.now()}`
  const list = await page.request.post(
    `${apiOrigin}/api/v1/library-playlists`,
    {
      data: { library: 'tracks', type: 'playlist', name },
      headers: { Origin: webOrigin },
    },
  )
  expect(list.ok()).toBe(true)
  const {
    data: { playlist },
  } = z.object({ data: LibraryPlaylistCreatedSchema }).parse(await list.json())
  const expected = Array.from({ length: 1001 }, (_, i) => idAt('tracks', i))
  await page.goto(
    '/tracks?q=Range+fixture&view=table&sortBy=title&direction=asc&groupRecordings=false',
  )
  const first = browseRow(page, 1)
  await expect(first).toHaveAccessibleName(/range fixture/i)
  // The first page can appear before the count gives the table its full height.
  await expect(
    page.getByRole('button', { name: 'Select all matching', exact: true }),
  ).toBeEnabled()
  if (isMobile) await first.tap()
  else await first.click()
  if (isMobile)
    await page.getByRole('button', { name: 'Select range', exact: true }).tap()
  await scrollToBrowseRow(page, 1001, isMobile)
  const last = browseRow(page, 1001)
  await expect(last).toHaveAccessibleName(/range fixture/i)
  await expect(first).toHaveCount(0)
  if (isMobile) await last.tap()
  else await last.click({ modifiers: ['Shift'] })
  await expect(
    page.getByRole('button', { name: '1,001 selected', exact: true }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const dialog = page.getByRole('dialog', {
    name: 'Add 1,001 tracks to a playlist',
    exact: true,
  })
  await expect(dialog.getByText(/Select up to 500 tracks/)).toBeVisible()
  await dialog
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .fill(name)
  const appended = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/library-playlists/${playlist.id}/entries`) &&
      r.request().method() === 'POST',
  )
  await dialog.getByRole('button', { name: new RegExp(name) }).click()
  const response = await appended
  expect(response.ok()).toBe(true)
  expect(
    z
      .object({ data: LibraryPlaylistEntryAdditionSchema })
      .parse(await response.json()).data.ids,
  ).toEqual(expected)
  await expect(
    page.getByText(`Added 1,001 tracks to “${name}”.`, { exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'View details', exact: true }).click()
  const receipt = page.getByRole('dialog', { name: 'Selection result' })
  await expect(receipt.getByText('Affected IDs (1,001)')).toBeVisible()
  await expect(
    receipt.getByRole('cell', { name: idAt('tracks', 0), exact: true }),
  ).toBeVisible()
  await receipt.getByRole('button', { name: 'Close', exact: true }).click()

  await page.getByRole('button', { name: 'Open playlist', exact: true }).click()
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible()
  await expect(
    page.getByText('1,001 tracks', { exact: false }).first(),
  ).toBeVisible()
  await expect(
    page.getByText('Range fixture 0000', { exact: true }).first(),
  ).toBeVisible()
  const actual: string[] = []
  for (let number = 1; number <= 11; number++) {
    const entryResponse = await page.request.get(
      `${apiOrigin}/api/v1/library-playlists/${playlist.id}/entries?page=${number}&size=100`,
    )
    expect(entryResponse.ok()).toBe(true)
    const { data } = z
      .object({ data: LibraryPlaylistEntriesPageSchema })
      .parse(await entryResponse.json())
    actual.push(...data.items.map((entry) => entry.item.id))
  }
  expect(actual).toEqual(expected)

  await page.goto('/playlists?mediaType=track')
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill(name)
  await search.press('Enter')
  await page
    .getByRole('checkbox', { name: `Select row 1, ${name}`, exact: true })
    .click()
  const members = page.waitForResponse((r) =>
    r.url().endsWith('/browse-sources/preview'),
  )
  await page.getByRole('button', { name: 'Scrape items…', exact: true }).click()
  const sourceResponse = await members
  expect(sourceResponse.ok()).toBe(true)
  const preview = z
    .object({ data: BrowseSourcePreviewSchema })
    .parse(await sourceResponse.json()).data
  expect(preview.ids).toEqual(expected)
  expect(
    preview.sources.find((source) => source.id === 'spotify')?.ids,
  ).toEqual(expected)
  const picker = page.getByRole('dialog', { name: 'Scrape playlist items' })
  await expect(
    picker.getByText(
      '1,001 tracks across 1 playlist · shared items counted once',
    ),
  ).toBeVisible()
  await picker
    .getByRole('button', { name: 'Inspect eligible IDs for Spotify' })
    .click()
  await expect(
    picker.getByText(expected[0] ?? '', { exact: true }),
  ).toBeVisible()

  // Inspect the UI's outbound IDs without starting a provider job in the preview.
  await routeQueuedBatch(page, 'preview-batch', 1001)
  const submitted: string[] = []
  await page.route('**/api/v1/browse-sources/queue*', async (route) => {
    const input = BrowseSourceQueueInputSchema.parse(
      route.request().postDataJSON(),
    )
    expect(input.ids).toEqual([playlist.id])
    expect(input.action).toBe('members')
    expect(input.sources.map((source) => source.id)).toEqual(['spotify'])
    const ids = input.sources.flatMap((source) => source.ids)
    submitted.push(...ids)
    await route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          batchId: 'preview-batch',
          warnings: [],
          sources: [
            { id: 'spotify', ids, jobIds: ids.map((id) => 'preview-' + id) },
          ],
        },
      },
    })
  })
  await picker.getByRole('checkbox', { name: 'All eligible sources' }).uncheck()
  await expect(
    picker.getByRole('button', { name: 'Queue 0 requests' }),
  ).toBeDisabled()
  await picker.getByRole('checkbox', { name: /^Spotify/ }).check()
  await picker.getByRole('button', { name: 'Queue 1,001 requests' }).click()
  await expect(
    page.getByText('1,001 source requests for 1,001 tracks', {
      exact: true,
    }),
  ).toBeVisible()
  await expect(
    page.getByRole('link', {
      name: 'Queued, 0 of 1,001. Open batch: Source requests',
    }),
  ).toHaveAttribute('href', '/jobs?batchId=preview-batch')
  expect(submitted).toEqual(expected)
})
