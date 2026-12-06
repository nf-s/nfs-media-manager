import { expect, test, type Page, type Route } from '@playwright/test'
import { PlaybackSyncInputSchema } from '@repo/schemas/playback'
import {
  SoundchartsPlacementPageSchema,
  SoundchartsPlaylistSchema,
} from '@repo/schemas/soundcharts'
import { webOrigin } from './preview'

const seedId = 'track_3c533604ddc8e1666b42'
const playlistId = 'fixture-public-playlist'
const shadowId = 'fixture-public-recording'
const spotifyId = 'X'.repeat(22)
const observedAt = '2026-11-27T12:00:00.000Z'
const snapshotJobId = 'fixture-snapshot-job'

const source = {
  playlistId,
  name: 'Fixture Public Playlist',
  platform: 'spotify',
  storefront: null,
  curator: 'Fixture Curator',
  artworkUrl: null,
  sourceUrl: null,
}
const placement = {
  ...source,
  position: 1,
  reportedCount: 6,
  observedAt: '2026-11-24T12:00:00.000Z',
  jobId: 'fixture-placement-job',
  responseId: 'fixture-placement-response',
}
const seedTrack = {
  id: seedId,
  title: 'Fixture Seed Track',
  artists: ['Fixture Artist'],
  album: null,
  albumName: null,
  artworkUrl: null,
  spotifyTrackId: 'Y'.repeat(22),
  inLibrary: true,
  durationSec: 250,
}
const snapshot = {
  observedAt,
  jobId: snapshotJobId,
  responseId: 'fixture-snapshot-response',
  seedPositions: [2, 4],
  total: 4,
  nextOffset: null,
  entries: [
    {
      position: 1,
      title: null,
      artist: null,
      track: {
        ...seedTrack,
        id: shadowId,
        title: 'Fixture Discovered Track',
        spotifyTrackId: spotifyId,
        inLibrary: false,
      },
    },
    { position: 2, title: null, artist: null, track: seedTrack },
    {
      position: 3,
      title: 'Fixture Unresolved Recording',
      artist: 'Unknown Artist',
      track: null,
    },
    { position: 4, title: null, artist: null, track: seedTrack },
  ],
}

function ok(route: Route, data: unknown) {
  return route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
}

async function mockPlayback(page: Page) {
  const uri = `spotify:track:${spotifyId}`
  const played: string[] = []
  const queued = new Set<string>()
  const speaker = {
    id: 'fixture-browser',
    name: 'Fixture Speaker',
    type: 'Speaker',
    is_active: true,
  }
  const item = {
    uri,
    name: 'Fixture Discovered Track',
    duration_ms: 250_000,
    artists: [{ name: 'Fixture Artist' }],
  }
  await page.addInitScript(() => {
    let state: unknown = null
    window.addEventListener('fixture-spotify-state', (event) => {
      if (event instanceof CustomEvent) state = event.detail
    })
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
        return state
      }
      async activateElement() {}
      disconnect() {}
    }
    Object.defineProperty(window, 'Spotify', {
      value: { Player: FixturePlayer },
    })
  })
  await page.route('**/api/v1/spotify/status', (route) =>
    ok(route, {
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
  )
  await page.route('**/api/v1/spotify/playback/token', (route) =>
    ok(route, {
      accessToken: 'fixture',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  )
  await page.route('**/api/v1/playback/session', (route) => {
    const input = PlaybackSyncInputSchema.parse(route.request().postDataJSON())
    for (const entry of input.state?.queue ?? []) queued.add(entry.item.uri)
    return ok(route, {
      revision: 0,
      role: 'driver',
      driver: { clientId: input.clientId, name: input.clientName },
      changed: false,
      state: null,
    })
  })
  await page.route('**/api/v1/playback/session/release', (route) =>
    ok(route, { released: true }),
  )
  await page.route('https://sdk.scdn.co/**', (route) => route.abort())
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    const url = new URL(route.request().url())
    if (
      url.pathname === '/v1/me/player/play' &&
      route.request().method() === 'PUT'
    ) {
      played.push(route.request().postDataJSON().uris[0])
      await page.evaluate(
        (track) =>
          window.dispatchEvent(
            new CustomEvent('fixture-spotify-state', {
              detail: {
                paused: false,
                position: 1_000,
                duration: track.duration_ms,
                track_window: { current_track: track, next_tracks: [] },
              },
            }),
          ),
        item,
      )
      return route.fulfill({ status: 204 })
    }
    if (
      url.pathname === '/v1/me/player/queue' &&
      route.request().method() === 'POST'
    ) {
      const item = url.searchParams.get('uri')
      if (item) queued.add(item)
      return route.fulfill({ status: 204 })
    }
    if (url.pathname === '/v1/me/player/devices')
      return route.fulfill({ json: { devices: [speaker] } })
    if (url.pathname === '/v1/me/player')
      return route.fulfill({
        json: {
          device: speaker,
          is_playing: played.includes(uri),
          progress_ms: 8_000,
          item,
        },
      })
    return route.fulfill({ status: 204 })
  })
  return { played, queued, uri }
}

async function mockPlacements(page: Page) {
  const reads: string[] = []
  const refreshes: string[] = []
  await page.route('**/api/v1/soundcharts/tracks/*/placements?*', (route) => {
    const { searchParams } = new URL(route.request().url())
    const platform = searchParams.get('platform')
    const offset = searchParams.get('offset')
    const key = `${platform}:${offset}`
    const posting = route.request().method() === 'POST'
    if (posting) refreshes.push(key)
    else {
      expect(route.request().method()).toBe('GET')
      reads.push(key)
    }
    return ok(
      route,
      SoundchartsPlacementPageSchema.parse({
        configured: true,
        job: posting
          ? {
              jobId: `fixture-placement-${key}`,
              status: 'succeeded',
              createdAt: observedAt,
              finishedAt: observedAt,
              errorMessage: null,
            }
          : null,
        stale: offset === '0' && !refreshes.includes(key),
        observedAt,
        items:
          platform === 'spotify'
            ? offset === '0'
              ? [placement]
              : [
                  {
                    ...placement,
                    playlistId: 'fixture-second-public',
                    name: 'More Fixture Playlists',
                  },
                ]
            : [
                {
                  ...placement,
                  playlistId: 'fixture-apple-public',
                  name: 'Fixture Apple Playlist',
                  platform: 'apple-music',
                  storefront: 'au',
                },
              ],
        nextOffset: platform === 'spotify' && offset === '0' ? 30 : null,
      }),
    )
  })
  return { reads, refreshes }
}

test('opens the exact public snapshot and retains the track through inspector and page navigation', async ({
  page,
}) => {
  const placementRequests = await mockPlacements(page)
  const { played, queued, uri } = await mockPlayback(page)
  let promotions = 0
  await page.route(`**/api/v1/catalog/media/${shadowId}/add`, (route) => {
    expect(route.request().method()).toBe('POST')
    promotions++
    return ok(route, { created: true, mediaItemId: shadowId })
  })
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot?*`,
    (route) => {
      expect(route.request().method()).toBe('GET')
      expect(
        new URL(route.request().url()).searchParams.get('seedTrackId'),
      ).toBe(seedId)
      return ok(
        route,
        SoundchartsPlaylistSchema.parse({
          configured: true,
          stale: false,
          job: null,
          source,
          placement,
          snapshot,
        }),
      )
    },
  )

  const trackPage = `/tracks/${seedId}`
  await page.goto(trackPage)
  const overviewLink = page.getByRole('button', {
    name: 'View all appearances',
  })
  await expect(overviewLink).toBeVisible()
  await expect(
    page.getByRole('link', { name: source.name, exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('link', { name: 'Fixture Apple Playlist' }),
  ).toBeVisible()
  expect(placementRequests.refreshes).toEqual([])
  await overviewLink.click()
  await expect(page.getByRole('tab', { name: 'Appears in' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(page.getByText(/Apple Music · AU/)).toBeVisible()
  await expect
    .poll(() => [...placementRequests.refreshes].sort())
    .toEqual(['apple-music:0', 'spotify:0'])
  expect(placementRequests.reads).not.toContain('spotify:30')
  const playlist = page.getByRole('link', { name: source.name, exact: true })
  await expect(playlist.locator('xpath=../..')).toContainText('#1 of 6')
  await page.getByRole('button', { name: 'More Spotify playlists' }).click()
  await expect(
    page.getByRole('link', { name: 'More Fixture Playlists' }),
  ).toBeVisible()
  await playlist.click()

  const inspector = page.getByRole('complementary', {
    name: 'Public playlist details',
  })
  const tracks = inspector.getByRole('table', {
    name: 'Tracks in source order',
  })
  await expect(tracks.locator('tbody tr td:nth-child(2)')).toHaveText([
    '1',
    '2',
    '3',
    '4',
  ])
  await expect(
    tracks.locator('tr[aria-selected="true"] td:nth-child(2)'),
  ).toHaveText(['2', '4'])
  await expect(tracks.getByText('Fixture Unresolved Recording')).toBeVisible()
  await expect(
    tracks
      .getByRole('row', { name: /Fixture Unresolved Recording/ })
      .getByRole('checkbox'),
  ).toHaveCount(0)
  await tracks.getByRole('checkbox', { name: 'Select visible rows' }).check()
  await expect(
    inspector.getByRole('button', { name: '2 selected', exact: true }),
  ).toBeVisible()
  await inspector.getByRole('button', { name: 'Clear selection' }).click()
  await expect(
    tracks
      .getByRole('row', { name: /Fixture Unresolved Recording/ })
      .getByRole('button'),
  ).toHaveCount(0)
  await expect(inspector.getByText('2, 4 of 4')).toBeVisible()
  await expect(inspector.getByText('2026-11-27', { exact: true })).toBeVisible()
  await expect(
    inspector.getByRole('link', { name: 'Open response' }),
  ).toHaveCount(2)
  await expect(
    inspector.getByRole('link', { name: 'Open response' }).first(),
  ).toHaveAttribute('href', /fixture-snapshot-response/)
  const shadow = tracks.getByRole('row', { name: /Fixture Discovered Track/ })
  await shadow.hover()
  await shadow
    .getByRole('button', {
      name: 'Add Fixture Discovered Track to queue',
      exact: true,
    })
    .click()
  await expect.poll(() => queued.has(uri)).toBe(true)
  await shadow
    .getByRole('button', { name: 'Play Fixture Discovered Track', exact: true })
    .click()
  await expect.poll(() => played).toEqual([uri])
  await shadow
    .getByRole('button', {
      name: 'Add track to library · Fixture Discovered Track',
    })
    .click()
  await expect(
    shadow.getByRole('button', {
      name: 'Added track to library · Fixture Discovered Track',
    }),
  ).toBeVisible()
  expect(promotions).toBe(1)

  const openPage = inspector.getByRole('link', { name: 'Open page' })
  await expect(openPage).toHaveAttribute(
    'href',
    `/playlists/public/${playlistId}?seedTrackId=${seedId}`,
  )
  await openPage.click()
  await expect(page).toHaveURL(
    `${webOrigin}/playlists/public/${playlistId}?seedTrackId=${seedId}`,
  )
  await expect(page.getByText('2, 4 of 4')).toBeVisible()
  await page.getByRole('link', { name: 'Back to appearances' }).click()
  await expect(page).toHaveURL(`${webOrigin}${trackPage}?tab=appearances`)
  await expect(
    page.getByRole('heading', { name: 'Public playlists' }),
  ).toBeVisible()
})

test('keeps the last complete snapshot visible across a failed refresh and retries explicitly', async ({
  page,
}) => {
  let status: 'stale' | 'failed' | 'succeeded' = 'stale'
  let reads = 0
  const updates: string[] = []
  let releaseFailure = () => {}
  const heldFailure = new Promise<void>((resolve) => {
    releaseFailure = resolve
  })
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot*`,
    async (route) => {
      const { searchParams } = new URL(route.request().url())
      expect(searchParams.get('seedTrackId')).toBe(seedId)
      if (route.request().method() === 'POST') {
        updates.push(searchParams.get('refresh') ?? 'automatic')
        if (status === 'stale') {
          await heldFailure
          status = 'failed'
        } else {
          expect(status).toBe('failed')
          status = 'succeeded'
        }
      } else reads++
      const result = SoundchartsPlaylistSchema.parse({
        configured: true,
        stale: status !== 'succeeded',
        job:
          status === 'stale'
            ? null
            : {
                jobId:
                  status === 'succeeded' ? 'fixture-retry-job' : snapshotJobId,
                status,
                createdAt: observedAt,
                finishedAt: observedAt,
                errorMessage: status === 'failed' ? 'Fixture failure' : null,
              },
        source,
        snapshot:
          status === 'succeeded'
            ? { ...snapshot, observedAt: '2026-11-29T12:00:00.000Z' }
            : snapshot,
        placement,
      })
      return ok(route, result)
    },
  )
  await page.goto(`/playlists/public/${playlistId}?seedTrackId=${seedId}`)
  const table = page.getByRole('table', { name: 'Tracks in source order' })
  try {
    await expect(table).toBeVisible()
    await expect(
      page.getByText('Checking Soundcharts for playlist snapshot…'),
    ).toBeVisible()
  } finally {
    releaseFailure()
  }
  await expect(
    page.getByText('Could not refresh playlist snapshot.', { exact: false }),
  ).toBeVisible()
  await expect(table.getByText('Fixture Unresolved Recording')).toBeVisible()
  expect(updates).toEqual(['automatic'])
  expect(reads).toBe(1)

  await page.reload()
  await expect(
    page.getByText('Could not refresh playlist snapshot.', { exact: false }),
  ).toBeVisible()
  await expect(table.getByText('Fixture Unresolved Recording')).toBeVisible()
  expect(updates).toEqual(['automatic'])
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(page.getByText('2026-11-29', { exact: true })).toBeVisible()
  expect(updates).toEqual(['automatic', 'true'])
  expect(reads).toBe(2)
})

test('pages through one complete version and retains the seed positions for the whole list', async ({
  page,
}) => {
  const first = Array.from({ length: 100 }, (_, index) => ({
    position: index + 1,
    title: `Fixture Recording ${index + 1}`,
    artist: 'Fixture Artist',
    track: null,
  }))
  let nextPageRequested = false
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot?*`,
    (route) => {
      expect(route.request().method()).toBe('GET')
      const { searchParams } = new URL(route.request().url())
      expect(searchParams.get('seedTrackId')).toBe(seedId)
      const next = searchParams.has('offset')
      if (next) {
        expect(searchParams.get('offset')).toBe('100')
        expect(searchParams.get('version')).toBe(snapshotJobId)
        nextPageRequested = true
      }
      return ok(
        route,
        SoundchartsPlaylistSchema.parse({
          configured: true,
          stale: next,
          job: null,
          source,
          placement,
          snapshot: {
            ...snapshot,
            total: 101,
            seedPositions: [101],
            nextOffset: next ? null : 100,
            entries: next
              ? [{ position: 101, title: null, artist: null, track: seedTrack }]
              : first,
          },
        }),
      )
    },
  )
  await page.goto(`/playlists/public/${playlistId}?seedTrackId=${seedId}`)
  await expect(page.getByText('101 of 101')).toBeVisible()
  expect(nextPageRequested).toBe(false)
  await page.getByRole('button', { name: 'Next page' }).click()
  const tracks = page.getByRole('table', { name: 'Tracks in source order' })
  await expect(
    tracks.locator('tr[aria-selected="true"] td:nth-child(2)'),
  ).toHaveText('101')
  expect(nextPageRequested).toBe(true)
  await expect(page.getByText('101 of 101')).toBeVisible()
  await page.getByRole('button', { name: 'Previous page' }).click()
  await expect(
    tracks.getByText('Fixture Recording 100', { exact: true }),
  ).toBeVisible()
})

test('reads the saved public playlist and its response from the preview catalogue', async ({
  page,
}) => {
  const trackPage = `/tracks/${seedId}`
  await page.goto(trackPage)
  await expect(
    page.getByRole('link', { name: 'Night Transit', exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'View all appearances' }).click()
  await expect(page).toHaveURL(`${webOrigin}${trackPage}?tab=appearances`)
  await page.getByRole('link', { name: 'Night Transit', exact: true }).click()
  const inspector = page.getByRole('complementary', {
    name: 'Public playlist details',
  })
  const table = inspector.getByRole('table', { name: 'Tracks in source order' })
  await expect(
    table.locator('tr[aria-selected="true"] td:nth-child(2)'),
  ).toHaveText(['1', '3'])
  await expect(table.getByText('Unidentified recording')).toBeVisible()
  await expect(
    table.getByRole('link', { name: /^Harbour Signal/ }),
  ).toBeVisible()
  await expect(inspector.getByText('1, 3 of 4')).toBeVisible()

  const openPage = inspector.getByRole('link', { name: 'Open page' })
  const href = await openPage.getAttribute('href')
  expect(href).toMatch(/^\/playlists\/public\/[^/]+\?seedTrackId=/)
  const canonical = new URL(href ?? '', webOrigin)
  await inspector.getByRole('link', { name: 'Open response' }).first().click()
  const job = page.getByRole('complementary', { name: 'Job details' })
  await expect(
    job.getByRole('heading', {
      name: 'Soundcharts playlist snapshot · Night Transit',
    }),
  ).toBeVisible()
  await expect(
    job.getByRole('heading', { name: 'Provider responses' }),
  ).toBeVisible()
  await expect(
    job.getByRole('heading', { name: 'Attempt 1 · Request 1 · Task' }),
  ).toBeVisible()
  await expect(
    job.getByText('Unidentified recording', { exact: false }),
  ).toHaveCount(0)
  await job
    .locator('summary')
    .filter({ hasText: /^"items": / })
    .click()
  await job
    .locator('summary')
    .filter({ hasText: /^"1": / })
    .click()
  await job
    .locator('summary')
    .filter({ hasText: /^"song": / })
    .click()
  await expect(
    job.getByText('Unidentified recording', { exact: false }),
  ).toBeVisible()
  await job.getByText('Raw JSON', { exact: true }).click()
  await expect(job.locator('pre')).toContainText('Unidentified recording')
  await job.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(
    table.locator('tr[aria-selected="true"] td:nth-child(2)'),
  ).toHaveText(['1', '3'])
  await page.goto(canonical.pathname.replace('/public/', '/'))
  await expect(
    page.getByRole('heading', { name: 'Night Transit', exact: true }),
  ).toBeVisible()
  await expect(
    page
      .getByRole('table', { name: 'Tracks in source order' })
      .getByText('Unidentified recording'),
  ).toBeVisible()
})
