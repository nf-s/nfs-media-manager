import { expect, test } from '@playwright/test'
import {
  PlaylistExploreSchema,
  PlaylistMatchQuoteSchema,
} from '@repo/schemas/playlist-explore'

test('an app playlist shows ranked evidence and queues missing lists only on Read lists', async ({
  page,
  isMobile,
}) => {
  let reads = 0
  const source = { read: 1, missing: 1, skipped: 0, job: null, progress: null }
  await page.route('**/api/v1/playlist-explore/**', (route) => {
    const request = route.request()
    const { pathname, searchParams } = new URL(request.url())
    expect(pathname).toContain('/playlist-explore/library-playlist/')
    if (request.method() === 'POST') {
      expect(pathname).toMatch(/\/read$/)
      reads++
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
      tidal: { ...source, missing: 0, skipped: 1 },
      lastfm: {
        ...source,
        budget: {
          budget: { period: 'month', limit: 100 },
          remaining: 10,
          used: 90,
          resetsAt: '2026-02-01T00:00:00.000Z',
        },
        ...(reads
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
  expect(reads).toBe(0)
  const read = tab.getByRole('button', { name: 'Read lists', exact: true })
  await read.click()
  await expect(read).toBeDisabled()
  await expect(
    tab.getByRole('link', {
      name: /Running, 0 of 1. Open job: Read Last.fm lists/,
    }),
  ).toHaveAttribute('href', /fixture-job/)
  expect(reads).toBe(1)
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
  await expect(tab.getByText('This quote has changed.')).toBeVisible()
  await expect(dialog).toHaveCount(0)
  expect(requests).toEqual(['quote', 'quote', 'confirm'])
  await tab.getByRole('button', { name: 'Check cost again' }).click()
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

test('a playlist of albums explains why it has no similar tracks', async ({
  page,
}) => {
  await page.goto('/playlists?mediaType=album&sortBy=name&direction=desc')
  await page
    .getByRole('table', { name: 'Playlists' })
    .getByRole('link', { name: 'Rainy Sundays' })
    .click()
  await page.getByRole('tab', { name: 'Explore', exact: true }).click()
  await expect(
    page.getByText('Only a playlist of tracks has similar tracks.').first(),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Read lists' })).toHaveCount(0)
  await expect(
    page.getByRole('button', { name: 'Match on Spotify' }),
  ).toHaveCount(0)
})
