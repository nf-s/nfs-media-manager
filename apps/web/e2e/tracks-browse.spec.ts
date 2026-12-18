import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { ArtistDetailSchema } from '@repo/schemas/creators'
import {
  LibraryPlaylistCreatedSchema,
  LibraryPlaylistEntriesPageSchema,
  LibraryPlaylistEntryAdditionSchema,
} from '@repo/schemas/library-playlists'
import { AlbumDetailSchema } from '@repo/schemas/media'
import { ManualMediaAddResultSchema } from '@repo/schemas/manual-add'
import { TrackListItemSchema } from '@repo/schemas/tracks'
import { TidalSimilarSchema } from '@repo/schemas/tidal'
import {
  PlaybackCatalogInputSchema,
  PlaybackCatalogResultSchema,
} from '@repo/schemas/playback'
import {
  apiOrigin,
  applyFieldFilter,
  readCount,
  selectRows,
  urlFilters,
  webOrigin,
} from './preview'
import { browseRow } from './browse-range-table'

const filteredCount = /^[\d,]+ of [\d,]+ tracks$/

test('Similar to uses saved TIDAL and Last.fm results in Tracks Browse', async ({
  page,
}) => {
  const seed = 'track_3c533604ddc8e1666b42'
  const providerReads = new Set<string>()
  const providerWrites: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (!/\/api\/v1\/(?:lastfm|tidal|scrape)\//.test(url.pathname)) return
    if (request.method() !== 'GET') providerWrites.push(url.pathname)
    if (url.pathname.endsWith(`/similar/tracks/${seed}`))
      providerReads.add(`${request.method()} ${url.pathname}${url.search}`)
  })
  await page.goto('/tracks?view=table')
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill('Hidden Letter')
  const menu = page.getByRole('listbox', { name: 'Filter suggestions' })
  const title = menu
    .getByRole('option', { name: /^Hidden Letter/ })
    .and(page.locator(`[data-workspace-href="/tracks/${seed}"]`))
  const similar = menu
    .getByRole('option', { name: /^Similar to Hidden Letter/ })
    .and(page.locator(`[data-workspace-href*="similarTo=${seed}"]`))
  await expect(title).toBeVisible()
  await title.click()
  await expect(
    page.getByRole('tab', { name: 'Similar', exact: true }),
  ).toBeVisible()
  await page.goBack()
  await expect(
    page.getByRole('tab', { name: 'Similar', exact: true }),
  ).toHaveCount(0)

  await search.clear()
  await search.fill('Hidden Letter')
  await similar.click()
  await expect(page).toHaveURL(new RegExp(`similarTo=${seed}`))
  await search.press('Escape')
  const results = page.getByRole('region', { name: 'tracks table' })
  await expect(
    results.getByText('Northbound Echo', { exact: true }),
  ).toBeVisible()
  await expect(
    results.getByText('Paper Lanterns', { exact: true }),
  ).toBeVisible()
  expect(providerReads).toEqual(
    new Set([
      `GET /api/v1/tidal/similar/tracks/${seed}?browse=true`,
      `GET /api/v1/lastfm/similar/tracks/${seed}?browse=true`,
    ]),
  )
  await page
    .getByRole('button', { name: 'Similar to Hidden Letter', exact: true })
    .click()
  await expect(
    page.getByRole('tab', { name: 'Similar', exact: true }),
  ).toHaveAttribute('aria-selected', 'true')
  expect(providerWrites).toEqual([])
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`similarTo=${seed}`))
  await expect(
    page.getByRole('tab', { name: 'Similar', exact: true }),
  ).toHaveCount(0)

  for (const { label, view } of [
    { label: 'List view', view: 'list' },
    { label: 'Grid view', view: 'grid' },
  ]) {
    await page.getByRole('button', { name: label, exact: true }).click()
    await expect(
      page
        .getByRole('region', { name: `tracks ${view}` })
        .getByText('Paper Lanterns', { exact: true }),
    ).toBeVisible()
  }
  await page.getByRole('button', { name: 'Table view', exact: true }).click()

  await search.fill('Ferry Lights')
  await search.press('Enter')
  await expect(results.getByText('Ferry Lights', { exact: true })).toBeVisible()
  await expect(
    results.getByText('Paper Lanterns', { exact: true }),
  ).toHaveCount(0)
  const reloadedSources = ['tidal', 'lastfm'].map((source) =>
    page.waitForResponse(
      (answer) => {
        const url = new URL(answer.url())
        return (
          url.pathname === `/api/v1/${source}/similar/tracks/${seed}` &&
          url.searchParams.get('browse') === 'true'
        )
      },
      { timeout: 60_000 },
    ),
  )
  await page.reload({ waitUntil: 'domcontentloaded' })
  for (const response of await Promise.all(reloadedSources))
    expect(response.ok()).toBe(true)
  await expect(results.getByText('Ferry Lights', { exact: true })).toBeVisible()
  await expect(
    results.getByText('Paper Lanterns', { exact: true }),
  ).toHaveCount(0)

  const removeSeed = page
    .getByRole('button', { name: 'Remove Similar to filter' })
    .and(page.locator(':visible'))
  if (!(await removeSeed.isVisible()))
    await page.getByRole('button', { name: /^Filters/ }).click()
  await removeSeed.click()
  await expect(page).not.toHaveURL(/similarTo=/)
  await expect(page).toHaveURL(/q=Ferry\+Lights/)
  expect(providerWrites).toEqual([])
})

test('Similar to a track without saved recommendations stays a read', async ({
  page,
}) => {
  const providerWrites: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (
      request.method() !== 'GET' &&
      /\/api\/v1\/(?:lastfm|tidal|scrape)\//.test(path)
    )
      providerWrites.push(path)
  })
  await page.goto('/tracks?view=table')
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill('Hidden Letter')
  await page
    .getByRole('option', { name: /^Similar to Hidden Letter/ })
    .and(
      page.locator(
        ':not([data-workspace-href*="similarTo=track_3c533604ddc8e1666b42"])',
      ),
    )
    .first()
    .click()
  await expect(
    page.getByText('No saved similar tracks', { exact: true }),
  ).toBeVisible()
  expect(providerWrites).toEqual([])
})

test('Similar to keeps one provider’s saved results when the other read fails', async ({
  page,
}) => {
  const seed = 'track_3c533604ddc8e1666b42'
  const lastfm = `**/api/v1/lastfm/similar/tracks/${seed}?browse=true`
  await page.route(lastfm, (route) =>
    route.fulfill({ status: 503, json: { statusCode: 503 } }),
  )
  await page.goto(`/tracks?view=table&similarTo=${seed}`)
  const results = page.getByRole('region', { name: 'tracks table' })
  await expect(
    results.getByText('Northbound Echo', { exact: true }),
  ).toBeVisible()
  await expect(page.getByText('Could not load tracks.')).toBeVisible()
  await page.unroute(lastfm)
  const retry = page.waitForResponse((answer) => {
    const url = new URL(answer.url())
    return (
      url.pathname === `/api/v1/lastfm/similar/tracks/${seed}` &&
      url.searchParams.get('browse') === 'true'
    )
  })
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  expect((await retry).ok()).toBe(true)
  await expect(
    results.getByText('Paper Lanterns', { exact: true }),
  ).toBeVisible()
  await expect(page.getByText('Could not load tracks.')).toHaveCount(0)
})

test('Similar to respects the artist and source scopes in Tracks', async ({
  page,
}) => {
  const seed = 'track_3c533604ddc8e1666b42'
  const browse = `/tracks?view=table&similarTo=${seed}`
  const response = await page.request.get(
    `${webOrigin}/api/v1/tidal/similar/tracks/${seed}?browse=true`,
  )
  const { items } = TidalSimilarSchema.parse((await response.json()).data)
  const artist = items.find(({ title }) => title === 'Northbound Echo')?.track
    ?.artistCredits?.[0]?.id
  if (!artist) throw new Error('Missing synthetic recommendation artist')
  const results = page.getByRole('region', { name: 'tracks table' })
  const paperLanterns = results.getByText('Paper Lanterns', { exact: true })
  await page.goto(`${browse}&creatorId=${encodeURIComponent(artist)}`)
  await expect(
    results.getByText('Northbound Echo', { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Remove artist filter' }),
  ).toBeVisible()
  await expect(paperLanterns).toHaveCount(0)

  await page.goto(
    `${browse}&libraryScope=outside&discoverySources=spotify-catalog-search`,
  )
  await expect(
    page.getByRole('button', {
      name: 'Remove discovery source Spotify search',
    }),
  ).toBeVisible()
  await expect(page.getByText('No tracks match', { exact: true })).toBeVisible()
  await page
    .getByRole('button', { name: 'Remove discovery source Spotify search' })
    .click()
  await expect(paperLanterns).toBeVisible()

  const eligibleRead = page.waitForResponse((answer) => {
    const url = new URL(answer.url())
    return (
      url.pathname.endsWith(`/lastfm/similar/tracks/${seed}`) &&
      url.searchParams.get('eligibleOnly') === 'true'
    )
  })
  await page.goto(`${browse}&eligibleOnly=true`)
  expect((await eligibleRead).ok()).toBe(true)
  const removeEligible = page.getByRole('button', {
    name: 'Remove Eligible for at least one source filter',
  })
  await expect(removeEligible).toBeVisible()
  await expect(paperLanterns).toHaveCount(0)
  await removeEligible.click()
  await expect(paperLanterns).toBeVisible()
})

for (const { sortBy, groupRecordings } of [
  { sortBy: 'dateAdded', groupRecordings: false },
  { sortBy: 'scrobbles', groupRecordings: true },
]) {
  test(`Tracks ${sortBy} rows appear while their count is held`, async ({
    page,
  }) => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const isQuery = (url: URL) =>
      url.searchParams.get('sortBy') === sortBy &&
      (url.searchParams.get('groupRecordings') === 'true') === groupRecordings
    await page.route('**/api/v1/tracks/browse-count?*', async (route) => {
      await held
      await route.continue()
    })
    const rowsResponse = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === '/api/v1/tracks/browse-page' && isQuery(url)
    })
    const countRequest = page.waitForRequest((request) =>
      new URL(request.url()).pathname.endsWith('/tracks/browse-count'),
    )
    try {
      await page.goto(
        `/tracks?view=table&sortBy=${sortBy}&direction=desc&groupRecordings=${groupRecordings}`,
      )
      expect((await rowsResponse).status()).toBe(200)
      await expect(
        page.locator('tbody tr td:not([colspan])').first(),
      ).toBeVisible()
      await countRequest
    } finally {
      release()
    }
    await expect(page.getByText(/^[\d,]+ tracks$/).first()).toBeVisible()
  })
}

test('Tracks heard shows the album and artist totals in Listening', async ({
  page,
}) => {
  const response = await page.request.get(
    `${webOrigin}/api/v1/albums/pv-album-01`,
  )
  const album = AlbumDetailSchema.parse((await response.json()).data)
  const artistId = album.credits.find(
    (credit) => credit.role === 'artist' && credit.id,
  )?.id
  if (!artistId || !album.tracks.length)
    throw new Error('Missing album or artist fixture')
  const heard = page.getByRole('progressbar', { name: 'Tracks heard' })
  await page.goto(`/albums/${album.id}?tab=listening`)
  await expect(heard).toBeVisible()
  await expect(heard).toHaveAttribute(
    'aria-valuemax',
    String(album.tracks.length),
  )
  await expect(heard).toHaveAttribute(
    'aria-valuenow',
    String(album.tracks.filter(({ track }) => track.scrobbles > 0).length),
  )

  const details = await page.request.get(
    `${webOrigin}/api/v1/artists/${artistId}?includeHistory=false`,
  )
  const artist = ArtistDetailSchema.parse((await details.json()).data)
  expect(artist.trackCount).toBeGreaterThan(0)
  await page.goto(`/artists/${artist.id}?tab=listening`)
  await expect(heard).toBeVisible()
  await expect(heard).toHaveAttribute(
    'aria-valuemax',
    String(artist.trackCount),
  )
  await expect(heard).toHaveAttribute(
    'aria-valuenow',
    String(artist.heardTrackCount),
  )
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true)
})

function syntheticTrack(index: number) {
  return TrackListItemSchema.parse({
    id: `synthetic-${index}`,
    mediaType: 'track',
    title: `Synthetic ${String(index).padStart(3, '0')}`,
    artworkUrl: null,
    releaseDate: null,
    artists: [],
    albumName: null,
    album: null,
    albumLinkStrategy: null,
    albumTags: [],
    playlists: [],
    durationSec: null,
    dateAdded: '2026-09-28T09:00:00.000Z',
    spotifyTrackId: null,
    spotifyMatch: 'unmatched',
    spotifyUrl: null,
    isrc: null,
    scrobbles: index === 100 ? 28 : 7,
    lastListenedAt: null,
  })
}

test('Share compares tracks across pages and keeps the filtered recording groups', async ({
  page,
}) => {
  const tracks = Array.from({ length: 101 }, (_, index) =>
    syntheticTrack(index),
  )
  const maxima: URLSearchParams[] = []
  await page.route('**/api/v1/tracks/browse-count?*', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: { totalCount: tracks.length, unfilteredCount: tracks.length },
      },
    }),
  )
  await page.route('**/api/v1/tracks/browse-page?*', (route) => {
    const params = new URL(route.request().url()).searchParams
    const size = Number(params.get('size'))
    const number = Number(params.get('page'))
    const most =
      params.get('sortBy') === 'scrobbles' && params.get('direction') === 'desc'
    if (most) maxima.push(params)
    const rows = most ? [...tracks].reverse() : tracks
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          page: number,
          size,
          items: rows.slice((number - 1) * size, number * size),
          hasMore: number * size < tracks.length,
        },
      },
    })
  })
  await page.goto(
    '/tracks?q=Synthetic&sortBy=title&direction=asc&groupRecordings=true&view=table',
  )
  const table = page.getByRole('table', { name: 'Tracks', exact: true })
  const share = table.getByRole('meter').first()
  await expect(share).toHaveAttribute(
    'aria-valuetext',
    '7 scrobbles, most played track 28',
  )
  await expect(share.locator('i')).toHaveAttribute('style', /width:\s*25%/)
  const added = table
    .getByRole('cell', { name: '28 Sep 2026', exact: true })
    .first()
  await expect(added).toBeVisible()
  const compact = await added.evaluate((cell) => ({
    fits: cell.scrollWidth <= cell.clientWidth + 1,
    row: cell.closest('tr')?.getBoundingClientRect().height,
    expected: parseFloat(getComputedStyle(cell).getPropertyValue('--ds-row')),
  }))
  expect(compact.fits).toBe(true)
  expect(compact.row).toBe(compact.expected)
  await page
    .getByRole('region', { name: 'tracks table' })
    .evaluate((element) => (element.scrollTop = element.scrollHeight))
  await expect(table.getByRole('meter').last()).toHaveAttribute(
    'aria-valuetext',
    '28 scrobbles, most played track 28',
  )
  expect(maxima).toHaveLength(1)
  expect(Object.fromEntries(maxima[0] ?? [])).toMatchObject({
    q: 'Synthetic',
    groupRecordings: 'true',
    size: '1',
    page: '1',
  })

  for (const view of ['grid', 'list']) {
    await page.goto(
      `/tracks?q=Synthetic&sortBy=scrobbles&direction=desc&groupRecordings=true&view=${view}&density=standard`,
    )
    const item = page
      .locator(
        view === 'grid'
          ? '.ds-card[data-item-index]'
          : '.ds-row[data-item-index]',
      )
      .first()
    await expect(item).toBeVisible()
    const meter = item.getByRole('meter')
    if (view === 'list' && (page.viewportSize()?.width ?? 0) <= 375) {
      await expect(meter).toBeHidden()
      continue
    }
    await expect(meter).toHaveAttribute(
      'aria-valuetext',
      '28 scrobbles, most played track 28',
    )
    const dimensions = await meter.evaluate((bar) => {
      const value = bar.closest('[data-meter]')
      const row = bar.closest('.ds-card, .ds-row')
      if (!value || !row) throw new Error('Missing meter container')
      const measure = () => {
        const { width, height } = row.getBoundingClientRect()
        return { width, height, text: row.textContent }
      }
      const covered = bar.getBoundingClientRect().width
      const available = value.getBoundingClientRect().width
      const withBar = measure()
      const next = bar.nextSibling
      bar.remove()
      value.removeAttribute('data-meter')
      const withoutBar = measure()
      value.setAttribute('data-meter', '')
      value.insertBefore(bar, next)
      return { covered, available, withBar, withoutBar }
    })
    expect(dimensions.covered).toBeGreaterThan(0)
    expect(dimensions.covered).toBe(dimensions.available)
    expect(dimensions.withBar).toEqual(dimensions.withoutBar)
  }
})

test('voice search shows microphone permission on the action and preserves the input', async ({
  page,
}) => {
  await page.route('**/api/v1/ai/status', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: { available: true, reason: null },
      },
    }),
  )
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: () => new Promise<MediaStream>(() => {}),
    })
  })
  await page.goto('/tracks')
  const input = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await input.fill('example request')
  await page.getByRole('button', { name: 'Record search', exact: true }).click()
  await expect(
    page.getByRole('button', { name: /Allow microphone access/ }),
  ).toBeVisible()
  await expect(input).toHaveValue('example request')
  await expect(
    page.getByText('Allow microphone access…', { exact: true }),
  ).toHaveCount(1)
  await page.getByRole('button', { name: 'Cancel recording' }).click()
})

test('Possible duplicates shows the server read without resizing its toggle', async ({
  page,
}) => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/v1/tracks/duplicates/count', (route) =>
    route.fulfill({
      json: { statusCode: 200, message: 'OK', data: { ready: true, count: 2 } },
    }),
  )
  await page.route('**/api/v1/tracks/duplicates/layout?*', async (route) => {
    await held
    await route.continue()
  })
  await page.goto('/tracks/matches')
  const toggle = page.getByRole('button', { name: /Possible duplicates/ })
  await expect(toggle.locator('.ds-count')).toHaveText('2')
  const idle = await toggle.boundingBox()
  expect(idle).not.toBeNull()
  try {
    await toggle.click()
    await expect(toggle).toHaveText('Updating…', { useInnerText: true })
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(await toggle.boundingBox()).toMatchObject({
      width: idle?.width,
      height: idle?.height,
    })
  } finally {
    release()
  }
  await expect(toggle).toHaveText('Results updated', { useInnerText: true })
  expect(await toggle.boundingBox()).toMatchObject({
    width: idle?.width,
    height: idle?.height,
  })
})

test('Possible duplicates checks a pair and links to its saved MusicBrainz evidence', async ({
  page,
}) => {
  const tracks = [
    {
      id: 'fixture-duplicate-a',
      name: 'Harbour Lights',
      creator: 'Fixture Band',
      matches: [],
    },
    {
      id: 'fixture-duplicate-b',
      name: 'Harbour Lights (Remaster)',
      creator: 'Fixture Band',
      matches: [],
    },
  ]
  const groupId = 'fixture-duplicate-group'
  const trackIds = tracks.map(({ id }) => id)
  await page.route('**/api/v1/tracks/match-diagnostics?*', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          providers: [],
          items: tracks,
          totalCount: 2,
          pageCount: 1,
        },
      },
    }),
  )
  await page.route('**/api/v1/tracks/duplicates/layout?*', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          totalRows: 2,
          groups: [
            {
              id: groupId,
              rule: 'key',
              evidence: ['Same title and artist'],
              cautions: [],
              memberCount: 2,
              scrobbles: 0,
              memberIds: trackIds,
              merge: null,
              offset: 0,
              rowCount: 2,
            },
          ],
        },
      },
    }),
  )
  let calls = 0
  const mbid = '11111111-1111-4111-8111-111111111111'
  await page.route('**/api/v1/tracks/duplicates/musicbrainz', (route) => {
    calls += 1
    expect(route.request().postDataJSON()).toEqual({ groupId, trackIds })
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          relation: 'same',
          tracks: tracks.map(({ id, name, creator }) => ({
            id,
            title: name,
            by: creator,
            evidence: {
              status: 'confirmed',
              reason: null,
              snapshotId: `${id}-saved`,
              exportName: 'fixture-export',
              recordings: [
                {
                  mbid,
                  method: 'mbid-redirect',
                  lengthMs: 120_000,
                  isrcs: [],
                  spotifyTrackIds: [],
                  tidalTrackIds: [],
                },
              ],
            },
          })),
        },
      },
    })
  })
  const libraryWrites: string[] = []
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      request.url().includes('/library-changes/')
    )
      libraryWrites.push(request.url())
  })
  await page.goto('/tracks/matches?duplicates=true')
  await page
    .getByRole('button', { name: 'MusicBrainz evidence for this suggestion' })
    .click()
  const details = page.getByRole('dialog', {
    name: 'MusicBrainz evidence for this suggestion',
  })
  expect(calls).toBe(0)
  await details.getByRole('button', { name: 'Check MusicBrainz' }).click()
  await expect(details.getByText('Same MusicBrainz recording')).toBeVisible()
  await expect(details.getByRole('link', { name: mbid })).toHaveCount(2)
  await expect(
    details.getByRole('link', { name: 'Saved response' }).first(),
  ).toHaveAttribute(
    'href',
    /sourceProvider=musicbrainz.*sourceSnapshot=fixture-duplicate-a-saved/,
  )
  expect(calls).toBe(1)
  expect(libraryWrites).toEqual([])
})

test('Tracks suggestions span the phone search row and Tab skips the options', async ({
  page,
  isMobile,
}) => {
  await page.route('**/api/v1/ai/status', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: { available: true, reason: null },
      },
    }),
  )
  await page.goto('/tracks')
  const input = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  const menu = page.locator('.browse-menu')
  const record = page.getByRole('button', { name: 'Record search' })
  await expect(record).toBeEnabled()
  await input.fill('Halden')
  await expect(menu.getByText('Artists: Halden Row')).toBeVisible()
  if (isMobile) {
    for (const width of [360, 375, 390]) {
      await page.setViewportSize({ width, height: 812 })
      await expect(
        page.getByRole('button', { name: 'Tags panel' }),
      ).toBeVisible()
      const row = await page.locator('.browse-toolbar-start').boundingBox()
      expect(row).toBeTruthy()
      expect(await menu.boundingBox()).toMatchObject({
        x: row?.x,
        width: row?.width,
      })
      await expect(menu).toBeInViewport({ ratio: 1 })
    }
  }
  await input.press('ArrowDown')
  await expect(menu.getByRole('option', { selected: true })).toHaveCount(1)
  await input.press('Tab')
  await expect(record).toBeFocused()
  await record.press('Escape')
  await expect(menu).toBeHidden()
  await expect(input).toHaveValue('Halden')
  await input.focus()
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('option', { selected: true })).toHaveCount(0)
  await input.press('Tab')
  await record.press('Tab')
  await expect(menu).toBeHidden()
  if (isMobile)
    await expect(page.getByRole('button', { name: 'Tags panel' })).toBeFocused()
})

test('Tracks Browse filters by a field, selects rows and keeps the filter on reload', async ({
  page,
}) => {
  await page.goto('/tracks')
  await expect(page.getByText(/^[\d,]+ tracks$/)).toBeVisible()

  await applyFieldFilter(page, 'Halden', 'Artists: Halden Row')
  await expect(
    page.getByRole('button', { name: 'Remove Halden Row filter' }),
  ).toBeVisible()
  expect(urlFilters(page)).toEqual([{ field: 'artist', value: 'Halden Row' }])
  await expect(page.getByText(filteredCount)).toBeVisible()
  const [matching = 0, total = 0] = await readCount(page, filteredCount)
  expect(matching).toBeGreaterThan(1)
  expect(matching).toBeLessThan(total)

  await selectRows(page, 2)

  await page.reload()
  expect(urlFilters(page)).toEqual([{ field: 'artist', value: 'Halden Row' }])
  await expect(
    page.getByRole('button', { name: 'Remove Halden Row filter' }),
  ).toBeVisible()
  await expect(
    page.getByText(
      `${matching.toLocaleString('en')} of ${total.toLocaleString('en')} tracks`,
    ),
  ).toBeVisible()
  await selectRows(page, 1)
})

test('the bulk playlist picker finds a destination and adds the two selected tracks', async ({
  page,
  isMobile,
}) => {
  const name = `Bulk picker destination ${randomBytes(5).toString('hex')}`
  const lists = `${apiOrigin}/api/v1/library-playlists`
  const created = await page.request.post(lists, {
    data: { library: 'tracks', type: 'playlist', name },
    headers: { Origin: webOrigin },
  })
  expect(created.ok()).toBe(true)
  const { playlist } = LibraryPlaylistCreatedSchema.parse(
    (await created.json()).data,
  )
  const entries = `${lists}/${playlist.id}/entries`

  await page.goto('/tracks?view=table&groupRecordings=false')
  const table = page.getByRole('table', { name: 'Tracks', exact: true })
  const expectedIds: string[] = []
  for (const ordinal of [1, 2]) {
    const checkbox = browseRow(page, ordinal)
    const href = await table
      .getByRole('row')
      .filter({ has: checkbox })
      .locator('a.ds-cell-title')
      .getAttribute('data-workspace-href')
    const id = href?.match(/^\/tracks\/([^/?]+)/)?.[1]
    if (!id) throw new Error('Missing fixture track address')
    expectedIds.push(id)
    await checkbox.check()
  }
  await expect(
    page.getByRole('button', { name: '2 selected', exact: true }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const picker = page.getByRole('dialog', {
    name: 'Add 2 tracks to a playlist',
    exact: true,
  })
  const search = picker.getByRole('searchbox', {
    name: 'Find a playlist or folder',
  })
  await expect(isMobile ? picker : search).toBeFocused()
  if (isMobile) {
    await search.tap()
    await expect(search).toBeFocused()
  }
  await search.fill(name)
  await picker.getByRole('button', { name: 'New playlist…' }).click()
  const create = page.getByRole('dialog', { name: 'New playlist', exact: true })
  const field = create.getByLabel('Name', { exact: true })
  await expect(field).toHaveValue(name)
  await expect(isMobile ? create : field).toBeFocused()
  await create.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(isMobile ? picker : search).toBeFocused()
  const unrelated = picker.getByRole('button', { name: /Road Trip/ })
  await search.fill('road trip')
  await expect(unrelated).toBeVisible()
  await search.fill(name.slice('Bulk picker '.length))
  const destination = picker.getByRole('button', { name: new RegExp(name) })
  await expect(destination).toBeVisible()
  await expect(unrelated).toHaveCount(0)

  const appended = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/library-playlists/${playlist.id}/entries`) &&
      response.request().method() === 'POST',
  )
  await destination.click()
  const response = await appended
  expect(response.ok()).toBe(true)
  const addition = LibraryPlaylistEntryAdditionSchema.parse(
    (await response.json()).data,
  )
  expect(addition.ids).toEqual(expectedIds)
  await expect(picker).toBeHidden()

  await page.getByRole('button', { name: 'View details', exact: true }).click()
  const receipt = page.getByRole('dialog', { name: 'Selection result' })
  const affected = receipt.getByRole('table', { name: 'Affected IDs' })
  await expect(affected.locator('tbody tr')).toHaveCount(2)
  for (const id of expectedIds)
    await expect(
      affected.getByRole('cell', { name: id, exact: true }),
    ).toBeVisible()
  await receipt.getByRole('button', { name: 'Close', exact: true }).click()

  const saved = await page.request.get(entries)
  expect(saved.ok()).toBe(true)
  const { items } = LibraryPlaylistEntriesPageSchema.parse(
    (await saved.json()).data,
  )
  expect(items.map(({ item }) => item.id)).toEqual(expectedIds)

  await browseRow(page, 1).check()
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const single = page.getByRole('dialog', { name: /Add “.+” to a playlist/ })
  await single
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .fill(name)
  await expect(
    single.getByRole('button', { name: new RegExp(name) }),
  ).toHaveAccessibleName(/Already added/)
  await page.keyboard.press('Escape')
  await browseRow(page, 2).check()
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  await search.fill(name)
  await destination.click()
  const duplicates = page.getByRole('dialog', { name, exact: true })
  await expect(
    duplicates.getByText('All 2 tracks are already in this playlist.'),
  ).toBeVisible()
  await duplicates.getByRole('button', { name: 'Cancel' }).click()
  await expect(
    page.getByRole('button', { name: '2 selected', exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Clear selection' }).click()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByText(/^Undone:/)).toBeVisible()
  const emptied = await page.request.get(entries)
  expect(
    LibraryPlaylistEntriesPageSchema.parse((await emptied.json()).data).items,
  ).toEqual([])
})

test('Tracks Browse ignores listen and playback discovery filters in saved links', async ({
  page,
}) => {
  const params = new URLSearchParams({
    libraryScope: 'all',
    discoverySources:
      'playback,playback-queue,playback-recovery,scrobble,similar',
  })
  await page.goto(`/tracks?${params}`)
  await expect(
    page.getByRole('button', {
      name: 'Remove discovery source Similar results',
    }),
  ).toBeVisible()
  await page
    .getByRole('button', {
      name: /filters, columns and grid size, 1 filter on/i,
    })
    .click()
  await page.getByText('Discovery sources', { exact: true }).click()
  await expect(
    page.getByRole('checkbox', { name: 'Similar results', exact: true }),
  ).toBeChecked()
  for (const name of [
    'Playback',
    'Playback queue',
    'Recently played',
    'Listening history',
    'Film details',
    'Find match',
  ]) {
    await expect(page.getByRole('checkbox', { name, exact: true })).toHaveCount(
      0,
    )
  }
})

test('Tracks Browse adds an outside track from its More menu', async ({
  page,
  isMobile,
}) => {
  const spotifyId = `zz${randomBytes(10).toString('hex')}`
  const title = `Browse outside ${spotifyId.slice(-6)}`
  const headers = { origin: webOrigin }
  const observation = await page.request.post(
    `${webOrigin}/api/v1/playback/catalog`,
    {
      headers,
      data: PlaybackCatalogInputSchema.parse({
        operation: 'playback',
        items: [
          {
            kind: 'track',
            spotifyId,
            title,
            artists: [{ name: 'Synthetic Browse artist' }],
          },
        ],
      }),
    },
  )
  expect(observation.ok()).toBe(true)
  const { data } = await observation.json()
  const [track] = PlaybackCatalogResultSchema.parse(data).items
  if (!track) throw new Error('The preview did not record the synthetic track')
  expect(track.item.inLibrary).toBe(false)
  const id = track.item.id
  const addUrl = `${webOrigin}/api/v1/catalog/media/${encodeURIComponent(id)}/add`
  const titleLink = page.getByRole('link', { name: title, exact: true })
  const more = page.getByRole('button', {
    name: `More actions for ${title}`,
    exact: true,
  })
  const menu = page.getByRole('menu', { name: `More actions for ${title}` })
  const add = menu.getByRole('menuitem', { name: 'Add to library' })
  // A row shows its actions on hover at desktop width.
  const reveal = async () => {
    if (!isMobile) await titleLink.hover()
  }
  const outsidePath = (view: string) =>
    `/tracks?${new URLSearchParams({ view, libraryScope: 'all', q: title })}`

  for (const view of ['grid', 'list']) {
    await page.goto(outsidePath(view))
    await expect(titleLink).toBeVisible()
    await reveal()
    await more.click()
    await expect(add).toBeEnabled()
    await expect(
      menu.getByRole('menuitem', { name: 'Add to playlist…' }),
    ).toBeEnabled()
    await page.keyboard.press('Escape')
  }

  await page.goto(
    `/tracks?${new URLSearchParams({ view: 'table', libraryScope: 'outside', q: title })}`,
  )
  await selectRows(page, 1)
  const bulkAdd = page.getByRole('button', {
    name: 'Add to playlist',
    exact: true,
  })
  await expect(bulkAdd).toBeEnabled()
  await bulkAdd.click()
  const picker = page.getByRole('dialog', { name: /Add .+ to a playlist/ })
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .fill('road trip')
  await picker.getByRole('button', { name: /Road Trip/ }).click()
  const confirm = page.getByRole('dialog', {
    name: 'Add 1 track to the library?',
  })
  await expect(
    confirm.getByRole('cell', { name: title, exact: true }),
  ).toBeVisible()
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .press('Escape')
  await expect(bulkAdd).toBeFocused()
  await expect(
    page.getByRole('button', { name: '1 selected', exact: true }),
  ).toBeVisible()
  const beforeAdd = await page.request.get(`${webOrigin}/api/v1/tracks/${id}`)
  expect(
    TrackListItemSchema.parse((await beforeAdd.json()).data).inLibrary,
  ).toBe(false)

  await page.goto(outsidePath('table'))
  const titleCell = page.getByRole('cell').filter({ has: titleLink })
  await reveal()
  await expect(
    titleCell.getByRole('button', { name: `More actions for ${title}` }),
  ).toBeVisible()
  await expect(titleLink).toHaveAttribute(
    'data-workspace-href',
    `/tracks/${id}`,
  )
  let adds = 0
  page.on('request', (request) => {
    if (request.url() === addUrl && request.method() === 'POST') adds += 1
  })
  const response = page.waitForResponse(addUrl)
  await reveal()
  await more.click()
  await add.click()
  const saved = await response
  expect(saved.ok()).toBe(true)
  expect(ManualMediaAddResultSchema.parse((await saved.json()).data)).toEqual({
    created: true,
    mediaItemId: id,
  })
  await expect(
    page.getByText(`Added track to library · ${title}`, { exact: true }),
  ).toBeVisible()
  // The same More now holds the library track's menu.
  await reveal()
  await more.click()
  await expect(add).toHaveCount(0)
  await expect(
    menu.getByRole('menuitem', { name: 'Open details' }),
  ).toBeVisible()
  await page.keyboard.press('Escape')
  expect(new URL(page.url()).searchParams.get('inspect')).toBeNull()
  expect(adds).toBe(1)

  await page.reload()
  await expect(titleLink).toBeVisible()
  await reveal()
  await more.click()
  await expect(
    menu.getByRole('menuitem', { name: 'Open details' }),
  ).toBeVisible()
  await expect(add).toHaveCount(0)
  await page.keyboard.press('Escape')

  await page.goto(`/tracks?${new URLSearchParams({ view: 'table', q: title })}`)
  await expect(titleLink).toBeVisible()
  await reveal()
  await more.click()
  await expect(
    menu.getByRole('menuitem', { name: 'Open details' }),
  ).toBeVisible()
  await expect(add).toHaveCount(0)
  await page.keyboard.press('Escape')
  await titleLink.click()
  await expect(page).toHaveURL(
    (url) => url.searchParams.get('inspect')?.includes(id) === true,
  )
  await expect(
    page.getByRole('heading', { name: title, exact: true }),
  ).toBeVisible()
  expect(adds).toBe(1)

  const repeat = await page.request.post(addUrl, { headers })
  expect(repeat.ok()).toBe(true)
  expect(ManualMediaAddResultSchema.parse((await repeat.json()).data)).toEqual({
    created: false,
    mediaItemId: id,
  })
})

test('Outside Tracks confirms selected admissions and retries only failed records', async ({
  page,
}) => {
  const prefix = `Outside playlist ${randomBytes(5).toString('hex')}`
  const titles = ['A', 'B', 'C'].map((letter) => `${prefix} ${letter}`)
  const headers = { origin: webOrigin }
  const observed = await page.request.post(
    `${webOrigin}/api/v1/playback/catalog`,
    {
      headers,
      data: PlaybackCatalogInputSchema.parse({
        operation: 'playback',
        items: titles.map((title) => ({
          kind: 'track',
          spotifyId: `zz${randomBytes(10).toString('hex')}`,
          title,
          artists: [{ name: 'Synthetic admission artist' }],
        })),
      }),
    },
  )
  expect(observed.ok()).toBe(true)
  const { items } = PlaybackCatalogResultSchema.parse(
    (await observed.json()).data,
  )
  const [first, failed, excluded] = items.map(({ item }) => item)
  if (!first || !failed || !excluded) throw new Error('Missing outside tracks')
  const [firstTitle, failedTitle, excludedTitle] = titles
  if (!firstTitle || !failedTitle || !excludedTitle)
    throw new Error('Missing outside track titles')
  const destination = `Selection destination ${prefix}`
  const created = await page.request.post(
    `${webOrigin}/api/v1/library-playlists`,
    {
      headers,
      data: { library: 'tracks', type: 'playlist', name: destination },
    },
  )
  expect(created.ok()).toBe(true)
  const { playlist } = LibraryPlaylistCreatedSchema.parse(
    (await created.json()).data,
  )
  const entriesUrl = `${webOrigin}/api/v1/library-playlists/${playlist.id}/entries`
  async function playlistItems() {
    const response = await page.request.get(entriesUrl)
    expect(response.ok()).toBe(true)
    return LibraryPlaylistEntriesPageSchema.parse(
      (await response.json()).data,
    ).items.map(({ item }) => item.id)
  }

  const admissions: string[] = []
  let refuse = true
  await page.route('**/api/v1/catalog/media/*/add', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2) ?? ''
    admissions.push(id)
    return id === failed.id && refuse
      ? route.fulfill({
          status: 409,
          json: { statusCode: 409, message: 'Fixture admission was refused.' },
        })
      : route.continue()
  })
  await page.goto(
    `/tracks?${new URLSearchParams({ view: 'table', libraryScope: 'outside', q: prefix, sortBy: 'title', direction: 'asc', groupRecordings: 'false' })}`,
  )
  await page
    .getByRole('button', { name: 'Select all matching', exact: true })
    .click()
  await page.getByRole('checkbox', { name: /Select row 3,/ }).uncheck()
  const footer = page.locator('.ds-selection-footer')
  await expect(
    footer.getByRole('button', { name: '2 selected', exact: true }),
  ).toBeVisible()
  await footer
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const picker = page.getByRole('dialog', {
    name: 'Add 2 tracks to a playlist',
  })
  await picker
    .getByRole('searchbox', { name: 'Find a playlist or folder' })
    .fill(destination)
  await picker.getByRole('button', { name: new RegExp(destination) }).click()
  const confirmation = page.getByRole('dialog', {
    name: 'Add 2 tracks to the library?',
  })
  await expect(
    confirmation.getByText(`Add to “${destination}”.`, { exact: true }),
  ).toBeVisible()
  await expect(
    confirmation.getByRole('cell', { name: firstTitle, exact: true }),
  ).toBeVisible()
  await expect(
    confirmation.getByRole('cell', { name: failedTitle, exact: true }),
  ).toBeVisible()
  await expect(
    confirmation.getByRole('cell', { name: excludedTitle, exact: true }),
  ).toHaveCount(0)
  expect(admissions).toEqual([])
  expect(await playlistItems()).toEqual([])
  await confirmation
    .getByRole('button', { name: 'Add to library and playlist' })
    .click()
  await expect(confirmation.getByRole('alert')).toContainText(
    '1 already added.',
  )
  await expect(
    confirmation.getByText('Fixture admission was refused.'),
  ).toBeVisible()
  expect(admissions).toEqual([first.id, failed.id])
  expect(await playlistItems()).toEqual([])
  await expect(
    footer.getByRole('button', { name: '2 selected', exact: true }),
  ).toBeVisible()
  refuse = false
  await confirmation.getByRole('button', { name: 'Retry' }).click()
  await expect(
    page.getByText(`Added 2 tracks to “${destination}”.`, { exact: true }),
  ).toBeVisible()
  expect(admissions).toEqual([first.id, failed.id, failed.id])
  expect(await playlistItems()).toEqual([first.id, failed.id])
  const untouched = await page.request.get(
    `${webOrigin}/api/v1/tracks/${excluded.id}`,
  )
  expect(
    TrackListItemSchema.parse((await untouched.json()).data).inLibrary,
  ).toBe(false)
  await page.unrouteAll({ behavior: 'wait' })
})

test('Outside Tracks keeps the selection when the playlist limit is exceeded', async ({
  page,
}) => {
  // A short final page supplies the exact count even before browse-count.
  // Both endpoints must describe the same large result.
  const total = 10_001
  await page.route('**/api/v1/tracks/browse-page?*', (route) => {
    const params = new URL(route.request().url()).searchParams
    const size = Number(params.get('size'))
    const number = Number(params.get('page'))
    const start = (number - 1) * size
    const items = Array.from(
      { length: Math.min(size, total - start) },
      (_, index) => ({
        ...syntheticTrack(start + index),
        inLibrary: false,
      }),
    )
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: { page: number, size, items, hasMore: start + size < total },
      },
    })
  })
  await page.route('**/api/v1/tracks/browse-count?*', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: { totalCount: total, unfilteredCount: total },
      },
    }),
  )
  let reviews = 0
  page.on('request', (request) => {
    if (
      new URL(request.url()).pathname === '/api/v1/library-playlists/eligible'
    )
      reviews += 1
  })
  await page.goto(
    '/tracks?view=table&libraryScope=outside&groupRecordings=false',
  )
  await expect(browseRow(page, 1)).toBeVisible()
  await page
    .getByRole('button', { name: 'Select all matching', exact: true })
    .click()
  await expect(
    page.getByRole('button', { name: '10,001 selected', exact: true }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Add to playlist', exact: true })
    .click()
  const picker = page.getByRole('dialog', {
    name: 'Add to playlist',
    exact: true,
  })
  await expect(picker.getByRole('alert')).toContainText(
    'Select up to 10,000 rows and try again.',
  )
  await page.keyboard.press('Escape')
  await expect(
    page.getByRole('button', { name: '10,001 selected', exact: true }),
  ).toBeVisible()
  expect(reviews).toBe(0)
})

test('the phone filter line is not cut off by Save as smart playlist', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'The one-line filter row is the phone layout')
  const filters = [
    { field: 'artist', value: 'Halden Row', mode: 'required' },
    { field: 'genre', value: 'Progressive electronic' },
    { field: 'genre', value: 'Experimental rock' },
  ]
  await page.goto(
    `/tracks?${new URLSearchParams({ filters: JSON.stringify(filters) })}`,
  )
  const bar = page.getByRole('group', { name: 'Active filters' })
  const save = bar.getByRole('button', { name: 'Save as smart playlist' })
  await expect(save).toBeVisible()
  await expect(
    bar.getByRole('button', { name: /^Remove .* filter$/ }),
  ).toHaveCount(3)

  // The chips scroll in one line that runs to the bar's end, so a chip that
  // does not fit is cut by the screen edge, not by the save control beside
  // it, and every chip label is whole.
  const layout = await bar.evaluate((element) => {
    const line = element.querySelector('.bi-filter-row')
    if (!line) return null
    const lineBox = line.getBoundingClientRect()
    const saveBox = [...element.querySelectorAll('button')]
      .find((b) => b.textContent?.trim() === 'Save as smart playlist')
      ?.getBoundingClientRect()
    return {
      controlsAfterLine: [...element.children]
        .filter((child) => child !== line)
        .filter((child) => {
          const box = child.getBoundingClientRect()
          return box.left >= lineBox.right - 1 && box.top < lineBox.bottom
        }).length,
      clipped: [...line.querySelectorAll('.ds-pill-label')]
        .filter((label) => label.scrollWidth > label.clientWidth + 1)
        .map((label) => label.textContent),
      oneLine: line.scrollHeight <= line.clientHeight + 1,
      saveInView:
        saveBox !== undefined &&
        saveBox.left >= 0 &&
        saveBox.right <= window.innerWidth,
    }
  })
  expect(layout).toEqual({
    controlsAfterLine: 0,
    clipped: [],
    oneLine: true,
    saveInView: true,
  })
  // A chip may start beyond the edge. Each one must scroll clear of Save
  // and receive a pointer event over its own label.
  const chips = bar.locator('.bi-filter-row .ds-pill-label')
  await expect(chips).toHaveCount(3)
  for (const chip of await chips.all()) {
    await chip.evaluate((label) =>
      label.scrollIntoView({ inline: 'center', block: 'nearest' }),
    )
    await expect(chip).toBeInViewport({ ratio: 1 })
    await chip.click({ trial: true })
  }
})
