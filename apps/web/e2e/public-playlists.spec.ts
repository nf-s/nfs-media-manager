import { expect, test, type Page, type Route } from '@playwright/test'
import { ItemAppearanceSchema } from '@repo/schemas/appearances'
import { PlaybackSyncInputSchema } from '@repo/schemas/playback'
import { LibraryPlaylistEligibleInputSchema } from '@repo/schemas/library-playlists'
import { EMPTY_VALUE, formatDate } from '@repo/ui/lib/format'
import {
  PublicPlaylistSyncSettingsSchema,
  SoundchartsPlacementPageSchema,
  SoundchartsPlaylistSchema,
  SoundchartsSnapshotEntriesSchema,
  type PlaylistProvider,
  type SoundchartsPlatform,
} from '@repo/schemas/soundcharts'
import { webOrigin } from './preview'
import { rowQueue } from './row-actions'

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
  sourceUrl: 'https://open.spotify.com/playlist/' + 'A'.repeat(22),
  description: 'Fixture playlist description',
  subscriberCount: 1247,
  genres: ['Electronic', 'House'],
}
const placement = {
  ...source,
  subscriberCount: 0,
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
const entryFields = (position: number) => ({
  key: 'fixture-entry-' + position,
  recordingId: null,
  artworkUrl: null,
  durationSec: null,
})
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
  ].map((entry) => ({ ...entryFields(entry.position), ...entry })),
}

async function mockPlaylistSummary(page: Page, inLibrary = false) {
  await page.route(`**/api/v1/playlists/${playlistId}?*`, (route) =>
    ok(route, {
      id: playlistId,
      name: source.name,
      inLibrary,
      ownerName: source.curator,
      source: null,
      spotifyUrl: source.sourceUrl,
      description: null,
      artworkUrl: null,
      importedAt: null,
      trackCount: 4,
      linkedTrackCount: 0,
      albumCount: 0,
      durationSec: 0,
      publicSnapshot: true,
      items: { page: 1, size: 1, totalCount: 4, pageCount: 4, items: [] },
    }),
  )
}

test.beforeEach(async ({ page }) => {
  await mockPlaylistSummary(page)
  await page.route(`**/api/v1/playlists/${playlistId}/coverage**`, (route) =>
    ok(route, {
      total: route.request().url().endsWith('/artists') ? 3 : 2,
      olderThanDays: 180,
      providers: [],
    }),
  )
})

function ok(route: Route, data: unknown) {
  return route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
}

async function mockPlayback(page: Page, playlistChanges = false) {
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
      playlists: playlistChanges,
      playlistChanges,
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

test('opens the exact public snapshot and retains the track through inspector and page navigation', async ({
  page,
}) => {
  const { played, queued, uri } = await mockPlayback(page)
  await page.route('**/api/v1/library-playlists/eligible', (route) => {
    const selection = LibraryPlaylistEligibleInputSchema.parse(
      route.request().postDataJSON(),
    )
    expect(selection.library).toBe('tracks')
    expect(selection.ids.sort()).toEqual([seedId, shadowId].sort())
    return ok(route, { ids: [seedId] })
  })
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
  const inspect = JSON.stringify([
    {
      kind: 'public-playlist',
      id: playlistId,
      view: `seedTrackId=${seedId}`,
    },
  ])
  await page.goto(
    `${trackPage}?tab=appearances&inspect=${encodeURIComponent(inspect)}`,
  )

  const inspector = page.getByRole('complementary', {
    name: 'Public playlist details',
  })
  const tracks = inspector.getByRole('table', { name: 'Tracks', exact: true })
  await expect(
    inspector.getByText('Fixture playlist description'),
  ).toBeVisible()
  await expect(inspector.getByText(/^position$/i)).toHaveCount(0)
  await expect(tracks.getByRole('columnheader')).toHaveText([
    '',
    'Title',
    'Artists',
    'Album',
    'Playlists',
    'Tags',
    'Duration',
    'Added to playlist',
    'Scrobbles',
    'Share',
  ])
  await expect(tracks.locator('tbody tr')).toHaveCount(4)
  await expect(
    tracks.getByText('Fixture Seed Track', { exact: true }),
  ).toHaveCount(2)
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
  await inspector
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const picker = page.getByRole('dialog', {
    name: /Add “.+” to a playlist/,
  })
  const search = picker.getByRole('searchbox', {
    name: 'Find a playlist or folder',
  })
  await expect(search).toBeVisible()
  await expect(picker.getByText('Eligible IDs (1)')).toBeVisible()
  await search.press('Escape')
  await expect(picker).toBeHidden()
  await inspector.getByRole('button', { name: 'Clear selection' }).click()
  await inspector.getByRole('tab', { name: 'Coverage' }).click()
  await expect(inspector.getByText(/2 library albums/)).toBeVisible()
  await inspector.getByText('Artists', { exact: true }).last().click()
  await expect(inspector.getByText(/3 artists/)).toBeVisible()
  await inspector.getByRole('tab', { name: 'Sources' }).click()
  await expect(
    inspector.getByRole('heading', { name: 'Sync', exact: true }),
  ).toBeVisible()
  await inspector.locator('details.ds-source summary').first().click()
  await expect(
    inspector.getByRole('link', { name: 'Open response' }),
  ).toHaveCount(2)
  await expect(
    inspector.getByRole('link', { name: 'Open response' }).first(),
  ).toHaveAttribute('href', /fixture-snapshot-response/)
  await inspector.getByRole('tab', { name: 'Overview' }).click()
  const shadow = tracks.getByRole('row', { name: /Fixture Discovered Track/ })
  await shadow.hover()
  await (await rowQueue(shadow, 'Fixture Discovered Track')).click()
  await expect.poll(() => queued.has(uri)).toBe(true)
  await shadow
    .getByRole('button', { name: 'Play Fixture Discovered Track', exact: true })
    .click()
  await expect.poll(() => played).toEqual([uri])
  const shadowMore = shadow.getByRole('button', {
    name: 'More actions for Fixture Discovered Track',
  })
  const shadowMenu = page.getByRole('menu', {
    name: 'More actions for Fixture Discovered Track',
  })
  await shadowMore.click()
  await shadowMenu.getByRole('menuitem', { name: 'Add to library' }).click()
  await expect.poll(() => promotions).toBe(1)
  await expect(
    page.getByText('Added track to library · Fixture Discovered Track', {
      exact: true,
    }),
  ).toBeVisible()

  const openPage = inspector.locator('a.dtl-bar-open')
  await expect(openPage).toHaveAttribute(
    'href',
    /playlists\/public\/fixture-public-playlist\?seedTrackId=/,
  )
  if (await openPage.isVisible()) await openPage.click()
  else {
    await inspector
      .getByRole('button', { name: 'More actions', exact: true })
      .first()
      .click()
    await inspector.getByRole('menuitem', { name: 'Open page' }).click()
  }
  await expect(page.getByText('Fixture playlist description')).toBeVisible()
  await page.getByRole('link', { name: 'Back to appearances' }).click()
  await expect(page).toHaveURL(`${webOrigin}${trackPage}?tab=appearances`)
  await expect(
    page.getByRole('heading', { name: 'Public playlists' }),
  ).toBeVisible()
})

test('looks up only the selected playlist platform, reveals new appearances and continues at the saved offset', async ({
  page,
}) => {
  test.slow()
  const calls: string[] = []
  const stored = new Map<
    SoundchartsPlatform,
    { total: number; nextOffset: number | null }
  >()
  const jobs = new Map<string, 'running' | 'failed' | 'succeeded'>()
  let allowCompletion = false
  let failedMore = false
  const lookupName = (platform: SoundchartsPlatform, number: number) =>
    `Fixture ${platform === 'spotify' ? 'Spotify' : 'Apple Music'} ${String(number).padStart(3, '0')}`
  const placed = (platform: SoundchartsPlatform, number: number) => ({
    ...placement,
    playlistId: `fixture-${platform}-${number}`,
    platform,
    storefront: platform === 'apple-music' ? 'us' : null,
    name: lookupName(platform, number),
    sourceUrl: null,
    subscriberCount: (platform === 'apple-music' ? 1000 : 500) - number,
    position: 1,
    reportedCount: 140,
  })
  const libraryRow = ItemAppearanceSchema.parse({
    id: 'fixture-local-playlist',
    name: 'Fixture Library Playlist',
    entity: 'playlist',
    appearanceType: 'playlist',
    inLibrary: true,
    seriesId: null,
    source: null,
    ownerName: null,
    description: null,
    artworkUrl: null,
    spotifyUrl: null,
    importedAt: null,
    trackCount: 1,
    linkedTrackCount: 1,
    albumCount: 1,
    durationSec: 250,
    itemTrackCount: 1,
    itemAlbumCount: 1,
    playlistTrackCount: 1,
    subscriberCount: null,
    position: null,
    positionAt: null,
    enteredAt: null,
  })
  await page.route(`**/api/v1/tracks/${seedId}/appearances?*`, (route) => {
    const params = new URL(route.request().url()).searchParams
    const number = Number(params.get('page'))
    const size = Number(params.get('size'))
    const query = (params.get('q') ?? '').toLowerCase()
    const scope = params.get('libraryScope')
    const all = [
      libraryRow,
      ...[...stored].flatMap(([platform, { total }]) =>
        Array.from({ length: total }, (_, index) => {
          const entry = placed(platform, index + 1)
          return {
            ...libraryRow,
            id: entry.playlistId,
            name: entry.name,
            ownerName: entry.curator,
            inLibrary: false,
            playlistTrackCount: entry.reportedCount,
            subscriberCount: entry.subscriberCount,
            position: entry.position,
          }
        }),
      ),
    ].filter((item) => item.name.toLowerCase().includes(query))
    const items = all.filter(
      (item) => scope === 'all' || item.inLibrary === (scope !== 'outside'),
    )
    items.sort((a, b) =>
      params.get('sortBy') === 'subscribers'
        ? (b.subscriberCount ?? 0) - (a.subscriberCount ?? 0)
        : a.name.localeCompare(b.name),
    )
    const revealIndex = items.findIndex(
      (item) => item.id === params.get('revealPlaylistId'),
    )
    return ok(route, {
      page: number,
      size,
      totalCount: items.length,
      pageCount: Math.ceil(items.length / size),
      scopeCounts: {
        library: all.filter((item) => item.inLibrary).length,
        outside: all.filter((item) => !item.inLibrary).length,
      },
      items: items.slice((number - 1) * size, number * size),
      activePlaylistLookups: [...jobs].flatMap(([key, status]) => {
        const [platform, offset] = key.split(':')
        return status === 'running'
          ? [{ platform, offset: Number(offset) }]
          : []
      }),
      playlistLookups: [...stored].map(([platform, state]) => ({
        platform,
        observedAt,
        total: platform === 'spotify' ? 140 : 6,
        nextOffset: state.nextOffset,
      })),
      ...(params.has('revealPlaylistId') && {
        revealIndex: revealIndex < 0 ? null : revealIndex,
      }),
    })
  })
  await page.route(
    `**/api/v1/soundcharts/tracks/${seedId}/placements?*`,
    (route) => {
      const params = new URL(route.request().url()).searchParams
      const platform = params.get('platform')
      if (platform !== 'spotify' && platform !== 'apple-music')
        throw new Error('Unexpected fixture platform')
      const offset = Number(params.get('offset'))
      const fresh = route.request().method() === 'POST'
      calls.push([route.request().method(), platform, offset].join(' '))
      const key = `${platform}:${offset}`
      const end =
        platform === 'apple-music'
          ? 6
          : offset === 0
            ? 20
            : offset === 20
              ? 120
              : 140
      const nextOffset = platform === 'spotify' && end < 140 ? end : null
      if (fresh) {
        if (platform === 'spotify' && offset === 120 && !failedMore) {
          failedMore = true
          jobs.set(key, 'failed')
        } else jobs.set(key, 'running')
      } else if (jobs.get(key) === 'running' && allowCompletion) {
        jobs.set(key, 'succeeded')
        stored.set(platform, { total: end, nextOffset })
      }
      const status = jobs.get(key)
      const completed = status === 'succeeded'
      return ok(
        route,
        SoundchartsPlacementPageSchema.parse({
          configured: true,
          stale: !completed,
          job: status
            ? {
                jobId: `fixture-placements-${platform}-${offset}`,
                status,
                createdAt: observedAt,
                finishedAt: status === 'running' ? null : observedAt,
                errorMessage:
                  status === 'failed' ? 'Fixture request failed' : null,
              }
            : null,
          observedAt: completed ? observedAt : null,
          items: completed
            ? Array.from({ length: end - offset }, (_, index) =>
                placed(platform, offset + index + 1),
              )
            : [],
          nextOffset: completed ? nextOffset : null,
        }),
      )
    },
  )
  await page.goto(`/tracks/${seedId}?tab=appearances`)
  const table = page.getByRole('table', { name: 'Appears in' })
  const spotify = page.getByRole('button', {
    name: 'Look up Spotify playlists',
    exact: true,
  })
  const apple = page.getByRole('button', {
    name: 'Look up Apple Music playlists',
    exact: true,
  })
  const more = page.getByRole('button', {
    name: 'More Spotify playlists',
    exact: true,
  })
  const refresh = page.getByRole('button', {
    name: 'Refresh Spotify playlists',
    exact: true,
  })
  const search = page.getByRole('searchbox', {
    name: 'Search playlists and collections',
  })
  const outside = page.getByRole('button', { name: 'Include outside library' })
  const paid = () => calls.filter((call) => call.startsWith('POST'))
  await expect(spotify).toBeVisible()
  await expect(apple).toBeVisible()
  await expect(table.getByText(libraryRow.name, { exact: true })).toBeVisible()
  expect(calls).toEqual([])
  await spotify.click()
  await expect.poll(paid).toEqual(['POST spotify 0'])
  await expect(more).toBeHidden()
  await expect(apple).toBeEnabled()
  // A page reload loses local mutation state. Resume the job by reading
  // its status without offering or submitting another paid request.
  const beforeReload = calls.length
  await page.reload()
  await expect
    .poll(() => calls.slice(beforeReload).includes('GET spotify 0'))
    .toBe(true)
  await expect(
    page.getByRole('button', { name: 'Checking Spotify playlists…' }),
  ).toBeDisabled()
  expect(paid()).toEqual(['POST spotify 0'])
  allowCompletion = true
  await expect(more).toBeEnabled()
  await expect(outside).toHaveAttribute('aria-pressed', 'true')
  await expect(
    table.getByRole('link', { name: lookupName('spotify', 1), exact: true }),
  ).toBeVisible()

  // The saved offset and outside rows come from the stored appearances read.
  // Reloading cannot start a provider lookup or need the first page again.
  const readsBeforeReload = [...calls]
  await page.reload()
  await expect(more).toBeEnabled()
  await expect(spotify).toBeHidden()
  await expect(
    table.getByRole('link', { name: lookupName('spotify', 1), exact: true }),
  ).toBeVisible()
  expect(calls).toEqual(readsBeforeReload)
  expect(paid()).toEqual(['POST spotify 0'])

  allowCompletion = false
  await more.click()
  await expect.poll(paid).toEqual(['POST spotify 0', 'POST spotify 20'])
  await expect(
    table.getByRole('link', { name: lookupName('spotify', 1), exact: true }),
  ).toBeVisible()
  await search.fill(lookupName('spotify', 120))
  await expect(
    table.getByText('No playlists or collections match.'),
  ).toBeVisible()
  allowCompletion = true
  await expect(
    table.getByRole('link', { name: lookupName('spotify', 120), exact: true }),
  ).toBeInViewport()
  await expect(search).toHaveValue(lookupName('spotify', 120))
  await expect(more).toBeEnabled()

  await search.fill(lookupName('spotify', 121))
  await more.click()
  await expect(page.getByText(/Fixture request failed/)).toBeVisible()
  await expect(search).toHaveValue(lookupName('spotify', 121))
  await search.clear()
  await expect(
    table.getByRole('link', { name: lookupName('spotify', 1), exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  // The first fifty appearances did not change. The newly read playlist is
  // on page three and must be revealed through the unfiltered table.
  await expect(
    table.getByRole('link', { name: lookupName('spotify', 121), exact: true }),
  ).toBeInViewport()
  await expect(refresh).toBeEnabled()
  await expect(more).toBeHidden()
  await expect
    .poll(paid)
    .toEqual([
      'POST spotify 0',
      'POST spotify 20',
      'POST spotify 120',
      'POST spotify 120',
    ])
  expect(calls.every((call) => call.includes(' spotify '))).toBe(true)
  await search.clear()
  await apple.click()
  await expect(
    page.getByRole('button', {
      name: 'Refresh Apple Music playlists',
      exact: true,
    }),
  ).toBeEnabled()
  await expect(
    table.getByRole('link', {
      name: lookupName('apple-music', 1),
      exact: true,
    }),
  ).toBeVisible()
  await expect
    .poll(paid)
    .toEqual([
      'POST spotify 0',
      'POST spotify 20',
      'POST spotify 120',
      'POST spotify 120',
      'POST apple-music 0',
    ])

  // Closing and reopening the inspector from Browse must use the same saved state.
  const readsBeforeInspection = [...calls]
  await page.goto('/tracks?view=table&q=Hidden%20Letter')
  const track = page
    .getByRole('table', { name: 'Tracks' })
    .locator(`a.ds-cell-title[data-workspace-href="/tracks/${seedId}"]`)
  const inspector = page.getByRole('complementary', { name: 'Track details' })
  for (let opening = 0; opening < 2; opening += 1) {
    await track.click()
    await inspector.getByRole('tab', { name: 'Appears in' }).click()
    await expect(
      inspector.getByRole('button', {
        name: 'Refresh Spotify playlists',
        exact: true,
      }),
    ).toBeEnabled()
    await expect(
      inspector.getByRole('button', {
        name: 'Refresh Apple Music playlists',
        exact: true,
      }),
    ).toBeEnabled()
    await expect(
      inspector
        .getByRole('table', { name: 'Appears in' })
        .getByRole('link', { name: lookupName('apple-music', 1), exact: true }),
    ).toBeVisible()
    await inspector.getByRole('button', { name: 'Close details' }).click()
  }
  expect(calls).toEqual(readsBeforeInspection)
  expect(paid()).toEqual([
    'POST spotify 0',
    'POST spotify 20',
    'POST spotify 120',
    'POST spotify 120',
    'POST apple-music 0',
  ])
})

test('a lookup that finishes after leaving Appears in is saved when the tab reopens', async ({
  page,
}) => {
  let stored = false
  let paid = 0
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(`**/api/v1/tracks/${seedId}/appearances?*`, (route) =>
    ok(route, {
      items: [],
      totalCount: 0,
      page: 1,
      size: 50,
      pageCount: 0,
      scopeCounts: { library: 0, outside: 0 },
      playlistLookups: stored
        ? [{ platform: 'spotify', total: 0, nextOffset: null, observedAt }]
        : [],
    }),
  )
  await page.route(
    `**/api/v1/soundcharts/tracks/${seedId}/placements?*`,
    async (route) => {
      if (route.request().method() === 'POST') {
        paid++
        await held
        stored = true
      }
      return ok(route, {
        configured: true,
        stale: !stored,
        job: null,
        observedAt: stored ? observedAt : null,
        items: [],
        nextOffset: null,
      })
    },
  )
  await page.goto(`/tracks/${seedId}?tab=appearances`)
  const lookup = page.getByRole('button', { name: 'Look up Spotify playlists' })
  const result = page.waitForResponse(
    (response) =>
      response.url().includes('/placements?') &&
      response.request().method() === 'POST',
  )
  try {
    await lookup.click()
    await expect.poll(() => paid).toBe(1)
    await page.getByRole('tab', { name: 'Overview', exact: true }).click()
    await expect(
      page.getByRole('heading', { name: 'Public playlists' }),
    ).toHaveCount(0)
  } finally {
    release()
  }
  await result
  await page.getByRole('tab', { name: 'Appears in' }).click()
  await expect(
    page.getByRole('button', { name: 'Refresh Spotify playlists' }),
  ).toBeEnabled()
  await expect(lookup).toHaveCount(0)
  expect(paid).toBe(1)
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
        updates.push(searchParams.get('refresh') ?? 'open')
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
        selectedProvider: 'soundcharts',
        providers: [{ provider: 'soundcharts', unavailableReason: null }],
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
  const table = page.getByRole('table', { name: 'Tracks', exact: true })
  const sources = page.getByRole('tab', { name: 'Sources' })
  const failure = page.getByText('Could not load tracks from Soundcharts.', {
    exact: false,
  })
  // Opening a playlist with a stale stored copy reads nothing.
  await expect(table).toBeVisible()
  await expect(table.getByText('Fixture Unresolved Recording')).toBeVisible()
  await expect(
    page.getByText('Checking Soundcharts for playlist snapshot…'),
  ).toHaveCount(0)
  expect(updates).toEqual([])
  expect(reads).toBe(1)
  try {
    await sources.click()
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect.poll(() => updates).toEqual(['true'])
    // The last complete snapshot stays visible while the refresh runs.
    await page.getByRole('tab', { name: 'Overview' }).click()
    await expect(table.getByText('Fixture Unresolved Recording')).toBeVisible()
  } finally {
    releaseFailure()
  }
  // The failure and its Retry remain available on Overview and in Sources.
  await expect(failure).toBeVisible()
  await expect(table.getByText('Fixture Unresolved Recording')).toBeVisible()
  await sources.click()
  await expect(failure).toBeVisible()
  expect(updates).toEqual(['true'])
  expect(reads).toBe(1)

  await page.reload()
  await sources.click()
  await expect(failure).toBeVisible()
  expect(updates).toEqual(['true'])
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  // The expanded source shows the stored date next to the response.
  await expect(failure).toHaveCount(0)
  await page.locator('details.ds-source summary').first().click()
  await expect(page.getByText(/29 Nov 2026/).first()).toBeVisible()
  expect(updates).toEqual(['true', 'true'])
  expect(reads).toBe(2)
})

test('loads a bounded playlist, saves its sync settings and explicitly recovers a paused sync', async ({
  page,
}) => {
  let settings = PublicPlaylistSyncSettingsSchema.parse({
    limit: 100,
    mode: 'new',
    schedule: 'off',
  })
  let loaded = 0
  let paused = false
  let resumedTail = false
  const total = 450
  const reads: string[] = []
  const settingWrites: unknown[] = []
  const entries = Array.from({ length: total }, (_, index) => ({
    ...entryFields(index + 1),
    position: index + 1,
    title: null,
    artist: null,
    dateAdded: new Date(
      Date.UTC(2026, 10, 27) - index * 3600_000,
    ).toISOString(),
    spotifyId: seedTrack.spotifyTrackId,
    track: seedTrack,
  }))
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/sync-settings`,
    (route) => {
      expect(route.request().method()).toBe('PUT')
      settings = PublicPlaylistSyncSettingsSchema.parse(
        route.request().postDataJSON(),
      )
      settingWrites.push(settings)
      return ok(route, settings)
    },
  )
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot*`,
    (route) => {
      if (route.request().method() === 'POST') {
        const query = new URL(route.request().url()).searchParams
        const action = query.get('action')
        reads.push(action ?? '')
        switch (action) {
          case 'load': {
            expect(query.get('limit')).toBe('200')
            settings = { ...settings, limit: 200 }
            loaded = 200
            break
          }
          case 'more':
            loaded = 300
            break
          case 'sync':
            paused = true
            resumedTail = true
            break
          case 'full':
            loaded = total
            paused = false
            resumedTail = false
            break
          default:
            throw new Error('Unexpected playlist read')
        }
      }
      return ok(
        route,
        SoundchartsPlaylistSchema.parse({
          configured: true,
          stale: false,
          selectedProvider: 'groundsocial',
          providers: [
            { provider: 'groundsocial', unavailableReason: null },
            { provider: 'social-fetch', unavailableReason: null },
          ],
          syncSettings: settings,
          source: { ...source, trackCount: total },
          placement,
          job: null,
          snapshot:
            loaded === 0
              ? null
              : {
                  ...snapshot,
                  jobId: 'fixture-read-' + reads.length,
                  provider: 'groundsocial',
                  complete: loaded === total,
                  limited: loaded < total,
                  canResume: !resumedTail && loaded < total,
                  pauseReason: paused
                    ? 'No saved tracks matched. New tracks only is paused.'
                    : undefined,
                  seedPositions: [],
                  total,
                  loaded,
                  entries: entries.slice(0, loaded),
                },
        }),
      )
    },
  )
  await page.goto(`/playlists/public/${playlistId}`)
  const amount = page.getByRole('combobox', { name: 'Tracks to load' })
  await expect(amount).toHaveValue('100')
  expect(reads).toEqual([])
  await amount.selectOption('200')
  await expect(
    page.getByText('Groundsocial · 2 credits for 200 tracks'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Load tracks', exact: true }).click()
  await expect(
    page.getByText('200 of 450 tracks · about 1 credit for the next page.'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Sync settings' }).click()
  await expect(page.getByRole('combobox', { name: 'Track limit' })).toHaveValue(
    '200',
  )
  await expect(page.getByRole('combobox', { name: 'Sync mode' })).toHaveValue(
    'new',
  )
  await expect(
    page.getByRole('button', { name: 'Import playlist' }),
  ).toBeDisabled()
  await page.getByRole('combobox', { name: 'Schedule' }).selectOption('daily')
  await page.getByRole('button', { name: 'Save settings' }).click()
  await expect
    .poll(() => settingWrites)
    .toEqual([{ limit: 200, mode: 'new', schedule: 'daily' }])
  await page.getByRole('tab', { name: 'Overview' }).click()
  await page.getByRole('button', { name: 'Load next 100' }).click()
  await expect(
    page.getByText('300 of 450 tracks · about 1 credit for the next page.'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Sync now' }).click()
  await expect(
    page.getByText('No saved tracks matched. New tracks only is paused.'),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Load next 100' })).toHaveCount(
    0,
  )
  await page.getByRole('button', { name: 'Review full sync' }).click()
  await expect(
    page.getByText('Read all tracks · about 5 credits.'),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Import playlist' }),
  ).toBeDisabled()
  await page.getByRole('button', { name: 'Full refresh' }).click()
  await expect(
    page.getByRole('button', { name: 'Import playlist' }),
  ).toBeEnabled()
  expect(reads).toEqual(['load', 'more', 'sync', 'full'])
})

async function openSavedPlaylist(page: Page, holdLaterPages = false) {
  await mockPlaylistSummary(page, true)
  let resumeQueue = () => {}
  const hold = new Promise<void>((resolve) => {
    resumeQueue = resolve
  })
  const rows = Array.from({ length: 201 }, (_, index) => ({
    ...entryFields(index + 1),
    position: index + 1,
    title:
      index === 1
        ? 'Unavailable entry'
        : index === 200
          ? 'Last recording'
          : `Recording ${index + 1}`,
    artist: 'Fixture Artist',
    dateAdded: observedAt,
    track:
      index === 1 || index > 18
        ? null
        : { ...seedTrack, spotifyTrackId: spotifyId },
    unavailableReason: index === 1 ? 'Removed by the source' : null,
  }))
  const reads: string[] = []
  let fail = true
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot`,
    (route) => {
      expect(route.request().method()).toBe('GET')
      return ok(
        route,
        SoundchartsPlaylistSchema.parse({
          configured: true,
          stale: false,
          job: null,
          source,
          placement,
          providers: [{ provider: 'social-fetch', unavailableReason: null }],
          selectedProvider: 'social-fetch',
          syncSettings: { mode: 'new', limit: 100, schedule: 'off' },
          snapshot: {
            ...snapshot,
            provider: 'social-fetch',
            complete: true,
            loaded: rows.length,
            total: rows.length,
            entries: rows.slice(0, 100),
            nextOffset: 100,
          },
        }),
      )
    },
  )
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot/entries?*`,
    async (route) => {
      expect(route.request().method()).toBe('GET')
      const params = new URL(route.request().url()).searchParams
      expect(params.get('version')).toBe(snapshotJobId)
      const offset = Number(params.get('offset'))
      const term = params.get('q') ?? ''
      const sorted = params.get('sortBy') === 'title'
      const matches = rows.filter((row) => row.title.includes(term))
      if (sorted) matches.sort((a, b) => a.title.localeCompare(b.title))
      reads.push(term || String(offset))
      if (holdLaterPages && offset > 0) await hold
      if (term === 'Last recording' && fail)
        return route.fulfill({ status: 500, json: { message: 'Test failure' } })
      return ok(
        route,
        SoundchartsSnapshotEntriesSchema.parse({
          provider: 'social-fetch',
          jobId: snapshotJobId,
          totalCount: matches.length,
          nextOffset: offset + 100 < matches.length ? offset + 100 : null,
          entries: matches.slice(offset, offset + 100),
        }),
      )
    },
  )
  await page.goto(`/playlists/${playlistId}?mediaType=track`)
  const table = page.getByRole('table', { name: 'Playlist tracks' })
  await expect(table).toHaveAttribute('aria-rowcount', '202', {
    timeout: 60000,
  })
  await expect(
    table.getByText('Unavailable entry', { exact: true }),
  ).toBeVisible()
  await expect(table.getByText('Removed by the source')).toBeAttached()
  return {
    table,
    reads,
    resumeQueue,
    allowRetry: () => {
      fail = false
    },
  }
}

test('saved public entries play and queue while later pages wait', async ({
  page,
}) => {
  const playback = await mockPlayback(page)
  const { reads, resumeQueue } = await openSavedPlaylist(page, true)
  const play = page.getByRole('button', {
    name: `Play ${source.name}`,
    exact: true,
  })
  try {
    await expect(play).toBeEnabled()
    await play.click()
    await expect
      .poll(() => playback.played, { timeout: 45000 })
      .toContain(playback.uri)
    const queue = page.getByRole('button', {
      name: `Add ${source.name} to queue`,
      exact: true,
    })
    await queue.click()
    await expect.poll(() => reads).toContain('100')
    await expect
      .poll(() => playback.queued.has(playback.uri), { timeout: 45000 })
      .toBe(true)
  } finally {
    resumeQueue()
  }
})

test('saved public entries use the normal playlist views, selection and retry', async ({
  page,
}) => {
  const { table, allowRetry } = await openSavedPlaylist(page)
  await table.getByRole('checkbox', { name: 'Select visible rows' }).check()
  await expect(
    page.getByRole('button', { name: '1 selected', exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Clear selection' }).click()
  await page
    .getByRole('button', { name: 'Filter options', exact: true })
    .click()
  await expect(
    page.getByText('Show in Tracks', { exact: true }),
  ).toHaveAttribute('href', /playlist.*Fixture.*Public.*Playlist/)
  await page.keyboard.press('Escape')
  const search = page.getByRole('searchbox', {
    name: 'Search playlist entries',
  })
  await search.fill('Last recording')
  const retry = page.getByRole('button', { name: 'Retry', exact: true })
  await expect(retry).toBeVisible()
  allowRetry()
  await retry.click()
  await expect(table.getByText('Last recording', { exact: true })).toBeVisible()
  await expect(table).toHaveAttribute('aria-rowcount', '2')
  await search.clear()
  await expect(table).toHaveAttribute('aria-rowcount', '202', {
    timeout: 60000,
  })
  await page
    .getByRole('region', { name: 'Playlist tracks', exact: true })
    .evaluate((node) => {
      node.scrollTop = node.scrollHeight
    })
  await expect(table.getByText('Last recording', { exact: true })).toBeVisible()
  await expect(
    table.getByRole('row', { name: /Last recording/ }),
  ).toHaveAttribute('aria-rowindex', '202')
  for (const layout of ['List', 'Grid', 'Table']) {
    await page
      .getByRole('button', { name: layout + ' view', exact: true })
      .last()
      .click()
    await expect(
      page.getByRole('button', { name: layout + ' view', exact: true }).last(),
    ).toHaveAttribute('aria-pressed', 'true')
    const region = page.getByRole('region', {
      name: 'Playlist tracks',
      exact: true,
    })
    await region.evaluate((node) => {
      node.scrollTop = 0
    })
    await expect(
      region.getByText('Recording 1', { exact: true }).first(),
    ).toBeVisible()
  }
})

test('saved public entries keep separate import and inspector filters', async ({
  page,
}) => {
  const { table } = await openSavedPlaylist(page)
  await page.getByRole('tab', { name: 'Sources' }).click()
  await page.getByRole('button', { name: 'Import tracks', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Import tracks' })
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await page.goto(`/playlists/public/${playlistId}?mediaType=track`)
  await expect(table).toHaveAttribute('aria-rowcount', '202', {
    timeout: 60000,
  })
  await page.goto(`/tracks?playlist=${playlistId}`)
  await expect(table).toHaveAttribute('aria-rowcount', '202', {
    timeout: 60000,
  })
  await page
    .locator('article')
    .getByRole('button', { name: 'Filter options' })
    .click()
  await page.getByText('Add as filter', { exact: true }).click()
  await expect(page).toHaveURL(/filters=.*playlist.*Fixture.*Public.*Playlist/)
})

test('saving from discovery opens the shared playlist view without importing tracks', async ({
  page,
}) => {
  let imports = 0
  await page.route('**/api/v1/spotify/public-playlists/import', (route) => {
    imports++
    return route.abort()
  })
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot`,
    (route) =>
      ok(
        route,
        SoundchartsPlaylistSchema.parse({
          configured: true,
          stale: false,
          job: null,
          source,
          placement,
          snapshot,
        }),
      ),
  )
  await page.route(
    `**/api/v1/catalog/playlist/${playlistId}/add`,
    async (route) => {
      await mockPlaylistSummary(page, true)
      return ok(route, { mediaItemId: playlistId, created: true })
    },
  )
  await page.goto(`/playlists/public/${playlistId}?mediaType=track`)
  await page
    .locator('article header')
    .getByRole('button', { name: 'More actions', exact: true })
    .click()
  await page
    .getByRole('menuitem', { name: 'Add to library', exact: true })
    .click()
  const table = page.getByRole('table', { name: 'Playlist tracks' })
  await expect(table).toHaveAttribute('aria-rowcount', '5')
  await expect(
    table.getByText('Fixture Unresolved Recording', { exact: true }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Filter options', exact: true })
    .click()
  await page.getByText('Show in Tracks', { exact: true }).click()
  await expect(page).toHaveURL(
    /tracks\?.*filters=.*playlist.*Fixture.*Public.*Playlist/,
  )
  expect(imports).toBe(0)
})

test('shows one continuous version with no playlist paging controls', async ({
  page,
  isMobile,
}) => {
  const first = Array.from({ length: 100 }, (_, index) => ({
    ...entryFields(index + 1),
    position: index + 1,
    title: `Fixture Recording ${index + 1}`,
    artist: 'Fixture Artist',
    track:
      index === 0 ? { ...seedTrack, id: shadowId, title: 'First track' } : null,
  }))
  let nextPageRequested = false
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot?*`,
    (route) => {
      expect(route.request().method()).toBe('GET')
      const { searchParams } = new URL(route.request().url())
      expect(searchParams.get('seedTrackId')).toBe(seedId)
      expect(searchParams.has('version')).toBe(false)
      return ok(
        route,
        SoundchartsPlaylistSchema.parse({
          configured: true,
          stale: false,
          job: null,
          source,
          placement,
          snapshot: {
            ...snapshot,
            total: 101,
            seedPositions: [101],
            nextOffset: 100,
            entries: first,
          },
        }),
      )
    },
  )
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot/entries?*`,
    (route) => {
      expect(route.request().method()).toBe('GET')
      const { searchParams } = new URL(route.request().url())
      expect(searchParams.has('seedTrackId')).toBe(false)
      expect(searchParams.get('offset')).toBe('100')
      expect(searchParams.get('version')).toBe(snapshotJobId)
      nextPageRequested = true
      return ok(
        route,
        SoundchartsSnapshotEntriesSchema.parse({
          provider: 'soundcharts',
          jobId: snapshotJobId,
          nextOffset: null,
          entries: [
            {
              ...entryFields(101),
              position: 101,
              title: null,
              artist: null,
              track: seedTrack,
              responseId: 'fixture-later-soundcharts-response',
            },
          ],
        }),
      )
    },
  )
  await page.goto(`/playlists/public/${playlistId}?seedTrackId=${seedId}`)
  const tracks = page.getByRole('table', { name: 'Tracks', exact: true })
  await expect(tracks).toHaveAttribute('aria-rowcount', '102')
  expect(nextPageRequested).toBe(true)
  await expect(tracks.getByText('First track', { exact: true })).toBeVisible()
  expect(await tracks.locator('tbody tr').count()).toBeLessThan(50)
  await tracks.getByRole('checkbox', { name: 'Select visible rows' }).check()
  await expect(
    page.getByRole('button', { name: '1 selected', exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Select range' }).click()
  await page
    .getByRole('region', { name: 'Playlist tracks table', exact: true })
    .evaluate((element) => (element.scrollTop = element.scrollHeight))
  await expect(tracks.getByText('Fixture Seed Track')).toBeVisible()
  await expect(tracks.getByText('First track', { exact: true })).toHaveCount(0)
  await tracks.getByRole('checkbox', { name: /Fixture Seed Track/ }).check()
  await expect(
    page.getByRole('button', { name: '2 selected', exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Clear selection' }).click()
  await expect(
    page.getByRole('button', { name: /^(Previous|Next) page$/ }),
  ).toHaveCount(0)
  const row = tracks.getByRole('row', { name: /Fixture Seed Track/ })
  await expect(row).toHaveAttribute('aria-rowindex', '102')
  const more = row.getByRole('button', {
    name: 'More actions for Fixture Seed Track',
  })
  if (isMobile) await more.tap()
  else {
    await row.hover()
    await more.click()
  }
  await expect(
    page.getByRole('menuitem', { name: 'View source' }),
  ).toHaveAttribute('href', /fixture-later-soundcharts-response/)
})

test('shows and sorts the addition date of each playlist occurrence', async ({
  page,
  isMobile,
}) => {
  const earlier = '2026-04-05T13:12:00.000Z'
  const later = '2026-09-08T19:00:00.000Z'
  const track = { ...seedTrack, dateAdded: '2025-01-02T00:00:00.000Z' }
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot*`,
    (route) =>
      ok(
        route,
        SoundchartsPlaylistSchema.parse({
          configured: true,
          stale: false,
          selectedProvider: 'social-fetch',
          providers: [{ provider: 'social-fetch', unavailableReason: null }],
          job: null,
          source,
          placement,
          snapshot: {
            ...snapshot,
            provider: 'social-fetch',
            complete: true,
            total: 3,
            entries: [earlier, null, later].map((dateAdded, index) => ({
              ...entryFields(index + 1),
              position: index + 1,
              dateAdded,
              title: null,
              artist: null,
              spotifyId: seedTrack.spotifyTrackId,
              track,
            })),
          },
        }),
      ),
  )
  await page.goto(`/playlists/public/${playlistId}?seedTrackId=${seedId}`)
  const table = page.getByRole('table', { name: 'Tracks', exact: true })
  const header = table.getByRole('columnheader', { name: /Added to playlist/ })
  const rows = table.getByRole('row', { name: /Fixture Seed Track/ })
  await expect(rows).toHaveCount(3)
  const column = await header.evaluate((element) =>
    Array.from(element.parentElement?.children ?? []).indexOf(element),
  )
  const dates = () =>
    rows.evaluateAll(
      (items, index) =>
        items.map((row) =>
          row.querySelectorAll('td').item(index)?.textContent?.trim(),
        ),
      column,
    )
  const press = () =>
    isMobile
      ? header.getByRole('button').tap()
      : header.getByRole('button').click()
  await expect(header).toHaveAttribute('aria-sort', 'descending')
  await expect
    .poll(dates)
    .toEqual([formatDate(later), formatDate(earlier), EMPTY_VALUE])
  await press()
  await expect(header).toHaveAttribute('aria-sort', 'ascending')
  await expect
    .poll(dates)
    .toEqual([formatDate(earlier), formatDate(later), EMPTY_VALUE])
})

test('uses an exact public occurrence while its source loads, and ignores late pages after switching', async ({
  page,
  isMobile,
}) => {
  const { played, queued, uri } = await mockPlayback(page, true)
  const title = 'Fixture Discovered Track'
  const native = {
    ...snapshot.entries[0],
    key: 'fixture-native-occurrence',
    title,
    artist: 'Fixture Artist',
    spotifyId,
    responseId: 'fixture-native-first-response',
    track: { ...seedTrack, id: shadowId, inLibrary: false },
  }
  const conflict = {
    ...native,
    key: 'fixture-conflicting-occurrence',
    position: 2,
    title: 'Fixture Alternate Edition',
    track: null,
  }
  const destination = { id: 'fixture-destination', name: 'Fixture Destination' }
  const additions: unknown[] = []
  const checks: Record<string, string>[] = []
  await page.route('**/api/v1/library-playlists/recent?*', (route) =>
    ok(route, { items: [{ source: 'spotify', playlist: destination }] }),
  )
  await page.route('**/api/v1/tracks/*/playlist-additions/check?*', (route) => {
    checks.push(Object.fromEntries(new URL(route.request().url()).searchParams))
    return ok(route, { total: 1, present: 0, sample: [] })
  })
  await page.route('**/api/v1/tracks/*/playlist-additions', async (route) => {
    if (route.request().method() !== 'POST') return ok(route, { additions: [] })
    const request = route.request()
    expect(new URL(request.url()).pathname).toContain(`/${conflict.key}/`)
    additions.push(request.postDataJSON())
    return ok(route, {
      outcome: 'added',
      added: 1,
      skipped: 0,
      repeated: 0,
      batchId: 'fixture-append',
    })
  })

  let selected: PlaylistProvider = 'social-fetch'
  let started = false
  let failedSwitch = false
  let readLatePage = false
  let resumeLatePage = () => {}
  const heldPage = new Promise<void>((resolve) => {
    resumeLatePage = resolve
  })
  const updates: (string | null)[] = []
  const social = {
    ...snapshot,
    jobId: 'fixture-social-job',
    responseId: 'fixture-social-response',
    provider: 'social-fetch',
    complete: false,
    loaded: 3,
    total: 4,
    entries: [native, conflict],
    nextOffset: 2,
  }
  const ground = {
    ...snapshot,
    jobId: 'fixture-ground-job',
    responseId: 'fixture-ground-response',
    provider: 'groundsocial',
    complete: true,
    loaded: 2,
    total: 2,
    entries: [
      { ...native, title: 'Fixture Ground Recording' },
      { ...conflict, title: 'Fixture Ground Recording' },
    ],
  }
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot/entries?*`,
    async (route) => {
      const { searchParams } = new URL(route.request().url())
      expect(searchParams.get('offset')).toBe('2')
      expect(searchParams.get('version')).toBe(social.jobId)
      readLatePage = true
      await heldPage
      return ok(
        route,
        SoundchartsSnapshotEntriesSchema.parse({
          provider: social.provider,
          jobId: social.jobId,
          entries: [{ ...conflict, title: 'Fixture Late Social Page' }],
          nextOffset: null,
        }),
      )
    },
  )
  await page.route(
    `**/api/v1/soundcharts/playlists/${playlistId}/snapshot*`,
    async (route) => {
      const { searchParams } = new URL(route.request().url())
      const provider = searchParams.get('provider')
      if (route.request().method() === 'POST') {
        if (!provider && !started)
          expect(searchParams.get('joinJobId')).toBe(social.jobId)
        updates.push(provider)
        started = true
        if (provider === 'groundsocial') {
          expect(searchParams.get('refresh')).toBeNull()
          if (!failedSwitch) {
            failedSwitch = true
            return route.abort('failed')
          }
          selected = provider
        }
      }
      return ok(
        route,
        SoundchartsPlaylistSchema.parse({
          configured: true,
          stale: false,
          joinRequired: !started,
          selectedProvider: selected,
          providers: [
            { provider: 'social-fetch', unavailableReason: null },
            { provider: 'groundsocial', unavailableReason: null },
            {
              provider: 'soundcharts',
              unavailableReason: 'Fixture quota exhausted.',
            },
          ],
          source,
          placement,
          job:
            selected === 'social-fetch'
              ? {
                  jobId: social.jobId,
                  status: started ? 'running' : 'queued',
                  createdAt: observedAt,
                  finishedAt: null,
                  errorMessage: null,
                }
              : null,
          snapshot:
            selected === 'groundsocial' ? ground : started ? social : null,
        }),
      )
    },
  )

  await page.goto(`/playlists/public/${playlistId}?seedTrackId=${seedId}`)
  const table = page.getByRole('table', { name: 'Tracks', exact: true })
  const row = table.getByRole('row', { name: new RegExp(title) })
  try {
    await expect(row).toBeVisible()
    await expect.poll(() => readLatePage).toBe(true)
    await expect(page.getByText('2 of 4 tracks', { exact: true })).toBeVisible()
    await expect(
      page.getByRole('button', { name: `Play ${source.name}`, exact: true }),
    ).toBeDisabled()
    await expect(
      page.getByRole('button', {
        name: `Add ${source.name} to queue`,
        exact: true,
      }),
    ).toBeDisabled()
    await page.getByRole('tab', { name: 'Coverage' }).click()
    await expect(
      page.getByText('Coverage is available after all tracks load.'),
    ).toBeVisible()
    const overview = page.getByRole('tab', { name: 'Overview' })
    const sources = page.getByRole('tab', { name: 'Sources' })
    const header = page.locator('header.ds-detail-head')
    await expect(header.getByRole('combobox')).toHaveCount(0)
    await expect(
      header.getByRole('button', { name: /Refresh|Import playlist|Sync now/ }),
    ).toHaveCount(0)
    await sources.click()
    const select = page.getByRole('combobox', { name: 'Source', exact: true })
    await expect(select).toHaveValue('social-fetch')
    await expect(
      select.getByRole('option', { name: /Soundcharts.*known matches only/ }),
    ).toHaveAttribute('disabled', '')
    // Refresh keeps its name and the job link beside it reports progress.
    await expect(
      page.getByRole('button', { name: 'Refresh', exact: true }),
    ).toBeDisabled()
    await expect(
      page.getByRole('link', {
        name: /^(Queued|Running)\. Open job: Refresh playlist$/,
      }),
    ).toBeVisible()
    await select.focus()
    expect(updates).toEqual([null])
    await overview.click()

    const play = row.getByRole('button', { name: `Play ${title}`, exact: true })
    const more = row.getByRole('button', { name: `More actions for ${title}` })
    if (isMobile) {
      await row.evaluate((element) =>
        element.scrollIntoView({ block: 'nearest', inline: 'start' }),
      )
      const identity = row.getByRole('cell').nth(1)
      await expect(identity.getByText(title, { exact: true })).toBeInViewport()
      await expect(
        identity.getByText('Fixture Artist', { exact: true }),
      ).toBeInViewport()
      await expect(play).toBeInViewport()
      await expect(more).toBeInViewport()
      await (await rowQueue(row, title)).tap()
      await play.tap()
      await more.tap()
    } else {
      await row.hover()
      await (await rowQueue(row, title)).click()
      await play.click()
      await more.click()
    }
    await expect.poll(() => played).toEqual([uri])
    await expect.poll(() => queued.has(uri)).toBe(true)
    await expect(
      page.getByRole('menuitem', { name: 'View source' }),
    ).toHaveAttribute('href', /fixture-native-first-response/)
    await page.keyboard.press('Escape')

    const alternate = table.getByRole('row', {
      name: /Fixture Alternate Edition/,
    })
    const alternateMore = alternate.getByRole('button', {
      name: 'More actions for Fixture Alternate Edition',
    })
    if (isMobile) await alternateMore.tap()
    else {
      await alternate.hover()
      await alternateMore.click()
    }
    await page.getByRole('menuitem', { name: 'Add to playlist…' }).click()
    const picker = page.getByRole('dialog', { name: /Add .* to a playlist/ })
    await picker
      .getByRole('button', { name: new RegExp(destination.name) })
      .click()
    const recording = {
      playlistId: destination.id,
      playlistEntryKey: conflict.key,
      spotifyTrackId: spotifyId,
    }
    await expect.poll(() => additions).toEqual([recording])
    expect(checks).toEqual([])
    await expect(
      page.getByRole('link', { name: 'Open playlist' }),
    ).toBeVisible()

    await sources.click()
    await select.selectOption('groundsocial')
    await expect(
      page.getByText(/Could not load tracks from Groundsocial/),
    ).toBeVisible()
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(select).toHaveValue('groundsocial')
    await overview.click()
    await expect(
      table.getByText('Fixture Ground Recording', { exact: true }),
    ).toHaveCount(2)
    await expect(
      page.getByRole('button', { name: `Play ${source.name}`, exact: true }),
    ).toBeEnabled()
    resumeLatePage()
    await expect(table.getByText('Fixture Late Social Page')).toHaveCount(0)
    await page.reload()
    await overview.click()
    await expect(
      table.getByText('Fixture Ground Recording', { exact: true }),
    ).toHaveCount(2)
    await sources.click()
    await expect(select).toHaveValue('groundsocial')
    expect(updates).toEqual([null, 'groundsocial', 'groundsocial'])

    const queuedImports: unknown[] = []
    await page.route('**/api/v1/spotify/public-playlists/import', (route) => {
      queuedImports.push(route.request().postDataJSON())
      return ok(route, {
        batchId: 'fixture-public-import',
        queued: 1,
        skipped: 0,
        warnings: [],
      })
    })
    const importPlaylist = page.getByRole('button', {
      name: 'Import playlist',
      exact: true,
    })
    if (isMobile) await importPlaylist.tap()
    else await importPlaylist.click()
    await page
      .getByRole('dialog', { name: 'Import playlist' })
      .getByRole('button', { name: 'Import', exact: true })
      .click()
    await expect.poll(() => queuedImports).toEqual([{ playlistId }])

    if (isMobile) {
      await overview.tap()
      await page.setViewportSize({ width: 812, height: 375 })
      const first = table
        .getByRole('row', { name: /Fixture Ground Recording/ })
        .first()
      await first.evaluate((element) =>
        element.scrollIntoView({ block: 'nearest', inline: 'start' }),
      )
      // On rotation the phone subtitle disappears and the artist column stays.
      await expect(
        first.getByRole('cell', { name: 'Fixture Artist', exact: true }),
      ).toBeInViewport()
      const displacements = await first.evaluate((element) => {
        const scroller = element.closest('.ds-table-wrap')
        if (!scroller) throw new Error('Missing the table scroll container')
        scroller.scrollLeft = 0
        const cells = [...element.querySelectorAll('td')].slice(0, 3)
        const starting = cells.map((cell) => ({
          cell,
          left: cell.getBoundingClientRect().left,
        }))
        scroller.scrollLeft = 72
        const shifts = starting.map(
          ({ cell, left }) => left - cell.getBoundingClientRect().left,
        )
        scroller.scrollLeft = 0
        return shifts
      })
      expect(displacements).toEqual([72, 72, 72])
      await first
        .getByRole('button', {
          name: 'More actions for Fixture Ground Recording',
        })
        .tap()
      await expect(
        page.getByRole('menuitem', { name: 'View source' }),
      ).toBeVisible()
    }
  } finally {
    resumeLatePage()
  }
})

test('reads the saved public playlist and its response from the preview catalogue', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const trackPage = `/tracks/${seedId}`
  await page.goto(trackPage)
  await page.getByRole('button', { name: 'View all appearances' }).click()
  await expect(page).toHaveURL(`${webOrigin}${trackPage}?tab=appearances`)
  const appearances = page.getByRole('table', { name: 'Appears in' })
  await expect(
    page.getByRole('button', { name: 'Include outside library' }),
  ).toHaveAttribute('aria-pressed', 'true')
  await appearances
    .getByRole('link', { name: 'Night Transit', exact: true })
    .click()
  const inspector = page.getByRole('complementary', {
    name: 'Playlist details',
  })
  const table = inspector.getByRole('table', { name: 'Tracks', exact: true })
  await expect(table.locator('tbody tr')).toHaveCount(5)
  await expect(table.getByText('Unidentified recording')).toBeVisible()
  await expect(
    table.getByRole('link', { name: /^Harbour Signal/ }),
  ).toBeVisible()
  await inspector.getByRole('tab', { name: 'Sources' }).click()

  const openPage = inspector.locator('a.dtl-bar-open')
  const href = await openPage.getAttribute('href')
  expect(href).toMatch(/^\/playlists\/[^/?]+/)
  const canonical = new URL(href ?? '', webOrigin)
  await inspector.locator('details.ds-source summary').first().click()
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
  await inspector.getByRole('tab', { name: 'Overview' }).click()
  await expect(table.locator('tbody tr')).toHaveCount(5)
  await page.goto(canonical.pathname)
  await expect(
    page.getByRole('heading', { name: 'Night Transit', exact: true }),
  ).toBeVisible()
  await expect(
    page
      .getByRole('table', { name: 'Tracks', exact: true })
      .getByText('Unidentified recording'),
  ).toBeVisible()
})
