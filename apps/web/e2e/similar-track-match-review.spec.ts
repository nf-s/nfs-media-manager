import { expect, test } from '@playwright/test'
import { rowSearch } from './row-actions'
import {
  LastfmSimilarSchema,
  LastfmSimilarSpotifySearchInputSchema,
  LastfmSimilarSpotifySearchResultSchema,
  SimilarMatchRequestSchema,
  TidalSimilarSchema,
  type SimilarMatchCandidate,
} from '@repo/schemas/tidal'

const seedId = 'track_3c533604ddc8e1666b42'
const recommendationId = '930046'
const isrc = 'XZDEM2600046'
const title = 'Fixture Unbroken Arc'

function edition(
  id: string,
  albumName: string,
  preferred = false,
): SimilarMatchCandidate {
  return {
    id,
    title,
    artist: 'Fixture Artist',
    albumName,
    releaseDate: '2025-06-01',
    durationSec: 241,
    scrobbles: 10,
    spotifyTrackId: null,
    artworkUrl: null,
    isrc,
    preferred,
  }
}

test('a failed Similar merge plan can be retried and changing the kept edition requires a new plan', async ({
  page,
}) => {
  const preferred = edition(
    'track_fixture_first_edition',
    'First Edition',
    true,
  )
  const alternate = edition('track_fixture_second_edition', 'Second Edition')
  const unselected = edition('track_fixture_third_edition', 'Third Edition')
  const storedList = TidalSimilarSchema.parse({
    kind: 'track',
    itemId: seedId,
    matched: true,
    matchJob: null,
    unmatched: null,
    job: null,
    lookupJob: null,
    readAt: '2026-10-01T00:00:00.000Z',
    source: null,
    items: [
      {
        tidalId: recommendationId,
        title,
        artists: [preferred.artist],
        version: null,
        code: isrc,
        durationSec: preferred.durationSec,
        releaseDate: null,
        url: `https://tidal.com/browse/track/${recommendationId}`,
        state: 'library',
        spotify: null,
        library: {
          id: preferred.id,
          title,
          artworkUrl: null,
          spotifyId: null,
          album: null,
          albumName: preferred.albumName,
          trackCount: null,
        },
        libraryMatch: { basis: 'isrc', value: isrc },
        matchReview: {
          candidates: [preferred, alternate, unselected],
          targetId: preferred.id,
          basis: 'isrc',
          value: isrc,
          decision: null,
        },
      },
    ],
  })
  await page.route(`**/api/v1/tidal/similar/tracks/${seedId}`, (route) =>
    route.fulfill({
      json: { statusCode: 200, message: 'OK', data: storedList },
    }),
  )

  let fail = true
  const chosenTargets: string[] = []
  let releaseAlternatePlan = () => {}
  const alternatePlan = new Promise<void>((resolve) => {
    releaseAlternatePlan = resolve
  })
  await page.route(
    `**/api/v1/tracks/${seedId}/similar/match/plan`,
    async (route) => {
      expect(route.request().method()).toBe('POST')
      const request = SimilarMatchRequestSchema.parse(
        route.request().postDataJSON(),
      )
      expect(request).toMatchObject({
        source: 'tidal',
        key: recommendationId,
        trackIds: [preferred.id, alternate.id],
        expectedChangeId: null,
      })
      chosenTargets.push(request.targetId)
      if (fail) {
        fail = false
        await route.fulfill({
          status: 503,
          json: {
            statusCode: 503,
            message: 'Could not read listening events.',
          },
        })
        return
      }
      if (request.targetId === alternate.id) await alternatePlan
      await route.fulfill({
        json: { statusCode: 200, message: 'OK', data: { scrobbles: 14 } },
      })
    },
  )

  await page.goto(`/tracks/${seedId}?tab=similar`)
  await page
    .getByRole('group', { name: 'Similar tracks from' })
    .getByRole('button', { name: 'TIDAL', exact: true })
    .click()
  const trigger = page.getByRole('button', {
    name: `Multiple matches for ${title}: 3 library entries`,
  })
  await trigger.click()
  const review = page.getByRole('dialog', { name: 'Review matches' })
  const first = review.getByRole('checkbox', { name: /First Edition/ })
  const second = review.getByRole('checkbox', { name: /Second Edition/ })
  const third = review.getByRole('checkbox', { name: /Third Edition/ })
  await first.check()
  await second.check()
  await expect(third).not.toBeChecked()
  await review.getByRole('button', { name: 'Review merge (2)' }).click()
  const merge = page.getByRole('dialog', { name: 'Merge library entries' })
  const confirm = merge.getByRole('button', {
    name: 'Merge 2 entries and match',
  })
  await expect(merge.getByRole('alert')).toHaveText(
    /Could not read listening events/,
  )
  await expect(confirm).toBeDisabled()
  await merge.getByRole('button', { name: 'Retry' }).click()
  await expect(merge.getByText('14 distinct listening events')).toBeVisible()
  await expect(confirm).toBeEnabled()

  try {
    await merge
      .getByRole('combobox', { name: 'Keep entry' })
      .selectOption(alternate.id)
    await expect(confirm).toBeDisabled()
  } finally {
    releaseAlternatePlan()
  }
  await expect(merge.getByText('14 distinct listening events')).toBeVisible()
  await expect(confirm).toBeEnabled()
  expect(chosenTargets).toEqual([preferred.id, preferred.id, alternate.id])
  await merge.getByRole('button', { name: 'Back' }).click()
  await expect(first).toBeChecked()
  await expect(second).toBeChecked()
  await expect(third).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expect(review).not.toBeVisible()
  await expect(trigger).toBeFocused()
})

test('Last.fm ties identify the edition that plays and search Spotify for the originating recommendation', async ({
  page,
}) => {
  const playingTitle = 'Fixture Tracing Lines'
  const unplayableTitle = 'Fixture North Range'
  const verifiedTitle = 'Fixture Low Ridge'
  const alternateSpotifyId = '0000000000000000000098'
  const manualSpotifyId = '0000000000000000000099'
  const earliest = '2026-10-01T00:00:00.000Z'
  const pathFor = (name: string) =>
    `fixture-artist/${name.toLowerCase().replaceAll(' ', '-')}`
  const item = (
    name: string,
    id: string,
    spotifyTrackId: string | null,
    verified = false,
  ) => {
    const preferred = {
      ...edition(id, 'First Edition', true),
      title: name,
      spotifyTrackId,
    }
    const alternate = {
      ...edition(`${id}-alternate`, 'Second Edition'),
      title: name,
    }
    return {
      provider: 'lastfm',
      lastfmPath: pathFor(name),
      title: name,
      artists: [preferred.artist],
      durationSec: preferred.durationSec,
      url: `https://www.last.fm/music/Fixture+Artist/_/${encodeURIComponent(name)}`,
      match: 0.7,
      state: 'library',
      track: {
        id,
        title: name,
        artistCredits: [],
        inLibrary: true,
        album: null,
        albumName: preferred.albumName,
        artworkUrl: null,
        spotifyTrackId,
        spotifyAlbumId: null,
        spotifyMatch: 'unmatched',
      },
      library: {
        id,
        title: name,
        artworkUrl: null,
        spotifyId: spotifyTrackId,
        album: null,
        albumName: preferred.albumName,
        trackCount: null,
      },
      matchReview: {
        candidates: [preferred, alternate],
        targetId: id,
        basis: 'track-name',
        value: `${preferred.artist} – ${name}`,
        decision: verified
          ? { targetId: id, trackIds: [id], changeId: 'fixture-review' }
          : null,
      },
    }
  }
  const unplayable = item(unplayableTitle, 'track_fixture_unplayable', null)
  const storedList = LastfmSimilarSchema.parse({
    provider: 'lastfm',
    kind: 'track',
    itemId: seedId,
    readAt: earliest,
    job: null,
    response: null,
    items: [
      {
        ...item(playingTitle, 'track_fixture_playable', alternateSpotifyId),
        spotifySource: 'manual',
        spotify: {
          spotifyId: manualSpotifyId,
          url: `https://open.spotify.com/track/${manualSpotifyId}`,
          title: 'Chosen Spotify Version',
          artists: ['Fixture Artist'],
          albumName: 'Selected Spotify Release',
          spotifyAlbumId: null,
          artworkUrl: null,
          durationSec: 244,
          trackCount: null,
        },
      },
      unplayable,
      item(verifiedTitle, 'track_fixture_verified', null, true),
    ],
  })
  const base = `/api/v1/lastfm/similar/tracks/${seedId}`
  await page.route(
    (url) => url.pathname === base,
    (route) =>
      route.fulfill({
        json: { statusCode: 200, message: 'OK', data: storedList },
      }),
  )
  const searches: string[] = []
  await page.route(
    (url) => url.pathname === `${base}/spotify-search`,
    async (route) => {
      const request = LastfmSimilarSpotifySearchInputSchema.parse(
        route.request().postDataJSON(),
      )
      searches.push(request.lastfmPath)
      await route.fulfill({
        json: {
          statusCode: 200,
          message: 'OK',
          data: LastfmSimilarSpotifySearchResultSchema.parse({
            query: request.query ?? unplayableTitle,
            lastfmPath: request.lastfmPath,
            searchId: 'fixture-spotify-search',
            searchedAt: earliest,
            candidates: [],
          }),
        },
      })
    },
  )
  const provisionalLibrarySearches: string[] = []
  await page.route(
    (url) =>
      url.pathname === `/api/v1/spotify/tracks/search/${unplayable.track.id}`,
    async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      provisionalLibrarySearches.push(route.request().method())
      await route.fulfill({
        status: 400,
        json: { statusCode: 400, message: 'Wrong search route.' },
      })
    },
  )

  await page.goto(
    `/tracks/${seedId}?tab=similar&similarSource=lastfm&view=table`,
  )
  await page
    .getByRole('button', {
      name: `Multiple matches for ${playingTitle}: 2 library entries`,
    })
    .click()
  const review = page.getByRole('dialog', { name: 'Review matches' })
  await expect(
    review.getByText(
      /Play uses Chosen Spotify Version from Selected Spotify Release on Spotify\./,
    ),
  ).toBeVisible()
  await review.getByRole('button', { name: 'Cancel' }).click()

  const searchDialog = page.getByRole('dialog', {
    name: 'Spotify track search',
  })
  const search = async (title: string) => {
    const row = page.getByRole('row').filter({ hasText: title })
    await (await rowSearch(row, title)).click()
  }
  await search(unplayableTitle)
  await expect(
    searchDialog.getByText('Last.fm suggestion', { exact: true }),
  ).toBeVisible()
  await searchDialog
    .getByRole('button', { name: 'Search', exact: true })
    .click()
  await expect.poll(() => searches).toEqual([unplayable.lastfmPath])
  expect(provisionalLibrarySearches).toEqual([])
  await searchDialog
    .getByRole('button', { name: 'Close Spotify track search' })
    .click()
  await search(verifiedTitle)
  await expect(
    searchDialog.getByText('Library track', { exact: true }),
  ).toBeVisible()
})
