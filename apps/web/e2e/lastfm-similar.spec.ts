import { expect, test, type Page, type Route } from '@playwright/test'
import { z } from 'zod'
import { PlaybackSyncInputSchema } from '@repo/schemas/playback'
import { SpotifyTrackSearchCandidateSchema } from '@repo/schemas/spotify-track-search'
import {
  LASTFM_SIMILAR_TASK,
  LastfmSimilarSchema,
  LastfmSimilarSpotifyMatchInputSchema,
  LastfmSimilarSpotifySearchInputSchema,
  LastfmSimilarSpotifySearchResultSchema,
  type LastfmSimilar,
  type LastfmSimilarItem,
} from '@repo/schemas/tidal'
import { webOrigin } from './preview'
import { expectNoRowSearch, rowQueue, rowSearch } from './row-actions'

// The preview seed stores four Last.fm Similar reads: one beside a TIDAL
// list (7 suggestions), one for a track with no TIDAL match (5), an empty
// one, and one whose suggestions show each way a suggestion plays (8).
// Find their tracks through their jobs.
async function lastfmSeeds(page: Page) {
  const response = await page.request.get(
    `${webOrigin}/api/v1/scrape/jobs?provider=lastfm&size=100`,
  )
  if (!response.ok())
    throw new Error(`Jobs ${response.status()}: ${await response.text()}`)
  const { data } = z
    .object({
      data: z.object({
        items: z.array(
          z.object({ options: z.record(z.string(), z.unknown()) }),
        ),
      }),
    })
    .parse(await response.json())
  const byCount = new Map<number, string>()
  for (const { options } of data.items) {
    const parsed = z
      .object({
        task: z.literal(LASTFM_SIMILAR_TASK),
        itemId: z.string(),
        count: z.number(),
      })
      .safeParse(options)
    if (parsed.success) byCount.set(parsed.data.count, parsed.data.itemId)
  }
  const seed = (count: number) => {
    const id = byCount.get(count)
    if (!id) throw new Error(`No Last.fm Similar seed with ${count} tracks`)
    return id
  }
  return {
    withTidal: seed(7),
    withoutTidal: seed(5),
    empty: seed(0),
    lookups: seed(8),
  }
}

const SimilarEnvelopeSchema = z.object({
  statusCode: z.number(),
  message: z.string(),
  data: LastfmSimilarSchema,
})

const ok = (data: unknown) => ({ statusCode: 200, message: 'OK', data })

/**
 * Stands in for the browser player and the playback session, as the
 * ratings ranking spec does: playback is connected, and what is queued or
 * started is recorded instead of reaching Spotify.
 */
async function standInPlayback(page: Page) {
  await page.addInitScript(() => {
    class FixturePlayer {
      private listeners = new Map<string, (payload: unknown) => void>()
      addListener(event: string, listener: (payload: unknown) => void) {
        this.listeners.set(event, listener)
        return true
      }
      async connect() {
        this.listeners.get('ready')?.({ device_id: 'fixture-browser' })
        return true
      }
      async getCurrentState() {
        return null
      }
      async activateElement() {}
      disconnect() {}
    }
    Object.defineProperty(window, 'Spotify', {
      value: { Player: FixturePlayer },
    })
  })
  await page.route('**/api/v1/spotify/status', (route) =>
    route.fulfill({
      json: ok({
        configured: true,
        connected: true,
        expiresAt: null,
        scope: null,
        redirectUri: null,
        playback: true,
        playbackHistory: false,
        playlists: false,
        playlistChanges: false,
      }),
    }),
  )
  await page.route('**/api/v1/spotify/playback/token', (route) =>
    route.fulfill({
      json: ok({
        accessToken: 'synthetic',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    }),
  )
  let revision = 0
  const queued = new Set<string>()
  await page.route('**/api/v1/playback/session', async (route) => {
    const body = PlaybackSyncInputSchema.parse(route.request().postDataJSON())
    if (body.state !== undefined && body.revision === revision) {
      revision++
      for (const entry of body.state?.queue ?? []) queued.add(entry.item.uri)
    }
    await route.fulfill({
      json: ok({
        revision,
        role: 'driver',
        driver: { clientId: body.clientId, name: body.clientName },
        changed: false,
        state: null,
      }),
    })
  })
  const played: unknown[] = []
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    const request = route.request()
    if (
      new URL(request.url()).pathname === '/v1/me/player/play' &&
      request.method() === 'PUT'
    ) {
      played.push(request.postDataJSON())
      await route.fulfill({ status: 204 })
    } else if (request.method() === 'GET')
      await route.fulfill({ status: 200, json: { devices: [] } })
    else await route.fulfill({ status: 204 })
  })
  return { queued, played }
}

/** The seed's stored Last.fm list, changed by `change` on its way to the page. */
async function changeLastfmList(
  page: Page,
  seedId: string,
  change: (similar: LastfmSimilar) => LastfmSimilar,
) {
  const path = `/api/v1/lastfm/similar/tracks/${seedId}`
  await page.route(
    (url) => url.pathname === path,
    async (route: Route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      const response = await route.fetch()
      const payload = SimilarEnvelopeSchema.parse(await response.json())
      await route.fulfill({
        response,
        json: { ...payload, data: change(payload.data) },
      })
    },
  )
}

const spotifyTrack = (id: string, title: string, artist: string) => ({
  spotifyId: id,
  url: `https://open.spotify.com/track/${id}`,
  title,
  artists: [artist],
  albumName: `${title} (Single)`,
  spotifyAlbumId: null,
  artworkUrl: null,
  durationSec: 207,
  trackCount: null,
})

function withItem(
  similar: LastfmSimilar,
  title: string,
  values: Partial<LastfmSimilarItem>,
): LastfmSimilar {
  return {
    ...similar,
    items: similar.items.map((item) =>
      item.title === title ? { ...item, ...values } : item,
    ),
  }
}

const suggestionRow = (page: Page, title: string) =>
  page.getByRole('table').getByRole('row').filter({ hasText: title })

const shot = (page: Page, name: string, project: string) =>
  page.screenshot({
    path: `test-results/lastfm-similar/${project}-${name}.png`,
    fullPage: false,
  })

const sourceSwitch = (page: Page) =>
  page.getByRole('group', { name: 'Similar tracks from' })

test('a track with a TIDAL list shows both sources, Match sorts and the response opens', async ({
  page,
}, testInfo) => {
  const seeds = await lastfmSeeds(page)
  await page.goto(`/tracks/${seeds.withTidal}?tab=similar&view=table`)
  const choice = sourceSwitch(page)
  await expect(choice.getByRole('button', { name: 'TIDAL' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(page.getByText(/\d+ from TIDAL/)).toBeVisible()
  await shot(page, 'tidal', testInfo.project.name)

  await choice.getByRole('button', { name: 'Last.fm' }).click()
  await expect(page).toHaveURL(/similarSource=lastfm/)
  await expect(page.getByText('7 from Last.fm')).toBeVisible()
  await expect(choice.getByRole('button', { name: 'Last.fm' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  // The Last.fm list remembers its own layout: ask for Table.
  await page.goto(
    `/tracks/${seeds.withTidal}?tab=similar&similarSource=lastfm&view=table`,
  )
  const table = page.getByRole('table')
  const matchHeader = table.getByRole('columnheader', { name: /Match/ })
  await expect(matchHeader).toBeVisible()
  await shot(page, 'lastfm-table', testInfo.project.name)

  const matches = async () =>
    (
      await table
        .getByRole('cell')
        .filter({ hasText: /^\d+\.\d%$/ })
        .allTextContents()
    ).map((value) => Number.parseFloat(value))
  const provider = await matches()
  expect(provider).toHaveLength(7)
  expect(provider).toEqual([...provider].sort((a, b) => b - a))
  const sort = matchHeader.getByRole('button').first()
  await sort.click()
  await expect(page).toHaveURL(/sortBy=similarMatch/)
  const once = await matches()
  await sort.click()
  await expect
    .poll(async () => JSON.stringify(await matches()))
    .not.toBe(JSON.stringify(once))
  const twice = await matches()
  const ascending = [...twice].sort((a, b) => a - b)
  const descending = [...twice].sort((a, b) => b - a)
  expect([ascending, descending]).toContainEqual(twice)
  expect([ascending, descending]).toContainEqual(once)
  await shot(page, 'lastfm-sorted', testInfo.project.name)

  // The stored response opens as the list's evidence.
  await page.getByRole('link', { name: 'Last.fm response' }).click()
  await expect(page.getByText(/similartracks/).first()).toBeVisible()
  await shot(page, 'lastfm-response', testInfo.project.name)
})

test('a track with no TIDAL match starts on Last.fm and a mapped suggestion opens its track', async ({
  page,
}, testInfo) => {
  const seeds = await lastfmSeeds(page)
  await page.goto(`/tracks/${seeds.withoutTidal}?tab=similar&view=table`)
  await expect(
    sourceSwitch(page).getByRole('button', { name: 'Last.fm' }),
  ).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('5 from Last.fm')).toBeVisible()
  const table = page.getByRole('table')
  // Suggestions outside the app stay text and cannot play.
  await expect(table.getByText('Paper Lanterns')).toBeVisible()
  await expect(
    table.getByRole('link', { name: 'Paper Lanterns', exact: true }),
  ).toHaveCount(0)
  await expect(table.getByText('Unavailable').first()).toBeVisible()
  await shot(page, 'no-tidal', testInfo.project.name)

  const mapped = table.locator('a.ds-cell-title').first()
  const title = (await mapped.textContent())?.trim()
  if (!title) throw new Error('No mapped Last.fm suggestion')
  // It plays through the library track's own Spotify ID.
  const mappedRow = table.getByRole('row').filter({
    has: page.getByRole('link', { name: title, exact: true }),
  })
  await expect(mappedRow).toHaveCount(1)
  await expect(mappedRow).not.toContainText('Unavailable')
  await mapped.click()
  await expect(page.getByRole('heading', { name: title }).first()).toBeVisible()
  await shot(page, 'mapped-opened', testInfo.project.name)
})

test('an empty Last.fm read shows that Last.fm has no similar tracks', async ({
  page,
}, testInfo) => {
  const seeds = await lastfmSeeds(page)
  await page.goto(`/tracks/${seeds.empty}?tab=similar&similarSource=lastfm`)
  await expect(page.getByText('Last.fm has no similar tracks')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Read again' })).toBeVisible()
  await shot(page, 'empty', testInfo.project.name)
})

test('a track never read from Last.fm is read only when asked', async ({
  page,
}) => {
  const seeds = await lastfmSeeds(page)
  let reads = 0
  // The stored empty read, shown as never read until Read from Last.fm.
  await page.route('**/api/v1/lastfm/similar/tracks/*', async (route) => {
    if (route.request().method() === 'POST') reads += 1
    const response = await route.fetch({ method: 'GET' })
    if (reads > 0) {
      await route.fulfill({ response })
      return
    }
    const payload = z
      .object({
        statusCode: z.number(),
        message: z.string(),
        data: LastfmSimilarSchema,
      })
      .parse(await response.json())
    await route.fulfill({
      response,
      json: {
        ...payload,
        data: { ...payload.data, job: null, readAt: null, response: null },
      },
    })
  })
  await page.goto(`/tracks/${seeds.empty}?tab=similar&similarSource=lastfm`)
  await expect(page.getByText('Not read from Last.fm')).toBeVisible()
  expect(reads).toBe(0)
  await page.getByRole('button', { name: 'Read from Last.fm' }).click()
  await expect(page.getByText('Last.fm has no similar tracks')).toBeVisible()
  await expect(
    page.getByRole('link', { name: /^Done\. Open job: Read from Last\.fm/ }),
  ).toBeVisible()
  expect(reads).toBe(1)
})

/** The seed's stored list as the API answers it, before any stand-in. */
async function storedList(page: Page, seedId: string) {
  const response = await page.request.get(
    `${webOrigin}/api/v1/lastfm/similar/tracks/${seedId}`,
  )
  if (!response.ok())
    throw new Error(
      `Last.fm list ${response.status()}: ${await response.text()}`,
    )
  return SimilarEnvelopeSchema.parse(await response.json()).data
}

function storedItem(similar: LastfmSimilar, title: string) {
  const item = similar.items.find((entry) => entry.title === title)
  if (!item) throw new Error(`No seeded Last.fm suggestion ${title}`)
  return item
}

test('Last.fm suggestions found on Spotify play and queue with no search icon, and opening the tab reads nothing', async ({
  page,
  isMobile,
}, testInfo) => {
  const seeds = await lastfmSeeds(page)
  const stored = await storedList(page, seeds.lookups)
  const sonovault = storedItem(stored, 'Harbour Static').spotify
  if (!sonovault) throw new Error('Harbour Static needs a Spotify track')
  const { queued, played } = await standInPlayback(page)
  const asked: string[] = []
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (
      request.method() !== 'GET' &&
      /^\/api\/v1\/(lastfm|tidal)\/similar\//.test(pathname)
    )
      asked.push(`${request.method()} ${pathname}`)
  })
  await page.goto(`/tracks/${seeds.lookups}?tab=similar&view=table`)
  await expect(page.getByText('8 from Last.fm')).toBeVisible()
  // Sonovault by ISRC, a Spotify search by ISRC, MusicBrainz's Spotify ID,
  // a search by name and the owner's choice all play.
  for (const title of [
    'Harbour Static',
    'Saltwater Clocks',
    'Signal Fires',
    'Tin Roof Rain',
    'Copper Skyline',
  ]) {
    const row = suggestionRow(page, title)
    if (!isMobile) await row.hover()
    await expect(
      row.getByRole('button', { name: `Play ${title}`, exact: true }),
    ).toBeEnabled()
    await expect(await rowQueue(row, title)).toBeEnabled()
    await expectNoRowSearch(row, title)
    await expect(row).not.toContainText('Unavailable')
  }
  await shot(page, 'lookups', testInfo.project.name)
  expect(played).toEqual([])

  const row = suggestionRow(page, 'Harbour Static')
  if (!isMobile) await row.hover()
  await (await rowQueue(row, 'Harbour Static')).click()
  await expect
    .poll(() => queued.has(`spotify:track:${sonovault.spotifyId}`))
    .toBe(true)
  expect(played).toEqual([])

  // More says how the match was found.
  await row
    .getByRole('button', { name: 'More actions for Harbour Static' })
    .click()
  await expect(
    page.getByRole('menuitem', { name: 'Spotify match: Sonovault by ISRC' }),
  ).toHaveAttribute(
    'href',
    'https://open.spotify.com/search/Harbour%20Static%20Velvet%20Junction',
  )
  await expect(
    page.getByRole('menuitem', {
      name: 'MusicBrainz recording · ISRC QZPV82600101',
    }),
  ).toBeVisible()
  await shot(page, 'lookup-evidence', testInfo.project.name)
  await page.keyboard.press('Escape')

  // One searched and not found, and one never looked up, say so.
  const missing = suggestionRow(page, 'Quiet Tidewater')
  if (!isMobile) await missing.hover()
  await missing
    .getByRole('button', { name: 'More actions for Quiet Tidewater' })
    .click()
  await expect(
    page.getByRole('menuitem', {
      name: 'Not on Spotify · No MusicBrainz recording',
    }),
  ).toBeVisible()
  await page.keyboard.press('Escape')

  // A saved library track with no Spotify match keeps its own search.
  const saved = suggestionRow(page, 'Glasshouse Choir')
  await expect(
    saved.getByRole('link', { name: 'Glasshouse Choir', exact: true }),
  ).toBeVisible()
  await (await rowSearch(saved, 'Glasshouse Choir')).click()
  const dialog = page.getByRole('dialog', { name: 'Spotify track search' })
  await expect(dialog.getByText('Library track')).toBeVisible()
  await dialog
    .getByRole('button', { name: 'Close Spotify track search' })
    .click()
  await expect(dialog).toBeHidden()
  expect(asked).toEqual([])
})

test('an unmatched Last.fm suggestion is matched by hand and plays after a reload', async ({
  page,
  isMobile,
}, testInfo) => {
  const seeds = await lastfmSeeds(page)
  const title = 'Quiet Tidewater'
  const { lastfmPath } = storedItem(
    await storedList(page, seeds.lookups),
    title,
  )
  await standInPlayback(page)
  const chosenId = '0000000000000000000091'
  const chosen = spotifyTrack(chosenId, title, 'Pale Meridian')
  const matched = (similar: LastfmSimilar) =>
    withItem(similar, title, {
      state: 'spotify',
      spotify: chosen,
      spotifySource: 'manual',
    })
  let saved = false
  await changeLastfmList(page, seeds.lookups, (similar) =>
    saved ? matched(similar) : similar,
  )
  // The two routes stand in for the server's manual search and save.
  const base = `/api/v1/lastfm/similar/tracks/${seeds.lookups}`
  const searches: unknown[] = []
  await page.route(
    (url) => url.pathname === `${base}/spotify-search`,
    async (route) => {
      const input = LastfmSimilarSpotifySearchInputSchema.parse(
        route.request().postDataJSON(),
      )
      searches.push(input)
      await route.fulfill({
        json: ok(
          LastfmSimilarSpotifySearchResultSchema.parse({
            query: input.query ?? title,
            lastfmPath: input.lastfmPath,
            searchId: 'synthetic-search',
            searchedAt: new Date().toISOString(),
            candidates: [
              SpotifyTrackSearchCandidateSchema.parse({
                spotifyTrackId: chosenId,
                title,
                artists: ['Pale Meridian'],
                albumName: `${title} (Single)`,
                spotifyAlbumId: null,
                durationSec: 207,
                isrc: null,
                artworkUrl: null,
                spotifyUrl: chosen.url,
              }),
            ],
          }),
        ),
      })
    },
  )
  const matches: unknown[] = []
  await page.route(
    (url) => url.pathname === `${base}/spotify-match`,
    async (route) => {
      matches.push(
        LastfmSimilarSpotifyMatchInputSchema.parse(
          route.request().postDataJSON(),
        ),
      )
      saved = true
      await route.fulfill({
        json: ok(matched(await storedList(page, seeds.lookups))),
      })
    },
  )
  await page.goto(`/tracks/${seeds.lookups}?tab=similar&view=table`)
  const row = suggestionRow(page, title)
  const play = row.getByRole('button', { name: `Play ${title}`, exact: true })
  await expect(row.getByText('Unavailable')).toBeVisible()
  const search = await rowSearch(row, title)
  await expect(search).toBeVisible()
  await shot(page, 'unmatched', testInfo.project.name)

  await search.click()
  const dialog = page.getByRole('dialog', { name: 'Spotify track search' })
  await expect(dialog.getByText('Last.fm suggestion')).toBeVisible()
  await expect(
    dialog.getByRole('button', { name: 'Search library tracks' }),
  ).toHaveCount(0)
  await expect(
    dialog.getByRole('searchbox', { name: 'Search Spotify' }),
  ).toHaveValue(`${title} Pale Meridian`)
  await dialog.getByRole('button', { name: 'Search', exact: true }).click()
  await dialog
    .getByRole('button', { name: `Review ${title} from ${title} (Single)` })
    .click()
  await expect(
    dialog.getByRole('button', { name: 'Confirm Spotify match' }),
  ).toBeVisible()
  await expect(dialog).not.toContainText('listening history')
  await shot(page, 'manual-search', testInfo.project.name)
  await dialog.getByRole('button', { name: 'Confirm Spotify match' }).click()
  await expect(dialog).toBeHidden()
  expect(searches).toEqual([{ lastfmPath, query: `${title} Pale Meridian` }])
  expect(matches).toEqual([
    { lastfmPath, searchId: 'synthetic-search', spotifyTrackId: chosenId },
  ])

  const playable = async () => {
    if (!isMobile) await row.hover()
    await expect(play).toBeEnabled()
    await expectNoRowSearch(row, title)
    await expect(row).not.toContainText('Unavailable')
  }
  await playable()
  await page.reload()
  await expect(page.getByText('8 from Last.fm')).toBeVisible()
  await playable()
  await row.getByRole('button', { name: `More actions for ${title}` }).click()
  await expect(
    page.getByRole('menuitem', { name: 'Spotify match: chosen by hand' }),
  ).toHaveAttribute(
    'href',
    'https://open.spotify.com/search/Quiet%20Tidewater%20Pale%20Meridian',
  )
  await page.keyboard.press('Escape')
  await shot(page, 'matched', testInfo.project.name)
})

test('a failed refresh leaves the saved list and its failed lookup available', async ({
  page,
}) => {
  const seeds = await lastfmSeeds(page)
  const saved = '2026-08-15T00:00:00.000Z'
  const later = '2026-08-16T00:00:00.000Z'
  const failure: LastfmSimilar['job'] = {
    jobId: 'saved-lookup',
    status: 'failed',
    errorMessage: 'Lookup unavailable',
    createdAt: '2026-08-14T23:59:59.000Z',
    finishedAt: saved,
  }
  await changeLastfmList(page, seeds.lookups, (similar) => ({
    ...similar,
    readAt: saved,
    savedReadCreatedAt: '2026-08-14T23:59:58.000Z',
    job: {
      ...failure,
      jobId: 'failed-refresh',
      errorMessage: 'Refresh unavailable',
      createdAt: later,
      finishedAt: later,
    },
    lookupJob: failure,
    lookupJobs: { spotify: failure, sonovault: null },
  }))
  await page.goto(
    `/tracks/${seeds.lookups}?tab=similar&similarSource=lastfm&view=table`,
  )
  await expect(suggestionRow(page, 'Drift Atlas')).toBeVisible()
  await expect(
    page.getByText('Refresh unavailable', { exact: true }),
  ).toBeVisible()
  const lookup = page.getByRole('link', {
    name: 'Failed. Open job: Spotify lookup',
  })
  await expect(lookup).toBeVisible()
  await expect(lookup).toHaveAttribute('href', /saved-lookup/)
})

test('the Last.fm list follows its Spotify lookup and a found suggestion plays without a reload', async ({
  page,
  isMobile,
}) => {
  const seeds = await lastfmSeeds(page)
  const title = 'Drift Atlas'
  await standInPlayback(page)
  const createdAt = new Date().toISOString()
  let finished = false
  let reads = 0
  await changeLastfmList(page, seeds.lookups, (similar) => {
    reads += 1
    const lookupJob: LastfmSimilar['lookupJob'] = {
      jobId: 'synthetic-lookup',
      status: finished ? 'succeeded' : 'running',
      errorMessage: null,
      createdAt,
      finishedAt: finished ? new Date().toISOString() : null,
    }
    const listed = {
      ...similar,
      lookupJob,
      lookupJobs: { sonovault: null, spotify: lookupJob },
    }
    return finished
      ? withItem(listed, title, {
          state: 'spotify',
          spotify: spotifyTrack('0000000000000000000092', title, 'Night Ferry'),
          spotifySource: 'spotify',
        })
      : listed
  })
  await page.goto(`/tracks/${seeds.lookups}?tab=similar&view=table`)
  const row = suggestionRow(page, title)
  const play = row.getByRole('button', { name: new RegExp(`^Play ${title}`) })
  const lookup = page.getByRole('link', {
    name: 'Running. Open job: Spotify lookup',
  })
  await expect(lookup).toBeVisible()
  if (!isMobile) await row.hover()
  await expect(play).toBeDisabled()
  await page.evaluate(() => {
    document.documentElement.dataset.sameDocument = 'true'
  })
  const before = reads
  finished = true
  await expect.poll(() => reads, { timeout: 10_000 }).toBeGreaterThan(before)
  if (!isMobile) await row.hover()
  await expect(
    row.getByRole('button', { name: `Play ${title}`, exact: true }),
  ).toBeEnabled()
  await expectNoRowSearch(row, title)
  await expect(
    page.getByRole('button', { name: 'Read again from Last.fm', exact: true }),
  ).toBeVisible()
  // A lookup that succeeded leaves the list.
  await expect(
    page.getByRole('link', { name: /Open job: Spotify lookup$/ }),
  ).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute(
    'data-same-document',
    'true',
  )
})
