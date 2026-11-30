import { expect, test, type Page } from '@playwright/test'
import { LibraryPlaylistEntryAdditionSchema } from '@repo/schemas/library-playlists'
import { SpotifyAccountStatusSchema } from '@repo/schemas/spotify'
import {
  PlaylistAlbumAdditionSchema,
  PlaylistBrowsePageSchema,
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

test('the album header finds editable Spotify playlists and queues the selected addition', async ({
  page,
}) => {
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
  const requests: Array<{ path: string; body: unknown }> = []
  const queuePath = `/api/v1/playlists/${playlist.id}/additions`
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
  await expect(
    page.getByText(/queued.*Morning Commute|Morning Commute.*queued/i),
  ).toBeVisible()
  expect(requests).toEqual([{ path: queuePath, body: { albumId } }])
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

    await openAlbumPlaylistPicker(page)
    await search.fill('empty shelf')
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
