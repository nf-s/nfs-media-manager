import { expect, test } from '@playwright/test'
import {
  PlaylistExploreSchema,
  PlaylistMatchQuoteSchema,
} from '@repo/schemas/playlist-explore'

import {
  PlaylistOverlapPageSchema,
  PLAYLIST_OVERLAP_TASK,
} from '@repo/schemas/playlist-overlap'
import { queuedJob } from './fixtures/jobs'

test('an app playlist shows ranked evidence and queues missing lists independently', async ({
  page,
  isMobile,
}) => {
  const reads: string[] = []
  const source = { read: 1, missing: 1, skipped: 0, job: null, progress: null }
  await page.route('**/api/v1/playlist-explore/**', (route) => {
    const request = route.request()
    const { pathname, searchParams } = new URL(request.url())
    expect(pathname).toContain('/playlist-explore/library-playlist/')
    if (request.method() === 'POST') {
      expect(pathname).toMatch(/\/read$/)
      reads.push(searchParams.get('provider') ?? '')
    } else {
      expect(request.method()).toBe('GET')
      expect(searchParams.get('browse')).toBe('true')
    }
    const data = PlaylistExploreSchema.parse({
      kind: 'library-playlist',
      playlistId: pathname.split('/')[5],
      tracks: ['First track', 'Second track'].map((title, position) => ({
        title,
        position,
        artists: ['Example artist'],
        trackId: null,
        tidal: position ? 'skipped' : 'read',
        lastfm: position ? 'missing' : 'read',
      })),
      tidal: { ...source, skipped: 1 },
      lastfm: {
        ...source,
        budget: {
          budget: { period: 'month', limit: 100 },
          remaining: 10,
          used: 90,
          resetsAt: '2026-02-01T00:00:00.000Z',
        },
        ...(reads.includes('lastfm')
          ? {
              job: {
                jobId: 'fixture-job',
                status: 'running',
                errorMessage: null,
                createdAt: '2026-01-01T00:00:00.000Z',
                finishedAt: null,
              },
              progress: { done: 0, total: 1 },
            }
          : {}),
      },
      rows: [
        {
          primary: 'lastfm',
          tidal: {
            tidalId: '188',
            title: 'Stored suggestion',
            artists: ['Example artist'],
            code: null,
            version: null,
            durationSec: 200,
            releaseDate: null,
            url: 'https://tidal.com/browse/track/188',
            state: 'unsearched',
            library: null,
            spotify: null,
          },
          lastfm: {
            provider: 'lastfm',
            lastfmPath: 'example artist/stored suggestion',
            title: 'Stored suggestion',
            artists: ['Example artist'],
            match: 0.5,
            durationSec: 200,
            url: 'https://www.last.fm/music/Example+artist/_/Stored+suggestion',
            state: 'library',
            library: {
              id: 'stored',
              title: 'Stored suggestion',
              artworkUrl: null,
              spotifyId: null,
              album: null,
              albumName: null,
              trackCount: null,
            },
            libraryMatch: {
              basis: 'lastfm-scrobble',
              value: 'Example artist – Stored suggestion',
            },
          },
          evidence: {
            tracks: 1,
            sources: 2,
            links: 2,
            tidal: [{ track: 0, position: 4 }],
            lastfm: [{ track: 0, position: 12 }],
          },
        },
      ],
      total: 101,
      size: 100,
      page: Number(searchParams.get('page') ?? 1),
    })
    return route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
  })
  await page.goto('/playlists?mediaType=track')
  await page
    .getByRole('table', { name: 'Playlists' })
    .getByRole('link', { name: 'Late Shift', exact: true })
    .click()
  await page.getByRole('tab', { name: 'Explore', exact: true }).click()
  const tab = page.getByRole('tabpanel', { name: 'Explore' })
  await expect(
    tab.getByText(/1 without a TIDAL ID · Last.fm 10 left/),
  ).toBeVisible()
  await tab
    .getByRole('button', { name: 'Sources for Stored suggestion' })
    .click()
  await expect(tab.getByText('Position 4', { exact: true })).toBeVisible()
  await expect(tab.getByText('Position 12', { exact: true })).toBeVisible()
  await tab
    .getByRole('button', { name: 'Close sources for Stored suggestion' })
    .click()
  await tab.getByRole('button', { name: 'Next page' }).click()
  await expect(tab.getByText(/Page 2 of 2/)).toBeVisible()
  await tab.getByRole('button', { name: 'Previous page' }).click()
  await tab.getByRole('button', { name: 'List view' }).click()
  const row = tab.locator('.ds-row').filter({ hasText: 'Stored suggestion' })
  if (!isMobile) await row.hover()
  const more = row.getByRole('button', {
    name: 'More actions for Stored suggestion',
  })
  await more.click()
  await page.getByRole('menuitem', { name: 'Playlist evidence' }).click()
  const evidence = page.getByRole('dialog', { name: 'Stored suggestion' })
  await expect(evidence.getByText('Example artist – First track')).toHaveCount(
    2,
  )
  await evidence.getByRole('button', { name: 'Close' }).click()
  if (!isMobile) await row.hover()
  await more.click()
  await page.getByRole('menuitem', { name: 'Add to playlist…' }).click()
  const picker = page.getByRole('dialog', { name: /Add .* to a playlist/ })
  await expect(
    picker
      .getByRole('group', { name: 'Current playlist' })
      .getByText('Late Shift'),
  ).toBeVisible()
  await picker.getByRole('searchbox').press('Escape')
  expect(reads).toEqual([])
  const read = tab.getByRole('button', { name: 'Read Last.fm', exact: true })
  await read.click()
  await expect(read).toBeDisabled()
  await expect(
    tab.getByRole('link', {
      name: /Running, 0 of 1. Open job: Read Last.fm lists/,
    }),
  ).toHaveAttribute('href', /fixture-job/)
  expect(reads).toEqual(['lastfm'])
  await tab.getByRole('button', { name: 'Read TIDAL', exact: true }).click()
  await expect.poll(() => reads).toEqual(['lastfm', 'tidal'])
  await expect(
    tab.getByRole('button', { name: 'Match on Spotify', exact: true }),
  ).toBeDisabled()
})

test('Playlist Explore quotes on click and confirms only the current price', async ({
  page,
}) => {
  const requests: string[] = []
  const source = { read: 1, missing: 0, skipped: 0, job: null, progress: null }
  let confirmed = false
  let stale = true
  let plans = 0
  const quote = () =>
    PlaylistMatchQuoteSchema.parse({
      rows: 100,
      skipped: 0,
      skips: {
        matched: 0,
        pending: 0,
        core: 0,
        recent: 0,
        ambiguous: 0,
        unavailable: 0,
        duplicate: 0,
      },
      sonovault: stale ? 99 : 100,
      spotify: stale ? 1 : 0,
      spotifyMax: 100,
      catalogueMax: 105,
      issuedAt: plans,
      signature: 'a'.repeat(64),
    })
  const jobs = [
    {
      provider: 'sonovault',
      jobId: 'match-job',
      status: 'running',
      createdAt: '2026-01-01T00:00:00.000Z',
      finishedAt: null,
      errorMessage: null,
      progress: { done: 3, total: 20 },
    },
  ]
  await page.route('**/api/v1/playlist-explore/**', (route) => {
    const request = route.request()
    const { pathname, searchParams } = new URL(request.url())
    const ok = (data: unknown) =>
      route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
    if (request.method() === 'GET')
      return ok(
        PlaylistExploreSchema.parse({
          kind: 'library-playlist',
          playlistId: pathname.split('/')[5],
          tracks: [
            {
              trackId: null,
              position: 1,
              title: 'First',
              artists: ['Example'],
              tidal: 'read',
              lastfm: 'read',
            },
          ],
          tidal: source,
          lastfm: { ...source, budget: null },
          rows: [],
          page: Number(searchParams.get('page')),
          size: 100,
          total: 101,
          ...(confirmed && { matchJobs: jobs }),
        }),
      )
    expect(request.method()).toBe('POST')
    if (pathname.endsWith('/lookup/plan')) {
      plans++
      requests.push('quote')
      return ok(quote())
    }
    expect(pathname).toMatch(/\/lookup$/)
    requests.push('confirm')
    expect(request.postDataJSON()).toEqual(quote())
    if (stale) {
      stale = false
      return route.fulfill({
        status: 409,
        json: { statusCode: 409, message: 'This quote has changed.' },
      })
    }
    confirmed = true
    return ok(jobs)
  })
  await page.goto('/playlists?mediaType=track')
  await page
    .getByRole('table', { name: 'Playlists' })
    .getByRole('link', { name: 'Late Shift', exact: true })
    .click()
  await page.getByRole('tab', { name: 'Explore', exact: true }).click()
  const tab = page.getByRole('tabpanel', { name: 'Explore' })
  await tab.getByRole('button', { name: 'Next page' }).click()
  await expect(tab.getByText(/Page 2 of 2/)).toBeVisible()
  await page.mouse.wheel(0, 500)
  expect(requests).toEqual([])
  const match = tab.getByRole('button', {
    name: 'Match on Spotify',
    exact: true,
  })
  const dialog = page.getByRole('dialog', { name: 'Match on Spotify' })
  const confirm = dialog.getByRole('button', { name: 'Confirm match' })
  await match.click()
  await expect(
    dialog.getByText(/100 unplayable suggestions in ranks 1–100/),
  ).toBeVisible()
  await expect(
    dialog.getByText(/Sonovault 99 credits · Spotify 1 to 100 searches/),
  ).toBeVisible()
  await expect(
    dialog.getByText(
      /105 catalogue requests including Spotify fallback, plus authentication/,
    ),
  ).toBeVisible()
  expect(
    await dialog.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(requests).toEqual(['quote'])
  await match.click()
  await confirm.click()
  await expect(dialog.getByText('This quote has changed.')).toBeVisible()
  await expect(confirm).toHaveCount(0)
  expect(requests).toEqual(['quote', 'quote', 'confirm'])
  await dialog.getByRole('button', { name: 'Check cost again' }).click()
  await expect(
    dialog.getByText(/Sonovault 100 credits · Spotify 0 to 100 searches/),
  ).toBeVisible()
  await confirm.click()
  await expect(
    tab.getByRole('link', {
      name: /Running, 3 of 20. Open job: Sonovault playlist match/,
    }),
  ).toHaveAttribute('href', /match-job/)
  await expect(match).toBeDisabled()
  expect(requests).toEqual(['quote', 'quote', 'confirm', 'quote', 'confirm'])
})

test('Playlists finds missing results and refreshes saved results only on confirmation', async ({
  page,
  isMobile,
}, testInfo) => {
  const posts: { path: string; body: unknown }[] = []
  const readPath = /\/playlists\/read$/
  let refused = true
  let interruptRefresh = false
  const spotifyUrl = 'https://open.spotify.com/playlist/' + 'f'.repeat(22)
  await page.route('**/api/v1/playlist-explore/**/playlists**', (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.method() === 'POST') {
      posts.push({ path: url.pathname, body: req.postDataJSON() })
      if (refused) {
        refused = false
        return route.fulfill({
          status: 429,
          json: { statusCode: 429, message: 'Soundcharts is cooling down.' },
        })
      }
      return route.fulfill({
        json: {
          statusCode: 200,
          message: 'OK',
          data: {
            jobId:
              posts.length === 3 ? 'refresh-placements' : 'check-placements',
          },
        },
      })
    }
    const complete = posts.length >= 2
    const refreshing = posts.length === 3
    const resume = refreshing && interruptRefresh
    const matches = complete
      ? [
          { name: 'Night Transit', positions: [3, 16, 19, 27] },
          { name: 'Quiet Commute', positions: [7, 11] },
          { name: 'Sunday Sessions', positions: [14] },
        ]
      : [{ name: 'Night Transit', positions: [3, 16] }]
    const visible = !url.searchParams.get('q')?.includes('absent')
    const states = [
      interruptRefresh ? 'read' : 'stale',
      'read',
      complete ? 'read' : 'missing',
      complete ? 'read' : 'missing',
      'unavailable',
      'read',
    ]
    const data = PlaylistOverlapPageSchema.parse({
      confirmation: complete ? 'nothing-to-find' : 'find-missing',
      configured: true,
      job: refreshing
        ? {
            jobId: 'refresh-placements',
            status: resume ? 'failed' : 'running',
            createdAt: '2026-01-01T00:00:00.000Z',
            finishedAt: resume ? '2026-01-01T00:01:00.000Z' : null,
            errorMessage: resume ? 'Refresh interrupted.' : null,
          }
        : null,
      pending: complete ? 0 : 2,
      lookups: complete ? 0 : 1,
      refresh: {
        confirmation: resume
          ? 'resume-refresh'
          : complete
            ? 'refresh-after-find'
            : 'refresh-before-find',
        pending: resume ? 1 : complete ? 5 : 3,
        resume,
        lookups: 0,
      },
      page: 1,
      size: 50,
      pageCount: Number(visible),
      totalCount: visible ? matches.length : 0,
      tracks: ['North', 'South', 'East', 'West', 'Central', 'Empty'].map(
        (title, index) => ({
          id: 'track-' + index,
          title,
          artists: ['Example'],
          position: index + 1,
          state: states[index],
        }),
      ),
      items: visible
        ? matches.map(({ name, positions }, index) => ({
            id: 'shared-' + index,
            name,
            artworkUrl: null,
            spotifyUrl: index === 0 ? spotifyUrl : null,
            links: positions.length,
            evidence: positions.map((position, track) => ({
              track,
              position,
              observedAt: '2020-03-05T00:00:00Z',
            })),
          }))
        : [],
    })
    return route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
  })
  await page.goto('/playlists?mediaType=track')
  await page
    .getByRole('table', { name: 'Playlists' })
    .getByRole('link', { name: 'Late Shift', exact: true })
    .click()
  await page.getByRole('tab', { name: 'Explore', exact: true }).click()
  const tab = page.getByRole('tabpanel', { name: 'Explore' })
  const modes = tab.getByRole('group', { name: 'Explore mode' })
  await expect(modes.getByRole('button', { name: 'Tracks' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await modes.getByRole('button', { name: 'Playlists' }).click()
  const read = tab.getByRole('button', { name: 'Find Spotify playlists' })
  const saved = tab.getByRole('button', { name: 'Refresh saved results' })
  const table = tab.getByRole('table', { name: 'Shared playlists' })
  const shared = table.getByRole('link', { name: 'Night Transit', exact: true })
  await expect(shared).toBeVisible()
  await expect(
    table.getByRole('button', { name: /2 shared tracks with/ }),
  ).toBeVisible()
  await tab.getByRole('button', { name: /1 unavailable/ }).click()
  const coverage = page.getByRole('dialog', { name: 'Track coverage' })
  await expect(coverage.getByText(/No usable recording ID/)).toBeVisible()
  await expect(
    coverage.getByText('Refresh to complete these saved results'),
  ).toBeVisible()
  await coverage.getByRole('button', { name: 'Close' }).click()
  const refreshDialog = page.getByRole('dialog', {
    name: 'Refresh saved results',
  })
  await saved.click()
  await expect(
    refreshDialog.getByText(/3 tracks to refresh.*at least 3 requests/),
  ).toBeVisible()
  await refreshDialog
    .getByRole('button', { name: 'Cancel', exact: true })
    .click()
  const findDialog = page.getByRole('dialog', {
    name: 'Find Spotify playlists',
  })
  await read.click()
  await expect(
    findDialog.getByText(/2 tracks to check.*at least 3 requests/),
  ).toBeVisible()
  await findDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(posts).toEqual([])
  await read.click()
  await findDialog.getByRole('button', { name: 'Confirm read' }).click()
  await expect(tab.getByText(/Soundcharts is cooling down/)).toBeVisible()
  await expect(shared).toBeVisible()
  await read.click()
  await findDialog.getByRole('button', { name: 'Confirm read' }).click()
  await expect(shared).toBeVisible()
  await expect(
    table.getByRole('link', { name: /Open on Spotify/ }),
  ).toHaveAttribute('href', spotifyUrl)
  await expect(read).toBeDisabled()
  await expect(
    table.getByRole('button', { name: /shared tracks? with/ }),
  ).toHaveText(['4', '2', '1'])
  await expect(table.getByText('Example – North')).toHaveCount(0)
  const region = tab.getByRole('region', { name: 'Shared playlists' })
  async function expectColumnsToFit() {
    await expect(
      table.getByRole('button', { name: 'Evidence for Night Transit' }),
    ).toBeVisible()
    await expect(read).toBeInViewport()
    await expect(saved).toBeInViewport()
    expect(
      await region.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true)
  }
  await expectColumnsToFit()
  const viewport = page.viewportSize()
  if (isMobile && viewport) {
    await page.setViewportSize({ width: 320, height: viewport.height })
    await expectColumnsToFit()
    await page.setViewportSize({
      width: viewport.height,
      height: viewport.width,
    })
    // The detail header can fill a short landscape viewport.
    await read.scrollIntoViewIfNeeded()
    await expectColumnsToFit()
    await page.setViewportSize(viewport)
    await expectColumnsToFit()
  }
  const shot = (name: string) =>
    page.screenshot({
      path: `test-results/playlist-explore/${testInfo.project.name}-${name}.png`,
      animations: 'disabled',
    })
  await shot('playlists')
  for (const name of [
    '4 shared tracks with Night Transit',
    'Evidence for Night Transit',
  ]) {
    await table.getByRole('button', { name }).click()
    const dialog = page.getByRole('dialog', {
      name: /Evidence · Night Transit/,
    })
    await expect(
      dialog.getByRole('link', { name: 'Example – North' }),
    ).toBeVisible()
    await expect(dialog.getByText(/Position 16 · Soundcharts/)).toBeVisible()
    if (name.startsWith('Evidence')) await shot('evidence')
    await dialog.getByRole('button', { name: 'Close' }).click()
  }
  const search = tab.getByRole('searchbox', {
    name: 'Search Spotify playlists',
  })
  await search.fill('absent')
  await expect(table.getByText('No playlists match.')).toBeVisible()
  await search.clear()
  await expect(table.getByText('Night Transit', { exact: true })).toBeVisible()
  const findRequests = [
    {
      path: expect.stringMatching(readPath),
      body: { confirmation: 'find-missing' },
    },
    {
      path: expect.stringMatching(readPath),
      body: { confirmation: 'find-missing' },
    },
  ]
  expect(posts).toEqual(findRequests)

  await saved.click()
  await expect(
    refreshDialog.getByText(/5 tracks to refresh.*at least 5 requests/),
  ).toBeVisible()
  await shot('refresh')
  expect(posts).toEqual(findRequests)
  await refreshDialog.getByRole('button', { name: 'Confirm refresh' }).click()
  await expect(
    tab.getByRole('link', { name: /Open job: Spotify playlist results/ }),
  ).toHaveAttribute('href', /refresh-placements/)
  await expect(saved).toBeDisabled()
  await expect(shared).toBeVisible()
  await tab.getByRole('button', { name: /1 unavailable/ }).click()
  await expect(
    coverage.getByText('Refresh to complete these saved results'),
  ).toBeVisible()
  interruptRefresh = true
  await expect(
    coverage.getByText('Refresh to complete these saved results'),
  ).toHaveCount(0)
  await expect(coverage).toBeVisible()
  await coverage.getByRole('button', { name: 'Close' }).click()
  await tab.getByRole('button', { name: 'Resume refresh' }).click()
  const retryDialog = page.getByRole('dialog', { name: 'Resume refresh' })
  await expect(
    retryDialog.getByText(/1 track to refresh.*at least 1 request/),
  ).toBeVisible()
  await retryDialog.getByRole('button', { name: 'Confirm refresh' }).click()
  await expect(saved).toBeEnabled()
  await modes.getByRole('button', { name: 'Tracks' }).click()
  await expect(
    tab.getByRole('button', { name: 'Read TIDAL', exact: true }),
  ).toBeVisible()
  expect(posts).toEqual([
    ...findRequests,
    {
      path: expect.stringMatching(readPath),
      body: { confirmation: 'refresh-after-find', refresh: true },
    },
    {
      path: expect.stringMatching(readPath),
      body: { confirmation: 'resume-refresh', refresh: true },
    },
  ])
})

test('an interrupted job opens the original playlist to review remaining requests', async ({
  page,
}) => {
  await page.goto('/playlists?mediaType=track')
  const playlist = page
    .getByRole('table', { name: 'Playlists' })
    .getByRole('link', { name: 'Late Shift', exact: true })
  const href = await playlist.getAttribute('data-workspace-href')
  expect(href).toMatch(/^\/playlists\/library\//)
  const playlistId = href?.split('/').at(-1)
  const id = 'overlap-failed'
  await page.route('**/api/v1/scrape/jobs/' + id, (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          ...queuedJob(id),
          provider: 'soundcharts',
          status: 'failed',
          options: {
            task: PLAYLIST_OVERLAP_TASK,
            playlistKind: 'library-playlist',
            playlistId,
            playlistTitle: 'Late Shift',
          },
          summary: {
            headline: 'Could not finish reading playlists.',
            code: null,
            retryAt: null,
            actions: ['retry'],
          },
        },
      },
    }),
  )
  await page.goto('/jobs/' + id)
  await page.getByRole('link', { name: 'Review remaining requests' }).click()
  const explore = page.getByRole('tabpanel', { name: 'Explore' })
  await expect(
    explore
      .getByRole('group', { name: 'Explore mode' })
      .getByRole('button', { name: 'Playlists' }),
  ).toHaveAttribute('aria-pressed', 'true')
  await expect(
    explore.getByRole('button', { name: 'Find Spotify playlists' }),
  ).toBeVisible()
})

test('saved Spotify placements open from imported and public playlist details without reading providers', async ({
  page,
}) => {
  await page.goto('/playlists?mediaType=track')
  await page
    .getByRole('table', { name: 'Playlists' })
    .getByRole('link', { name: 'Everything Lately', exact: true })
    .click()
  const explore = page.getByRole('tab', { name: 'Explore', exact: true })
  const tab = page.getByRole('tabpanel', { name: 'Explore' })
  const playlists = tab
    .getByRole('group', { name: 'Explore mode' })
    .getByRole('button', { name: 'Playlists' })
  await explore.click()
  await playlists.click()
  const table = tab.getByRole('table', { name: 'Shared playlists' })
  await table.getByRole('link', { name: 'Night Transit', exact: true }).click()
  await expect(
    page.getByRole('heading', { name: 'Night Transit', exact: true }).first(),
  ).toBeVisible()
  await explore.click()
  await playlists.click()
  await expect(
    table.getByRole('link', { name: 'Night Transit', exact: true }),
  ).toHaveCount(0)
  await table.getByRole('link', { name: 'Quiet Commute', exact: true }).click()
  await expect(
    page.getByRole('heading', { name: 'Quiet Commute', exact: true }).first(),
  ).toBeVisible()
  await explore.click()
  await playlists.click()
  await expect(
    tab.getByText('This playlist has no saved songs to compare.'),
  ).toBeVisible()
  await expect(tab.getByRole('button', { name: 'Load tracks' })).toHaveCount(0)
})

test('an album playlist explores recommendations, shared albums and its tracks without starting reads', async ({
  page,
  isMobile,
}) => {
  test.slow()
  const writes: string[] = []
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      request.url().includes('/playlist-explore/')
    )
      writes.push(request.url())
  })
  await page.route(
    '**/playlist-explore/**/albums?*',
    (route) => route.fulfill({ status: 503, json: { error: 'Unavailable' } }),
    { times: 1 },
  )
  await page.goto('/playlists?mediaType=album&sortBy=name&direction=desc')
  await page
    .getByRole('table', { name: 'Playlists' })
    .getByRole('link', { name: 'Rainy Sundays' })
    .click()
  await page.getByRole('tab', { name: 'Explore', exact: true }).click()
  const tab = page.getByRole('tabpanel', { name: 'Explore' })
  const mode = tab.getByRole('group', { name: 'Explore mode' })
  await expect(mode.getByRole('button', { name: 'Albums' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await tab.getByRole('button', { name: 'Retry' }).click()
  await expect(
    tab.getByRole('region', { name: 'Similar albums grid' }),
  ).toBeVisible()
  await tab.getByRole('button', { name: 'TIDAL', exact: true }).click()
  await expect(tab.getByText(/with saved TIDAL lists/)).toBeVisible()
  await mode.getByRole('button', { name: 'Lists', exact: true }).click()
  const table = tab.getByRole('table', { name: 'Album lists' })
  const count = table
    .getByRole('button', { name: /shared albums? with/ })
    .first()
  const region = tab.getByRole('region', { name: 'Album lists' })
  const viewport = page.viewportSize()
  if (isMobile && viewport)
    await page.setViewportSize({ width: 320, height: viewport.height })
  await expect(count).toBeInViewport()
  await expect
    .poll(() =>
      region.evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
  if (isMobile && viewport) await page.setViewportSize(viewport)
  await count.click()
  const evidence = page.getByRole('table', { name: 'Shared albums' })
  await expect(evidence.getByRole('link').first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(evidence).toBeHidden()
  const search = tab.getByRole('searchbox', { name: 'Search lists' })
  await search.fill('no-such-collection')
  await expect(table.getByText('No lists match.')).toBeVisible()
  await search.clear()
  await expect(count).toBeVisible()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(count).toBeVisible()
  await mode.getByRole('button', { name: 'Tracks' }).click()
  await expect(tab.getByRole('button', { name: 'Read Last.fm' })).toBeVisible()
  await mode.getByRole('button', { name: 'Playlists' }).click()
  await expect(
    tab.getByRole('button', { name: 'Find Spotify playlists' }),
  ).toBeVisible()
  expect(writes).toEqual([])
})
