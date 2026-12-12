import { expect, test } from '@playwright/test'
import { ProviderSearchOpenInputSchema } from '@repo/schemas/provider-search'
import { createHash } from 'node:crypto'
import { openRowMore } from './row-actions'

test('Spotify result credits and releases open details and return to the search', async ({
  page,
  isMobile,
}) => {
  const artist = 'Mira Kestrel'
  const album = 'Harbour Lights'
  const artistId =
    'artist_' +
    createHash('sha1').update(artist.toLowerCase()).digest('hex').slice(0, 20)
  const spotifyArtist = 'A'.repeat(22)
  const spotifyAlbum = 'B'.repeat(22)
  const spotifyTrack = 'T'.repeat(22)
  const track = 'Search link fixture'
  const snapshotId = 'fixture-spotify-search'
  const attempted: string[] = []
  const opened: string[] = []
  page.on('requestfinished', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/search/provider/open') {
      const ref = ProviderSearchOpenInputSchema.parse(request.postDataJSON())
      opened.push(ref.kind)
    }
  })
  await page.route('**/api/v1/search/provider', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          provider: 'spotify',
          query: track,
          status: 'ok',
          cached: true,
          retryAt: null,
          snapshotId,
          results: [
            {
              kind: 'track',
              id: spotifyTrack,
              title: track,
              url: `https://open.spotify.com/track/${spotifyTrack}`,
              artists: [artist],
              artistCredits: [{ name: artist, id: spotifyArtist }],
              albumName: album,
              albumId: spotifyAlbum,
              artworkUrl: null,
            },
          ],
        },
      },
    }),
  )
  await page.route('**/api/v1/search/provider/open', async (route) => {
    const ref = ProviderSearchOpenInputSchema.parse(
      route.request().postDataJSON(),
    )
    expect(ref.snapshotId).toBe(snapshotId)
    expect(ref.spotifyId).toBe(
      ref.kind === 'artist' ? spotifyArtist : spotifyAlbum,
    )
    attempted.push(ref.kind)
    await route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          kind: ref.kind,
          id: ref.kind === 'artist' ? artistId : 'pv-album-01',
        },
      },
    })
  })
  await page.goto(
    '/search?' + new URLSearchParams({ q: track, providers: 'spotify' }),
  )
  const row = page
    .locator('.ds-row')
    .filter({ has: page.getByRole('link', { name: track, exact: true }) })
  await expect(row).toBeVisible()
  expect(attempted).toEqual([])
  for (const name of [artist, album]) {
    await row.getByRole('link', { name, exact: true }).click()
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    await page.goBack()
    await expect(row).toBeVisible()
    await expect(
      page.getByRole('searchbox', { name: 'Search everything' }),
    ).toHaveValue(track)
  }
  expect(opened).toEqual(['artist', 'album'])
  const destination = `https://open.spotify.com/search/${encodeURIComponent(`${track} ${artist}`)}`
  await expect(
    row.getByRole('link', { name: track, exact: true }),
  ).toHaveAttribute('href', destination)
  const commands: string[] = []
  page.on('request', (request) => {
    if (
      request.method() !== 'GET' &&
      /\/player\/(play|next|queue|pause)/.test(request.url())
    )
      commands.push(request.method())
  })
  await page
    .context()
    .route('https://open.spotify.com/**', (route) =>
      route.fulfill({ body: 'Spotify search' }),
    )
  const direct = row.getByRole('link', { name: /Open on Spotify/ })
  const shortcut = isMobile
    ? (await openRowMore(row)).getByRole('menuitem', {
        name: 'Open on Spotify',
        exact: true,
      })
    : direct
  if (isMobile) await expect(direct).toHaveCount(0)
  else await row.hover()
  await expect(shortcut).toHaveAttribute('href', destination)
  const openedTab = page.waitForEvent('popup')
  await shortcut.click()
  const tab = await openedTab
  try {
    await expect(tab).toHaveURL(destination)
  } finally {
    await tab.close()
  }
  expect(commands).toEqual([])
})
