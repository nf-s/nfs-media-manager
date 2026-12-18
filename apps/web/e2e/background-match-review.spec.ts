import { expect, test } from '@playwright/test'
import { NeedsMatchPageSchema } from '@repo/schemas/find-match'
import { SpotifyTrackSearchSchema } from '@repo/schemas/spotify-track-search'
import {
  SimilarMatchResultSchema,
  TidalSimilarSchema,
  type SimilarMatchCandidate,
} from '@repo/schemas/tidal'

test('a submitted Similar match closes the dialog and a failure restores the checked edition', async ({
  page,
}) => {
  const seedId = 'track_3c533604ddc8e1666b42'
  const key = '930046'
  const title = 'Fixture Unbroken Arc'
  const first: SimilarMatchCandidate = {
    id: 'track_fixture_first_edition',
    title,
    artist: 'Fixture Artist',
    albumName: 'First Edition',
    releaseDate: '2025-06-01',
    durationSec: 241,
    scrobbles: 10,
    spotifyTrackId: null,
    artworkUrl: null,
    isrc: 'XZDEM2600046',
    preferred: true,
  }
  const second = {
    ...first,
    id: 'track_fixture_second_edition',
    albumName: 'Second Edition',
    preferred: false,
  }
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
        tidalId: key,
        title,
        artists: [first.artist],
        version: null,
        code: first.isrc,
        durationSec: first.durationSec,
        releaseDate: null,
        url: `https://tidal.com/browse/track/${key}`,
        state: 'library',
        spotify: null,
        library: {
          id: first.id,
          title,
          artworkUrl: null,
          spotifyId: null,
          album: null,
          albumName: first.albumName,
          trackCount: null,
        },
        libraryMatch: { basis: 'isrc', value: first.isrc },
        matchReview: {
          candidates: [first, second],
          targetId: first.id,
          basis: 'isrc',
          value: first.isrc,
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
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let requests = 0
  await page.route(
    `**/api/v1/tracks/${seedId}/similar/match`,
    async (route) => {
      expect(route.request().postDataJSON()).toMatchObject({
        targetId: second.id,
        trackIds: [second.id],
      })
      requests++
      if (requests === 1) {
        await held
        await route.fulfill({
          status: 503,
          json: { statusCode: 503, message: 'Fixture save failed' },
        })
      } else {
        await route.fulfill({
          json: {
            statusCode: 200,
            message: 'OK',
            data: SimilarMatchResultSchema.parse({ updated: true }),
          },
        })
      }
    },
  )
  await page.goto(`/tracks/${seedId}?tab=similar`)
  await page
    .getByRole('group', { name: 'Similar tracks from' })
    .getByRole('button', { name: 'TIDAL', exact: true })
    .click()
  const trigger = page.getByRole('button', {
    name: `Multiple matches for ${title}: 2 library entries`,
  })
  await trigger.click()
  const review = page.getByRole('dialog', { name: 'Review matches' })
  const checkbox = review.getByRole('checkbox', { name: /Second Edition/ })
  await checkbox.check()
  await review.getByRole('button', { name: 'Match this entry' }).click()
  try {
    await expect.poll(() => requests).toBe(1)
    await expect(review).not.toBeVisible({ timeout: 1000 })
    await expect(trigger).toBeFocused()
  } finally {
    release()
  }
  await expect(review).toBeVisible()
  await expect(checkbox).toBeChecked()
  await expect(review.getByRole('alert')).toContainText('Fixture save failed')
  await review.getByRole('button', { name: 'Match this entry' }).click()
  await expect.poll(() => requests).toBe(2)
  await expect(review).not.toBeVisible()
})

test('a match from saved results releases both dialogs and restores the exact confirmation after failure', async ({
  page,
}) => {
  const id = 'library-track_e385979c595d2871dc98'
  const title = 'Fixture recording'
  const otherTitle = 'Other recording'
  const selectedTitle = 'Fixture selected edition'
  const albumName = 'Fixture album'
  const searchId = 'fixture-interactive-search'
  const spotifyTrackId = '0000000000000000000001'
  const needsMatch = NeedsMatchPageSchema.parse({
    page: 1,
    size: 30,
    totalCount: 2,
    pageCount: 1,
    items: [title, otherTitle].map((name, index) => {
      const sourceId = index ? 'library-track_f385979c595d2871dc98' : id
      return {
        id: sourceId,
        identity: { title: name, year: null, credits: ['Fixture Artist'] },
        provider: 'spotify',
        jobId: null,
        step: 'spotify-track-search',
        outcome: 'needs-review',
        reason: 'several-exact-tracks',
        attemptedAt: null,
        candidateCount: 1,
        review: {
          revision: 'fixture-review',
          sourceName: name,
          sourceId,
          target: null,
          candidates: [],
        },
      }
    }),
  })
  const search = SpotifyTrackSearchSchema.parse({
    job: null,
    query: '',
    candidates: [],
    interactiveResults: [
      {
        searchId,
        query: title,
        searchedAt: '2026-10-01T00:00:00.000Z',
        candidates: [
          {
            spotifyTrackId,
            title: selectedTitle,
            artists: ['Fixture Artist'],
            albumName,
            spotifyAlbumId: null,
            durationSec: 240,
            artworkUrl: null,
            isrc: null,
            spotifyUrl: `https://open.spotify.com/track/${spotifyTrackId}`,
          },
        ],
      },
    ],
  })
  await page.route('**/api/v1/find-match/needs-match?**', (route) =>
    route.fulfill({
      json: { statusCode: 200, message: 'OK', data: needsMatch },
    }),
  )
  await page.route(`**/api/v1/spotify/tracks/search/${id}`, (route) =>
    route.fulfill({ json: { statusCode: 200, message: 'OK', data: search } }),
  )
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let requests = 0
  await page.route(
    `**/api/v1/spotify/tracks/search/${id}/accept`,
    async (route) => {
      expect(route.request().postDataJSON()).toEqual({
        searchId,
        spotifyTrackId,
      })
      requests++
      if (requests === 1) {
        await held
        await route.fulfill({
          status: 503,
          json: { statusCode: 503, message: 'Fixture match failed' },
        })
      } else {
        await route.fulfill({
          json: { statusCode: 200, message: 'OK', data: { targetId: id } },
        })
      }
    },
  )
  await page.goto('/tracks/matches?matchView=needs')
  await page.getByRole('button', { name: title }).click()
  const outer = page.getByRole('dialog', { name: 'Needs match' })
  await outer.getByRole('button', { name: 'Review saved results' }).click()
  const inner = page.getByRole('dialog', { name: 'Spotify track search' })
  await inner
    .getByRole('button', { name: `Review ${selectedTitle} from ${albumName}` })
    .click()
  const confirm = inner.getByRole('button', { name: 'Confirm Spotify match' })
  await confirm.click()
  try {
    await expect.poll(() => requests).toBe(1)
    await expect(inner).toBeHidden()
    await expect(outer).toBeHidden()
    await page.getByRole('button', { name: otherTitle }).click()
    await expect(outer).toContainText(otherTitle)
  } finally {
    release()
  }
  await expect(page.getByText('Matching on Spotify…')).toBeHidden()
  await expect(outer).toContainText(otherTitle)
  await outer.getByRole('button', { name: 'Close review' }).click()
  await expect(inner.getByRole('alert')).toContainText('Fixture match failed')
  await expect(inner.getByText(selectedTitle, { exact: true })).toBeVisible()
  await expect(outer).toBeHidden()
  await inner.getByRole('button', { name: 'Could not save match' }).click()
  await expect.poll(() => requests).toBe(2)
  await expect(inner).toBeHidden()
  await expect(outer).toBeHidden()
})

test('a failed album link keeps its draft while another scrobble is open', async ({
  page,
  isMobile,
}) => {
  const first = 'First scrobbled album'
  const second = 'Second scrobbled album'
  const items = [first, second].map((albumName, index) => ({
    albumName,
    artistName: 'Fixture artist',
    scrobbles: 2 - index,
    lastListenedAt: '2026-01-01T00:00:00.000Z',
    reason: 'ambiguous',
    album: null,
    candidates: [
      {
        id: 'album-' + index,
        slug: 'example-' + index,
        title: 'Library album ' + index,
        artists: [],
      },
    ],
  }))
  await page.route('**/api/v1/lastfm/links?*', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          page: 1,
          size: 50,
          totalCount: 2,
          pageCount: 1,
          items,
          summary: [],
        },
      },
    }),
  )
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/v1/lastfm/links', async (route) => {
    expect(route.request().method()).toBe('PUT')
    await held
    await route.fulfill({
      status: 409,
      json: { statusCode: 409, message: 'Fixture link failed' },
    })
  })
  await page.goto('/imports/lastfm?mediaType=album')
  const open = (name: string) =>
    page
      .getByRole('row')
      .filter({ hasText: name })
      .getByRole('button', { name: 'Link album', exact: true })
      .click()
  const original = page.getByRole('dialog', { name: first })
  const newer = page.getByRole('dialog', { name: second })
  await open(first)
  const search = original.getByRole('searchbox')
  await expect(
    isMobile
      ? original.getByRole('button', { name: 'Close scrobble link' })
      : search,
  ).toBeFocused()
  await search.fill('Work in progress')
  try {
    await original.getByRole('button', { name: 'Link', exact: true }).click()
    await expect(original).toBeHidden()
    await open(second)
    await expect(newer).toBeVisible()
  } finally {
    release()
  }
  await expect(
    page.getByText('Saving scrobble link…', { exact: true }),
  ).toBeHidden()
  await expect(newer).toBeVisible()
  await newer.getByRole('button', { name: 'Close scrobble link' }).click()
  await expect(original).toContainText('Fixture link failed')
  await expect(search).toHaveValue('Work in progress')
  if (isMobile) await expect(search).not.toBeFocused()
  await page.keyboard.press('Escape')
  await expect(original).toBeHidden()
})
