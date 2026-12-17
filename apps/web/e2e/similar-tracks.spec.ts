import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test'
import { z } from 'zod'
import {
  PlaybackReleaseInputSchema,
  PlaybackSyncInputSchema,
  type SavedPlayback,
} from '@repo/schemas/playback'
import { PlaybackDiagnosticsResultSchema } from '@repo/schemas/playback-diagnostics'
import { SpotifyTrackSearchSchema } from '@repo/schemas/spotify-track-search'
import { TidalSimilarSchema } from '@repo/schemas/tidal'
import { TrackDetailSchema } from '@repo/schemas/tracks'
import { nestedViewKey } from '../utils/media-grid'
import { webOrigin } from './preview'
import {
  closeRowMore,
  expectNoRowSearch,
  rowQueue,
  rowSearch,
} from './row-actions'

// The preview has several recordings called Hidden Letter; this one has saved recommendations.
const similarSeedPath = '/tracks/track_3c533604ddc8e1666b42'

async function openSimilarSeed(page: Page) {
  await page.goto('/tracks?view=list&q=Hidden+Letter', {
    waitUntil: 'domcontentloaded',
  })
  await page
    .getByRole('link', { name: 'Hidden Letter', exact: true })
    .and(page.locator(`[data-workspace-href="${similarSeedPath}"]`))
    .click()
}

async function trackIdentityLayout(row: Locator, titleClass: string) {
  await expect(row.locator(titleClass)).toBeVisible()
  return row.evaluate((element, titleSelector) => {
    const thumb = element.querySelector('.ds-thumb')
    const title = element.querySelector(titleSelector)
    if (!thumb || !title) throw new Error('Missing track thumbnail or title')
    const { width, height } = thumb.getBoundingClientRect()
    const { fontSize, fontWeight, lineHeight } = getComputedStyle(title)
    return { width, height, fontSize, fontWeight, lineHeight }
  }, titleClass)
}

async function expectGenreCountFits(container: Locator) {
  const count = container.getByText('+2', { exact: true })
  await count.scrollIntoViewIfNeeded()
  await expect(count).toBeInViewport({ ratio: 0.95 })
  const marker = await count.boundingBox()
  const bounds = await container.boundingBox()
  if (!marker || !bounds)
    throw new Error('Missing genre overflow or its container')
  expect(marker.x).toBeGreaterThanOrEqual(bounds.x)
  expect(marker.x + marker.width).toBeLessThanOrEqual(bounds.x + bounds.width)
}

async function openTrackSimilar(page: Page) {
  await openSimilarSeed(page)
  await page.getByRole('tab', { name: 'Similar', exact: true }).click()
  // These tests cover TIDAL's list, which an unmatched track does not start on.
  await page
    .getByRole('group', { name: 'Similar tracks from' })
    .getByRole('button', { name: 'TIDAL', exact: true })
    .click()
}

async function mockBrowserPlayback(
  page: Page,
  recordings: readonly { id: string; title: string }[],
  { persistSession = true }: { persistSession?: boolean } = {},
) {
  await page.addInitScript(() => {
    let connections = 0
    class FixturePlayer {
      private state: unknown = null
      private activated = false
      private handlers = new AbortController()
      private listeners = new Map<string, (payload: unknown) => void>()
      constructor() {
        const { signal } = this.handlers
        window.addEventListener(
          'fixture-spotify-state',
          (event) => {
            if (event instanceof CustomEvent) {
              if (!this.activated) {
                this.listeners.get('autoplay_failed')?.({})
                return
              }
              this.state = event.detail
              this.listeners.get('player_state_changed')?.(this.state)
            }
          },
          { signal },
        )
        window.addEventListener(
          'fixture-spotify-not-ready',
          () => {
            this.activated = false
            this.listeners.get('not_ready')?.({ device_id: 'fixture-browser' })
          },
          { signal },
        )
        document.documentElement.dataset.fixtureSpotifyLoaded = 'true'
      }
      addListener(event: string, listener: (payload: unknown) => void) {
        this.listeners.set(event, listener)
        return true
      }
      async connect() {
        connections += 1
        document.documentElement.dataset.fixtureSpotifyConnections =
          String(connections)
        this.listeners.get('ready')?.({ device_id: 'fixture-browser' })
        return true
      }
      async getCurrentState() {
        return this.state
      }
      async activateElement() {
        const event = window.event
        this.activated = event?.isTrusted === true && event.type === 'click'
        document.documentElement.dataset.fixtureSpotifyActivation =
          event?.type ?? 'outside-event'
      }
      disconnect() {
        this.handlers.abort()
      }
    }
    window.addEventListener('fixture-load-spotify', () => {
      Object.defineProperty(window, 'Spotify', {
        value: { Player: FixturePlayer },
      })
      window.onSpotifyWebPlaybackSDKReady?.()
    })
  })
  let loadSdk = () => {}
  const sdkLoading = new Promise<void>((resolve) => {
    loadSdk = resolve
  })
  await page.route('https://sdk.scdn.co/spotify-player.js', async (route) => {
    await sdkLoading
    await route.fulfill({
      contentType: 'application/javascript',
      body: "window.dispatchEvent(new Event('fixture-load-spotify'))",
    })
  })
  await page.route(`${webOrigin}/api/v1/spotify/status`, (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          configured: true,
          connected: true,
          expiresAt: null,
          scope: null,
          redirectUri: null,
          playback: true,
          playbackHistory: false,
          playlists: false,
          playlistChanges: false,
        },
      },
    }),
  )
  await page.route(`${webOrigin}/api/v1/spotify/playback/token`, (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          accessToken: 'synthetic',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    }),
  )
  // A reused preview signs both Playwright projects in as the same owner.
  // Give each case its own persisted session so neither inherits another queue.
  let revision = 0
  let saved: SavedPlayback | null = null
  const sessionPath = `${webOrigin}/api/v1/playback/session`
  await page.route(sessionPath, async (route) => {
    const input = PlaybackSyncInputSchema.parse(route.request().postDataJSON())
    const changed = input.revision !== revision
    if (!changed && input.state !== undefined) {
      saved = persistSession ? input.state : null
      revision++
    }
    await route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          revision,
          role: 'driver',
          driver: { clientId: input.clientId, name: input.clientName },
          changed,
          state: changed ? saved : null,
        },
      },
    })
  })
  await page.route(`${sessionPath}/release`, async (route) => {
    const input = PlaybackReleaseInputSchema.parse(
      route.request().postDataJSON(),
    )
    if (input.revision === revision && input.state !== undefined) {
      saved = persistSession ? input.state : null
      revision++
    }
    await route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: { released: true, revision },
      },
    })
  })
  const starts: string[][] = []
  async function reportDeviceTrack(uri: string, next: readonly string[]) {
    const recording = recordings.find(({ id }) => uri === `spotify:track:${id}`)
    if (!recording) throw new Error('Unknown playback fixture')
    await page.evaluate(
      ({ uri, title, next }) =>
        window.dispatchEvent(
          new CustomEvent('fixture-spotify-state', {
            detail: {
              paused: false,
              position: 1_000,
              duration: 180_000,
              track_window: {
                current_track: {
                  uri,
                  name: title,
                  artists: [{ name: 'Fixture artist' }],
                },
                next_tracks: next.map((uri) => ({ uri })),
              },
            },
          }),
        ),
      { uri, title: recording.title, next },
    )
  }
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname === '/v1/me/player/devices')
      return route.fulfill({ json: { devices: [] } })
    if (url.pathname !== '/v1/me/player/play' || request.method() !== 'PUT')
      return route.fulfill({ status: 204 })
    expect(url.searchParams.get('device_id')).toBe('fixture-browser')
    const { uris } = z
      .object({ uris: z.tuple([z.string()], z.string()) })
      .parse(request.postDataJSON())
    starts.push(uris)
    await route.fulfill({ status: 204 })
    await reportDeviceTrack(uris[0], uris.slice(1))
  })
  // The browser starts the requested track. The managed queue advances
  // the saved session when the device plays the next source track.
  async function advanceDevice(uri: string, next: string[]) {
    await expect
      .poll(() => saved?.source?.upcoming.map(({ item }) => item.uri))
      .toEqual([uri, ...next])
    const state = saved
    const source = state?.source
    const track = source?.upcoming[0]
    if (!state?.connectRun || !state.snapshot || !source || !track)
      throw new Error('Missing managed source session')
    expect(track.item.uri).toBe(uri)
    const now = Date.now()
    saved = {
      ...state,
      savedAt: now,
      current: track.item,
      currentFromSource: true,
      session: {
        item: track.item,
        sent: [track.item],
        index: 0,
        anchorUri: uri,
      },
      snapshot: {
        ...state.snapshot,
        trackUri: uri,
        trackName: track.item.title,
        positionMs: 1_000,
        hasNext: next.length > 0,
        at: now,
      },
      source: {
        ...source,
        upcoming: source.upcoming.slice(1),
        played: [...source.played, `${track.index}:${track.position}`],
        history: [...source.history, track],
      },
    }
    revision++
    await reportDeviceTrack(uri, next)
    await page.evaluate(() =>
      document.dispatchEvent(new Event('visibilitychange')),
    )
  }
  return { loadSdk, advanceDevice, starts }
}

test('ambiguous recommendations play before review and keep manual matches and selected merges after reload', async ({
  page,
  isMobile,
}) => {
  test.setTimeout(150_000)
  const seed = 'pv-similar-match-seed'
  const response = await page.request.get(
    `${webOrigin}/api/v1/tidal/similar/tracks/${seed}`,
  )
  expect(response.ok()).toBeTruthy()
  const saved = z
    .object({ data: TidalSimilarSchema })
    .parse(await response.json()).data
  const recordings = saved.items.flatMap(
    (item) =>
      item.matchReview?.candidates.flatMap((candidate) =>
        candidate.spotifyTrackId
          ? [{ id: candidate.spotifyTrackId, title: candidate.title }]
          : [],
      ) ?? [],
  )
  const { loadSdk, starts } = await mockBrowserPlayback(page, recordings)
  loadSdk()
  const path = (source: string) =>
    '/tracks?inspect=' +
    encodeURIComponent(
      JSON.stringify([
        {
          kind: 'track',
          id: seed,
          view: `tab=similar&similarSource=${source}&view=table`,
        },
      ]),
    )
  await page.goto(path('tidal'), { waitUntil: 'domcontentloaded' })
  const panel = page.getByRole('tabpanel', { name: 'Similar', exact: true })
  const low = panel
    .getByRole('row')
    .filter({ has: page.getByRole('link', { name: 'Low Haze', exact: true }) })
  const dialog = page.getByRole('dialog')
  const action = low.getByRole('button', {
    name: /Multiple matches for Low Haze/,
  })
  await expect(action).toHaveText('2')
  await expect(action).toBeInViewport({ ratio: 1 })
  if (!isMobile) await low.hover()
  const first = saved.items.find((i) => i.title === 'Low Haze')?.matchReview
  const primary = first?.candidates.find((c) => c.id === first.targetId)
  if (!primary?.spotifyTrackId)
    throw Error('Missing the preferred playable fixture edition')
  const play = low.getByRole('button', { name: 'Play Low Haze', exact: true })
  await expect(play).toBeInViewport({ ratio: 1 })
  await play.click()
  await expect
    .poll(() => starts[0]?.[0])
    .toBe(`spotify:track:${primary.spotifyTrackId}`)
  await action.click()
  await expect(dialog.getByRole('checkbox')).toHaveCount(2)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await low.getByRole('link', { name: 'Low Haze', exact: true }).first().click()
  const overview = page.getByRole('tabpanel', { name: 'Overview', exact: true })
  await overview
    .getByRole('button', { name: /Multiple matches for Low Haze/ })
    .click()
  const release = 'Night Pressings'
  await dialog.getByRole('checkbox', { name: new RegExp(release) }).check()
  await dialog.getByRole('button', { name: 'Match this entry' }).click()
  await expect(
    overview.getByRole('button', {
      name: /Review verified match for Low Haze/,
    }),
  ).toBeVisible()
  await expect(page.getByText(release, { exact: true }).first()).toBeVisible()
  await page.goto(path('tidal'), { waitUntil: 'domcontentloaded' })
  const verified = low.getByRole('button', {
    name: /Review verified match for Low Haze/,
  })
  await expect(verified).toBeVisible()
  await panel
    .getByRole('button', { name: 'Filters, columns and grid size' })
    .click()
  const filters = page.getByRole('dialog', { name: 'Filters and view' })
  await filters.getByRole('checkbox', { name: 'Multiple matches' }).check()
  await filters.getByRole('button', { name: 'Close filters' }).click()
  await expect(low).toHaveCount(0)
  await expect(
    panel.getByRole('button', { name: /Multiple matches for Soft Signal/ }),
  ).toBeVisible()
  await panel
    .getByRole('button', { name: 'Remove “Multiple matches” filter' })
    .click()
  await page.reload()
  await verified.click()
  await expect(
    dialog.getByRole('checkbox', { name: new RegExp(release) }),
  ).toBeChecked()
  await dialog.getByRole('button', { name: 'Undo match' }).click()
  await expect(action).toHaveText('2')

  await page.goto(path('lastfm'), { waitUntil: 'domcontentloaded' })
  const row = panel.getByRole('row').filter({
    has: page.getByRole('link', { name: 'Soft Signal', exact: true }).first(),
  })
  const matches = row.getByRole('button', {
    name: /Multiple matches for Soft Signal/,
  })
  await expect(matches).toHaveText('3')
  await matches.click()
  await dialog.getByRole('checkbox', { name: /After Hours/ }).check()
  await dialog.getByRole('checkbox', { name: /Collected Singles/ }).check()
  await dialog.getByRole('button', { name: /Review merge/ }).click()
  await dialog
    .getByLabel('Keep entry')
    .selectOption({ label: 'Collected Singles' })
  await expect(dialog.getByText(/1 distinct listening event/)).toBeVisible()
  await dialog
    .getByRole('button', { name: 'Merge 2 entries and match' })
    .click()
  const merged = row.getByRole('button', {
    name: /Review verified match for Soft Signal/,
  })
  await expect(merged).toBeVisible()
  await page.reload()
  await merged.click()
  await expect(dialog.getByText('Kept separate')).toBeVisible()
  await expect(
    dialog.getByText('Collected Singles', { exact: true }),
  ).toBeVisible()
  await dialog.getByRole('button', { name: 'Undo merge' }).click()
  await expect(matches).toHaveText('3')
})

test('playing a Similar track keeps the recommendations as the playback source', async ({
  page,
  isMobile,
}) => {
  const startedAfter = Date.now()
  const recommendations = [
    { id: '0000000000000000000601', title: 'First recommendation' },
    { id: '0000000000000000000602', title: 'Second recommendation' },
    { id: '0000000000000000000603', title: 'Third recommendation' },
  ]
  const { data } = await (
    await page.request.get(`${webOrigin}/api/v1${similarSeedPath}`)
  ).json()
  const seed = TrackDetailSchema.parse(data)
  if (!seed.spotifyTrackId) throw new Error('Preview track needs a Spotify ID')
  const recordings = [
    ...recommendations,
    { id: seed.spotifyTrackId, title: seed.title },
  ]
  const recommendationUris = recommendations.map(
    ({ id }) => `spotify:track:${id}`,
  )
  const seedUri = `spotify:track:${seed.spotifyTrackId}`
  await page.route(
    `${webOrigin}/api/v1/tidal/similar/tracks/${seed.id}`,
    async (route) => {
      const response = await route.fetch()
      const payload = z
        .object({
          statusCode: z.number(),
          message: z.string(),
          data: TidalSimilarSchema,
        })
        .parse(await response.json())
      await route.fulfill({
        response,
        json: {
          ...payload,
          data: {
            ...payload.data,
            items: recommendations.map(({ id, title }, index) => ({
              tidalId: String(931000 + index),
              title,
              artists: ['Fixture artist'],
              url: `https://tidal.com/browse/track/${931000 + index}`,
              code: null,
              version: null,
              durationSec: 180,
              releaseDate: null,
              state: 'spotify',
              library: null,
              spotify: {
                spotifyId: id,
                title,
                artists: ['Fixture artist'],
                url: `https://open.spotify.com/track/${id}`,
                albumName: null,
                spotifyAlbumId: null,
                artworkUrl: null,
                durationSec: 180,
                trackCount: null,
              },
            })),
          },
        },
      })
    },
  )
  const { loadSdk, advanceDevice, starts } = await mockBrowserPlayback(
    page,
    recordings,
  )
  const panel = page.getByRole('tabpanel', { name: 'Similar', exact: true })
  const row = panel.getByRole('row', { name: /First recommendation/ })
  try {
    await openTrackSimilar(page)
    if (!isMobile) await row.hover()
    await expect(
      row.getByRole('button', {
        name: 'Play First recommendation: Loading the browser player.',
        exact: true,
      }),
    ).toBeDisabled()
    expect(starts).toEqual([])
  } finally {
    loadSdk()
  }
  await expect(page.locator('html')).toHaveAttribute(
    'data-fixture-spotify-loaded',
    'true',
  )
  if (!isMobile) await row.hover()
  const play = row.getByRole('button', {
    name: 'Play First recommendation',
    exact: true,
  })
  const press = (control: Locator) =>
    isMobile ? control.tap() : control.click()
  await press(play)
  await expect(page.locator('html')).toHaveAttribute(
    'data-fixture-spotify-activation',
    'click',
  )
  const dock = page.locator('.player-dock')
  function nowPlaying(title: string) {
    return isMobile
      ? dock.getByRole('button', { name: `Open player: ${title}` })
      : dock.locator('.player-now').getByText(title, { exact: true })
  }
  const playing = async (title: string) => {
    await expect(nowPlaying(title)).toBeVisible()
    await expect(
      dock
        .locator('.player-row')
        .getByRole('button', { name: 'Pause', exact: true }),
    ).toBeEnabled()
  }
  await playing('First recommendation')
  await expect.poll(() => starts[0]).toEqual([recommendationUris[0]])
  const [, second, third] = recommendationUris
  if (!second || !third) throw new Error('Missing later recommendation')

  await press(page.getByRole('button', { name: 'Close details' }))
  await advanceDevice(second, [third])
  await playing('Second recommendation')

  const seedRow = page.locator('.ds-row').filter({
    has: page.locator(`[data-workspace-href="${similarSeedPath}"]`),
  })
  if (!isMobile) await seedRow.hover()
  await press(await rowQueue(seedRow, 'Hidden Letter', false))
  await playing('Second recommendation')
  expect(starts).toHaveLength(1)

  await page.evaluate(() =>
    window.dispatchEvent(new Event('fixture-spotify-not-ready')),
  )
  const player = isMobile ? page.locator('.player-sheet') : dock
  if (isMobile) await press(nowPlaying('Second recommendation'))
  await press(player.getByRole('button', { name: 'Next', exact: true }))
  await expect.poll(() => starts[1]).toEqual([seedUri])
  await expect(page.locator('html')).toHaveAttribute(
    'data-fixture-spotify-connections',
    '2',
  )
  await playing(seed.title)

  await advanceDevice(third, [])
  await playing('Third recommendation')
  expect(starts).toHaveLength(2)
  const backToSimilar = player.getByRole('link', {
    name: 'Back to source: Similar tracks',
  })
  if (isMobile) await backToSimilar.tap()
  else {
    await press(dock.getByRole('button', { name: /^Queue:/ }))
    await backToSimilar.press('Enter')
  }
  await expect(
    page.getByRole('tab', { name: 'Similar', exact: true }),
  ).toHaveAttribute('aria-selected', 'true')
  await expect(
    panel.getByRole('row', { name: /Third recommendation/ }),
  ).toBeVisible()

  await page.goBack()
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/tracks' &&
      url.searchParams.get('q') === 'Hidden Letter' &&
      !url.searchParams.has('inspect'),
  )
  if (!isMobile) await seedRow.hover()
  await press(
    seedRow.getByRole('button', { name: `Play ${seed.title}`, exact: true }),
  )
  await playing(seed.title)
  if (isMobile) await press(nowPlaying(seed.title))
  else await press(dock.getByRole('button', { name: /^Queue:/ }))
  await expect(
    player.getByRole('link', { name: /^Back to source: Tracks/ }),
  ).toBeVisible()

  await expect(async () => {
    const response = await page.request.get(
      `${webOrigin}/api/v1/playback/diagnostics`,
      { headers: { origin: webOrigin } },
    )
    expect(response.ok()).toBe(true)
    const { data } = await response.json()
    const { events } = PlaybackDiagnosticsResultSchema.parse(data)
    const recent = events.filter(
      ({ browser, receivedAt }) =>
        browser === (isMobile ? 'android' : 'desktop') &&
        receivedAt >= startedAfter,
    )
    const request = recent.find(
      ({ action, spotifyTrackId, stage, target, source, sourceItemId }) =>
        action === 'play' &&
        stage === 'requested' &&
        target === 'local' &&
        source === 'similar-tracks' &&
        sourceItemId === seed.id &&
        spotifyTrackId === recommendations[0]?.id,
    )
    expect(request).toBeDefined()
    expect(
      recent
        .filter(({ attemptId }) => attemptId === request?.attemptId)
        .map(({ stage }) => stage),
    ).toEqual(
      expect.arrayContaining(['activation', 'device', 'command', 'started']),
    )
    expect(recent).toEqual(
      expect.arrayContaining([
        // The device reached the second recommendation before disconnecting.
        // Next then advanced to the manually queued seed.
        expect.objectContaining({
          stage: 'device',
          source: 'similar-tracks',
          reason: 'disconnected',
          spotifyTrackId: recommendations[1]?.id,
        }),
        expect.objectContaining({
          stage: 'advance',
          source: 'similar-tracks',
          reason: 'queue',
          spotifyTrackId: seed.spotifyTrackId,
        }),
        expect.objectContaining({
          stage: 'started',
          source: 'browse',
          spotifyTrackId: seed.spotifyTrackId,
        }),
      ]),
    )
  }).toPass()
})

test('a recommendation opens its playback cover and Spotify evidence in the inspector', async ({
  page,
}) => {
  const response = await page.request.get(
    `${webOrigin}/api/v1/tidal/similar${similarSeedPath}`,
  )
  const { data } = await response.json()
  const row = TidalSimilarSchema.parse(data).items.find(
    (item) => item.title === 'Northbound Echo',
  )
  if (!row?.track || !row.spotify || !row.code)
    throw new Error('Missing preview playback match')
  const params = new URLSearchParams({
    tab: 'similar',
    similarSource: 'explore',
    inspect: JSON.stringify([{ kind: 'track', id: row.track.id }]),
  })
  await page.goto(`${similarSeedPath}?${params}`)
  const detail = page.locator('article.dtl-detail').filter({
    has: page.getByRole('heading', { name: /^Northbound Echo/ }),
  })
  const cover = detail.locator('.ds-detail-head img.ds-artimg')
  await expect(cover).toBeVisible()
  await expect(cover).toHaveJSProperty('complete', true)
  await expect(cover).not.toHaveJSProperty('naturalWidth', 0)
  await expect(detail.getByText('Unmatched', { exact: true })).toHaveCount(0)
  await detail.getByRole('button', { name: 'Playback match' }).click()
  await expect(detail.getByText('Playback evidence')).toBeVisible()
  await expect(detail.getByText(row.code, { exact: true })).toBeVisible()
  await expect(
    detail.getByText(row.spotify.spotifyId, { exact: true }),
  ).toBeVisible()
})

test('the same shadow recording plays from Similar, Tracks Browse and track detail', async ({
  page,
  isMobile,
}) => {
  const title = 'Northbound Echo'
  const response = await page.request.get(
    `${webOrigin}/api/v1/tidal/similar${similarSeedPath}`,
  )
  expect(response.ok()).toBe(true)
  const { data } = await response.json()
  const recommendation = TidalSimilarSchema.parse(data).items.find(
    (item) => item.title === title,
  )
  const track = recommendation?.track
  const spotify = recommendation?.spotify
  if (!track || !spotify)
    throw new Error(
      'Preview recommendation needs a catalog track and Spotify evidence',
    )
  expect(track.inLibrary).toBe(false)
  expect(track.spotifyTrackId).toBeNull()
  const shadowPath = `/tracks/${encodeURIComponent(track.id)}`
  const uri = `spotify:track:${spotify.spotifyId}`
  const { loadSdk, starts } = await mockBrowserPlayback(
    page,
    [{ id: spotify.spotifyId, title }],
    { persistSession: false },
  )
  loadSdk()

  const titleLink = page
    .getByRole('link', { name: title, exact: true })
    .and(page.locator(`[data-workspace-href="${shadowPath}"]`))
  async function play(scope: Locator, attempt: number) {
    if (!isMobile) await scope.hover()
    const button = scope.getByRole('button', {
      name: new RegExp(`^Play ${title}(?::|$)`),
    })
    await expect(button).toBeEnabled()
    if (isMobile) await button.tap()
    else await button.click()
    await expect.poll(() => starts[attempt]?.[0]).toBe(uri)
    await expect(
      page
        .locator('.player-dock .player-row')
        .getByRole('button', { name: 'Pause', exact: true }),
    ).toBeEnabled()
  }

  await test.step('Play the shadow in Similar', async () => {
    await openTrackSimilar(page)
    const row = page
      .getByRole('tabpanel', { name: 'Similar', exact: true })
      .getByRole('row', { name: new RegExp(title) })
    await expect(row.locator(titleLink)).toBeVisible()
    await play(row, 0)
  })

  // Use full navigations so each control starts playback on a fresh browser player.
  await test.step('Find and play the same shadow in Tracks Browse', async () => {
    const params = new URLSearchParams({
      view: 'list',
      libraryScope: 'all',
      q: title,
    })
    await page.goto(`/tracks?${params}`)
    const row = page.locator('.ds-row').filter({ has: titleLink })
    await expect(row.locator(titleLink)).toBeVisible()
    await play(row, 1)
  })

  await test.step('Play the same shadow from its detail header', async () => {
    await page.goto(shadowPath)
    const header = page.locator('.ds-detail-head')
    const heading = header.getByRole('heading')
    await expect(heading).toBeVisible()
    await expect(heading).toHaveText(title)
    await play(header, 2)
  })
})

test('Sources keeps the selected TIDAL edition and links the recommendation evidence', async ({
  page,
}) => {
  await page.route('**/api/v1/tidal/tracks/match/*', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1)
    await route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          trackId: id,
          job: null,
          candidates: [],
          match: {
            tidalTrackId: '910001',
            source: 'tidal-track-match',
            matchReason: 'manual',
            alignment: null,
            url: 'https://tidal.com/browse/track/910001',
            version: null,
            durationSec: 191,
            popularity: null,
          },
          similarEditions: [
            {
              tidalTrackId: '910002',
              url: 'https://tidal.com/browse/track/910002',
              sourceItemId: 'example-seed',
              code: 'QZFX12700004',
              jobId: 'example-job',
              responseId: 'example-response',
            },
          ],
        },
      },
    })
  })
  await openSimilarSeed(page)
  await page.getByRole('tab', { name: 'Sources', exact: true }).click()
  await page.locator('summary').filter({ hasText: 'TIDAL' }).click()
  await expect(
    page.getByText(/TIDAL track 910001.*Chosen in review/),
  ).toBeVisible()
  const editions = page.getByLabel('Other TIDAL editions', { exact: true })
  await expect(editions.getByText('TIDAL track 910002')).toBeVisible()
  await expect(editions.getByText(/ISRC QZFX12700004/)).toBeVisible()
  await expect(
    editions.getByRole('link', { name: 'Source job' }),
  ).toHaveAttribute('href', /example-response/)
  await expect(
    editions.getByRole('link', { name: 'Source track' }),
  ).toHaveAttribute('href', /example-seed/)
})

test('a track opened from Similar lists its album in Overview', async ({
  page,
}) => {
  await openTrackSimilar(page)
  const panel = page.getByRole('tabpanel', { name: 'Similar', exact: true })
  await panel
    .getByRole('link', { name: 'Tidal Basin Edit', exact: true })
    .click()
  const albums = page.locator('section.ds-section').filter({
    has: page.getByRole('heading', { name: 'Albums', exact: true }),
  })
  await expect(
    albums.getByRole('link', { name: 'Harbour Current' }),
  ).toHaveCount(1)
  await expect(
    albums.getByRole('link', { name: 'Hidden Letter', exact: true }),
  ).toHaveCount(0)
})

test('Similar picks up a newly available ISRC and TIDAL match when reopened', async ({
  page,
}) => {
  const similar = page.getByRole('tab', { name: 'Similar', exact: true })
  const sources = page.getByRole('tab', { name: 'Sources', exact: true })
  const panel = page.getByRole('tabpanel', { name: 'Similar', exact: true })
  const matchPath = '/api/v1/tidal/tracks/match'
  const trackId = similarSeedPath.split('/').at(-1)
  let hasIsrc = false
  let matched = false
  let reads = 0
  const reply = (route: Route, data: unknown) =>
    route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
  const review = () => ({
    trackId,
    match: matched
      ? {
          tidalTrackId: '930002',
          url: 'https://tidal.com/browse/track/930002',
          source: 'tidal-track-match',
          matchReason: 'single',
          alignment: null,
          version: null,
          durationSec: null,
          popularity: null,
        }
      : null,
    job: null,
    candidates: [],
  })
  await page.route(`**/api/v1${similarSeedPath}`, async (route) => {
    const response = await route.fetch()
    const payload = await response.json()
    const track = TrackDetailSchema.parse(payload.data)
    await reply(route, { ...track, isrc: hasIsrc ? 'QZFX22600003' : null })
  })
  await page.route('**/api/v1/scrape/jobs/activity', (route) =>
    reply(route, {
      completed: Number(hasIsrc),
      completedImports: 0,
      failed: 0,
      queued: 0,
      running: 0,
      imports: 0,
    }),
  )
  await page.route('**/api/v1/sonovault/tracks/lookup', (route) => {
    hasIsrc = true
    return reply(route, {
      batchId: 'fixture-lookup',
      queued: 1,
      skipped: 0,
      warnings: [],
    })
  })
  await page.route(`**${matchPath}/${trackId}`, (route) =>
    reply(route, review()),
  )
  await page.route(`**${matchPath}`, (route) => {
    matched = true
    return reply(route, {
      batchId: 'fixture-match',
      items: [review()],
      skipped: 0,
      notRun: 0,
      warnings: [],
    })
  })
  await page.route('**/api/v1/tidal/similar/tracks/*', async (route) => {
    if (route.request().method() === 'POST') {
      reads += 1
      expect(matched).toBe(true)
      await route.fulfill({ response: await route.fetch({ method: 'GET' }) })
      return
    }
    await reply(
      route,
      TidalSimilarSchema.parse({
        kind: 'track',
        itemId: trackId,
        matched,
        unmatched: hasIsrc ? null : { reason: 'no-isrc' },
        matchJob: null,
        job: null,
        lookupJob: null,
        readAt: null,
        source: null,
        items: [],
      }),
    )
  })

  await openTrackSimilar(page)
  await expect(panel.getByText('No ISRC', { exact: true })).toBeVisible()
  await sources.click()
  await page.getByRole('button', { name: 'Look up on Sonovault' }).click()
  await expect.poll(() => hasIsrc).toBe(true)
  await similar.click()
  await expect(
    panel.getByRole('button', { name: 'Match on TIDAL' }),
  ).toBeVisible()
  expect(reads).toBe(0)

  await sources.click()
  await page
    .getByRole('button', { name: 'Match on TIDAL', exact: true })
    .click()
  await expect.poll(() => matched).toBe(true)
  await similar.click()
  // A match made in Sources starts no read here: the read waits for its
  // button.
  await expect(panel.getByText('Not read from TIDAL')).toBeVisible()
  expect(reads).toBe(0)
  await panel.getByRole('button', { name: 'Read from TIDAL' }).click()
  await expect(
    panel.getByText('Northbound Echo', { exact: true }),
  ).toBeVisible()
  expect(reads).toBe(1)
})

test('Match on TIDAL shows one status through request, job and result', async ({
  page,
}) => {
  let queued = false
  let complete = false
  let release = () => {}
  const submitting = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/v1/tidal/similar/tracks/*', async (route) => {
    if (route.request().method() === 'POST') {
      await submitting
      queued = true
    }
    await route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: TidalSimilarSchema.parse({
          kind: 'track',
          itemId: similarSeedPath.split('/').at(-1),
          matched: false,
          readAt: null,
          items: [],
          source: null,
          job: null,
          lookupJob: null,
          unmatched: complete
            ? { reason: 'not-found', isrc: 'QZFX22800001' }
            : null,
          matchJob: queued
            ? {
                jobId: 'fixture-match',
                status: complete ? 'succeeded' : 'queued',
                createdAt: '2026-01-01T00:00:00Z',
                finishedAt: complete ? '2026-01-01T00:01:00Z' : null,
                errorMessage: null,
              }
            : null,
        }),
      },
    })
  })
  try {
    await openTrackSimilar(page)
    const match = page.getByRole('button', {
      name: 'Match on TIDAL',
      exact: true,
    })
    await match.scrollIntoViewIfNeeded()
    const idle = await match.boundingBox()
    await match.click()
    const pending = page.getByRole('button', { name: 'Matching on TIDAL…' })
    await expect(pending).toBeVisible()
    expect(await pending.boundingBox()).toEqual(idle)
    await expect(page.getByText(/^Matching on TIDAL/)).toHaveCount(1)
  } finally {
    release()
  }
  // Once the job is returned, the button keeps its label, disabled, and the
  // job's indicator beside it shows its state.
  const matchButton = page.getByRole('button', {
    name: 'Match on TIDAL',
    exact: true,
  })
  await expect(
    page.getByRole('link', { name: 'Queued. Open job: Match on TIDAL' }),
  ).toBeVisible()
  await expect(matchButton).toBeDisabled()
  await expect(
    page.getByRole('link', { name: /Open job: Match on TIDAL$/ }),
  ).toHaveCount(1)
  await expect(page.getByText(/^Matching on TIDAL/)).toHaveCount(0)
  complete = true
  await expect(page.getByText('Not on TIDAL', { exact: true })).toBeVisible()
  await expect(
    page.getByRole('link', { name: 'Done. Open job: Match on TIDAL' }),
  ).toBeVisible()
  await expect(matchButton).toBeEnabled()
})

test('a failed Similar request displays the server explanation once', async ({
  page,
}) => {
  const message = 'Fixture provider is unavailable.'
  await page.route('**/api/v1/tidal/similar/tracks/*', async (route) => {
    if (route.request().method() === 'GET') return route.continue()
    await route.fulfill({ status: 503, json: { statusCode: 503, message } })
  })
  await openTrackSimilar(page)
  await page.getByRole('button', { name: 'Read again from TIDAL' }).click()
  // The read can be asked for again once its request has failed.
  await expect(
    page.getByRole('button', { name: 'Read again from TIDAL' }),
  ).toBeEnabled()
  await expect(
    page.getByRole('alert').filter({ hasText: message }),
  ).toBeVisible()
  await expect(page.getByText(message, { exact: true })).toHaveCount(1)
})

test('a first read shows recommendations while the catalog save is pending', async ({
  page,
}) => {
  let phase: 'unread' | 'saving' | 'saved' = 'unread'
  let release = () => {}
  const saving = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/v1/tidal/similar/tracks/*', async (route) => {
    if (route.request().method() === 'POST') {
      phase = 'saving'
      await saving
      phase = 'saved'
    }
    const response = await route.fetch({ method: 'GET' })
    if (phase === 'saved') {
      await route.fulfill({ response })
      return
    }
    const payload = z
      .object({
        statusCode: z.number(),
        message: z.string(),
        data: TidalSimilarSchema,
      })
      .parse(await response.json())
    const saved = payload.data
    await route.fulfill({
      response,
      json: {
        ...payload,
        data: {
          ...saved,
          readAt: null,
          job:
            phase === 'saving'
              ? {
                  jobId: 'example-read',
                  createdAt: new Date().toISOString(),
                  finishedAt: null,
                  errorMessage: null,
                  status: 'running',
                  // A running read's record has only the TIDAL step so far.
                  steps: ['tidal'],
                }
              : null,
          items: phase === 'saving' ? saved.items : [],
        },
      },
    })
  })
  try {
    await openTrackSimilar(page)
    // Opening the tab reads nothing: the read starts with the button.
    const read = page.getByRole('button', { name: 'Read from TIDAL' })
    await expect(page.getByText('Not read from TIDAL')).toBeVisible()
    expect(phase).toBe('unread')
    await read.click()
    await expect(
      page.getByRole('link', {
        name: 'Running. Open job: Read from TIDAL: received from TIDAL, updating library matches',
      }),
    ).toBeVisible()
    const suggestion = page.getByRole('row', { name: /Tidal Basin Edit/ })
    await expect(suggestion).toBeVisible()
    await suggestion.hover()
    const more = suggestion.getByRole('button', {
      name: 'More actions for Tidal Basin Edit',
    })
    await more.click()
    await expect(
      page.getByRole('menuitem', { name: 'Add to library' }),
    ).toBeDisabled()
    // Escape would also close the details, so More closes its menu.
    await more.click()
  } finally {
    release()
  }
  const suggestion = page.getByRole('row', { name: /Tidal Basin Edit/ })
  await suggestion.hover()
  await suggestion
    .getByRole('button', { name: 'More actions for Tidal Basin Edit' })
    .click()
  await expect(
    page.getByRole('menuitem', { name: 'Add to library' }),
  ).toBeEnabled()
})

test('Similar tracks use the same Grid, List and Table as Tracks Browse', async ({
  page,
  isMobile,
}) => {
  const firstTag = 'Deep House with Percussive Rhythms'
  const secondTag = 'Dub with Layered Tape Echoes'
  await page.route('**/api/v1/tidal/similar/tracks/*', async (route) => {
    const response = await route.fetch()
    const payload = z
      .object({
        statusCode: z.number(),
        message: z.string(),
        data: TidalSimilarSchema,
      })
      .parse(await response.json())
    const items = payload.data.items.map((item) =>
      item.title === 'Tidal Basin Edit'
        ? {
            ...item,
            releaseDate: '2025-01-01',
            genres: [firstTag, secondTag, 'Ambient', 'Techno'],
          }
        : item,
    )
    await route.fulfill({
      response,
      json: { ...payload, data: { ...payload.data, items } },
    })
  })
  await page.goto('/tracks?view=table&q=Hidden+Letter')
  const browseTable = page.getByRole('table', { name: 'Tracks', exact: true })
  const browseHeadings = browseTable.getByRole('columnheader')
  await expect(browseHeadings.filter({ hasText: 'Duration' })).toBeVisible()
  const headings = (await browseHeadings.allTextContents()).map((heading) =>
    heading.trim(),
  )
  const browseViewButtons = page
    .getByRole('group', { name: 'Browse views' })
    .getByRole('button')
  await expect(browseViewButtons).toHaveCount(3)
  const views = await browseViewButtons.evaluateAll((buttons) =>
    buttons.map((button) => button.getAttribute('aria-label')),
  )
  const browseRow = browseTable.getByRole('row').filter({
    has: page.locator(`a[data-workspace-href="${similarSeedPath}"]`),
  })
  const tableIdentity = await trackIdentityLayout(browseRow, '.ds-cell-title')

  await page.goto('/tracks?view=list&q=Hidden+Letter')
  const browseListRow = page.locator('.ds-row').filter({
    has: page.locator(`a[data-workspace-href="${similarSeedPath}"]`),
  })
  const listIdentity = await trackIdentityLayout(browseListRow, '.ds-row-title')

  await openTrackSimilar(page)

  const panel = page.getByRole('tabpanel', { name: 'Similar', exact: true })
  const viewSwitch = panel.getByRole('group', { name: 'Browse views' })
  await expect(viewSwitch.getByRole('button')).toHaveCount(3)
  expect(
    await viewSwitch
      .getByRole('button')
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute('aria-label')),
      ),
  ).toEqual(views)
  const tableView = panel.getByRole('button', { name: 'Table view' })
  await expect(tableView).toHaveAttribute('aria-pressed', 'true')
  const similarTable = panel.getByRole('table')
  await expect(similarTable.getByRole('columnheader')).toHaveText(headings)
  await expect(
    similarTable
      .getByRole('columnheader', { name: /^Duration/ })
      .getByRole('button'),
  ).toHaveCount(1)
  const tableRow = panel.getByRole('row', { name: /Tidal Basin Edit/ })
  const tableTitle = tableRow.getByRole('link', {
    name: 'Tidal Basin Edit',
    exact: true,
  })
  await expect(tableTitle).toBeVisible()
  const trackHref = await tableTitle.getAttribute('data-workspace-href')
  if (!trackHref) throw new Error('Missing recommended track link')
  await expect(
    tableRow.getByRole('cell', { name: '4:23', exact: true }),
  ).toHaveAttribute('data-align', 'end')
  expect(await trackIdentityLayout(tableRow, '.ds-cell-title')).toEqual(
    tableIdentity,
  )
  await tableTitle.focus()
  await expect(
    tableRow.getByRole('button', { name: /^Play Tidal Basin Edit/ }),
  ).toBeDisabled()
  await expect(
    await rowQueue(tableRow, 'Tidal Basin Edit', false),
  ).toBeDisabled()
  await expectNoRowSearch(tableRow, 'Tidal Basin Edit')
  await expect(
    tableRow.getByRole('button', { name: 'More actions for Tidal Basin Edit' }),
  ).toBeVisible()
  await expect(tableRow.getByText('Unavailable', { exact: true })).toBeVisible()
  const tableTags = tableRow.getByRole('cell').filter({
    has: page.getByRole('group', { name: 'Genres for Tidal Basin Edit' }),
  })
  await expectGenreCountFits(tableTags)

  const gridView = panel.getByRole('button', { name: 'Grid view' })
  await gridView.click()
  await expect(gridView).toHaveAttribute('aria-pressed', 'true')
  await expect(tableRow).toHaveCount(0)
  const gridCard = panel
    .getByRole('article')
    .filter({ hasText: 'Tidal Basin Edit' })
  const gridTitle = gridCard.getByRole('link', {
    name: 'Tidal Basin Edit',
    exact: true,
  })
  await expect(gridTitle).toHaveAttribute('data-workspace-href', trackHref)
  await expect(gridCard.locator('.ds-card-by')).toHaveText('Halden Row')
  const cardMeta = gridCard.locator('.ds-card-meta')
  await expect(cardMeta).toContainText('2025')
  await expect(cardMeta).toContainText('4:23')
  await expect(gridCard.getByText(firstTag, { exact: true })).toBeVisible()
  await expect(gridCard.getByText(secondTag, { exact: true })).toBeVisible()
  await expectGenreCountFits(gridCard)
  if (isMobile) {
    await panel
      .getByRole('button', { name: 'Filters, columns and grid size' })
      .click()
    const filters = page.getByRole('dialog', { name: 'Filters and view' })
    const size = filters.getByRole('group', { name: 'Grid size' })
    if (!(await size.isVisible()))
      await filters.getByText('View', { exact: true }).first().click()
    await expect(
      size.getByRole('button', { name: 'Standard' }),
    ).toHaveAttribute('aria-pressed', 'true')
    await size.getByRole('button', { name: 'Compact' }).click()
    await filters.getByRole('button', { name: 'Close filters' }).click()
    await expect(cardMeta).toContainText('2025')
    await expect(cardMeta).not.toContainText('4:23')
    await expect(
      gridCard.getByRole('group', { name: 'Genres for Tidal Basin Edit' }),
    ).toHaveCount(0)
  }
  await gridTitle.focus()
  await expect(
    gridCard.getByRole('button', { name: /^Play Tidal Basin Edit/ }),
  ).toBeVisible()
  await expect(
    gridCard.getByRole('button', { name: 'More actions for Tidal Basin Edit' }),
  ).toBeVisible()
  await expect(gridCard.getByText('Unavailable', { exact: true })).toBeVisible()
  await gridTitle.click()
  const openedTitle = page.getByRole('heading', { name: /^Tidal Basin Edit\b/ })
  await expect(openedTitle).toBeVisible()
  await page.goBack()
  await expect(gridView).toHaveAttribute('aria-pressed', 'true')

  const listView = panel.getByRole('button', { name: 'List view' })
  await listView.click()
  await expect(listView).toHaveAttribute('aria-pressed', 'true')
  const row = panel.locator('.ds-row').filter({
    has: page.getByRole('link', { name: 'Tidal Basin Edit', exact: true }),
  })
  const title = row.getByRole('link', { name: 'Tidal Basin Edit', exact: true })
  await expect(title).toHaveAttribute('data-workspace-href', trackHref)
  expect(await trackIdentityLayout(row, '.ds-row-title')).toEqual(listIdentity)
  await expect(row.locator('.ds-row-by')).toHaveText(
    'Halden Row · Harbour Current',
  )
  await expect(row.locator('.ds-row-meta')).toContainText('4:23')
  await title.focus()
  await expect(
    row.getByRole('button', { name: /Play Tidal Basin Edit/ }),
  ).toBeDisabled()
  await expect(await rowQueue(row, 'Tidal Basin Edit', false)).toBeDisabled()
  await closeRowMore(row)
  await expect(row.getByText('Unavailable', { exact: true })).toBeVisible()
  const more = row.getByRole('button', {
    name: 'More actions for Tidal Basin Edit',
  })
  await more.click()
  await expect(
    page.getByRole('menuitem', { name: 'Add to library' }),
  ).toBeVisible()
  await expect(
    page.getByRole('menuitem', { name: 'Add to playlist…' }),
  ).toBeVisible()
  await expect(
    page.getByRole('menuitem', { name: 'Open on Last.fm' }),
  ).toBeVisible()
  await expect(
    page.getByRole('menuitem', { name: 'Open on TIDAL' }),
  ).toHaveAttribute('href', 'https://tidal.com/browse/track/930020')
  await row.getByRole('menuitem', { name: 'Open on TIDAL' }).press('Escape')
  await expect(row.getByRole('menu')).toBeHidden()

  await row.getByRole('link', { name: 'Halden Row', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Halden Row' })).toBeVisible()
  await page.goBack()

  await row.getByRole('link', { name: 'Harbour Current', exact: true }).click()
  await expect(
    page.getByRole('heading', { name: 'Harbour Current' }),
  ).toBeVisible()
  await page.goBack()

  await title.click()
  await expect(
    page.getByRole('heading', { name: 'Tidal Basin Edit' }),
  ).toBeVisible()
})

test('Similar offers manual Spotify search for unmatched saved tracks', async ({
  page,
  isMobile,
}) => {
  await page.route('**/api/v1/tidal/similar/tracks/*', async (route) => {
    const response = await route.fetch()
    const payload = z
      .object({
        statusCode: z.number(),
        message: z.string(),
        data: TidalSimilarSchema,
      })
      .parse(await response.json())
    const items = payload.data.items.map((item) =>
      item.track
        ? {
            ...item,
            track: {
              ...item.track,
              inLibrary: true,
              spotifyMatch: item.track.spotifyTrackId
                ? item.track.spotifyMatch
                : 'unmatched',
            },
          }
        : item,
    )
    await route.fulfill({
      response,
      json: { ...payload, data: { ...payload.data, items } },
    })
  })
  await page.route('**/api/v1/spotify/tracks/search/*', async (route) => {
    expect(route.request().method()).toBe('GET')
    await route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: SpotifyTrackSearchSchema.parse({
          job: null,
          query: '',
          candidates: [],
        }),
      },
    })
  })
  await openTrackSimilar(page)
  const panel = page.getByRole('tabpanel', { name: 'Similar', exact: true })
  const match = panel.getByRole('button', {
    name: 'Match Tidal Basin Edit to Spotify',
  })
  for (const name of ['Table', 'List', 'Grid']) {
    await panel.getByRole('button', { name: `${name} view` }).click()
    const title = panel
      .locator('.ds-cell-id')
      .filter({ hasText: 'Tidal Basin Edit' })
    if (isMobile && name !== 'Grid') {
      const rows = panel.locator(name === 'Table' ? 'tbody tr' : '.ds-row')
      const unmatched = rows.filter({ hasText: 'Tidal Basin Edit' })
      const search = await rowSearch(unmatched, 'Tidal Basin Edit')
      await expect(search).toBeVisible()
      await search.tap()
      const dialog = page.getByRole('dialog', { name: 'Spotify track search' })
      await expect(
        dialog.getByRole('searchbox', { name: 'Search Spotify' }),
      ).toHaveValue(/Tidal Basin Edit/)
      await dialog
        .getByRole('button', { name: 'Close Spotify track search' })
        .tap()
      await expect(dialog).toBeHidden()
      await expectNoRowSearch(
        rows.filter({ hasText: 'Northbound Echo' }),
        'Northbound Echo',
      )
    } else {
      await expect(
        title.getByRole('button', {
          name: 'Match Tidal Basin Edit to Spotify',
        }),
      ).toBeVisible()
    }
    await expect(
      panel.getByRole('button', { name: 'Match Northbound Echo to Spotify' }),
    ).toHaveCount(0)
  }
  await match.click()
  const dialog = page.getByRole('dialog', { name: 'Spotify track search' })
  await expect(
    dialog.getByRole('searchbox', { name: 'Search Spotify' }),
  ).toHaveValue(/Tidal Basin Edit/)
  await dialog
    .getByRole('button', { name: 'Close Spotify track search' })
    .click()
  await expect(dialog).toBeHidden()
})

test('Similar loads optional Browse metadata once when a control first needs it', async ({
  page,
}) => {
  const seedRead = `/api/v1/tidal/similar${similarSeedPath}`
  const reads: {
    path: string
    browse: string | null
    afterControls: boolean
  }[] = []
  let afterControls = false
  await page.route(
    (url) => url.pathname.startsWith('/api/v1/tidal/similar/tracks/'),
    async (route) => {
      const url = new URL(route.request().url())
      const browse = url.searchParams.get('browse')
      reads.push({ path: url.pathname, browse, afterControls })
      if (url.pathname !== seedRead || route.request().method() !== 'GET') {
        await route.abort()
        return
      }
      const response = await route.fetch()
      const payload = z
        .object({
          statusCode: z.number(),
          message: z.string(),
          data: TidalSimilarSchema,
        })
        .parse(await response.json())
      const items = payload.data.items.map((item) => {
        if (item.title !== 'Tidal Basin Edit') return item
        if (!item.track)
          throw new Error('Preview recommendation needs a catalog track')
        expect(item.track.browseMetadata).toBe(browse ? true : undefined)
        return browse === 'true'
          ? { ...item, track: { ...item.track, bpm: 137 } }
          : item
      })
      await route.fulfill({
        response,
        json: { ...payload, data: { ...payload.data, items } },
      })
    },
  )

  await openTrackSimilar(page)
  const panel = page.getByRole('tabpanel', { name: 'Similar', exact: true })
  const row = panel.getByRole('row', { name: /Tidal Basin Edit/ })
  await expect(
    row.getByRole('link', { name: 'Tidal Basin Edit', exact: true }),
  ).toBeVisible()
  const browseRead = { path: seedRead, browse: 'true', afterControls: true }
  expect(reads.length).toBeGreaterThan(0)
  expect(
    reads.every(
      ({ path, browse, afterControls }) =>
        path === seedRead && browse === null && !afterControls,
    ),
  ).toBe(true)

  afterControls = true
  await panel
    .getByRole('button', { name: 'Filters, columns and grid size' })
    .click()
  const dialog = page.getByRole('dialog', { name: 'Filters and view' })
  await expect
    .poll(() => reads.filter(({ browse }) => browse !== null))
    .toEqual([browseRead])
  await dialog.getByText('Columns', { exact: true }).click()
  await dialog.getByRole('checkbox', { name: 'Tempo', exact: true }).check()
  await dialog.getByRole('button', { name: 'Close filters' }).click()
  await expect(
    row.getByRole('cell', { name: '137 BPM', exact: true }),
  ).toBeVisible()
  const loadedReads = reads.slice()

  for (const name of ['List', 'Grid', 'Table']) {
    await panel.getByRole('button', { name: `${name} view` }).click()
    await expect(
      panel.getByRole('button', { name: `${name} view` }),
    ).toHaveAttribute('aria-pressed', 'true')
    await expect(
      panel.getByRole('link', { name: 'Tidal Basin Edit', exact: true }),
    ).toBeVisible()
  }
  await expect(
    row.getByRole('cell', { name: '137 BPM', exact: true }),
  ).toBeVisible()
  expect(reads).toEqual(loadedReads)
  expect(reads.filter(({ browse }) => browse !== null)).toEqual([browseRead])
  expect(reads.every(({ path }) => path === seedRead)).toBe(true)
})

test('Similar uses Browse column controls and keeps their changes across tracks and reload', async ({
  page,
  isMobile,
}) => {
  const payload = z
    .object({
      statusCode: z.number(),
      message: z.string(),
      data: TidalSimilarSchema,
    })
    .parse(
      await (
        await page.request.get(
          `${webOrigin}/api/v1/tidal/similar${similarSeedPath}`,
        )
      ).json(),
    )
  const providerTitle = 'Provider-only example'
  await page.route('**/api/v1/tidal/similar/tracks/*', async (route) => {
    expect(route.request().method()).toBe('GET')
    const itemId = new URL(route.request().url()).pathname.split('/').at(-1)
    await route.fulfill({
      json: {
        ...payload,
        data: TidalSimilarSchema.parse({
          ...payload.data,
          itemId,
          items: [
            ...payload.data.items.filter((item) => item.track?.id !== itemId),
            {
              tidalId: '930045',
              title: providerTitle,
              artists: ['Fixture artist'],
              code: null,
              version: null,
              durationSec: 999,
              releaseDate: null,
              url: 'https://tidal.com/browse/track/930045',
              state: 'none',
              library: null,
              spotify: null,
            },
          ],
        }),
      },
    })
  })
  const openColumns = async (scope: Locator) => {
    await scope
      .getByRole('button', { name: 'Filters, columns and grid size' })
      .click()
    const dialog = page.getByRole('dialog', { name: 'Filters and view' })
    const summary = dialog.locator('summary').filter({ hasText: /^Columns$/ })
    await expect(summary).toBeVisible()
    if (
      !(await summary.evaluate((element) => element.closest('details')?.open))
    )
      await summary.click()
    return dialog
  }
  await page.goto('/tracks?view=table&q=Hidden+Letter')
  const browseColumns = await openColumns(page.locator('body'))
  const columnNames = await browseColumns
    .locator('.column-order label')
    .allTextContents()
  await expect(
    browseColumns.getByRole('checkbox', { name: 'Title', exact: true }),
  ).toBeDisabled()
  await browseColumns.getByRole('button', { name: 'Close filters' }).click()

  await openTrackSimilar(page)
  const similar = page.getByRole('tab', { name: 'Similar', exact: true })
  const panel = page.getByRole('tabpanel', { name: 'Similar', exact: true })
  const table = panel.getByRole('table')
  const tableTitles = table.locator('tbody .ds-cell-title')
  await expect(tableTitles).toHaveText([
    'Tidal Basin Edit',
    'Northbound Echo',
    providerTitle,
  ])
  const checkbox = table
    .getByRole('row')
    .filter({ has: page.getByText('Tidal Basin Edit', { exact: true }) })
    .getByRole('checkbox')
  await checkbox.check()
  await expect(checkbox).toBeChecked()
  await checkbox.uncheck()
  const provider = table.getByRole('row', { name: new RegExp(providerTitle) })
  await expect(provider).toBeVisible()
  await expect(provider.getByRole('link', { name: providerTitle })).toHaveCount(
    0,
  )
  await expect(
    provider.getByRole('checkbox').and(page.locator(':enabled')),
  ).toHaveCount(0)

  const columns = await openColumns(panel)
  await expect(columns.locator('.column-order label')).toHaveText(columnNames)
  await expect(
    columns.getByRole('checkbox', { name: 'Title', exact: true }),
  ).toBeDisabled()
  const duration = columns.getByRole('checkbox', {
    name: 'Duration',
    exact: true,
  })
  await duration.uncheck()
  await columns.getByRole('button', { name: 'Close filters' }).click()
  const durationHead = table.getByRole('columnheader', { name: /^Duration/ })
  await expect(durationHead).toHaveCount(0)

  await openColumns(panel)
  await duration.check()
  await columns.getByRole('checkbox', { name: 'Released', exact: true }).check()
  const moveAlbum = columns.getByRole('button', {
    name: 'Move Album',
    exact: true,
  })
  await moveAlbum.press('ArrowUp')
  if (!isMobile) {
    const moveArtists = columns.getByRole('button', {
      name: 'Move Artists',
      exact: true,
    })
    await moveAlbum.scrollIntoViewIfNeeded()
    const from = await moveAlbum.boundingBox()
    const to = await moveArtists.boundingBox()
    if (!from || !to) throw new Error('Missing column reorder handles')
    const x = from.x + from.width / 2
    await page.mouse.move(x, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(x, to.y + to.height - 2, { steps: 4 })
    await page.mouse.up()
    await expect(columns.locator('.column-order label').nth(1)).toHaveText(
      'Artists',
    )
    await moveAlbum.press('ArrowUp')
  }
  await columns.getByRole('button', { name: 'Close filters' }).click()
  const expectedColumns = [
    '',
    'Title',
    'Album',
    'Artists',
    'Duration',
    'Released',
    'Added',
    'Scrobbles',
    'Share',
    'Playlists',
    'Tags',
  ]
  await expect(table.getByRole('columnheader')).toHaveText(expectedColumns)

  const resize = table.getByRole('separator', { name: 'Resize Duration' })
  const width = Number(await resize.getAttribute('aria-valuenow'))
  const before = await durationHead.boundingBox()
  if (!before) throw new Error('Missing Duration column')
  await resize.press('ArrowRight')
  let enlarged = width + 10
  await expect(resize).toHaveAttribute('aria-valuenow', String(enlarged))
  await expect
    .poll(async () => (await durationHead.boundingBox())?.width)
    .toBeGreaterThan(before.width)
  if (!isMobile) {
    await resize.scrollIntoViewIfNeeded()
    // Leave room beside the pinned title for the pointer and its drag.
    await resize.evaluate((element) => {
      const scroller = element.closest<HTMLElement>('.bi-scroll')
      if (!scroller) throw new Error('Missing table scroll area')
      const handle = element.getBoundingClientRect()
      const edge = scroller.getBoundingClientRect().right - 48
      scroller.scrollLeft += handle.x + handle.width / 2 - edge
    })
    await expect
      .poll(() =>
        resize.evaluate((element) => {
          const { x, y, width, height } = element.getBoundingClientRect()
          return (
            document.elementFromPoint(x + width / 2, y + height / 2) === element
          )
        }),
      )
      .toBe(true)
    const handle = await resize.boundingBox()
    if (!handle) throw new Error('Missing column resizer')
    const x = handle.x + handle.width / 2
    const y = handle.y + handle.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 24, y, { steps: 4 })
    await page.mouse.up()
    enlarged += 24
    await expect(resize).toHaveAttribute('aria-valuenow', String(enlarged))
  }

  const sortDuration = durationHead.getByRole('button')
  await sortDuration.click()
  await expect(durationHead).toHaveAttribute('aria-sort', 'descending')
  await expect(tableTitles).toHaveText([
    providerTitle,
    'Tidal Basin Edit',
    'Northbound Echo',
  ])
  await sortDuration.click()
  await expect(durationHead).toHaveAttribute('aria-sort', 'ascending')
  await expect(tableTitles).toHaveText([
    'Northbound Echo',
    'Tidal Basin Edit',
    providerTitle,
  ])

  await table
    .getByRole('link', { name: 'Tidal Basin Edit', exact: true })
    .click()
  await expect(page.locator('.ds-detail-head').getByRole('heading')).toHaveText(
    'Tidal Basin Edit',
  )
  await similar.click()
  await expect(table.getByRole('columnheader')).toHaveText(expectedColumns)
  await expect(resize).toHaveAttribute('aria-valuenow', String(enlarged))
  await expect(durationHead).toHaveAttribute('aria-sort', 'ascending')
  await page.reload()
  await similar.click()
  await expect(table.getByRole('columnheader')).toHaveText(expectedColumns)
  await expect(resize).toHaveAttribute('aria-valuenow', String(enlarged))
  await expect(durationHead).toHaveAttribute('aria-sort', 'ascending')
})

test('a discovered artist opened from Similar shows the native Spotify ID in Sources', async ({
  page,
}) => {
  await openTrackSimilar(page)
  const row = page
    .getByRole('tabpanel', { name: 'Similar', exact: true })
    .getByRole('row', { name: /Northbound Echo/ })
  await row.getByRole('link', { name: 'Glass Meridian', exact: true }).click()
  await expect(
    page.getByRole('heading', { name: 'Glass Meridian', exact: true }),
  ).toBeVisible()
  await page.getByRole('tab', { name: 'Sources', exact: true }).click()
  const sources = page.getByRole('tabpanel', { name: 'Sources', exact: true })
  const spotify = sources.locator('summary').filter({
    has: page.getByText('Spotify', { exact: true }),
  })
  await expect(
    spotify.getByText('pvKQhaowdxw4wYTFqEA9V7', { exact: true }),
  ).toBeVisible()
})

test('Similar albums and tracks remember their views independently', async ({
  page,
}) => {
  const panel = page.getByRole('tabpanel', { name: 'Similar', exact: true })
  const detail = panel.getByRole('button', { name: 'Detail view' })
  const list = panel.getByRole('button', { name: 'List view' })
  const grid = panel.getByRole('button', { name: 'Grid view' })
  const table = panel.getByRole('button', { name: 'Table view' })
  const similar = page.getByRole('tab', { name: 'Similar', exact: true })
  const albumTitle = panel.getByText('Evening Transmissions', { exact: true })

  await page.goto(similarSeedPath)
  await page.evaluate(
    (key) => window.localStorage.setItem(key, 'detail'),
    nestedViewKey('similar-track'),
  )
  await page.reload()
  await similar.click()
  await expect(table).toHaveAttribute('aria-pressed', 'true')
  await expect(detail).toHaveCount(0)
  await list.click()
  await expect(list).toHaveAttribute('aria-pressed', 'true')

  await page.goto('/albums/pv-album-01')
  await similar.click()
  await expect(detail).toHaveCount(0)
  await expect(grid).toHaveAttribute('aria-pressed', 'true')
  await expect(albumTitle).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Grid size' })).toBeVisible()
  await list.click()
  await expect(list).toHaveAttribute('aria-pressed', 'true')
  await expect(albumTitle).toBeVisible()
  await table.click()
  await expect(table).toHaveAttribute('aria-pressed', 'true')
  await expect(
    panel.getByRole('row', { name: /Evening Transmissions/ }),
  ).toBeVisible()

  await page.reload()
  await similar.click()
  await expect(table).toHaveAttribute('aria-pressed', 'true')

  await page.goto(similarSeedPath)
  await similar.click()
  await expect(list).toHaveAttribute('aria-pressed', 'true')
  await page.reload()
  await similar.click()
  await expect(list).toHaveAttribute('aria-pressed', 'true')
  await expect(
    panel.getByRole('link', { name: 'Tidal Basin Edit', exact: true }),
  ).toBeVisible()
})
