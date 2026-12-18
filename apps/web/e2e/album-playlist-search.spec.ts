import { expect, test, type Page } from '@playwright/test'
import { BrowsePageSliceSchema } from '@repo/schemas/browse'
import {
  LibraryPlaylistEligibleInputSchema,
  LibraryPlaylistEligibleSchema,
  LibraryPlaylistEntryAdditionSchema,
  RecentPlaylistsSchema,
} from '@repo/schemas/library-playlists'
import { SpotifyAccountStatusSchema } from '@repo/schemas/spotify'
import { PendingAdditionResultSchema } from '@repo/schemas/playlist-sync'
import { SpotifyTrackSearchSchema } from '@repo/schemas/spotify-track-search'
import {
  PlaylistBrowsePageSchema,
  PlaylistDetailSchema,
  TrackDetailSchema,
  TrackListItemSchema,
} from '@repo/schemas/tracks'
import { selectRows, webOrigin } from './preview'

const albumId = 'pv-album-01'
const albumTitle = 'Harbour Lights'
const albumPath = `/albums/${albumId}`
const spotifyPlaylist = 'Morning Commute'

async function previewRecording(page: Page, trackId: string) {
  const response = await page.request.get(
    webOrigin + '/api/v1/tracks/' + trackId,
  )
  const track = TrackDetailSchema.parse((await response.json()).data)
  if (!track.spotifyTrackId) throw new Error('Preview track needs a Spotify ID')
  return track.spotifyTrackId
}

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

const stored = {
  outcome: 'added',
  added: 1,
  skipped: 0,
  repeated: 0,
  batchId: 'fixture-batch',
}

function reply(value: unknown) {
  return {
    json: {
      statusCode: 200,
      message: 'OK',
      data: PendingAdditionResultSchema.parse(value),
    },
  }
}

async function prepareSpotifyPlaylist(page: Page) {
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

test('groups pending additions, protects attempted rows and controls sync from the playlist', async ({
  page,
  isMobile,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const path = '/api/v1/playlists/' + playlist.id
  const response = await page.request.get(webOrigin + path + '?page=1&size=3')
  const saved = PlaylistDetailSchema.parse((await response.json()).data)
  const [entry] = saved.items.items
  if (entry?.kind !== 'track') throw new Error('Missing preview track')
  const ok = (data: unknown) => ({
    json: { statusCode: 200, message: 'OK', data },
  })
  let removed = false
  let syncing = false
  let stopped = false
  const jobId = 'fixture-playlist-sync'
  await page.route('**' + path + '?**', async (route) => {
    const items = [
      {
        ...entry,
        position: 1,
        pendingState: 'not-sent',
        pendingError: 'Check Spotify before retrying',
        pendingAdditionId: 'attempted',
        canRemoveAddition: false,
        track: { ...entry.track, title: 'Attempted fixture' },
      },
      ...(removed
        ? []
        : [
            {
              ...entry,
              position: 2,
              pendingState: 'pending',
              pendingAdditionId: 'waiting',
              canRemoveAddition: true,
              track: { ...entry.track, title: 'Waiting fixture' },
            },
          ]),
    ]
    const data = PlaylistDetailSchema.parse({
      ...saved,
      source: 'spotify',
      acceptsAdditions: true,
      publicSnapshot: false,
      presentation: 'tracks',
      spotifyUrl: 'https://open.spotify.com/playlist/1234567890ABCDEFGHIJKL',
      trackCount: items.length,
      sync: {
        ...saved.sync,
        syncable: true,
        publicImport: false,
        pendingAdditions: removed ? 0 : 1,
        job: syncing
          ? {
              jobId,
              status: 'running',
              provider: 'spotify',
              finishedAt: null,
              errorMessage: null,
            }
          : null,
      },
      items: {
        ...saved.items,
        page: 1,
        pageCount: 1,
        totalCount: items.length,
        pendingCount: removed ? 0 : 1,
        notSentCount: 1,
        attemptedNotSent: true,
        items,
      },
    })
    return route.fulfill(ok(data))
  })
  await page.route(
    '**' + path + '/pending-additions/waiting',
    async (route) => {
      expect(route.request().method()).toBe('DELETE')
      removed = true
      await route.fulfill(ok({ removed: 1, kept: 0 }))
    },
  )
  await page.route('**/api/v1/spotify/playlists/import', async (route) => {
    expect(route.request().method()).toBe('POST')
    syncing = true
    await route.fulfill(
      ok({ batchId: 'fixture', queued: 0, skipped: 1, warnings: [] }),
    )
  })
  await page.route('**/api/v1/scrape/jobs/cancel', async (route) => {
    expect(route.request().postData()).toContain(jobId)
    stopped = true
    syncing = false
    await route.fulfill(
      ok({
        cancelled: 1,
        skipped: 0,
        results: [{ jobId, status: 'cancelled' }],
      }),
    )
  })
  await page.goto('/playlists/' + playlist.id + '?view=table')
  for (const view of ['Grid', 'List', 'Table']) {
    await page
      .getByRole('button', { name: view + ' view', exact: true })
      .click()
    if (view === 'Table') {
      await expect(
        page.getByRole('row', {
          name: /Pending · 1 · sent with the next sync/,
        }),
      ).toBeVisible()
      await expect(
        page.getByRole('row', { name: /Not sent · 1 · attempted additions/ }),
      ).toBeVisible()
    } else {
      await expect(
        page.getByRole('heading', { name: 'Pending', exact: true }),
      ).toBeVisible()
      await expect(
        page.getByRole('heading', { name: 'Not sent', exact: true }),
      ).toBeVisible()
    }
    await expect(
      page.getByText(/5–10 min after the last addition/),
    ).toBeVisible()
    await expect(
      page.getByText(/attempted additions cannot be removed/),
    ).toBeVisible()
  }
  for (const label of ['Attempted fixture', 'Waiting fixture']) {
    const row = page.getByRole('row').filter({ hasText: label })
    if (!isMobile) await row.hover()
    await row.getByRole('button', { name: /^More actions for / }).click()
    const remove = page.getByRole('menuitem', {
      name: 'Remove from this playlist',
    })
    if (label === 'Attempted fixture') {
      await expect(remove).toHaveCount(0)
      await page.keyboard.press('Escape')
    } else await remove.click()
  }
  await expect(page.getByText('Waiting fixture', { exact: true })).toHaveCount(
    0,
  )
  expect(removed).toBe(true)
  await page.getByRole('tab', { name: 'Sources' }).click()
  await page.getByRole('button', { name: 'Sync now', exact: true }).click()
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page
    .getByRole('dialog', { name: 'Stop the sync job?' })
    .getByRole('button', { name: 'Stop', exact: true })
    .click()
  await expect.poll(() => stopped).toBe(true)
})

test('the bulk playlist picker searches editable Spotify playlists and submits the selected tracks together', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const additions: unknown[] = []
  await page.route(`**/api/v1/playlists/${playlist.id}/additions`, (route) => {
    additions.push(route.request().postDataJSON())
    return route.fulfill(reply({ ...stored, added: 2 }))
  })
  await page.goto('/tracks?view=table&groupRecordings=false')
  await selectRows(page, 2)
  const reviewed = page.waitForResponse((response) =>
    response.url().endsWith('/library-playlists/eligible'),
  )
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const { ids } = LibraryPlaylistEligibleSchema.parse(
    (await (await reviewed).json()).data,
  )
  expect(ids).toHaveLength(2)
  const picker = page.getByRole('dialog', {
    name: 'Add 2 tracks to a playlist',
  })
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .fill('morning comm')
  const destination = picker.getByRole('button', { name: /Morning Commute/ })
  await expect(destination).toHaveAccessibleName(/Spotify/)
  expect(additions).toEqual([])
  await destination.click()
  await expect(picker).toBeHidden()
  await expect(page.getByRole('link', { name: 'Open playlist' })).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Undo', exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: '2 selected', exact: true }),
  ).toHaveCount(0)
  expect(additions).toEqual([{ tracks: ids.map((trackId) => ({ trackId })) }])
})

test('a mixed Browse selection adds only the existing Spotify recording without a library write', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const trackId = 'track_3c533604ddc8e1666b42'
  const spotifyTrackId = await previewRecording(page, trackId)
  await page.route('**/api/v1/library-playlists/eligible', (route) => {
    const { ids, includeOutside } = LibraryPlaylistEligibleInputSchema.parse(
      route.request().postDataJSON(),
    )
    expect(includeOutside).toBe(true)
    expect(ids).toContain(trackId)
    const outsideIds = ids.filter((id) => id !== trackId)
    expect(outsideIds).toHaveLength(1)
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: { ids: [trackId], selectedIds: ids, outsideIds },
      },
    })
  })
  const additions: unknown[] = []
  await page.route(
    `**/api/v1/tracks/${trackId}/playlist-additions`,
    (route) => {
      additions.push(route.request().postDataJSON())
      return route.fulfill(reply({ ...stored, repeated: 0 }))
    },
  )
  let admissions = 0
  await page.route('**/api/v1/catalog/media/*/add', (route) => {
    admissions += 1
    return route.abort()
  })
  await page.goto('/tracks?view=table&groupRecordings=false&q=Hidden+Letter')
  const rows = page
    .getByRole('table', { name: 'Tracks', exact: true })
    .getByRole('row')
    .filter({ has: page.getByRole('checkbox', { name: /^Select row / }) })
  const selected = page.locator(`[data-workspace-href="/tracks/${trackId}"]`)
  await rows.filter({ has: selected }).first().getByRole('checkbox').check()
  await rows.filter({ hasNot: selected }).first().getByRole('checkbox').check()
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const picker = page.getByRole('dialog', {
    name: 'Add 2 tracks to a playlist',
    exact: true,
  })
  await expect(
    picker.getByText(
      'Spotify playlists use the 1 track already in the library.',
    ),
  ).toBeVisible()
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .fill('morning comm')
  await picker.getByRole('button', { name: /Morning Commute/ }).click()
  await expect(page.getByRole('link', { name: 'Open playlist' })).toBeVisible()
  expect(additions).toEqual([{ playlistId: playlist.id, spotifyTrackId }])
  expect(admissions).toBe(0)
  await page.unrouteAll({ behavior: 'wait' })
})

test('recent playlists keep names and folder paths inside separate rows', async ({
  page,
}) => {
  await prepareSpotifyPlaylist(page)
  const names = [
    'First mix',
    'Quiet rotation',
    'A playlist name that extends well beyond the width of the picker',
  ]
  const folders = [
    'Mixes',
    'Late night',
    'A long nested folder path that exceeds the width of the picker',
  ]
  await page.route('**/api/v1/library-playlists/recent?*', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          items: names.map((name, index) => ({
            source: 'spotify',
            playlist: { id: 'fixture' + index, name },
          })),
        },
      },
    }),
  )
  await page.route('**/api/v1/library-playlists/folders?*', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          folders: folders.map((name, index) => ({
            name,
            id: 'folder' + index,
            parentId: index ? 'folder0' : null,
            library: 'tracks',
            updatedAt: '2026-10-01T00:00:00.000Z',
          })),
          members: [1, 0, 2].map((number, index) => ({
            origin: 'imported',
            playlistId: 'fixture' + index,
            folderId: 'folder' + number,
          })),
        },
      },
    }),
  )
  await page.goto('/tracks/track_3c533604ddc8e1666b42')
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const recent = page.getByRole('group', { name: 'Recently added to' })
  await expect(
    recent.getByText('Mixes / Late night', { exact: true }),
  ).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => {}))
  const rows = recent.getByRole('button')
  await expect(rows).toHaveCount(names.length)
  for (const row of await rows.all()) {
    const spacing = await row.evaluate((button) => {
      const rect = button.getBoundingClientRect()
      const title = button
        .querySelector('.ds-truncate')
        ?.getBoundingClientRect()
      const path = button.querySelector('.ds-row-by')?.getBoundingClientRect()
      const hint = button.querySelector('.ds-muted')?.getBoundingClientRect()
      if (!title || !path || !hint)
        throw new Error('Missing playlist, path or service')
      return {
        top: title.top - rect.top,
        bottom: rect.bottom - path.bottom,
        gap: path.top - title.bottom,
        hint: hint.left - Math.max(path.right, title.right),
      }
    })
    expect(spacing.top).toBeGreaterThan(0)
    expect(spacing.bottom).toBeGreaterThan(0)
    expect(spacing.gap).toBeGreaterThanOrEqual(0)
    expect(spacing.hint).toBeGreaterThan(0)
  }
})

test('the track header searches imported playlists and stores only that track with Undo', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const trackId = 'track_3c533604ddc8e1666b42'
  const spotifyTrackId = await previewRecording(page, trackId)
  const requests: unknown[] = []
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
      const input = request.postDataJSON()

      requests.push(input)
      await route.fulfill(reply({ ...stored, repeated: 0 }))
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
  const search = picker.getByRole('searchbox', {
    name: 'Find a playlist or folder',
  })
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
  await expect(page.getByRole('link', { name: 'Open playlist' })).toBeVisible()
  await page.route(
    `**/api/v1/playlists/${playlist.id}/pending-additions/batches/fixture-batch`,
    async (route) => {
      expect(route.request().method()).toBe('DELETE')
      await route.fulfill({
        json: { statusCode: 200, message: 'OK', data: { removed: 1, kept: 0 } },
      })
    },
  )
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByText(/^Undone:/)).toBeVisible()
  expect(requests).toEqual([{ playlistId: playlist.id, spotifyTrackId }])
})

async function prepareTrackPlaylistMatch(
  page: Page,
  detailUnavailable = false,
) {
  const playlist = await prepareSpotifyPlaylist(page)
  const trackId = 'track_3c533604ddc8e1666b42'
  const endpoint = `/api/v1/tracks/${trackId}`
  const matchEndpoint = `/api/v1/spotify/tracks/search/${trackId}`
  const response = await page.request.get(webOrigin + endpoint)
  expect(response.ok()).toBe(true)
  const track = TrackDetailSchema.parse((await response.json()).data)
  const spotifyTrackId = track.spotifyTrackId
  if (!spotifyTrackId) throw new Error('Preview track needs a Spotify ID')
  const noRecording = TrackDetailSchema.parse({
    ...track,
    spotifyTrackId: null,
    playbackSpotifyTrackId: undefined,
    spotifyAlternate: undefined,
    spotifyMatch: 'unmatched',
  })
  let matched = false
  await page.route(`**${endpoint}`, (route) => {
    if (detailUnavailable)
      return route.fulfill({
        status: 503,
        json: { statusCode: 503, message: 'Fixture detail unavailable' },
      })
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: matched ? track : noRecording,
      },
    })
  })
  const searchId = 'fixture-track-recovery'
  await page.route(`**${matchEndpoint}`, (route) => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: SpotifyTrackSearchSchema.parse({
          job: null,
          query: '',
          candidates: [],
          interactiveResults: [
            {
              searchId,
              query: track.title,
              searchedAt: '2026-01-03T00:00:00.000Z',
              candidates: [
                {
                  spotifyTrackId,
                  title: track.title,
                  artists: track.artists,
                  albumName: track.albumName,
                  spotifyAlbumId: track.spotifyAlbumId,
                  durationSec: track.durationSec,
                  artworkUrl: null,
                  isrc: track.isrc,
                  spotifyUrl: `https://open.spotify.com/track/${spotifyTrackId}`,
                },
              ],
            },
          ],
        }),
      },
    })
  })
  await page.route(`**${matchEndpoint}/accept`, (route) => {
    expect(route.request().postDataJSON()).toEqual({ searchId, spotifyTrackId })
    matched = true
    return route.fulfill({
      json: { statusCode: 200, message: 'OK', data: { targetId: trackId } },
    })
  })
  const added: unknown[] = []
  await page.route(`**${endpoint}/playlist-additions`, (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    added.push(route.request().postDataJSON())
    return route.fulfill(reply({ ...stored, repeated: 0 }))
  })
  const picker = page.getByRole('dialog', { name: /Add .+ to a playlist/ })
  const search = picker.getByRole('searchbox', {
    name: 'Find a playlist or folder',
  })
  const dialog = page.getByRole('dialog', { name: 'Spotify track search' })

  async function reviewMatch(isMobile: boolean) {
    await expect(search).toBeVisible()
    await expect(isMobile ? picker : search).toBeFocused()
    await expect(
      picker.getByText('This track has no Spotify recording to add.'),
    ).toBeVisible()
    await search.fill('morning comm')
    await expect(picker.getByText('No editable playlists match.')).toBeVisible()
    await expect(
      picker.getByRole('button', { name: /Morning Commute/ }),
    ).toHaveCount(0)
    await search.fill('road trip')
    await expect(
      picker.getByRole('button', { name: /Road Trip/ }),
    ).toBeVisible()
    await picker.getByRole('button', { name: 'Match to Spotify' }).click()
    await expect(picker).toBeHidden()
    await expect(dialog).toBeVisible()
    await dialog
      .getByRole('button', {
        name: `Review ${track.title}${track.albumName ? ` from ${track.albumName}` : ''}`,
      })
      .click()
    await expect(
      dialog.getByRole('button', { name: 'Confirm Spotify match' }),
    ).toBeVisible()
    expect(added).toEqual([])
  }

  async function addToSpotify() {
    await expect(
      picker.getByRole('region', { name: 'Playlists' }),
    ).toBeVisible()
    await search.fill('morning comm')
    await picker.getByRole('button', { name: /Morning Commute/ }).click()
    await expect(
      page.getByRole('link', { name: 'Open playlist' }),
    ).toBeVisible()
    expect(added).toEqual([{ playlistId: playlist.id, spotifyTrackId }])
  }

  return {
    track,
    picker,
    dialog,
    reviewMatch,
    addToSpotify,
    get matched() {
      return matched
    },
    get browseTrack() {
      return matched ? track : noRecording
    },
    restoreDetail() {
      detailUnavailable = false
    },
  }
}

test('a track with no eligible recording offers library playlists from both detail actions', async ({
  page,
  isMobile,
}) => {
  const match = await prepareTrackPlaylistMatch(page)
  const { track, dialog, reviewMatch } = match
  await page.goto(`/tracks/${track.id}`)
  const header = page.locator('.ds-detail-head')
  const headerButton = header.getByRole('button', {
    name: 'Add to playlist',
    exact: true,
  })
  await headerButton.click()
  await reviewMatch(isMobile)
  await dialog
    .getByRole('button', { name: 'Close Spotify track search' })
    .click()
  await expect(dialog).toBeHidden()
  expect(match.matched).toBe(false)
  await header
    .getByRole('button', { name: 'More actions', exact: true })
    .click()
  await page
    .getByRole('menuitem', { name: 'Add to playlist…', exact: true })
    .click()
  await reviewMatch(isMobile)
  await dialog.getByRole('button', { name: 'Confirm Spotify match' }).click()
  await expect(dialog).toBeHidden()
  expect(match.matched).toBe(true)
  await expect(page).toHaveURL(`${webOrigin}/tracks/${track.id}`)
  await expect(
    header.getByRole('button', { name: `Match ${track.title} to Spotify` }),
  ).toHaveCount(0)
  await headerButton.click()
  await match.addToSpotify()
})

for (const entry of ['More menu', 'single selection']) {
  test(`Tracks Browse recovers an ineligible recording from its ${entry}`, async ({
    page,
    isMobile,
  }) => {
    const match = await prepareTrackPlaylistMatch(
      page,
      entry === 'single selection',
    )
    const { track, dialog, reviewMatch } = match
    const browsePage = BrowsePageSliceSchema(TrackListItemSchema)
    await page.route('**/api/v1/tracks/browse-page?*', async (route) => {
      const response = await route.fetch()
      const { data } = await response.json()
      const parsed = browsePage.parse(data)
      await route.fulfill({
        response,
        json: {
          statusCode: 200,
          message: 'OK',
          data: {
            ...parsed,
            items: parsed.items.map((item) =>
              item.id === track.id ? match.browseTrack : item,
            ),
          },
        },
      })
    })
    await page.goto(
      `/tracks?${new URLSearchParams({ view: 'table', groupRecordings: 'false', q: track.title })}`,
    )
    const row = page
      .getByRole('table', { name: 'Tracks', exact: true })
      .getByRole('row')
      .filter({
        has: page.locator(`[data-workspace-href="/tracks/${track.id}"]`),
      })
      .first()
    const more = row.getByRole('button', {
      name: `More actions for ${track.title}`,
      exact: true,
    })
    const selection = page.locator('.ds-selection-footer')
    const selectedAdd = selection.getByRole('button', {
      name: 'Add to playlist',
      exact: true,
    })
    if (entry === 'single selection') await row.getByRole('checkbox').check()
    async function openPicker() {
      if (entry === 'More menu') {
        if (!isMobile) await row.hover()
        await more.click()
        await page
          .getByRole('menuitem', { name: 'Add to playlist…', exact: true })
          .click()
      } else await selectedAdd.click()
    }
    await openPicker()
    if (entry === 'single selection') {
      await expect(
        match.picker.getByText(
          'Could not check this track’s Spotify recording.',
        ),
      ).toBeVisible()
      await expect(
        match.picker.getByText('Spotify playlists', { exact: true }),
      ).toHaveCount(0)
      await expect(
        match.picker.getByRole('button', { name: /Road Trip/ }),
      ).toBeVisible()
      match.restoreDetail()
      await match.picker
        .getByRole('button', { name: 'Retry', exact: true })
        .click()
    }
    await reviewMatch(isMobile)
    await dialog.getByRole('button', { name: 'Confirm Spotify match' }).click()
    await expect(dialog).toBeHidden()
    expect(match.matched).toBe(true)
    await expect(entry === 'More menu' ? more : selectedAdd).toBeFocused()
    if (entry === 'More menu') {
      await expect(
        row.getByRole('button', {
          name: `Play ${track.title}: No Spotify recording is available.`,
        }),
      ).toHaveCount(0)
      await expect(more).toBeFocused()
    }
    await openPicker()
    await match.addToSpotify()
    await page.unrouteAll({ behavior: 'wait' })
  })
}

test('the track header asks before adding a track a Spotify playlist already holds', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const trackId = 'track_3c533604ddc8e1666b42'
  const spotifyTrackId = await previewRecording(page, trackId)
  const requests: unknown[] = []
  const checks: unknown[] = []
  await page.route(
    `**/api/v1/tracks/${trackId}/playlist-additions`,
    async (route) => {
      const request = route.request()
      if (request.method() !== 'POST') return route.continue()
      const input = request.postDataJSON()
      if (!input.duplicates) {
        checks.push(input)
        return route.fulfill(
          reply({
            outcome: 'ask',
            check: {
              total: 1,
              present: 1,
              sample: [
                { id: 'held-track', title: 'Held Track', creator: null },
              ],
            },
          }),
        )
      }
      requests.push(input)
      await route.fulfill(reply({ ...stored, repeated: 1 }))
    },
  )
  await page.goto(`/tracks/${trackId}`)
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const picker = page.getByRole('dialog', { name: /Add .+ to a playlist/ })
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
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
  expect(checks).toEqual([{ playlistId: playlist.id, spotifyTrackId }])
  expect(requests).toEqual([])
  await duplicates.getByRole('button', { name: 'Cancel' }).click()
  await expect(duplicates).toHaveCount(0)
  expect(requests).toEqual([])

  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .fill('morning comm')
  await picker.getByRole('button', { name: /Morning Commute/ }).click()
  await duplicates.getByRole('button', { name: 'Add again' }).click()
  await expect
    .poll(() => requests)
    .toEqual([{ playlistId: playlist.id, spotifyTrackId, duplicates: 'again' }])
  await expect(page.getByRole('link', { name: 'Open playlist' })).toBeVisible()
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
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .fill('morning comm')
  await expect(picker.getByText('No editable playlists match.')).toBeVisible()
  await expect(
    picker.getByRole('button', { name: /Morning Commute/ }),
  ).toHaveCount(0)
})

test('Skip duplicates reports a held album without offering Undo', async ({
  page,
}) => {
  await prepareSpotifyPlaylist(page)
  await page.route('**/api/v1/playlists/*/additions', async (route) => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({ albumId })
    await route.fulfill(reply({ ...stored, added: 0, skipped: 3 }))
  })
  await page.goto(albumPath)
  const picker = await openAlbumPlaylistPicker(page)
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .fill('morning comm')
  await picker.getByRole('button', { name: /Morning Commute/ }).click()
  await expect(
    page.getByText('3 tracks already in “Morning Commute”. Skipped 3.'),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Undo', exact: true }),
  ).toHaveCount(0)
})

test('the album header finds editable Spotify playlists and stores the selected addition', async ({
  page,
}) => {
  const playlist = await prepareSpotifyPlaylist(page)
  const requests: Array<{ path: string; body: unknown }> = []
  const queuePath = `/api/v1/playlists/${playlist.id}/additions`
  await page.route('**/api/v1/playlists/*/additions', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    expect(request.method()).toBe('POST')
    requests.push({ path, body: request.postDataJSON() })
    await route.fulfill(reply({ ...stored, added: 3 }))
  })

  await page.goto(albumPath)
  const picker = await openAlbumPlaylistPicker(page)
  const search = picker.getByRole('searchbox', {
    name: 'Find a playlist or folder',
  })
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
    picker.getByText('No editable playlists match.', { exact: true }),
  ).toBeVisible()
  await expect(picker.getByRole('button', { name: /New Finds/ })).toHaveCount(0)

  await search.fill('morning comm')
  expect(requests).toEqual([])
  await destination.click()
  await expect
    .poll(() => requests)
    .toEqual([{ path: queuePath, body: { albumId } }])
  await expect(page.getByRole('link', { name: 'Open playlist' })).toBeVisible()
  await expect(
    page.getByText('Added 3 tracks to “Morning Commute”.'),
  ).toBeVisible()
  await page.route(
    `**/api/v1/playlists/${playlist.id}/pending-additions/batches/fixture-batch`,
    (route) =>
      route.fulfill({
        json: { statusCode: 200, message: 'OK', data: { removed: 1, kept: 2 } },
      }),
  )
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(
    page.getByText('Removed 1. Sync already processed 2.'),
  ).toBeVisible()
})

test('the album header warns about tracks a Spotify playlist already holds', async ({
  page,
}) => {
  await prepareSpotifyPlaylist(page)
  const requests: unknown[] = []
  await page.route('**/api/v1/playlists/*/additions', async (route) => {
    const input = route.request().postDataJSON()
    if (!input.duplicates) {
      expect(input).toEqual({ albumId })
      return route.fulfill(
        reply({
          outcome: 'ask',
          check: {
            total: 3,
            present: 2,
            sample: [
              { id: 'held-1', title: 'First Held', creator: 'Preview Artist' },
              { id: 'held-2', title: 'Second Held', creator: 'Preview Artist' },
            ],
          },
        }),
      )
    }
    requests.push(input)
    await route.fulfill(reply({ ...stored, added: 3, repeated: 2 }))
  })

  await page.goto(albumPath)
  const picker = await openAlbumPlaylistPicker(page)
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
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
  await expect(page.getByRole('link', { name: 'Open playlist' })).toBeVisible()
})

test('an album without a stored track list counts the tracks found and offers Skip duplicates', async ({
  page,
}) => {
  await prepareSpotifyPlaylist(page)
  const requests: unknown[] = []
  await page.route('**/api/v1/playlists/*/additions', async (route) => {
    const input = route.request().postDataJSON()
    if (!input.duplicates) {
      expect(input).toEqual({ albumId })
      return route.fulfill(
        reply({
          outcome: 'ask',
          check: {
            total: null,
            present: 2,
            sample: [
              { id: 'held-1', title: 'First Held', creator: 'Preview Artist' },
              { id: 'held-2', title: 'Second Held', creator: 'Preview Artist' },
            ],
          },
        }),
      )
    }
    requests.push(input)
    await route.fulfill(reply({ ...stored, unlistedAlbum: true }))
  })

  await page.goto(albumPath)
  const picker = await openAlbumPlaylistPicker(page)
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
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
  await expect(page.getByRole('link', { name: 'Open playlist' })).toBeVisible()
})

test('the album header can still add to a library playlist and show duplicate choices', async ({
  page,
}) => {
  await page.goto(albumPath)
  const picker = await openAlbumPlaylistPicker(page)
  const search = picker.getByRole('searchbox', {
    name: 'Find a playlist or folder',
  })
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
