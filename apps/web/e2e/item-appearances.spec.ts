import { expect, test, type Locator, type Page } from '@playwright/test'
import { ItemAppearanceSchema } from '@repo/schemas/appearances'

const trackId = 'track_3c533604ddc8e1666b42'
const artistId = 'artist_b1bb0af101554be25bf8'
const total = 160
const size = 50

test('the artist playlist count opens the stored library and public appearances', async ({
  page,
}) => {
  await page.goto(`/artists/${artistId}`)
  const total = page.getByRole('link', { name: /\b\d+ playlists?$/ })
  await total.scrollIntoViewIfNeeded()
  await expect(total).toBeInViewport()
  await total.click()

  await expect(page.getByRole('tab', { name: 'Appears in' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(
    page.getByRole('button', { name: 'Include outside library' }),
  ).toHaveAttribute('aria-pressed', 'true')
  const table = page.getByRole('table', { name: 'Appears in' })
  const libraryPlaylist = table.getByRole('link', {
    name: 'Morning Commute',
    exact: true,
  })
  const publicPlaylist = table.getByRole('link', {
    name: 'Night Transit',
    exact: true,
  })
  await expect(libraryPlaylist).toBeInViewport()
  await expect(publicPlaylist).toBeInViewport()
  await publicPlaylist.click()
  await expect(
    page.getByRole('heading', { name: 'Night Transit', exact: true }),
  ).toBeVisible()
})

function listName(number: number) {
  return `Synthetic list ${String(number).padStart(3, '0')}`
}

/** Scroll through real wheel or touch input, including the boundary between
 * the enclosing detail view and its table. A DOM scroll setter bypasses it. */
async function scrollUntilVisible(
  page: Page,
  region: Locator,
  target: Locator,
  touch: boolean,
) {
  const gestures = touch ? await page.context().newCDPSession(page) : null
  try {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      // The player and phone navigation take part of the viewport. Start
      // each gesture on the table itself, inside the current scroll panel.
      const { top, bottom, x, y } = await region.evaluate((element) => {
        const area = element.getBoundingClientRect()
        const panel = element
          .closest('.inspector-scroll, .app-main')
          ?.getBoundingClientRect()
        if (!panel) throw new Error('Missing appearance panel')
        const top = Math.max(area.top, panel.top)
        const bottom = Math.min(area.bottom, panel.bottom)
        const x = Math.round((area.left + area.right) / 2)
        const y = Math.round((top + bottom) / 2)
        if (!element.contains(document.elementFromPoint(x, y)))
          throw new Error('Appearance table is covered')
        return { top, bottom, x, y }
      })
      const row = await target.boundingBox({ timeout: 100 }).catch(() => null)
      if (row && row.y >= top && row.y + row.height <= bottom) {
        await expect(target).toBeInViewport({ ratio: 0.8 })
        return
      }
      expect(bottom).toBeGreaterThan(top)
      const distance = Math.max(80, Math.floor((bottom - top) * 0.65))
      if (gestures) {
        await gestures.send('Input.synthesizeScrollGesture', {
          x,
          y,
          yDistance: -distance,
          speed: 2000,
          gestureSourceType: 'touch',
          preventFling: true,
        })
      } else {
        await page.mouse.move(x, y)
        await page.mouse.wheel(0, distance)
      }
      // Wheel events and virtual windows settle on subsequent frames.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          }),
      )
      // Wait for the requested page before scrolling beyond its first rows.
      await expect(region).not.toHaveAttribute('aria-busy', 'true')
    }
    await expect(target).toBeInViewport()
  } finally {
    await gestures?.detach()
  }
}

function syntheticAppearances(total: number, inLibrary: boolean) {
  return Array.from({ length: total }, (_, offset) =>
    ItemAppearanceSchema.parse({
      id: `synthetic-appearance-${offset + 1}`,
      name: listName(offset + 1),
      inLibrary,
      entity: 'playlist',
      appearanceType: 'playlist',
      seriesId: null,
      source: null,
      ownerName: 'Fixture Curator',
      description: null,
      artworkUrl: null,
      spotifyUrl: null,
      importedAt: null,
      trackCount: 0,
      linkedTrackCount: 0,
      albumCount: 0,
      durationSec: 0,
      itemTrackCount: 1,
      itemAlbumCount: 0,
      playlistTrackCount: 200,
      subscriberCount: 10000 - offset,
      position: offset + 1,
      enteredAt: null,
      positionAt: null,
    }),
  )
}

test('scrolls to the last appearance after collapsing a folder containing the first page', async ({
  page,
  isMobile,
}) => {
  const items = syntheticAppearances(150, true)
  const folder = {
    id: 'synthetic-folder',
    library: 'tracks',
    parentId: null,
    name: 'First page',
    updatedAt: '2026-11-27T12:00:00.000Z',
  }
  await page.route('**/api/v1/library-playlists/folders?*', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          folders: [folder],
          members: items.slice(0, size).map((item) => ({
            origin: 'imported',
            playlistId: item.id,
            folderId: folder.id,
          })),
        },
      },
    }),
  )
  await page.route(`**/api/v1/tracks/${trackId}/appearances?*`, (route) => {
    const index = Number(
      new URL(route.request().url()).searchParams.get('page'),
    )
    return route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          page: index,
          size,
          totalCount: items.length,
          pageCount: 3,
          items: items.slice((index - 1) * size, index * size),
          scopeCounts: { library: items.length, outside: 0 },
          playlistLookups: [],
        },
      },
    })
  })
  await page.goto(`/tracks/${trackId}?tab=appearances`)
  const region = page.getByRole('region', { name: 'Appears in' })
  await region.getByRole('button', { name: 'Collapse First page' }).click()
  await expect(
    region.getByRole('link', { name: listName(1), exact: true }),
  ).toHaveCount(0)
  await scrollUntilVisible(
    page,
    region,
    region.getByRole('link', { name: listName(150), exact: true }),
    isMobile,
  )
})

for (const entry of ['standalone track page', 'track inspector']) {
  test(`keeps the Appears in table scrollable while it loads further pages from the ${entry}`, async ({
    page,
    isMobile,
  }) => {
    test.slow()
    const pages: number[] = []
    const items = syntheticAppearances(total, false)
    const paid: string[] = []
    await page.route(
      `**/api/v1/soundcharts/tracks/${trackId}/placements?*`,
      (route) => {
        paid.push(route.request().method())
        return route.abort()
      },
    )
    await page.route(
      `**/api/v1/tracks/${trackId}/appearances?*`,
      async (route) => {
        const params = new URL(route.request().url()).searchParams
        const index = Number(params.get('page'))
        const outside = params.get('libraryScope') !== 'library'
        if (outside) pages.push(index)
        // A slow network: later pages arrive well after they were requested.
        if (index > 1) await new Promise((resolve) => setTimeout(resolve, 600))
        const start = (index - 1) * size
        await route.fulfill({
          json: {
            statusCode: 200,
            message: 'OK',
            data: {
              scopeCounts: { library: 0, outside: total },
              page: index,
              size,
              totalCount: outside ? total : 0,
              pageCount: outside ? Math.ceil(total / size) : 0,
              items: outside ? items.slice(start, start + size) : [],
              playlistLookups: [
                {
                  platform: 'spotify',
                  observedAt: '2026-11-27T12:00:00.000Z',
                  total,
                  nextOffset: null,
                },
              ],
            },
          },
        })
      },
    )

    if (entry === 'track inspector') {
      await page.goto('/tracks?view=table&q=Hidden%20Letter')
      await page
        .getByRole('table', { name: 'Tracks' })
        .locator(`a.ds-cell-title[data-workspace-href="/tracks/${trackId}"]`)
        .click()
      await page
        .getByRole('complementary', { name: 'Track details' })
        .getByRole('tab', { name: 'Appears in' })
        .click()
    } else {
      await page.goto(`/tracks/${trackId}?tab=appearances`)
    }
    const panel =
      entry === 'track inspector'
        ? page.getByRole('complementary', { name: 'Track details' })
        : page
    const region = panel.getByRole('region', { name: 'Appears in' })
    const table = panel.getByRole('table', { name: 'Appears in' })
    await expect(
      panel.getByRole('button', { name: 'Refresh Spotify playlists' }),
    ).toBeVisible()
    await expect(
      panel.getByRole('button', { name: 'Include outside library' }),
    ).toHaveAttribute('aria-pressed', 'true')
    await expect(
      table.getByRole('link', { name: listName(1), exact: true }),
    ).toBeInViewport()
    if (!isMobile) {
      await expect(
        table.getByRole('row').filter({ hasText: listName(1) }),
      ).toHaveCSS('height', '32px')
    }
    const measure = () =>
      region.evaluate((element) => ({
        height: element.getBoundingClientRect().height,
        columns: [...element.querySelectorAll('thead th')].map(
          (cell) => cell.getBoundingClientRect().width,
        ),
      }))
    const loaded = await measure()
    // Long enough for other pages to have arrived, if they were read eagerly.
    await page.waitForTimeout(1000)
    expect(await measure()).toEqual(loaded)
    expect(loaded.height).toBeLessThan(page.viewportSize()?.height ?? 0)
    expect([...new Set(pages)]).toEqual([1])

    for (const next of [51, 101, 151, total]) {
      await scrollUntilVisible(
        page,
        region,
        table.getByRole('link', { name: listName(next), exact: true }),
        isMobile,
      )
      expect(await measure()).toEqual(loaded)
    }
    await expect(
      table.getByRole('link', { name: listName(total), exact: true }),
    ).toBeInViewport()
    expect([...new Set(pages)]).toEqual([1, 2, 3, 4])
    expect(paid.filter((method) => method === 'POST')).toEqual([])
  })
}
