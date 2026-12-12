import { routeQueuedJob } from './fixtures/jobs'
import { expect, test, type Page } from '@playwright/test'
import {
  LibraryPlaylistEntryAdditionSchema,
  RecentPlaylistsSchema,
} from '@repo/schemas/library-playlists'
import { SpotifyAccountStatusSchema } from '@repo/schemas/spotify'
import { TrackPlaylistAdditionSchema } from '@repo/schemas/track-playlist-additions'
import {
  PlaylistAlbumAdditionSchema,
  PlaylistAlbumCheckSchema,
  PlaylistBrowsePageSchema,
  PlaylistEntryCheckSchema,
} from '@repo/schemas/tracks'
import { webOrigin } from './preview'

const albumId = 'pv-album-01'
const albumTitle = 'Harbour Lights'
const albumPath = `/albums/${albumId}`
const spotifyPlaylist = 'Morning Commute'

async function openAlbumPlaylistPicker(page: Page) {
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const picker = page.getByRole('dialog', {
    name: `Add “${albumTitle}” to a playlist`,
    exact: true,
  })
  await expect(picker).toBeVisible()
  return picker
}

/** Answers the album's duplicate check with synthetic counts. */
async function routeAlbumCheck(
  page: Page,
  counts: { total: number | null; present: number },
) {
  const paths: string[] = []
  await page.route('**/api/v1/playlists/*/additions/check?*', (route) => {
    const url = new URL(route.request().url())
    paths.push(`${url.pathname}${url.search}`)
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: PlaylistAlbumCheckSchema.parse({
          ...counts,
          sample: [
            { id: 'held-1', title: 'First Held', creator: 'Preview Artist' },
            { id: 'held-2', title: 'Second Held', creator: 'Preview Artist' },
          ].slice(0, counts.present),
        }),
      },
    })
  })
  return paths
}

/** Answers a track's duplicate check: whether the stored copy holds it. */
async function routeTrackCheck(page: Page, present: boolean) {
  const queries: Record<string, string>[] = []
  await page.route('**/api/v1/tracks/*/playlist-additions/check?*', (route) => {
    const url = new URL(route.request().url())
    queries.push(Object.fromEntries(url.searchParams))
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: PlaylistEntryCheckSchema.parse({
          total: 1,
          present: present ? 1 : 0,
          sample: present
            ? [{ id: 'held-track', title: 'Held Track', creator: null }]
            : [],
        }),
      },
    })
  })
  return queries
}

async function prepareSpotifyPlaylist(page: Page) {
  await routeQueuedJob(page, 'preview-track-playlist-addition')
  await routeQueuedJob(page, 'preview-album-playlist-addition')
  const playlists = await page.request.get(
    `${webOrigin}/api/v1/playlists/browse-page`,
    { params: { name: spotifyPlaylist } },
  )
  expect(playlists.ok()).toBe(true)
  const { data } = await playlists.json()
  const playlist = PlaylistBrowsePageSchema.parse(data).items.find(
    ({ name }) => name === spotifyPlaylist,
  )
  if (!playlist)
    throw new Error('The editable Spotify preview playlist is missing')

  await page.route('**/api/v1/spotify/status', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: SpotifyAccountStatusSchema.parse({
          configured: true,
          connected: true,
          expiresAt: null,
          scope: 'playlist-read-private playlist-modify-private',
          redirectUri: null,
          playback: false,
          playlists: true,
          playlistChanges: true,
        }),
      },
    }),
  )
  return playlist
}

test('the track header searches imported playlists and queues only that track', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const trackId = 'track_3c533604ddc8e1666b42'
  const requests: unknown[] = []
  const checks = await routeTrackCheck(page, false)
  await page.route('**/api/v1/library-playlists/recent?*', async (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('scope') !== 'both') return route.continue()
    const response = await route.fetch()
    const { data } = await response.json()
    const recent = RecentPlaylistsSchema.parse(data)
    await route.fulfill({
      response,
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          items: [
            {
              source: 'spotify',
              playlist: { id: playlist.id, name: playlist.name },
            },
            ...recent.items.slice(0, 2),
          ],
        },
      },
    })
  })
  await page.route(
    `**/api/v1/tracks/${trackId}/playlist-additions`,
    async (route) => {
      const request = route.request()
      if (request.method() !== 'POST') return route.continue()
      requests.push(request.postDataJSON())
      await route.fulfill({
        status: 202,
        json: {
          statusCode: 202,
          message: 'Accepted',
          data: TrackPlaylistAdditionSchema.parse({
            trackId,
            resolvedTrackId: null,
            playlistId: playlist.id,
            job: {
              jobId: 'preview-track-playlist-addition',
              status: 'queued',
              errorMessage: null,
              finishedAt: null,
            },
          }),
        },
      })
    },
  )
  await page.goto(`/tracks/${trackId}`)
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const picker = page.getByRole('dialog', { name: /Add .+ to a playlist/ })
  const recent = picker.getByRole('group', { name: 'Recently added to' })
  await expect(recent.getByRole('button')).toHaveCount(3)
  await expect(picker.getByRole('button').first()).toHaveAccessibleName(
    /Morning Commute/,
  )
  const search = picker.getByRole('searchbox', { name: 'Find a playlist' })
  await search.fill('morning comm')
  await expect(recent).toHaveCount(0)
  const destination = picker.getByRole('button', { name: /Morning Commute/ })
  await expect(destination).toBeVisible()
  await expect(destination).toHaveAccessibleName(/Spotify/)
  expect(requests).toEqual([])
  await search.clear()
  await expect(recent).toBeVisible()
  await expect(destination).toHaveCount(1)
  await page.unroute('**/api/v1/library-playlists/recent?*')
  await recent.getByRole('button', { name: /Morning Commute/ }).click()
  await expect(
    page.getByRole('link', {
      name: 'Queued. Open job: Add to Morning Commute',
    }),
  ).toBeVisible()
  // The stored copy was checked first; it does not hold the track.
  expect(checks).toEqual([{ playlistId: playlist.id }])
  expect(requests).toEqual([{ playlistId: playlist.id }])
})

test('the track header asks before adding a track a Spotify playlist already holds', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const trackId = 'track_3c533604ddc8e1666b42'
  const requests: unknown[] = []
  const checks = await routeTrackCheck(page, true)
  await page.route(
    `**/api/v1/tracks/${trackId}/playlist-additions`,
    async (route) => {
      const request = route.request()
      if (request.method() !== 'POST') return route.continue()
      requests.push(request.postDataJSON())
      await route.fulfill({
        status: 202,
        json: {
          statusCode: 202,
          message: 'Accepted',
          data: TrackPlaylistAdditionSchema.parse({
            trackId,
            resolvedTrackId: null,
            playlistId: playlist.id,
            job: {
              jobId: 'preview-track-playlist-addition',
              status: 'queued',
              errorMessage: null,
              finishedAt: null,
            },
          }),
        },
      })
    },
  )
  await page.goto(`/tracks/${trackId}`)
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const picker = page.getByRole('dialog', { name: /Add .+ to a playlist/ })
  await picker
    .getByRole('searchbox', { name: 'Find a playlist' })
    .fill('morning comm')
  await picker.getByRole('button', { name: /Morning Commute/ }).click()
  const duplicates = page.getByRole('dialog', {
    name: spotifyPlaylist,
    exact: true,
  })
  await expect(
    duplicates.getByText('“Held Track” is already in this playlist.'),
  ).toBeVisible()
  await expect(
    duplicates.getByRole('button', { name: 'Skip duplicates' }),
  ).toHaveCount(0)
  expect(checks).toEqual([{ playlistId: playlist.id }])
  expect(requests).toEqual([])
  await duplicates.getByRole('button', { name: 'Cancel' }).click()
  await expect(duplicates).toHaveCount(0)
  expect(requests).toEqual([])

  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  await picker
    .getByRole('searchbox', { name: 'Find a playlist' })
    .fill('morning comm')
  await picker.getByRole('button', { name: /Morning Commute/ }).click()
  await duplicates.getByRole('button', { name: 'Add again' }).click()
  await expect.poll(() => requests).toEqual([{ playlistId: playlist.id }])
  await expect(
    page.getByRole('link', {
      name: 'Queued. Open job: Add to Morning Commute',
    }),
  ).toBeVisible()
})

test('Add to another playlist excludes the imported playlist being viewed', async ({
  page,
  isMobile,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  await page.goto(`/playlists?mediaType=track&playlist=${playlist.id}`)
  const row = page
    .getByRole('table', { name: 'Playlist tracks' })
    .getByRole('row')
    .filter({ has: page.getByRole('link') })
    .first()
  if (!isMobile) await row.hover()
  await row
    .getByRole('button', { name: /^More actions for / })
    .click({ timeout: 5000 })
  await page.getByRole('menuitem', { name: 'Add to another playlist…' }).click()
  const picker = page.getByRole('dialog', { name: /Add .+ to a playlist/ })
  await picker
    .getByRole('searchbox', { name: 'Find a playlist' })
    .fill('morning comm')
  await expect(picker.getByText('No matching Spotify playlists.')).toBeVisible()
  await expect(
    picker.getByRole('button', { name: /Morning Commute/ }),
  ).toHaveCount(0)
})

test('the album header finds editable Spotify playlists and queues the selected addition', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const requests: Array<{ path: string; body: unknown }> = []
  const queuePath = `/api/v1/playlists/${playlist.id}/additions`
  const checks = await routeAlbumCheck(page, { total: 3, present: 0 })
  await page.route('**/api/v1/playlists/*/additions', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    expect(request.method()).toBe('POST')
    requests.push({ path, body: request.postDataJSON() })
    await route.fulfill({
      status: 202,
      json: {
        statusCode: 202,
        message: 'Accepted',
        data: PlaylistAlbumAdditionSchema.parse({
          playlistId: playlist.id,
          albumId,
          job: {
            jobId: 'preview-album-playlist-addition',
            status: 'queued',
            errorMessage: null,
            finishedAt: null,
          },
        }),
      },
    })
  })

  await page.goto(albumPath)
  const picker = await openAlbumPlaylistPicker(page)
  const search = picker.getByRole('searchbox', { name: 'Find a playlist' })
  await search.fill('rainy')
  await expect(
    picker.getByRole('button', { name: /Rainy Sundays/ }),
  ).toBeVisible()

  await search.fill('morning comm')
  const destination = picker.getByRole('button', { name: /Morning Commute/ })
  await expect(destination).toBeVisible()
  await expect(destination).toHaveAccessibleName(/Spotify/)

  const readOnlySearch = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      url.pathname === '/api/v1/playlists/browse-page' &&
      url.searchParams.get('name') === 'new finds'
    )
  })
  await search.fill('new finds')
  expect((await readOnlySearch).ok()).toBe(true)
  await expect(
    picker.getByText('No matching Spotify playlists.', { exact: true }),
  ).toBeVisible()
  await expect(picker.getByRole('button', { name: /New Finds/ })).toHaveCount(0)

  await search.fill('morning comm')
  expect(requests).toEqual([])
  await destination.click()
  // The album page can already list a seeded addition to this playlist, so
  // wait for the request and the result line rather than any "queued" text.
  await expect
    .poll(() => requests)
    .toEqual([{ path: queuePath, body: { albumId, duplicates: 'skip' } }])
  await expect(
    page.getByRole('link', {
      name: 'Queued. Open job: Add to Morning Commute',
    }),
  ).toBeVisible()
  expect(checks).toEqual([`${queuePath}/check?albumId=${albumId}`])
})

test('the album header warns about tracks a Spotify playlist already holds', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const requests: unknown[] = []
  await routeAlbumCheck(page, { total: 3, present: 2 })
  await page.route('**/api/v1/playlists/*/additions', async (route) => {
    requests.push(route.request().postDataJSON())
    await route.fulfill({
      status: 202,
      json: {
        statusCode: 202,
        message: 'Accepted',
        data: PlaylistAlbumAdditionSchema.parse({
          playlistId: playlist.id,
          albumId,
          job: {
            jobId: 'preview-album-playlist-addition',
            status: 'queued',
            errorMessage: null,
            finishedAt: null,
          },
        }),
      },
    })
  })

  await page.goto(albumPath)
  const picker = await openAlbumPlaylistPicker(page)
  await picker
    .getByRole('searchbox', { name: 'Find a playlist' })
    .fill('morning comm')
  await picker.getByRole('button', { name: /Morning Commute/ }).click()
  const duplicates = page.getByRole('dialog', {
    name: spotifyPlaylist,
    exact: true,
  })
  await expect(
    duplicates.getByText('2 of 3 tracks are already in this playlist.'),
  ).toBeVisible()
  await expect(
    duplicates.getByText('First Held · Preview Artist'),
  ).toBeVisible()
  expect(requests).toEqual([])
  await duplicates.getByRole('button', { name: 'Add again' }).click()
  await expect.poll(() => requests).toEqual([{ albumId, duplicates: 'again' }])
  await expect(
    page.getByRole('link', {
      name: 'Queued. Open job: Add to Morning Commute',
    }),
  ).toBeVisible()
})

test('an album without a stored track list counts the tracks found and offers Skip duplicates', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const requests: unknown[] = []
  await routeAlbumCheck(page, { total: null, present: 2 })
  await page.route('**/api/v1/playlists/*/additions', async (route) => {
    requests.push(route.request().postDataJSON())
    await route.fulfill({
      status: 202,
      json: {
        statusCode: 202,
        message: 'Accepted',
        data: PlaylistAlbumAdditionSchema.parse({
          playlistId: playlist.id,
          albumId,
          job: {
            jobId: 'preview-album-playlist-addition',
            status: 'queued',
            errorMessage: null,
            finishedAt: null,
          },
        }),
      },
    })
  })

  await page.goto(albumPath)
  const picker = await openAlbumPlaylistPicker(page)
  await picker
    .getByRole('searchbox', { name: 'Find a playlist' })
    .fill('morning comm')
  await picker.getByRole('button', { name: /Morning Commute/ }).click()
  const duplicates = page.getByRole('dialog', {
    name: spotifyPlaylist,
    exact: true,
  })
  await expect(
    duplicates.getByText('2 tracks are already in this playlist.'),
  ).toBeVisible()
  await duplicates.getByRole('button', { name: 'Skip duplicates' }).click()
  await expect.poll(() => requests).toEqual([{ albumId, duplicates: 'skip' }])
  await expect(
    page.getByRole('link', {
      name: 'Queued. Open job: Add to Morning Commute',
    }),
  ).toBeVisible()
})

test('the album header can still add to a library playlist and show duplicate choices', async ({
  page,
}) => {
  await page.goto(albumPath)
  const picker = await openAlbumPlaylistPicker(page)
  const search = picker.getByRole('searchbox', { name: 'Find a playlist' })
  const destination = picker.getByRole('button', { name: /Empty Shelf/ })
  await search.fill('empty shelf')
  const additionResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /^\/api\/v1\/library-playlists\/[^/]+\/entries$/.test(
        new URL(response.url()).pathname,
      ),
  )
  await destination.click()
  const response = await additionResponse
  expect(response.ok()).toBe(true)
  const { data } = await response.json()
  const addition = LibraryPlaylistEntryAdditionSchema.parse(data)
  try {
    expect(response.request().postDataJSON()).toEqual({
      selection: { ids: [albumId] },
      duplicates: 'skip',
    })
    await expect(
      page.getByText(`Added “${albumTitle}” to “Empty Shelf”.`),
    ).toBeVisible()

    await page.reload()
    await openAlbumPlaylistPicker(page)
    const recent = picker.getByRole('group', { name: 'Recently added to' })
    await expect(recent.getByRole('button').first()).toHaveAccessibleName(
      /Empty Shelf/,
    )
    await expect(destination).toHaveCount(1)
    await expect(destination).toHaveAccessibleName(/Already added/)
    await destination.click()
    const duplicates = page.getByRole('dialog', {
      name: 'Empty Shelf',
      exact: true,
    })
    await expect(
      duplicates.getByText(`“${albumTitle}” is already in this playlist.`),
    ).toBeVisible()
    await expect(
      duplicates.getByRole('button', { name: 'Add again' }),
    ).toBeEnabled()
    await duplicates.getByRole('button', { name: 'Cancel' }).click()
  } finally {
    const undone = await page.request.delete(
      `${response.url()}/batches/${encodeURIComponent(addition.batchId)}`,
      { headers: { origin: webOrigin } },
    )
    expect(undone.ok()).toBe(true)
  }
})
