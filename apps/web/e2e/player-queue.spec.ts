import { expect, test, type Locator, type Page } from '@playwright/test'
import type {
  PlayableItem,
  PlaybackCatalogInput,
  SavedPlayback,
} from '@repo/schemas/playback'
import {
  PlaybackCatalogInputSchema,
  PlaybackCatalogResultSchema,
  PlaybackSyncInputSchema,
} from '@repo/schemas/playback'
import { CatalogMembershipInputSchema } from '@repo/schemas/manual-add'
import { AlbumDetailSchema } from '@repo/schemas/media'
import { albumPlayable, tracksInAlbum } from '@repo/schemas/playback-items'
import { playerParentTracks } from '../../server/scripts/preview/player-parent-fixtures'
import { webOrigin } from './preview'

const externalId = (entry: PlayableItem) => entry.uri.split(':').at(-1) ?? ''

function item(
  kind: PlayableItem['kind'],
  index: number,
  label: string,
): PlayableItem {
  return {
    kind,
    uri: `spotify:${kind}:${String(index).padStart(22, '0')}`,
    title:
      `${label} with a very long title ${'that should fit on one line '.repeat(6)}`.trimEnd(),
    artist: 'Synthetic artist',
    albumId: null,
    albumTitle: '',
    artworkUrl: null,
    trackCount: kind === 'album' ? 12 : 1,
  }
}

function actionPosition(action: Locator) {
  return action.evaluate((button) => {
    const row = button.closest('.queue-row')?.getBoundingClientRect()
    if (!row) throw new Error('Queue control has no row')
    const bounds = button.getBoundingClientRect()
    return {
      x: bounds.left - row.left,
      y: bounds.top - row.top,
      width: bounds.width,
      height: bounds.height,
    }
  })
}

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** An item's More button; feedback it shows comes first in its name. */
function moreButton(scope: Locator, title: string) {
  return scope.getByRole('button', {
    name: new RegExp(`More actions for ${escapeRegExp(title)}$`),
  })
}

/** The actions of the More menus in `scope`, open or closed. */
function moreActions(scope: Locator, title?: string) {
  const menus = title
    ? scope.getByRole('menu', {
        name: `More actions for ${title}`,
        exact: true,
        includeHidden: true,
      })
    : scope
  return menus.getByRole('menuitem', { includeHidden: true })
}

/** Add to library in the More menus in `scope`, open or closed. */
function libraryAdds(scope: Locator, title?: string) {
  return moreActions(scope, title).filter({ hasText: /^Add to library$/ })
}

async function mockPlayback(
  page: Page,
  state: SavedPlayback | null,
  saved: Set<string>,
  {
    promoting,
    shadowed,
    membershipReady,
    promotionReady,
    useCatalogServer = false,
  }: {
    promoting?: PlayableItem
    shadowed?: readonly PlayableItem[]
    membershipReady?: Promise<void>
    /** Holds the promotion's response until it resolves. */
    promotionReady?: Promise<void>
    useCatalogServer?: boolean
  } = {},
) {
  const writes: string[] = []
  const promotions: string[] = []
  const observed = new Set<string>()
  const outsideIds = new Set(shadowed?.map(externalId))
  await page.route(
    /^https:\/\/(?:[^/]+\.spotify\.com|sdk\.scdn\.co)\//,
    (route) => {
      const { hostname, pathname } = new URL(route.request().url())
      if (hostname === 'api.spotify.com' && route.request().method() !== 'GET')
        writes.push(pathname)
      return route.abort()
    },
  )
  await page.route(`${webOrigin}/api/v1/**`, async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    let data: unknown
    if (path.endsWith('/spotify/status')) {
      data = {
        configured: true,
        connected: true,
        expiresAt: null,
        scope: null,
        redirectUri: null,
        playback: true,
        playbackHistory: false,
        playlists: false,
        playlistChanges: false,
      }
    } else if (path.endsWith('/playback/session')) {
      data = {
        revision: 1,
        role: 'follower',
        driver: { clientId: 'synthetic-driver', name: 'Fixture browser' },
        changed: true,
        state,
      }
    } else if (path.endsWith('/playback/catalog')) {
      if (useCatalogServer) return route.fallback()
      const { items } = PlaybackCatalogInputSchema.parse(request.postDataJSON())
      const reference = (id: string) => ({
        id: outsideIds.has(id) ? `outside-${id}` : `catalog-${id}`,
        inLibrary: saved.has(id) && !outsideIds.has(id),
      })
      for (const entry of items) observed.add(entry.spotifyId)
      data = {
        items: items.map((entry) => ({
          kind: entry.kind,
          spotifyId: entry.spotifyId,
          item: reference(entry.spotifyId),
          album: entry.album?.spotifyId
            ? reference(entry.album.spotifyId)
            : null,
          artists: entry.artists.flatMap(({ name, spotifyId }) =>
            spotifyId ? [{ name, id: 'fixture-artist', spotifyId }] : [],
          ),
        })),
      }
    } else if (path.endsWith('/manual-add/membership')) {
      if (useCatalogServer) return route.fallback()
      await membershipReady
      const { items } = CatalogMembershipInputSchema.parse(
        request.postDataJSON(),
      )
      data = {
        items: items.map((entry) => ({
          ...entry,
          ambiguous: false,
          mediaItemId: saved.has(entry.externalId)
            ? `catalog-${entry.externalId}`
            : null,
        })),
      }
    } else if (/\/catalog\/media\/[^/]+\/add$/.test(path)) {
      if (!promoting) throw new Error('Unexpected catalog promotion')
      const id = externalId(promoting)
      expect(path).toBe(`/api/v1/catalog/media/catalog-${id}/add`)
      expect(request.method()).toBe('POST')
      promotions.push(id)
      await promotionReady
      saved.add(id)
      data = { created: true, mediaItemId: `catalog-${id}` }
    } else if (path.endsWith('/manual-add/add')) {
      throw new Error(
        'The observed catalog item should be promoted by its media ID',
      )
    } else if (path.endsWith('/spotify/playback/token')) {
      data = {
        accessToken: 'synthetic',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }
    } else {
      return route.fallback()
    }
    await route.fulfill({
      json: { statusCode: 200, message: 'OK', data },
    })
  })
  return { writes, promotions, observed }
}

function snapshot(playing: PlayableItem, release: PlayableItem) {
  return {
    trackUri: playing.uri,
    linkedFromUri: null,
    trackName: playing.title,
    artists: playing.artist,
    albumName: release.title,
    albumUri: release.uri,
    artistLinks: [
      { name: playing.artist, uri: 'spotify:artist:0000000000000000000009' },
    ],
    artworkUrl: null,
    durationMs: 200_000,
    positionMs: 50_000,
    paused: true,
    contextUri: release.uri,
    hasNext: true,
    trackNumber: 1,
    discNumber: 1,
    at: Date.now(),
  }
}

function playback(current: PlayableItem): SavedPlayback {
  return {
    version: 1,
    savedAt: Date.now(),
    current,
    currentFromSource: true,
    session: null,
    shuffle: false,
    sequence: 2,
    target: { kind: 'spotify', device: null, browser: null },
    queue: [],
    snapshot: null,
    source: null,
  }
}

function openQueue(page: Page, isMobile: boolean, playing: PlayableItem) {
  return isMobile
    ? page
        .getByRole('button', { name: `Open player: ${playing.title}` })
        .click()
    : page.getByRole('button', { name: /^Queue: 2 queued/ }).click()
}

const savedActionName = /is in your library/

/** Hold the fixture's managed session without calling the provider from the preview server. */
async function mockManagedSession(
  page: Page,
  initial: SavedPlayback | null = null,
) {
  let revision = initial ? 1 : 0
  let saved = initial
  await page.route(`${webOrigin}/api/v1/playback/session`, async (route) => {
    const input = PlaybackSyncInputSchema.parse(route.request().postDataJSON())
    const changed = input.revision !== revision
    if (!changed && input.state !== undefined) {
      saved = input.state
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
  return {
    read: () => saved,
    observe(state: SavedPlayback) {
      saved = state
      revision++
    },
  }
}

async function mockBrowserDevice(page: Page) {
  await page.addInitScript(() => {
    class FixturePlayer {
      private listeners = new Map<string, (payload: unknown) => void>()
      private state: unknown = null
      private onState = (event: Event) => {
        if (!(event instanceof CustomEvent)) return
        this.state = event.detail
        this.listeners.get('player_state_changed')?.(this.state)
      }
      addListener(event: string, listener: (payload: unknown) => void) {
        this.listeners.set(event, listener)
        return true
      }
      async connect() {
        window.addEventListener('fixture-spotify-state', this.onState)
        this.listeners.get('ready')?.({ device_id: 'fixture-browser' })
        return true
      }
      async getCurrentState() {
        return this.state
      }
      async activateElement() {}
      disconnect() {
        window.removeEventListener('fixture-spotify-state', this.onState)
      }
    }
    Object.defineProperty(window, 'Spotify', {
      value: { Player: FixturePlayer },
    })
  })
}

test('a playing album finishes before the next album starts, and can be expanded', async ({
  page,
  isMobile,
}) => {
  const response = await page.request.get(
    `${webOrigin}/api/v1/albums/pv-album-01`,
  )
  const { data } = await response.json()
  const detail = AlbumDetailSchema.parse(data)
  const album = albumPlayable(detail)
  const tracks = tracksInAlbum(detail)
  const first = tracks[0]
  const last = tracks.at(-1)
  if (!album || !first || !last || first === last)
    throw new Error('Expected a playable album with several tracks')
  const albumUri = album.uri
  const albumTitle = album.title

  await mockPlayback(page, null, new Set())
  await mockBrowserDevice(page)
  const session = await mockManagedSession(page)
  await page.route(
    `${webOrigin}/api/v1/spotify/playback/album-tracks`,
    (route) =>
      route.fulfill({ json: { statusCode: 200, message: 'OK', data: tracks } }),
  )

  const duration = 180_000
  const starts: unknown[] = []
  let contextUri: string | null = null
  function report(track: PlayableItem, position: number, paused = false) {
    return page.evaluate(
      (state) =>
        window.dispatchEvent(
          new CustomEvent('fixture-spotify-state', { detail: state }),
        ),
      {
        context: contextUri ? { uri: contextUri } : null,
        paused,
        position,
        duration,
        track_window: {
          current_track: {
            uri: track.uri,
            name: track.title,
            album: { uri: albumUri, name: albumTitle },
            artists: [{ name: track.artist }],
          },
          next_tracks: track === last ? [] : [{}],
        },
      },
    )
  }
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    const request = route.request()
    const { pathname } = new URL(request.url())
    if (pathname === '/v1/me/player/play' && request.method() === 'PUT') {
      const command: unknown = request.postDataJSON()
      starts.push(command)
      contextUri =
        typeof command === 'object' &&
        command &&
        'context_uri' in command &&
        typeof command.context_uri === 'string'
          ? command.context_uri
          : null
      await report(first, 1_000)
      await route.fulfill({ status: 204 })
    } else if (pathname.endsWith('/devices')) {
      await route.fulfill({ json: { devices: [] } })
    } else {
      await route.fulfill({ status: 204 })
    }
  })

  await page.goto(`/albums/${detail.id}`)
  await page
    .getByRole('button', { name: `Play ${album.title}`, exact: true })
    .click()
  await expect.poll(() => starts.length).toBe(1)
  await page
    .getByRole('button', { name: `Add ${album.title} to queue`, exact: true })
    .click()
  await expect
    .poll(() => session.read()?.queue.map(({ item }) => item.uri))
    .toEqual([album.uri])
  const queueTrigger = page.getByRole('button', {
    name: isMobile ? /^Open player:/ : /^Queue: /,
  })
  await queueTrigger.click()
  const sheet = isMobile
    ? page.locator('.player-sheet-body')
    : page.getByRole('region', { name: 'Queue', exact: true })
  const contents = sheet.locator('.queue-contents')
  const playing = contents.locator('section').filter({
    has: page.getByRole('heading', { name: 'Playing', exact: true }),
  })
  const queued = contents
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: /^Queued/ }) })
  await expect(
    queued.getByRole('heading', { name: 'Queued after this album' }),
  ).toBeVisible()
  await expect(playing.locator('.queue-row')).toHaveCount(1)
  const expand = playing.getByRole('button', {
    name: `More actions for ${album.title}`,
    exact: true,
  })
  await expect(expand).toBeVisible()
  await expect(queued.locator('.queue-row')).toHaveCount(1)
  await (
    isMobile
      ? page.getByRole('button', { name: 'Close player', exact: true })
      : queueTrigger
  ).click()
  await expect(sheet).toBeHidden()

  const initial = session.read()
  if (!initial?.connectRun || !initial.session)
    throw new Error('Missing server queue')
  for (const track of tracks) {
    await report(track, duration - 1)
    expect(session.read()?.queue.map(({ item }) => item.uri)).toEqual([
      album.uri,
    ])
  }
  // The server observes the next album in Spotify's queue and advances the
  // shared session. A browser must not issue a second Play at the boundary.
  await report(last, 0, true)
  session.observe({
    ...initial,
    queue: [],
    current: first,
    snapshot: { ...snapshot(first, album), paused: false, positionMs: 1000 },
    session: {
      ...initial.session,
      albumKey: initial.queue[0]?.key,
      sent: [first],
      anchorUri: first.uri,
    },
  })
  await report(first, 1_000)
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange')),
  )
  expect(starts).toEqual([{ context_uri: album.uri }])
  await queueTrigger.click()
  await expect(
    queued.getByRole('heading', { name: 'Queued after this album' }),
  ).toBeVisible()
  await expect(queued.locator('.queue-row')).toHaveCount(0)

  await expand.click()
  await page
    .getByRole('menuitem', { name: 'Expand to tracks', exact: true })
    .click()
  await expect(
    queued.getByRole('heading', { name: 'Queued', exact: true }),
  ).toBeVisible()
  await expect(queued.locator('.queue-row')).toHaveCount(tracks.length - 1)
  await expect
    .poll(() => session.read()?.queue.map(({ item }) => item.uri))
    .toEqual(tracks.slice(1).map(({ uri }) => uri))
  expect(starts).toHaveLength(1)
})

test('editing the queue after Spotify moves browser playback to a phone saves before screen lock', async ({
  page,
  isMobile,
}) => {
  const song = { ...item('track', 301, 'Playing'), title: 'Playing' }
  const first = { ...item('track', 302, 'First'), title: 'First' }
  const second = { ...item('track', 303, 'Second'), title: 'Second' }
  const initial = {
    ...playback(song),
    current: null,
    currentFromSource: false,
    sequence: 3,
    queue: [song, first, second].map((item, i) => ({ key: 'row-' + i, item })),
  }
  await mockPlayback(page, initial, new Set())
  await mockBrowserDevice(page)
  const session = await mockManagedSession(page, initial)
  const starts: unknown[] = []
  let moved = false
  const recording = {
    uri: song.uri,
    name: song.title,
    duration_ms: 180_000,
    artists: [{ name: song.artist }],
  }
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() !== 'GET') {
      expect(path).toBe('/v1/me/player/play')
      starts.push(request.postDataJSON())
      return route.fulfill({ status: 204 })
    }
    if (path.endsWith('/devices'))
      return route.fulfill({ json: { devices: [] } })
    if (moved && path === '/v1/me/player')
      return route.fulfill({
        json: {
          device: {
            id: 'fixture-phone',
            name: 'Fixture phone',
            type: 'Smartphone',
            is_active: true,
          },
          item: recording,
          is_playing: true,
          progress_ms: 6000,
        },
      })
    return route.fulfill({ status: 204 })
  })
  await page.goto('/tracks')
  const trigger = page.getByRole('button', {
    name: isMobile ? /^Open player:/ : /^Queue: /,
  })
  await trigger.click()
  await page
    .getByRole('button', { name: 'Play Playing now', exact: true })
    .click()
  await expect.poll(() => starts.length).toBe(1)
  await page.evaluate(
    (track) =>
      window.dispatchEvent(
        new CustomEvent('fixture-spotify-state', {
          detail: {
            paused: false,
            position: 5000,
            duration: 180_000,
            track_window: { current_track: track, next_tracks: [] },
          },
        }),
      ),
    recording,
  )
  await expect.poll(() => session.read()?.snapshot?.trackUri).toEqual(song.uri)
  const browser = session.read()
  expect(browser?.connectRun).toBeTruthy()
  moved = true
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('fixture-spotify-state', { detail: null }),
    ),
  )
  const up = page.getByRole('button', { name: 'Move Second up', exact: true })
  if (!(await up.isVisible())) await trigger.click()
  await expect(
    page.getByRole('button', { name: 'Play on: Fixture phone' }).first(),
  ).toBeVisible()
  await up.evaluate((button) =>
    button.addEventListener(
      'click',
      () => {
        queueMicrotask(() => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'hidden',
          })
          document.dispatchEvent(new Event('visibilitychange'))
        })
      },
      { once: true },
    ),
  )
  await up.click()
  await expect
    .poll(() => session.read()?.queue.map((entry) => entry.item.uri))
    .toEqual([second.uri, first.uri])
  expect(session.read()?.connectRun).toBe(browser?.connectRun)
  expect(starts).toEqual([{ uris: [song.uri] }])
})

test('queued albums expand in place and can be moved between tracks', async ({
  page,
  isMobile,
}) => {
  const playing = item('track', 801, 'Playing')
  const album = item('album', 802, 'Queued album')
  const after = item('track', 803, 'After the album')
  const inserted = item('album', 806, 'Album to insert')
  const tracks = [
    item('track', 804, 'First album track'),
    item('track', 805, 'Second album track'),
  ]
  const device = {
    id: 'test-speaker',
    name: 'Test speaker',
    type: 'Speaker',
    volume: 0.5,
  }
  const run = 'test-connect-run'
  let saved: SavedPlayback | null = {
    ...playback(playing),
    connectRun: run,
    snapshot: snapshot(playing, album),
    target: { kind: 'spotify', device, browser: null },
    session: {
      item: playing,
      sent: [playing],
      index: 0,
      anchorUri: playing.uri,
    },
    queue: [
      { key: 'album', item: album },
      { key: 'inserted', item: inserted },
      { key: 'after', item: after },
    ],
  }
  const { writes } = await mockPlayback(page, saved, new Set())
  let revision = 1
  let left = false
  await page.route(`${webOrigin}/api/v1/playback/session`, async (route) => {
    const input = PlaybackSyncInputSchema.parse(route.request().postDataJSON())
    const changed = input.revision !== revision
    if (!changed && input.state !== undefined) {
      saved = input.state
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
  await page.route(
    `${webOrigin}/api/v1/spotify/playback/album-tracks`,
    async (route) => {
      expect(route.request().postDataJSON().uri).toBe(album.uri)
      await route.fulfill({
        json: { statusCode: 200, message: 'OK', data: tracks },
      })
    },
  )
  await page.route(
    `${webOrigin}/api/v1/playback/connect/leave`,
    async (route) => {
      expect(route.request().postDataJSON()).toEqual({ run })
      left = true
      saved = saved && {
        ...saved,
        connectRun: undefined,
        source: null,
        session: null,
        queue: [],
      }
      revision++
      await route.fulfill({ status: 204 })
    },
  )
  await page.goto('/tracks')
  await page
    .getByRole('button', { name: isMobile ? /^Open player:/ : /^Queue: / })
    .click()
  const sheet = isMobile
    ? page.locator('.player-sheet-body')
    : page.getByRole('region', { name: 'Queue', exact: true })
  const contents = sheet.locator('.queue-contents')
  const queuedRows = contents
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: /^Queued/ }) })
    .locator('.queue-row')
  async function expectOrder(items: PlayableItem[]) {
    await expect(queuedRows).toHaveCount(items.length)
    for (const [index, entry] of items.entries())
      await expect(queuedRows.nth(index)).toContainText(entry.title)
  }
  await expectOrder([album, inserted, after])
  await queuedRows
    .first()
    .getByRole('button', {
      name: `More actions for ${album.title}`,
      exact: true,
    })
    .click()
  await page
    .getByRole('menuitem', { name: 'Expand to tracks', exact: true })
    .click()
  await expectOrder([...tracks, inserted, after])
  const [first, second] = tracks
  if (!first || !second) throw new Error('Expected two album tracks')
  await queuedRows
    .nth(2)
    .getByRole('button', {
      name: `Move ${inserted.title} up`,
      exact: true,
    })
    .click()
  const reordered = [first, inserted, second, after]
  await expectOrder(reordered)
  await expect
    .poll(() => saved?.queue.map(({ item }) => item.uri))
    .toEqual(reordered.map((entry) => entry.uri))
  await page.reload()
  await page
    .getByRole('button', { name: isMobile ? /^Open player:/ : /^Queue: / })
    .click()
  await expectOrder(reordered)
  await contents
    .getByRole('button', { name: 'Leave queue', exact: true })
    .click()
  await expect.poll(() => left).toBe(true)
  await expect(
    contents.getByRole('button', { name: 'Leave queue', exact: true }),
  ).toHaveCount(0)
  await expect(queuedRows).toHaveCount(0)
  expect(writes).toEqual([])
})

for (const from of ['Tracks Browse', 'album tracks']) {
  test(`playing from ${from} keeps the saved track through a verified device substitution`, async ({
    page,
    isMobile,
  }) => {
    const response = await page.request.get(
      `${webOrigin}/api/v1/albums/pv-album-01`,
    )
    const { data } = await response.json()
    const album = AlbumDetailSchema.parse(data)
    const track = album.tracks.find(({ track }) => track.spotifyTrackId)?.track
    if (!track?.spotifyTrackId) throw new Error('Missing playable fixture')
    if (!track.inLibrary) {
      const saved = await page.request.post(
        `${webOrigin}/api/v1/catalog/media/${track.id}/add`,
        {
          headers: { origin: webOrigin },
        },
      )
      expect(saved.ok()).toBe(true)
    }
    const originalUri = `spotify:track:${track.spotifyTrackId}`
    const alternateUri = item(
      'track',
      from === 'album tracks' ? 351 : 352,
      'Substitute',
    ).uri
    const isrc = 'ZZAAA2400001'
    const deviceTrack = {
      uri: alternateUri,
      name: track.title,
      duration_ms: 180_000,
      external_ids: { isrc },
      album: {
        uri: item('album', 353, 'Release').uri,
        name: album.title,
      },
      artists: track.artists.map((name) => ({ name })),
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
    await mockManagedSession(page)
    let verified = false
    await page.route('https://api.spotify.com/v1/**', async (route) => {
      const request = route.request()
      const { pathname } = new URL(request.url())
      if (pathname === '/v1/me/player/play' && request.method() === 'PUT') {
        expect(request.postDataJSON().uris[0]).toBe(originalUri)
        // The device must expose the new track when the play response is acknowledged.
        await page.evaluate(
          (track) =>
            window.dispatchEvent(
              new CustomEvent('fixture-spotify-state', {
                detail: {
                  paused: false,
                  position: 1_000,
                  duration: 180_000,
                  track_window: { current_track: track, next_tracks: [] },
                },
              }),
            ),
          deviceTrack,
        )
        await route.fulfill({ status: 204 })
      } else if (pathname === `/v1/tracks/${track.spotifyTrackId}`) {
        verified = true
        await route.fulfill({ json: deviceTrack })
      } else if (pathname === '/v1/me/player/devices') {
        await route.fulfill({ json: { devices: [] } })
      } else {
        await route.fulfill({ status: 204 })
      }
    })
    const albumHref = `/albums/${album.id}?tab=tracks`
    const browseHref = `/tracks?${new URLSearchParams({ view: 'list', q: track.title })}`
    await page.goto(from === 'album tracks' ? albumHref : browseHref)
    const trackPath = `/tracks/${track.id}`
    const sourceLink = page.locator(
      `[data-workspace-href="${trackPath}"], a[href="${trackPath}"]`,
    )
    const sourceRow =
      from === 'album tracks' ? page.getByRole('row') : page.locator('.ds-row')
    const row = sourceRow.filter({ has: sourceLink })
    if (!isMobile) await row.hover()
    const play = row.getByRole('button', {
      name: `Play ${track.title}`,
      exact: true,
    })
    await expect(play).toBeEnabled()
    const observed = page.waitForResponse((response) => {
      if (!response.url().endsWith('/api/v1/playback/catalog')) return false
      const body = PlaybackCatalogInputSchema.parse(
        response.request().postDataJSON(),
      )
      return body.items.some(
        ({ spotifyId }) => `spotify:track:${spotifyId}` === alternateUri,
      )
    })
    await play.click()
    const catalog = await observed
    expect(catalog.ok()).toBe(true)
    expect(
      PlaybackCatalogInputSchema.parse(catalog.request().postDataJSON())
        .items[0]?.isrc,
    ).toBe(isrc)
    expect(verified).toBe(true)
    if (isMobile)
      await page
        .getByRole('button', { name: `Open player: ${track.title}` })
        .click()
    const now = page.locator(
      isMobile ? '.player-sheet-body > .player-text' : '.player-now',
    )
    const link = now.getByRole('link', { name: track.title, exact: true })
    await expect(link).toHaveAttribute(
      'data-workspace-href',
      `/tracks/${track.id}`,
    )
    await expect(libraryAdds(now, track.title)).toHaveCount(0)
    // The Next development badge can sit directly over the bottom-left dock link.
    const badge = page.getByRole('button', { name: 'Collapse issues badge' })
    if (await badge.isVisible()) await badge.click()
    await link.click()
    await expect(
      page
        .locator('.dtl-detail > header')
        .last()
        .getByRole('heading', { name: track.title }),
    ).toBeVisible()
  })
}

test('playback opens the shadow recording with its album, artwork and artist', async ({
  page,
  isMobile,
}) => {
  const release = {
    ...item('album', 81, 'Album'),
    title: 'Playback-only album',
  }
  const playing = {
    ...item('track', 82, 'Recording'),
    title: 'Playback-only recording',
    artist: 'Playback-only artist',
    albumTitle: release.title,
    albumUri: release.uri,
  }
  const artworkUrl = 'https://i.scdn.co/image/playback-fixture'
  await page.route(artworkUrl, (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#667788"/></svg>',
    }),
  )
  const { writes } = await mockPlayback(
    page,
    {
      ...playback(playing),
      snapshot: {
        ...snapshot(playing, release),
        albumUri: null,
        artworkUrl,
      },
    },
    new Set(),
    { useCatalogServer: true },
  )
  const attempts: PlaybackCatalogInput[] = []
  let releaseWriter = () => {}
  const writerReleased = new Promise<void>((resolve) => {
    releaseWriter = resolve
  })
  await page.route(`${webOrigin}/api/v1/playback/catalog`, async (route) => {
    const body = PlaybackCatalogInputSchema.parse(
      route.request().postDataJSON(),
    )
    if (!body.items.some(({ spotifyId }) => spotifyId === externalId(playing)))
      return route.fallback()
    attempts.push(body)
    if (attempts.length > 1) {
      await writerReleased
      return route.fallback()
    }
    await route.fulfill({
      status: 503,
      json: {
        statusCode: 503,
        message: 'The library is busy. Try again shortly.',
        data: { reason: 'catalog-write-busy' },
      },
    })
  })
  async function nowPlaying(navigate = true) {
    if (navigate) await page.goto('/tracks')
    if (isMobile)
      await page
        .getByRole('button', { name: `Open player: ${playing.title}` })
        .click()
    return page.locator(
      isMobile ? '.player-sheet-body > .player-text' : '.player-now',
    )
  }

  await page.goto('/tracks')
  try {
    await expect.poll(() => attempts.length).toBe(2)
    await expect(
      page.getByText('Could not save playback details.'),
    ).toHaveCount(0)
    expect(attempts.slice(0, 2)).toEqual([attempts[0], attempts[0]])
    expect(writes).toEqual([])
  } finally {
    releaseWriter()
  }
  const dock = await nowPlaying(false)
  const title = dock.getByRole('link', { name: playing.title, exact: true })
  await expect(title).toHaveAttribute('data-workspace-href', /^\/tracks\//)
  await title.click()
  const detail = page.locator('.dtl-detail > header').last()
  await expect(
    detail.getByRole('heading', { name: playing.title }),
  ).toBeVisible()
  await expect(detail.getByRole('link', { name: release.title })).toBeVisible()
  await expect(detail.locator('img.ds-artimg')).toHaveAttribute(
    'src',
    artworkUrl,
  )
  await expect(detail.locator('img.ds-artimg')).toBeVisible()

  const artist = (await nowPlaying()).getByRole('link', {
    name: playing.artist,
    exact: true,
  })
  await expect(artist).toHaveAttribute('data-workspace-href', /^\/artists\//)
  await artist.click()
  await expect(
    page.getByRole('heading', { name: playing.artist }),
  ).toBeVisible()
})

test('persistent catalog contention explains the missing details and offers retry', async ({
  page,
  isMobile,
}) => {
  const playing = { ...item('track', 83, 'Recording'), title: 'Busy recording' }
  const { writes } = await mockPlayback(page, playback(playing), new Set())
  const attempts: unknown[] = []
  await page.route(`${webOrigin}/api/v1/playback/catalog`, (route) => {
    attempts.push(route.request().postDataJSON())
    if (attempts.length > 2) return route.fallback()
    return route.fulfill({
      status: 503,
      json: {
        statusCode: 503,
        message: 'The library is busy. Try again shortly.',
        data: { reason: 'catalog-write-busy' },
      },
    })
  })

  await page.goto('/tracks')
  const notice = page.locator('[data-sonner-toast]').filter({
    hasText: 'Could not save playback details.',
  })
  await expect(notice).toContainText(
    'Another library update is in progress. Playback can continue.',
  )
  expect(attempts).toHaveLength(2)
  await notice.getByRole('button', { name: 'Retry', exact: true }).click()
  if (isMobile)
    await page
      .getByRole('button', { name: `Open player: ${playing.title}` })
      .click()
  const now = page.locator(
    isMobile ? '.player-sheet-body > .player-text' : '.player-now',
  )
  await expect(
    now.getByRole('link', { name: playing.title, exact: true }),
  ).toHaveAttribute(
    'data-workspace-href',
    `/tracks/catalog-${externalId(playing)}`,
  )
  await expect(notice).toHaveCount(0)
  expect(attempts).toEqual([attempts[0], attempts[0], attempts[0]])
  expect(writes).toEqual([])
})

test('a persistent playback notice can be dismissed and leaves the page interactive', async ({
  page,
  isMobile,
}) => {
  const playing = { ...item('track', 83, 'Recording'), title: 'Busy recording' }
  await mockPlayback(page, playback(playing), new Set())
  await page.route(`${webOrigin}/api/v1/playback/catalog`, (route) =>
    route.fulfill({
      status: 503,
      json: {
        statusCode: 503,
        message: 'The library is busy. Try again shortly.',
        data: { reason: 'catalog-write-busy' },
      },
    }),
  )

  await page.goto('/tracks')
  const notice = page.locator('[data-sonner-toast]').filter({
    hasText: 'Could not save playback details.',
  })
  await expect(notice).toBeVisible()
  await expect
    .poll(() =>
      notice.locator('[data-content]').evaluate((content) => {
        const { x, y, width, height } = content.getBoundingClientRect()
        const target = document.elementFromPoint(x + width / 2, y + height / 2)
        return Boolean(target && !target.closest('[data-sonner-toast]'))
      }),
    )
    .toBe(true)

  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.click()
  await expect(search).toBeFocused()
  await expect(notice).toBeVisible()
  const dismiss = notice.getByRole('button', { name: 'Dismiss notification' })
  await expect(dismiss).toBeVisible()
  if (isMobile) await dismiss.tap()
  else await dismiss.click()
  await expect(notice).toHaveCount(0)
  await search.fill('Fixture')
  await expect(search).toHaveValue('Fixture')
})

for (const fixture of playerParentTracks) {
  test(`retained Spotify release evidence in the player for ${fixture.title}`, async ({
    page,
    isMobile,
  }) => {
    const initialParent = fixture.learnOnOpen ? null : fixture.expected
    const playing = {
      ...item('track', 91, fixture.title),
      uri: `spotify:track:${fixture.spotifyId}`,
      title: fixture.title,
      artist: fixture.artist,
      trackId: fixture.id,
      albumTitle: fixture.albumName,
    }
    const release = {
      ...item('album', 92, fixture.albumName),
      title: fixture.albumName,
    }
    const { writes } = await mockPlayback(
      page,
      {
        ...playback(playing),
        snapshot: {
          ...snapshot(playing, release),
          albumUri: null,
          contextUri: null,
          artistLinks: [{ name: playing.artist, uri: null }],
        },
      },
      new Set(),
      { useCatalogServer: true },
    )
    if (fixture.learnOnOpen) {
      // Simulate an initially unknown release while letting the real open resolve it.
      let opened = false
      await page.route(
        `${webOrigin}/api/v1/playback/catalog`,
        async (route) => {
          if (opened) return route.fallback()
          const response = await route.fetch()
          const { data, ...envelope } = await response.json()
          const { items } = PlaybackCatalogResultSchema.parse(data)
          await route.fulfill({
            response,
            json: {
              ...envelope,
              data: { items: items.map((row) => ({ ...row, parent: null })) },
            },
          })
        },
      )
      await page.route(
        `${webOrigin}/api/v1/catalog/spotify-album-reference`,
        async (route) => {
          const response = await route.fetch()
          opened = response.ok()
          await route.fulfill({ response })
        },
      )
    }
    const spotifyCatalogReads: string[] = []
    const albumOpens: string[] = []
    const deviceCommands: string[] = []
    await page.route(
      '**/api/v1/{playback/connect,sonos/groups}/**',
      (route) => {
        if (route.request().method() === 'GET') return route.fallback()
        deviceCommands.push(new URL(route.request().url()).pathname)
        return route.abort()
      },
    )
    page.on('request', (request) => {
      const { hostname, pathname } = new URL(request.url())
      if (
        hostname === 'api.spotify.com' &&
        /^\/v1\/(albums|tracks|search|artists)(?:\/|$)/.test(pathname)
      )
        spotifyCatalogReads.push(pathname)
      if (pathname === '/api/v1/catalog/spotify-album-reference')
        albumOpens.push(pathname)
    })
    const catalog = page.waitForResponse((response) => {
      if (!response.url().endsWith('/api/v1/playback/catalog')) return false
      return PlaybackCatalogInputSchema.parse(
        response.request().postDataJSON(),
      ).items.some(({ spotifyId }) => spotifyId === fixture.spotifyId)
    })
    await page.goto('/tracks')
    const response = await catalog
    expect(response.ok()).toBe(true)
    const observed = PlaybackCatalogResultSchema.parse(
      (await response.json()).data,
    ).items.find(
      ({ kind, spotifyId }) =>
        kind === 'track' && spotifyId === fixture.spotifyId,
    )
    if (initialParent)
      expect(observed?.parent).toMatchObject({
        id: initialParent.id,
        title: initialParent.title,
        inLibrary: initialParent.inLibrary,
        spotifyAlbumId: initialParent.spotifyId,
      })
    else expect(observed?.parent).toBeNull()
    if (isMobile)
      await page
        .getByRole('button', { name: `Open player: ${playing.title}` })
        .click()
    const now = page.locator(
      isMobile ? '.player-sheet-body > .player-text' : '.player-now',
    )
    const trackLink = now.getByRole('link', {
      name: playing.title,
      exact: true,
    })
    await expect(trackLink).toBeVisible()
    await expect(trackLink).toHaveAttribute(
      'data-workspace-href',
      `/tracks/${fixture.id}`,
    )
    const label = initialParent?.title ?? fixture.albumName
    const link = now.getByRole('link', { name: label, exact: true })
    const add = libraryAdds(now, label)
    await expect(link).toBeVisible()
    await expect(link).toHaveAttribute(
      'data-workspace-href',
      initialParent
        ? `/albums/${initialParent.id}`
        : `/albums/from-track?trackId=${fixture.id}`,
    )
    if (initialParent?.inLibrary === false) {
      await expect(moreButton(now, label)).toBeEnabled()
      await expect(add).toBeEnabled()
    } else await expect(add).toHaveCount(0)
    expect(spotifyCatalogReads).toEqual([])
    expect(albumOpens).toEqual([])

    const badge = page.getByRole('button', { name: 'Collapse issues badge' })
    if (await badge.isVisible()) await badge.click()
    await link.click()
    if (fixture.expected) {
      const details = page.getByRole('complementary', { name: 'Album details' })
      const albumId = fixture.expected.id
      await expect(page).toHaveURL((url) =>
        Boolean(url.searchParams.get('inspect')?.includes(albumId)),
      )
      await expect(
        details.getByRole('heading', {
          name: fixture.expected.title,
          exact: true,
        }),
      ).toBeVisible()
      const detailAdd = libraryAdds(
        details.locator('.dtl-detail > header').last(),
      )
      if (fixture.expected.inLibrary) await expect(detailAdd).toHaveCount(0)
      else {
        await expect(detailAdd).toBeEnabled()
        expect(albumOpens).toHaveLength(1)
      }
      if (fixture.learnOnOpen) {
        expect(albumOpens).toHaveLength(1)
        await details.getByRole('button', { name: 'Close details' }).click()
        if (isMobile)
          await page
            .getByRole('button', { name: `Open player: ${playing.title}` })
            .click()
        const learned = now.getByRole('link', {
          name: fixture.expected.title,
          exact: true,
        })
        await expect(learned).toBeVisible()
        await expect(learned).toHaveAttribute(
          'data-workspace-href',
          `/albums/${albumId}`,
        )
      }
    } else {
      await expect(
        page.getByText('The track does not identify one Spotify release.', {
          exact: true,
        }),
      ).toBeVisible()
      expect(albumOpens).toHaveLength(1)
    }
    expect(writes).toEqual([])
    expect(deviceCommands).toEqual([])
    expect(spotifyCatalogReads).toEqual([])
  })
}

test('queue titles leave room for controls and saving clears the library action', async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 812 })
  const playing = item('track', 1, 'Playing track')
  const relinked = item('track', 7, 'Relinked recording')
  const release = item('album', 2, 'Playing album')
  const queued = item('album', 3, 'Queued album')
  const savedAlbum = {
    ...item('album', 4, 'Saved album'),
    albumId: 'catalog-0000000000000000000004',
  }
  const upcoming = item('track', 5, 'Upcoming track')
  const savedTrack = {
    ...item('track', 6, 'Saved track'),
    trackId: 'catalog-0000000000000000000006',
  }
  const stale = { ...item('track', 8, 'Previous track'), trackId: 'previous' }
  const state: SavedPlayback = {
    ...playback(stale),
    queue: [queued, savedAlbum].map((entry, index) => ({
      key: `queue-${index}`,
      item: entry,
    })),
    snapshot: {
      ...snapshot(playing, release),
      trackUri: relinked.uri,
      relinkedTrackUri: playing.uri,
    },
    source: {
      descriptor: { type: 'album', tracks: [stale, upcoming, savedTrack] },
      label: 'Fixture source',
      href: '/tracks',
      kind: 'album',
      length: 3,
      startIndex: 0,
      remaining: [[1, 3]],
      played: ['0:0'],
      skipped: [],
      exhausted: [],
      upcoming: [upcoming, savedTrack].map((entry, index) => ({
        index: index + 1,
        position: 0,
        item: entry,
      })),
      history: [],
    },
  }
  const saved = new Set([
    externalId(playing),
    externalId(savedAlbum),
    externalId(savedTrack),
  ])
  let resolveMembership = () => {}
  const membershipReady = new Promise<void>((resolve) => {
    resolveMembership = resolve
  })
  let resolvePromotion = () => {}
  const promotionReady = new Promise<void>((resolve) => {
    resolvePromotion = resolve
  })
  const { writes, promotions, observed } = await mockPlayback(
    page,
    state,
    saved,
    {
      membershipReady,
      promotionReady,
      promoting: queued,
      shadowed: [playing, relinked],
    },
  )
  await page.goto('/tracks')
  await openQueue(page, isMobile, playing)
  const dock = page.locator('.player-dock')
  const nowPlaying = isMobile
    ? page.locator('.player-sheet-body > .player-text')
    : dock.locator('.player-text').first()
  await expect(
    nowPlaying.getByText(playing.title, { exact: true }),
  ).toBeVisible()
  const dockNowPlaying = dock.locator('.player-now')
  await expect(libraryAdds(dockNowPlaying)).toHaveCount(0)
  await expect(libraryAdds(nowPlaying)).toHaveCount(0)
  resolveMembership()
  const panel = page.locator('.queue-contents:visible')
  await expect(
    panel.getByRole('heading', { name: 'Next from Fixture source' }),
  ).toBeVisible()
  const rows = panel.locator('.queue-row')
  await expect(rows).toHaveCount(5)
  for (const row of await rows.all()) {
    const geometry = await row.evaluate((element) => {
      const text = element.querySelector('.player-text')
      const title = text?.querySelector('strong')
      const right = element.getBoundingClientRect().right
      const controls = [...element.querySelectorAll('button')].map((button) =>
        button.getBoundingClientRect(),
      )
      return {
        titleClipped:
          title instanceof HTMLElement && title.scrollWidth > title.clientWidth,
        titleAvailable: Boolean(title?.getAttribute('title')),
        rowInsideViewport: right <= window.innerWidth,
        textInsideRow: text && text.getBoundingClientRect().right <= right,
        controlsInsideRow: controls.every((control) => control.right <= right),
        titleClearOfControls:
          title &&
          controls.every((control) => {
            const bounds = title.getBoundingClientRect()
            return (
              bounds.right <= control.left ||
              bounds.left >= control.right ||
              bounds.bottom <= control.top ||
              bounds.top >= control.bottom
            )
          }),
      }
    })
    expect(geometry).toEqual({
      titleClipped: true,
      titleAvailable: true,
      rowInsideViewport: true,
      textInsideRow: true,
      controlsInsideRow: true,
      titleClearOfControls: true,
    })
  }

  const playingRow = rows.nth(0)
  const queuedRow = rows.nth(1)
  const upcomingRow = rows.nth(3)
  const queuedArtist = queuedRow.getByRole('link', {
    name: queued.artist,
    exact: true,
  })
  await expect(queuedArtist).toHaveAttribute(
    'href',
    /^\/artists\?libraryScope=all&filters=/,
  )
  await expect(
    upcomingRow.getByRole('link', { name: upcoming.artist, exact: true }),
  ).toHaveAttribute('href', /^\/artists\?libraryScope=all&filters=/)
  for (const { name, href } of [
    { name: playing.title, href: `/tracks/catalog-${externalId(playing)}` },
    { name: release.title, href: `/albums/catalog-${externalId(release)}` },
    { name: 'Synthetic artist', href: '/artists/fixture-artist' },
  ]) {
    await expect(
      playingRow.getByRole('link', { name, exact: true }),
    ).toHaveAttribute('data-workspace-href', href)
  }
  const playingLink = nowPlaying.getByRole('link', { name: playing.title })
  await expect(playingLink).toHaveAttribute(
    'data-workspace-href',
    `/tracks/catalog-${externalId(playing)}`,
  )
  await expect(dock.getByRole('button', { name: savedActionName })).toHaveCount(
    0,
  )
  await expect(
    libraryAdds(nowPlaying.locator('.player-identity-line').first()),
  ).toHaveCount(0)
  if (isMobile) await expect(libraryAdds(dockNowPlaying)).toHaveCount(0)
  await expect(moreButton(nowPlaying, release.title)).toBeEnabled()
  await expect(libraryAdds(nowPlaying, release.title)).toBeEnabled()
  expect(
    [...observed].some((id) =>
      [playing, relinked].map(externalId).includes(id),
    ),
  ).toBe(true)
  await expect(libraryAdds(playingRow, release.title)).toBeEnabled()
  await expect(libraryAdds(upcomingRow, upcoming.title)).toBeEnabled()
  expect(observed.has(externalId(savedAlbum))).toBe(false)
  expect(observed.has(externalId(savedTrack))).toBe(false)
  await expect(
    panel.getByRole('button', { name: savedActionName }),
  ).toHaveCount(0)
  // A queued album's Add to library is in its row's More, with Expand to tracks.
  const more = moreButton(queuedRow, queued.title)
  await expect(libraryAdds(queuedRow, queued.title)).toBeEnabled()
  await expect(moreActions(queuedRow, queued.title)).toHaveText([
    'Add to library',
    'Add to playlist…',
    'Expand to tracks',
  ])
  const play = queuedRow.getByRole('button', {
    name: `Play ${queued.title} now`,
  })
  await queuedRow.scrollIntoViewIfNeeded()
  const before = await actionPosition(play)
  const moreBefore = await actionPosition(more)
  const title = queuedRow.locator('.queue-item strong')
  const titleBefore = await actionPosition(title)
  if (!isMobile) {
    await expect(queuedRow.locator('.queue-actions')).toHaveCSS('opacity', '0')
    await queuedRow.hover()
    await expect(queuedRow.locator('.queue-actions')).toHaveCSS('opacity', '1')
    expect(await actionPosition(play)).toEqual(before)
    await page.mouse.move(0, 0)
    await queuedRow.getByRole('link', { name: queued.title }).focus()
    await page.keyboard.press('Tab')
    await expect(queuedArtist).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(play).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(more).toBeFocused()
    await expect(queuedRow.locator('.queue-actions')).toHaveCSS('opacity', '1')
    // The menu opens on its first action, Add to library.
    await more.press('Enter')
    await expect(
      page.getByRole('menuitem', { name: 'Add to library', exact: true }),
    ).toBeFocused()
    await page.keyboard.press('Enter')
  } else {
    await expect(queuedRow.locator('.queue-actions')).toHaveCSS('opacity', '1')
    await more.tap()
    await page
      .getByRole('menuitem', { name: 'Add to library', exact: true })
      .tap()
  }
  // The More shows the addition while it runs, in place.
  await expect(more).toHaveAttribute('data-feedback', 'pending')
  await expect(more).toHaveAccessibleName(
    `Adding… · More actions for ${queued.title}`,
  )
  expect(await actionPosition(more)).toEqual(moreBefore)
  expect(await actionPosition(play)).toEqual(before)
  expect(await actionPosition(title)).toEqual(titleBefore)
  resolvePromotion()
  await expect(libraryAdds(queuedRow)).toHaveCount(0)
  await expect(
    page.getByText(`Added album to library · ${queued.title}`, { exact: true }),
  ).toBeVisible()
  // Once saved, the same More holds the library album's menu.
  await expect(moreActions(queuedRow, queued.title)).toHaveText([
    'Add to playlist…',
    'Open details',
    'Expand to tracks',
  ])
  const savedLink = queuedRow.getByRole('link', { name: queued.title })
  await expect(savedLink).toHaveAttribute(
    'data-workspace-href',
    `/albums/catalog-${externalId(queued)}`,
  )
  if (!isMobile) await expect(more).toBeFocused()
  expect(await actionPosition(more)).toEqual(moreBefore)
  expect(await actionPosition(play)).toEqual(before)
  expect(await actionPosition(title)).toEqual(titleBefore)
  await expect(rows).toHaveCount(5)
  if (isMobile) {
    await page.getByRole('button', { name: 'Close player' }).click()
  } else {
    await dock.getByRole('button', { name: /^Queue: 2 queued/ }).click()
  }
  await openQueue(page, isMobile, playing)
  await expect(savedLink).toBeVisible()
  await expect(libraryAdds(queuedRow)).toHaveCount(0)
  await page.reload()
  await openQueue(page, isMobile, playing)
  await expect(savedLink).toHaveAttribute(
    'data-workspace-href',
    `/albums/catalog-${externalId(queued)}`,
  )
  await expect(libraryAdds(queuedRow)).toHaveCount(0)
  await expect(rows).toHaveCount(5)
  await playingRow
    .getByRole('link', { name: release.title, exact: true })
    .click()
  await expect(page).toHaveURL((url) =>
    Boolean(
      url.searchParams
        .get('inspect')
        ?.includes(`catalog-${externalId(release)}`),
    ),
  )
  expect(promotions).toEqual([externalId(queued)])
  expect(writes).toEqual([])
})

test('queue feedback follows the action when a row stays or disappears', async ({
  page,
  isMobile,
}) => {
  const first = item('track', 31, 'First queued track')
  const second = item('track', 32, 'Second queued track')
  const saved: SavedPlayback = {
    ...playback(first),
    current: null,
    currentFromSource: false,
    queue: [
      { key: 'queue-1', item: first },
      { key: 'queue-2', item: second },
    ],
  }
  await mockPlayback(
    page,
    saved,
    new Set([externalId(first), externalId(second)]),
  )
  let grantDriver = false
  let releasePlay = () => {}
  const heldPlay = new Promise<void>((resolve) => {
    releasePlay = resolve
  })
  let releaseRemoval = () => {}
  const heldRemoval = new Promise<void>((resolve) => {
    releaseRemoval = resolve
  })
  await page.route(`${webOrigin}/api/v1/playback/session`, async (route) => {
    const input = PlaybackSyncInputSchema.parse(route.request().postDataJSON())
    if (input.claim && !grantDriver) await heldPlay
    if (input.state?.queue.length === 1) {
      await heldRemoval
      await route.fulfill({
        status: 503,
        json: { message: 'Fixture sync failed' },
      })
      return
    }
    await route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          revision: 1,
          role: grantDriver ? 'driver' : 'follower',
          driver: { clientId: 'fixture-driver', name: 'Fixture browser' },
          changed: input.revision === 0,
          state: input.revision === 0 ? saved : null,
        },
      },
    })
  })
  await page.goto('/tracks')
  const surface = isMobile
    ? page.locator('.player-sheet-body')
    : page.getByRole('region', { name: 'Queue', exact: true })
  await page
    .getByRole('button', {
      name: isMobile ? /^Open player:/ : /^Queue: 2 next$/,
    })
    .click()
  const queue = surface.locator('.queue-contents')
  const heading = queue.getByRole('heading', { name: 'Queued', exact: true })
  const fallback = queue.locator('.queue-heading [role=status]')
  const firstRow = queue.locator('.queue-row').filter({ hasText: first.title })
  const secondRow = queue
    .locator('.queue-row')
    .filter({ hasText: second.title })
  const play = firstRow.locator('.queue-actions button').first()
  const neighbor = secondRow.locator('.queue-actions button').first()
  await expect(play).toHaveAccessibleName(`Play ${first.title} now`)
  const before = await actionPosition(play)
  const secondBefore = await actionPosition(neighbor)
  const headingHeight = (await heading.boundingBox())?.height
  expect(headingHeight).toBeGreaterThan(0)
  try {
    await play.click()
    await expect(play).toHaveAttribute('data-feedback', 'pending')
    await expect(play).toHaveAccessibleName(/Starting…/)
    await expect(fallback).toBeEmpty()
    expect(await actionPosition(play)).toEqual(before)
    expect(await actionPosition(neighbor)).toEqual(secondBefore)
  } finally {
    releasePlay()
  }
  await expect(play).toHaveAttribute('data-feedback', 'unconfirmed')
  await expect(play).toHaveAccessibleName(/Playback unconfirmed/)
  await expect(fallback).toBeEmpty()
  expect(await actionPosition(play)).toEqual(before)

  grantDriver = true
  try {
    await firstRow.getByRole('button', { name: /^Remove / }).click()
    await expect(firstRow).toHaveCount(0)
    await expect(fallback).toHaveText(/Removed .* · syncing…/)
    expect(await actionPosition(neighbor)).toEqual(secondBefore)
    expect((await heading.boundingBox())?.height).toBe(headingHeight)
  } finally {
    releaseRemoval()
  }
  await expect(fallback).toHaveText(/Removed .* · sync unconfirmed/)
  expect(await actionPosition(neighbor)).toEqual(secondBefore)
  expect((await heading.boundingBox())?.height).toBe(headingHeight)
})

test('transport commands and slider receipts keep the player layout stable', async ({
  page,
  isMobile,
}) => {
  const playing = item('track', 1, 'Playing track')
  const nextTrack = item('track', 2, 'Next track')
  const album = item('album', 3, 'Album')
  const device = {
    id: 'fixture-speaker',
    name: 'Fixture speaker',
    type: 'Speaker',
    volume: 0.5,
  }
  let saved: SavedPlayback | null = {
    ...playback(playing),
    currentFromSource: false,
    snapshot: snapshot(playing, album),
    target: { kind: 'spotify', device, browser: null },
    session: {
      item: playing,
      sent: [playing],
      index: 0,
      anchorUri: playing.uri,
    },
  }
  await mockPlayback(
    page,
    saved,
    new Set([externalId(playing), externalId(nextTrack), externalId(album)]),
  )
  let revision = 1
  let holdShuffle: Promise<void> | undefined
  await page.route(`${webOrigin}/api/v1/playback/session`, async (route) => {
    const input = PlaybackSyncInputSchema.parse(route.request().postDataJSON())
    const changed = input.revision !== revision
    if (!changed && input.state !== undefined) {
      if (input.state?.shuffle) await holdShuffle
      saved = input.state
      revision += 1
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
  let position = 50_000
  let volume = 50
  let paused = true
  let current = playing
  let hold: {
    command: string
    requested: () => void
    response: Promise<void>
  } | null = null
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    const { pathname, searchParams } = new URL(route.request().url())
    if (route.request().method() === 'GET') {
      if (pathname.endsWith('/devices')) {
        await route.fulfill({ json: { devices: [] } })
        return
      }
      if (pathname === '/v1/me/player') {
        await route.fulfill({
          json: {
            device: {
              id: device.id,
              name: device.name,
              type: device.type,
              is_active: true,
              volume_percent: volume,
            },
            context: { uri: album.uri },
            progress_ms: position,
            is_playing: !paused,
            item: {
              uri: current.uri,
              name: current.title,
              duration_ms: 200_000,
              artists: [{ name: playing.artist }],
              album: { uri: album.uri, name: album.title },
            },
          },
        })
        return
      }
      await route.fulfill({ status: 204 })
      return
    }
    const command = pathname.split('/').at(-1)
    if (hold && command === hold.command) {
      hold.requested()
      await hold.response
    }
    if (command === 'seek') position = Number(searchParams.get('position_ms'))
    if (command === 'volume')
      volume = Number(searchParams.get('volume_percent'))
    if (command === 'play') paused = false
    if (command === 'next') {
      current = nextTrack
      position = 0
    }
    await route.fulfill({ status: 204 })
  })
  await page.goto('/tracks')
  if (isMobile)
    await page.getByRole('button', { name: /^Open player:/ }).click()
  const player = page.locator(isMobile ? '.player-sheet-body' : '.player-dock')
  const seek = player.getByRole('slider', { name: 'Seek' })
  const volumeSlider = player.getByRole('slider', { name: 'Volume' })
  const shuffle = player.locator('.player-buttons button').nth(0)
  const previous = player.locator('.player-buttons button').nth(1)
  const play = player.locator('.player-buttons button').nth(2)
  const next = player.locator('.player-buttons button').nth(3)
  const mute = player.locator('.player-volume button')
  await expect(play).toHaveAccessibleName('Play')
  await expect(seek).toHaveValue('50000')
  await expect(volumeSlider).toHaveValue('0.5')
  await page.evaluate(async () => {
    await document.fonts.ready
  })

  const geometry = () =>
    player.evaluate((surface) => {
      const origin = surface.getBoundingClientRect()
      const neighbors = surface.querySelectorAll(
        '.player-text, .player-buttons, .player-buttons button, .player-scrub, .player-time, .player-range input, .player-tools, .player-sheet-actions, .player-volume, .player-volume button',
      )
      return [...neighbors, surface].map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect()
        return [x - origin.x, y - origin.y, width, height].map((value) =>
          Math.round(value * 10),
        )
      })
    })
  const initial = await geometry()
  async function checkWhileHeld(
    command: string,
    start: () => Promise<void>,
    pending: () => Promise<void>,
  ) {
    let requestArrived = () => {}
    let release = () => {}
    const requested = new Promise<void>((resolve) => {
      requestArrived = resolve
    })
    hold = {
      command,
      requested: requestArrived,
      response: new Promise<void>((resolve) => {
        release = resolve
      }),
    }
    try {
      await start()
      await requested
      await pending()
      expect(await geometry()).toEqual(initial)
    } finally {
      release()
      hold = null
    }
  }

  await checkWhileHeld(
    'seek',
    () => seek.press('ArrowRight'),
    async () => {
      await expect(seek).toHaveValue('51000')
      await expect(player.locator('.player-scrub [role=status]')).toHaveText(
        'Seeking…',
      )
    },
  )
  await expect(player.locator('.player-scrub [role=status]')).toHaveText(
    'At 0:51',
  )
  await expect(player.locator('.player-scrub [role=status]')).toHaveClass(
    'sr-only',
  )
  await expect.poll(geometry).toEqual(initial)

  await checkWhileHeld(
    'volume',
    () => volumeSlider.press('ArrowRight'),
    async () => {
      await expect(volumeSlider).toHaveValue('0.51')
      await expect(player.locator('.player-volume [role=status]')).toHaveText(
        'Setting volume…',
      )
    },
  )
  await expect(player.locator('.player-volume [role=status]')).toHaveText(
    'Volume 51%',
  )
  await expect(player.locator('.player-volume [role=status]')).toHaveClass(
    'sr-only',
  )
  await expect.poll(geometry).toEqual(initial)

  let releaseShuffle = () => {}
  holdShuffle = new Promise<void>((resolve) => {
    releaseShuffle = resolve
  })
  try {
    await shuffle.click()
    await expect(shuffle).toHaveAttribute('data-feedback', 'running')
    expect(await geometry()).toEqual(initial)
  } finally {
    releaseShuffle()
  }
  await expect(shuffle).toHaveAttribute('data-feedback', 'done')
  await expect.poll(geometry).toEqual(initial)

  for (const [command, control, completion] of [
    ['volume', mute, /Muted/],
    ['seek', previous, /Track restarted/],
    ['play', play, /Playing/],
    ['next', next, /Skipped/],
  ] as const) {
    await checkWhileHeld(
      command,
      () => control.click(),
      async () => {
        await expect(control).toHaveAttribute('data-feedback', 'pending')
        await expect(control).toHaveAttribute('data-icon', '')
      },
    )
    await expect(control).toHaveAccessibleName(completion)
    await expect.poll(geometry).toEqual(initial)
  }
})

test('a device discovery retry stays visible and reports the result it read', async ({
  page,
  isMobile,
}) => {
  const playing = item('track', 1, 'Playing track')
  await mockPlayback(page, playback(playing), new Set([externalId(playing)]))
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let reads = 0
  await page.route(
    'https://api.spotify.com/v1/me/player/devices',
    async (route) => {
      reads += 1
      if (reads === 1) {
        await route.fulfill({
          status: 503,
          json: { error: { status: 503, message: 'Synthetic device failure' } },
        })
        return
      }
      await held
      await route.fulfill({ json: { devices: [] } })
    },
  )
  await page.goto('/tracks')
  if (isMobile)
    await page.getByRole('button', { name: /^Open player:/ }).click()
  const surface = isMobile
    ? page.locator('.player-sheet-body')
    : page.locator('.player-dock')
  await surface.getByRole('button', { name: /Play on:/ }).click()
  const devices = surface.locator('.device-list')
  await expect(
    surface.getByRole('button', {
      name: /Device list failed · retry · Play on:/,
    }),
  ).toBeVisible()
  const retry = devices.getByRole('button', { name: /Retry device list$/ })
  const picker = surface.getByRole('button', { name: /Play on:/ })
  // Wait for the popover to reposition after Connections adds its help line.
  const connections = devices.getByRole('region', { name: 'Connections' })
  await expect(connections).toBeVisible()
  await expect(connections).not.toContainText('Checking…')
  await retry.click({ trial: true })
  const retryBefore = await retry.boundingBox()
  const pickerBefore = await picker.boundingBox()
  expect(retryBefore).not.toBeNull()
  expect(pickerBefore).not.toBeNull()
  try {
    await retry.click()
    await expect(retry).toHaveText('Finding devices…', { useInnerText: true })
    await expect(retry).toBeDisabled()
    expect(await retry.boundingBox()).toEqual(retryBefore)
    expect(await picker.boundingBox()).toEqual(pickerBefore)
    await expect(
      surface.getByText('Finding devices…', { exact: true }),
    ).toHaveCount(1)
  } finally {
    release()
  }
  await expect(retry).toHaveText('No other Spotify devices', {
    useInnerText: true,
  })
  expect(await retry.boundingBox()).toEqual(retryBefore)
  expect(await picker.boundingBox()).toEqual(pickerBefore)
  await expect(
    surface.getByText('No other Spotify devices', { exact: true }),
  ).toHaveCount(1)
  expect(reads).toBe(2)
})

test('saving the playing recording preserves independent album navigation', async ({
  page,
  isMobile,
}) => {
  const playing = item('track', 11, 'Device track')
  const release = item('album', 12, 'Saved device album')
  const state: SavedPlayback = {
    ...playback(item('album', 13, 'Previous album')),
    snapshot: snapshot(playing, release),
  }
  const saved = new Set([externalId(release)])
  let resolvePromotion = () => {}
  const promotionReady = new Promise<void>((resolve) => {
    resolvePromotion = resolve
  })
  const { writes, promotions } = await mockPlayback(page, state, saved, {
    promoting: playing,
    promotionReady,
  })
  await page.goto('/tracks')
  const dock = page.locator('.player-dock')
  const dockNowPlaying = dock.locator('.player-now')
  const sheet = page.locator('.player-sheet-body')
  const miniPlayer = dock.getByRole('button', {
    name: `Open player: ${playing.title}`,
  })
  const more = moreButton(dockNowPlaying, playing.title)
  await expect(more).toBeEnabled()
  await expect(moreActions(dockNowPlaying, playing.title)).toHaveText([
    'Add to library',
    'Add to playlist…',
  ])
  if (isMobile) {
    await miniPlayer.click()
    await expect(libraryAdds(sheet, playing.title).first()).toBeEnabled()
    await expect(
      sheet.locator('.player-text').first().getByRole('link', {
        name: release.title,
      }),
    ).toHaveAttribute(
      'data-workspace-href',
      `/albums/catalog-${externalId(release)}`,
    )
    await page.getByRole('button', { name: 'Close player' }).click()
  } else {
    await expect(
      dockNowPlaying.getByRole('link', {
        name: release.title,
        exact: true,
      }),
    ).toHaveAttribute(
      'data-workspace-href',
      `/albums/catalog-${externalId(release)}`,
    )
  }
  await expect(more).toHaveCount(1)
  // The menu opens on its first action, Add to library.
  await more.press('Enter')
  await expect(
    page.getByRole('menuitem', { name: 'Add to library', exact: true }),
  ).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(more).toHaveAttribute('data-feedback', 'pending')
  await expect(more).toHaveAccessibleName(
    `Adding… · More actions for ${playing.title}`,
  )
  resolvePromotion()
  await expect(libraryAdds(dockNowPlaying)).toHaveCount(0)
  await expect(
    page.getByText(`Added track to library · ${playing.title}`, {
      exact: true,
    }),
  ).toBeVisible()
  // The same More stays, now holding the library track's menu.
  await expect(more).toBeFocused()
  await expect(moreActions(dockNowPlaying, playing.title)).toHaveText([
    'Add to playlist…',
    'Open details',
  ])
  if (isMobile) {
    await miniPlayer.click()
    await expect(libraryAdds(sheet)).toHaveCount(0)
  }
  const surface = isMobile
    ? sheet.locator('.player-text').first()
    : dockNowPlaying
  await expect(
    surface.getByRole('link', { name: playing.title }),
  ).toHaveAttribute(
    'data-workspace-href',
    `/tracks/catalog-${externalId(playing)}`,
  )
  await expect(
    surface.getByRole('button', { name: savedActionName }),
  ).toHaveCount(0)
  await expect(
    dock
      .locator('.player-row')
      .getByRole('button', { name: 'Play', exact: true }),
  ).toBeEnabled()
  if (isMobile) {
    await expect(
      sheet.getByText('Nothing queued.', { exact: true }),
    ).toBeVisible()
  } else {
    await expect(
      dock.getByRole('button', { name: 'Queue: 0 next' }),
    ).toBeVisible()
  }
  expect(promotions).toEqual([externalId(playing)])
  expect(writes).toEqual([])
})

test('a local recording does not offer a catalog add', async ({
  page,
  isMobile,
}) => {
  const playing = item('track', 21, 'Local recording')
  const release = item('album', 22, 'Saved album')
  const state: SavedPlayback = {
    ...playback(item('track', 23, 'Previous track')),
    snapshot: { ...snapshot(playing, release), isLocal: true },
  }
  await mockPlayback(page, state, new Set([externalId(release)]))
  await page.goto('/tracks')
  const dock = page.locator('.player-dock')
  const nowPlaying = isMobile
    ? page.locator('.player-sheet-body > .player-text')
    : dock.locator('.player-now')
  if (isMobile) {
    await dock
      .getByRole('button', { name: `Open player: ${playing.title}` })
      .click()
  }
  await expect(
    nowPlaying.getByText(playing.title, { exact: true }),
  ).toBeVisible()
  await expect(
    nowPlaying.getByRole('link', { name: release.title, exact: true }),
  ).toHaveAttribute(
    'data-workspace-href',
    `/albums/catalog-${externalId(release)}`,
  )
  await expect(libraryAdds(nowPlaying)).toHaveCount(0)
  await expect(libraryAdds(dock.locator('.player-now'))).toHaveCount(0)
})
