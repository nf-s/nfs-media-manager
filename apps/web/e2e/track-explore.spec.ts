import { expect, test, type Page, type Route } from '@playwright/test'
import {
  LastfmSimilarSchema,
  SimilarHopsSchema,
  TidalSimilarItemSchema,
  TidalSimilarSchema,
} from '@repo/schemas/tidal'
import { TrackDetailSchema } from '@repo/schemas/tracks'

// The synthetic preview seed used by similar-tracks.spec.ts.
const seed = 'track_3c533604ddc8e1666b42'
const similar = `**/api/v1/tidal/similar/tracks/${seed}`
const readAt = '2025-01-01T00:00:00.000Z'
const track = TrackDetailSchema.parse({
  id: seed,
  mediaType: 'track',
  title: 'Explore seed',
  artworkUrl: null,
  releaseDate: null,
  artists: ['Fixture artist'],
  albumName: null,
  album: null,
  albumLinkStrategy: null,
  albumTags: [],
  playlists: [],
  durationSec: null,
  dateAdded: null,
  spotifyTrackId: null,
  spotifyMatch: 'unmatched',
  spotifyUrl: null,
  isrc: null,
  scrobbles: 0,
  lastListenedAt: null,
  lastfmSources: [],
  scrobbledAlbums: [],
  listedInLibrary: true,
  isrcs: [],
  listening: {
    total: 0,
    firstListenedAt: null,
    lastListenedAt: null,
    months: [],
    sources: [],
  },
})
const suggestions = ['Blocked recording', 'Matchable recording'].map(
  (title, index) =>
    TidalSimilarItemSchema.parse({
      tidalId: `${930101 + index}`,
      title,
      artists: ['Fixture artist'],
      code: `QZABC250000${index}`,
      url: `https://tidal.com/browse/track/${930101 + index}`,
      version: null,
      durationSec: null,
      releaseDate: null,
      state: 'unsearched',
      library: null,
      spotify: null,
    }),
)
const emptyHops = SimilarHopsSchema.parse({
  itemId: seed,
  tidal: { branches: [], job: null },
  lastfm: { branches: [], job: null },
  tidalItems: [],
  lastfmItems: [],
  versionGroups: {},
  lookups: {
    job: null,
    pending: { isrcs: [], paths: [] },
    failed: { isrcs: [], paths: [], error: null },
  },
})

const reply = (route: Route, data: unknown) =>
  route.fulfill({ json: { statusCode: 200, message: 'OK', data } })

async function openExplore(page: Page, hops = () => emptyHops) {
  await page.route(`**/api/v1/tracks/${seed}`, (route) => reply(route, track))
  await page.route(`**/api/v1/lastfm/similar/tracks/${seed}{,?*}`, (route) =>
    reply(
      route,
      LastfmSimilarSchema.parse({
        provider: 'lastfm',
        kind: 'track',
        itemId: seed,
        job: null,
        readAt,
        response: null,
        items: [],
      }),
    ),
  )
  await page.route(`${similar}/hops{,?*}`, (route) => reply(route, hops()))
  await page.route(`${similar}{,?*}`, (route) =>
    reply(
      route,
      TidalSimilarSchema.parse({
        itemId: seed,
        kind: 'track',
        matched: true,
        matchJob: null,
        unmatched: null,
        job: null,
        lookupJob: null,
        readAt,
        source: null,
        items: suggestions,
      }),
    ),
  )
  await page.goto(`/tracks/${seed}?tab=similar&similarSource=explore`, {
    waitUntil: 'domcontentloaded',
  })
  await page.getByRole('button', { name: 'Table view' }).click()
  await expect(
    page.getByRole('checkbox', { name: /^Select row \d+, Blocked recording$/ }),
  ).toBeVisible()
}

test('Explore checks whether a row can be matched before offering Match on Spotify', async ({
  page,
}) => {
  let checked = 0
  let matches = 0
  await page.route(`${similar}/lookup/plan`, (route) => {
    checked++
    const matchable = route.request().postData()?.includes('930102')
    return reply(route, {
      rows: matchable ? 1 : 0,
      skipped: matchable ? 0 : 1,
      sonovault: 0,
      spotify: matchable ? 1 : 0,
      spotifyMax: matchable ? 1 : 0,
    })
  })
  await page.route(`${similar}/lookup`, (route) => {
    matches++
    return reply(route, {
      rows: 1,
      skipped: 0,
      sonovault: 0,
      spotify: 1,
      spotifyMax: 1,
      jobs: [],
      refused: null,
    })
  })
  await openExplore(page)
  expect(checked).toBe(0)
  async function openMore(title: string) {
    await page
      .getByRole('checkbox', { name: RegExp(`^Select row \\d+, ${title}$`) })
      .focus()
    const name = `More actions for ${title}`
    await page.getByRole('button', { name }).click()
    return page.getByRole('menu', { name })
  }
  const blockedMenu = await openMore('Blocked recording')
  await expect(
    blockedMenu.getByRole('menuitem', { name: 'Open on TIDAL' }),
  ).toBeVisible()
  await expect.poll(() => checked).toBe(1)
  await expect(
    blockedMenu.getByRole('menuitem', { name: 'No Spotify lookup available' }),
  ).toBeDisabled()
  await expect(
    blockedMenu.getByRole('menuitem', { name: 'Match on Spotify' }),
  ).toHaveCount(0)
  await blockedMenu
    .getByRole('menuitem', { name: 'Open on TIDAL' })
    .press('Escape')
  await expect(blockedMenu).toBeHidden()
  const matchableMenu = await openMore('Matchable recording')
  const match = matchableMenu.getByRole('menuitem', {
    name: 'Match on Spotify',
  })
  await expect(match).toBeVisible()
  expect(checked).toBe(2)
  expect(matches).toBe(0)
  await match.click()
  await expect.poll(() => matches).toBe(1)
})

test('Explore keeps its read control and full status until the request ends', async ({
  page,
}) => {
  let storing = false
  let finish = () => {}
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  const hops = () => ({
    ...emptyHops,
    tidal: {
      branches: [
        {
          key: '930101',
          title: 'Blocked recording',
          artists: ['Fixture artist'],
          position: 1,
          readAt: storing ? readAt : null,
          rows: [],
        },
      ],
      job: null,
    },
  })
  await page.route(`${similar}/hops/tidal`, async (route) => {
    storing = true
    await pending
    await reply(route, hops())
  })
  await openExplore(page, hops)
  const read = page.getByRole('button', { name: 'Read lists', exact: true })
  await read.click()
  try {
    const feedback = page
      .getByRole('button', { name: 'Reading lists…', exact: true })
      .locator('.ds-feedback-content')
      .getByText('Reading lists…', { exact: true })
    await expect(feedback).toBeVisible()
    const fits = await feedback.evaluate(
      (text) => text.scrollWidth <= text.clientWidth,
    )
    expect(fits).toBe(true)
    await expect(page.getByText('TIDAL 1 of 1 lists')).toBeVisible({
      timeout: 15_000,
    })
    await expect(feedback).toBeVisible()
  } finally {
    finish()
  }
  await expect(page.getByText('TIDAL 1 list stored')).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Read lists', exact: true }),
  ).toHaveCount(0)
})

test('Explore keeps selection controls in place through a long failure and retry', async ({
  page,
}) => {
  const transparent = 'rgba(0, 0, 0, 0)'
  const plan = { rows: 1, skipped: 0, sonovault: 0, spotify: 1, spotifyMax: 1 }
  const message =
    'Spotify temporarily refused the lookup. The stored recording is still available and can be retried from the selection.'
  let finish = () => {}
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  let attempts = 0
  await page.route(`${similar}/lookup/plan`, (route) => reply(route, plan))
  await page.route(`${similar}/lookup`, async (route) => {
    attempts++
    if (attempts === 1) {
      await pending
      await route.fulfill({ status: 503, json: { statusCode: 503, message } })
    } else {
      await reply(route, { ...plan, jobs: [], refused: null })
    }
  })
  await openExplore(page)
  await page
    .getByRole('checkbox', { name: /^Select row \d+, Matchable recording$/ })
    .check()
  const selection = page.locator('.ds-selectbar')
  await expect(
    selection.getByText('1 recommendation selected', { exact: true }),
  ).toBeVisible()
  const merge = selection.getByRole('button', { name: 'Merge', exact: true })
  await expect(merge).toBeDisabled()
  await expect(merge).toHaveCSS('background-color', transparent)
  await expect(merge).toHaveCSS('border-top-color', transparent)
  const match = selection.getByRole('button', {
    name: 'Match on Spotify',
    exact: true,
  })
  await expect(match).toBeEnabled()
  await expect(selection.getByText('Spotify 1 search')).toBeVisible()
  await match.scrollIntoViewIfNeeded()
  const before = await match.boundingBox()
  expect(before).not.toBeNull()
  await match.click()
  try {
    await expect(
      selection.getByRole('status').filter({ hasText: 'Matching 1 row…' }),
    ).toBeVisible()
    await expect(match).toBeDisabled()
    await expect(match).toHaveCSS('background-color', transparent)
    await expect(match).toHaveCSS('border-top-color', transparent)
    expect(await match.boundingBox()).toEqual(before)
  } finally {
    finish()
  }
  await expect(selection.getByRole('alert')).toHaveText(message)
  expect(await match.boundingBox()).toEqual(before)
  const status = selection.locator('.dtl-explore-lookup-status')
  await status.focus()
  await expect(status).toBeFocused()
  const wraps = await status.evaluate((element) => {
    element.scrollTop = element.scrollHeight
    return (
      element.scrollWidth <= element.clientWidth &&
      element.scrollTop + element.clientHeight >= element.scrollHeight - 1
    )
  })
  expect(wraps).toBe(true)
  await expect(match).toBeEnabled()
  await match.click()
  await expect(
    selection.getByRole('status').filter({ hasText: 'Queued 1 row' }),
  ).toBeVisible()
})
