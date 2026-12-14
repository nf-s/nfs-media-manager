import { expect, test } from '@playwright/test'
import { ImportRunSchema, type ImportRun } from '@repo/schemas/imports'
import { ProviderSummarySchema } from '@repo/schemas/provider'
import {
  SpotifySavedAlbumListingSchema,
  SpotifySavedAlbumListQuerySchema,
  SpotifySavedAlbumSelectionSchema,
  SpotifySavedAlbumsInputSchema,
} from '@repo/schemas/spotify'
import { PlaylistSyncSettingsSchema } from '@repo/schemas/tracks'

const savedAlbumsPath = '/api/v1/spotify/saved-albums'
const now = '2026-01-01T00:00:00.000Z'
const off = {
  schedule: 'off',
  enabledAt: null,
  checkedAt: null,
  nextScheduledAt: null,
}
const first = {
  spotifyId: 'A'.repeat(22),
  mediaItemId: 'synthetic-first-album',
  title: 'First Light',
  artists: ['Synthetic Artist'],
  dateAdded: now,
  inLibrary: false,
}
const existing = {
  ...first,
  spotifyId: 'B'.repeat(22),
  mediaItemId: 'synthetic-existing-album',
  title: 'Second Light',
  inLibrary: true,
}
const newest = {
  ...first,
  spotifyId: 'C'.repeat(22),
  mediaItemId: 'synthetic-newest-album',
  title: 'Third Light',
  dateAdded: '2026-01-02T00:00:00.000Z',
}
const tidal = ProviderSummarySchema.parse({
  id: 'tidal',
  displayName: 'TIDAL',
  description: '',
  surface: 'provider',
  mediaTypes: ['album'],
  rateLimit: { maxConcurrent: 1, minTimeMs: 1500 },
  supportsScrape: true,
  supportsLegacyImport: false,
  secrets: [],
  pluginPath: null,
})
const sonovault = ProviderSummarySchema.parse({
  ...tidal,
  id: 'sonovault',
  displayName: 'Sonovault',
  supportsScrape: false,
  requireExplicitSelection: true,
  secrets: [
    {
      key: 'apiKey',
      label: 'API key',
      required: true,
      configured: true,
      helpText: null,
      placeholder: null,
    },
  ],
})

function ok<T>(data: T) {
  return { json: { statusCode: 200, message: 'OK', data } }
}

test('retains scanned albums across queue updates, imports selected IDs offline, and reloads membership', async ({
  page,
}) => {
  const scans: unknown[] = []
  const additions: unknown[] = []
  const schedules: string[] = []
  let connected = true
  let providers = [tidal, sonovault]
  let listing = SpotifySavedAlbumListingSchema.parse({
    job: null,
    items: [first, existing],
    sync: off,
    page: 1,
    size: 50,
    totalCount: 2,
    pageCount: 1,
  })
  const runs: ImportRun[] = []

  await page.route('**/api/v1/providers', (route) =>
    route.fulfill(ok(providers)),
  )
  await page.route('**/api/v1/spotify/status', (route) =>
    route.fulfill(
      ok({
        configured: true,
        connected,
        expiresAt: null,
        scope: null,
        redirectUri: null,
        playback: false,
        playlists: false,
      }),
    ),
  )
  await page.route('**/api/v1/spotify/account', (route) => {
    expect(route.request().method()).toBe('DELETE')
    connected = false
    return route.fulfill(ok({ disconnected: true }))
  })
  await page.route(
    (url) => url.pathname === savedAlbumsPath,
    (route) => {
      const query = SpotifySavedAlbumListQuerySchema.parse(
        Object.fromEntries(new URL(route.request().url()).searchParams),
      )
      const items = listing.items.filter(
        (item) =>
          query.membership === 'all' ||
          item.inLibrary === (query.membership === 'library'),
      )
      return route.fulfill(
        ok({
          ...listing,
          size: query.size,
          items: items.slice(0, query.size),
          totalCount: items.length,
          pageCount: Math.ceil(items.length / query.size),
        }),
      )
    },
  )
  await page.route(`**${savedAlbumsPath}/status`, (route) =>
    route.fulfill(ok({ job: listing.job, sync: listing.sync })),
  )
  await page.route(`**${savedAlbumsPath}/scan`, (route) => {
    scans.push(
      SpotifySavedAlbumsInputSchema.parse(route.request().postDataJSON()),
    )
    listing.job = {
      jobId: `synthetic-scan-${scans.length}`,
      status: 'queued',
      errorMessage: null,
      finishedAt: null,
      progress: null,
    }
    return route.fulfill(ok({ job: listing.job }))
  })
  await page.route(`**${savedAlbumsPath}/schedule`, (route) => {
    const { schedule } = PlaylistSyncSettingsSchema.parse(
      route.request().postDataJSON(),
    )
    schedules.push(schedule)
    listing.sync =
      schedule === 'off'
        ? { ...listing.sync, schedule, enabledAt: null, nextScheduledAt: null }
        : {
            schedule,
            enabledAt: now,
            checkedAt: null,
            nextScheduledAt: '2026-01-02T00:00:00.000Z',
          }
    return route.fulfill(ok(listing.sync))
  })
  await page.route('**/api/v1/imports', (route) =>
    route.fulfill(ok({ sources: [], runs })),
  )
  await page.route(`**${savedAlbumsPath}/import`, (route) => {
    const request = SpotifySavedAlbumSelectionSchema.parse(
      route.request().postDataJSON(),
    )
    additions.push(request)
    if (additions.length === 1)
      return route.fulfill({
        status: 503,
        json: { statusCode: 503, message: 'Import worker unavailable' },
      })
    const run = ImportRunSchema.parse({
      id: 'synthetic-import',
      mediaType: 'album',
      status: 'queued',
      stage: 'Queued',
      processed: 0,
      total: request.spotifyIds.length,
      errorMessage: null,
      result: null,
      createdAt: now,
      finishedAt: null,
    })
    runs.push(run)
    return route.fulfill(ok(run))
  })

  await page.goto('/imports/spotify?mediaType=album')
  const table = page.getByRole('table', { name: 'Saved albums' })
  const firstAlbum = table.getByRole('checkbox', { name: 'Select First Light' })
  const existingAlbum = table.getByRole('checkbox', {
    name: 'Select Second Light',
  })
  const newestAlbum = table.getByRole('checkbox', {
    name: 'Select Third Light',
  })
  const all = table.getByRole('checkbox', {
    name: 'Select all loaded albums outside the library',
  })
  const scan = page.getByRole('button', {
    name: 'Scan saved albums',
    exact: true,
  })
  const fullScan = page.getByRole('checkbox', { name: 'Scan all saved albums' })
  const limit = page.getByRole('spinbutton', { name: 'Albums to scan' })
  const schedule = page.getByLabel('Automatically add new albums')
  const filter = table.getByRole('button', {
    name: 'Filter Library membership',
  })
  const membership = page.getByRole('dialog', {
    name: 'Filter Library membership',
  })

  await expect(limit).toHaveValue('20')
  await expect(schedule).toHaveValue('off')
  await schedule.selectOption('daily')
  await expect(page.getByText(/^Next check /)).toBeVisible()
  await expect(fullScan).not.toBeChecked()
  await expect(existingAlbum).toBeDisabled()
  await expect(firstAlbum).toBeEnabled()
  await expect(table.locator('tbody')).not.toContainText('Outside library')
  await filter.click()
  await membership.getByRole('checkbox', { name: 'Outside library' }).check()
  await page.keyboard.press('Escape')
  await expect(existingAlbum).toBeHidden()
  await firstAlbum.check()
  await scan.click()
  await expect(
    page.getByRole('link', { name: 'Queued. Open job: Scan saved albums' }),
  ).toBeVisible()
  expect(scans).toEqual([
    { limit: 20, offset: 0, scanAll: false, confirmBroadRun: false },
  ])
  await schedule.selectOption('off')
  await expect(page.getByText(/^Next check /)).toBeHidden()
  await expect(firstAlbum).toBeChecked()

  listing.job = SpotifySavedAlbumListingSchema.parse({
    ...listing,
    job: {
      jobId: 'synthetic-scan-1',
      status: 'failed',
      errorMessage: 'Synthetic scan failure',
      finishedAt: now,
    },
  }).job
  await expect(
    page.getByText('Synthetic scan failure', { exact: true }),
  ).toBeVisible()
  await expect(firstAlbum).toBeChecked()
  await fullScan.check()
  await expect(limit).toBeDisabled()
  await scan.click()
  await expect(
    page.getByRole('link', { name: 'Queued. Open job: Scan saved albums' }),
  ).toBeVisible()
  expect(scans).toHaveLength(2)
  expect(scans[1]).toEqual({
    limit: 20,
    offset: 0,
    scanAll: true,
    confirmBroadRun: true,
  })

  listing = SpotifySavedAlbumListingSchema.parse({
    ...listing,
    job: {
      jobId: 'synthetic-scan-2',
      status: 'succeeded',
      errorMessage: null,
      finishedAt: now,
    },
    items: [newest, first, existing],
    totalCount: 3,
  })
  await expect(newestAlbum).toBeEnabled()
  await expect(firstAlbum).toBeChecked()
  await expect(newestAlbum).not.toBeChecked()
  await expect(all).toHaveJSProperty('indeterminate', true)
  await all.check()
  await expect(firstAlbum).toBeChecked()
  await expect(newestAlbum).toBeChecked()

  await schedule.selectOption('weekly')
  await expect(page.getByText(/^Next check /)).toBeVisible()
  const main = page.getByRole('main')
  const connectSpotify = main.getByRole('button', {
    name: 'Connect Spotify',
    exact: true,
  })
  await main.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await page
    .getByRole('dialog', { name: 'Disconnect Spotify?' })
    .getByRole('button', { name: 'Disconnect', exact: true })
    .click()
  await expect(connectSpotify).toBeVisible()
  await expect(firstAlbum).toBeChecked()
  await expect(newestAlbum).toBeChecked()

  const providerOptions = page.getByRole('group', {
    name: 'Fetch metadata from',
  })
  const checkboxes = providerOptions.getByRole('checkbox')
  const sonovaultOption = providerOptions.getByRole('checkbox', {
    name: 'Sonovault',
  })
  const tidalOption = providerOptions.getByRole('checkbox', { name: 'TIDAL' })
  const sonovaultCredits = page.getByText(
    'Sonovault track lookups use one credit per uncached track and run before the album lookup and any selected TIDAL fetch.',
    { exact: true },
  )
  await expect(checkboxes.nth(0)).toHaveAccessibleName('Sonovault')
  await expect(checkboxes.nth(1)).toHaveAccessibleName('TIDAL')
  await expect(sonovaultOption).not.toBeChecked()
  await expect(tidalOption).not.toBeChecked()
  await expect(sonovaultCredits).toBeHidden()

  const add = page.getByRole('button', { name: 'Add to library' })
  await add.click()
  await expect(
    page.getByText('Import worker unavailable', { exact: true }),
  ).toBeVisible()
  await expect(firstAlbum).toBeChecked()
  await expect(newestAlbum).toBeChecked()
  await tidalOption.check()
  await expect(sonovaultCredits).toBeHidden()
  await sonovaultOption.check()
  await expect(sonovaultCredits).toBeVisible()
  await page.getByRole('button', { name: /Add to library/ }).click()
  await expect(
    page.getByRole('link', { name: 'View import progress' }),
  ).toBeVisible()
  const request = {
    spotifyIds: [first.spotifyId, newest.spotifyId],
    providers: [],
    confirmBroadRun: false,
  }
  expect(additions).toEqual([
    request,
    { ...request, providers: ['tidal', 'sonovault'] },
  ])

  listing.items = listing.items.map((item) => ({ ...item, inLibrary: true }))
  runs[0] = ImportRunSchema.parse({
    ...runs[0],
    status: 'succeeded',
    stage: 'Done',
    processed: 2,
    finishedAt: now,
  })
  await expect(table.getByText('No matching scanned albums.')).toBeVisible()
  await expect(page.getByText('0 selected', { exact: true })).toBeVisible()
  await filter.click()
  await membership.getByRole('button', { name: 'All values' }).click()
  await page.keyboard.press('Escape')
  const libraryCells = table.getByRole('cell', {
    name: 'In library',
    exact: true,
  })
  await expect(libraryCells).toHaveCount(3)
  await expect(firstAlbum).toBeDisabled()
  await expect(newestAlbum).toBeDisabled()

  providers = [
    {
      ...tidal,
      safety: {
        halted: true,
        cooldownUntil: null,
        consecutiveFailures: 1,
        requestsLastHour: 0,
        lastError: null,
      },
    },
    {
      ...sonovault,
      secrets: sonovault.secrets.map((field) => ({
        ...field,
        configured: false,
      })),
    },
  ]
  await page.reload()
  await expect(connectSpotify).toBeVisible()
  await expect(scan).toBeHidden()
  await expect(libraryCells).toHaveCount(3)
  await expect(firstAlbum).toBeDisabled()
  await expect(
    providerOptions.getByRole('checkbox', {
      name: 'Sonovault (needs credentials)',
    }),
  ).toBeDisabled()
  await expect(
    providerOptions.getByRole('checkbox', { name: 'TIDAL (halted)' }),
  ).toBeDisabled()
  await expect(schedule).toHaveValue('weekly')
  await schedule.selectOption('off')
  await expect(schedule).toHaveValue('off')
  expect(schedules).toEqual(['daily', 'off', 'weekly', 'off'])
  expect(scans).toHaveLength(2)
})

test('loads saved album pages near the viewport and searches beyond the first page', async ({
  page,
}) => {
  const rows = Array.from({ length: 118 }, (_, index) => ({
    ...first,
    spotifyId: String(index).padStart(22, '0'),
    mediaItemId: `synthetic-page-album-${index}`,
    title: `Album ${String(index).padStart(3, '0')}`,
    inLibrary: index === 117,
  }))
  const pageRequests: number[] = []
  await page.route(`**${savedAlbumsPath}/status`, (route) =>
    route.fulfill(ok({ job: null, sync: off })),
  )
  await page.route(
    (url) => url.pathname === savedAlbumsPath,
    (route) => {
      const query = SpotifySavedAlbumListQuerySchema.parse(
        Object.fromEntries(new URL(route.request().url()).searchParams),
      )
      if (query.size > 1 && !query.q) pageRequests.push(query.page)
      const matched = rows.filter(
        (row) =>
          row.title.toLowerCase().includes(query.q.toLowerCase()) &&
          (query.membership === 'all' ||
            row.inLibrary === (query.membership === 'library')),
      )
      const start = (query.page - 1) * query.size
      return route.fulfill(
        ok({
          job: null,
          sync: off,
          page: query.page,
          size: query.size,
          totalCount: matched.length,
          pageCount: Math.ceil(matched.length / query.size),
          items: matched.slice(start, start + query.size),
        }),
      )
    },
  )
  await page.goto('/imports/spotify?mediaType=album')
  const table = page.getByRole('table', { name: 'Saved albums' })
  await expect(table).toHaveAttribute('aria-rowcount', '119')
  expect(pageRequests).toContain(1)
  expect(pageRequests).not.toContain(3)
  const firstRow = table.getByRole('checkbox', { name: 'Select Album 000' })
  await firstRow.check()
  await page
    .getByRole('region', { name: 'Saved albums' })
    .evaluate((element) => {
      element.scrollTop = 75 * 32
    })
  await expect(
    table.getByRole('checkbox', { name: 'Select Album 075' }),
  ).toBeVisible()
  expect(pageRequests).toContain(2)
  await expect(page.getByText('1 selected', { exact: true })).toBeVisible()

  const search = page.getByRole('searchbox', { name: 'Search saved albums' })
  await search.fill('Album 117')
  await expect(table).toHaveAttribute('aria-rowcount', '2')
  await expect(
    table.getByRole('checkbox', { name: 'Select Album 117' }),
  ).toBeDisabled()
  await expect(page.getByText('0 selected', { exact: true })).toBeVisible()
  await search.fill('No such album')
  await expect(table.getByText('No matching scanned albums.')).toBeVisible()
  await search.clear()
  await expect(firstRow).toBeVisible()
})
