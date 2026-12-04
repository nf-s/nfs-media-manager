import { expect, test, type Page } from '@playwright/test'
import {
  SourceSnapshotPageSchema,
  SourceSnapshotSchema,
} from '@repo/schemas/media'
import { DIRECT_PROVIDER_RESPONSE_SOURCE } from '@repo/schemas/provider-response'
import {
  SpotifyInteractiveTrackSearchInputSchema,
  SpotifyInteractiveTrackSearchResultSchema,
  SpotifyTrackSearchSchema,
} from '@repo/schemas/spotify-track-search'
import { TrackDuplicateRecordingComparisonSchema } from '@repo/schemas/track-duplicates'
import { webOrigin } from './preview'

const trackId = 'library-track_e385979c595d2871dc98'
const otherId = 'track_83307f487a95e9ada8c9'
const date = '2026-01-03T00:00:00.000Z'
const firstMbid = '11111111-1111-4111-8111-111111111111'
const secondMbid = '22222222-2222-4222-8222-222222222222'
const spotifyTrackId = 'pvuFtXDkXDbZZYG0fD2Pej'

const result = (data: unknown) => ({
  json: { statusCode: 200, message: 'OK', data },
})

function recordingEvidence(mbid: string, snapshotId: string) {
  return {
    status: 'confirmed',
    reason: null,
    snapshotId,
    exportName: 'fixture-export',
    recordings: [
      {
        mbid,
        method: 'track-redirect',
        lengthMs: 180_000,
        isrcs: [],
        spotifyTrackIds: [spotifyTrackId],
        tidalTrackIds: [],
      },
    ],
  }
}

async function mockSnapshot(page: Page, itemId: string, snapshotId: string) {
  const path = `${webOrigin}/api/v1/media/${itemId}/sources/musicbrainz`
  const snapshot = {
    id: snapshotId,
    provider: 'musicbrainz',
    source: DIRECT_PROVIDER_RESPONSE_SOURCE,
    jobId: null,
    createdAt: date,
  }
  await page.route(`${path}/history?*`, (route) =>
    route.fulfill(
      result(
        SourceSnapshotPageSchema.parse({
          items: [snapshot],
          totalCount: 1,
          pageCount: 1,
          page: 1,
          size: 20,
        }),
      ),
    ),
  )
  const snapshotPath = `${path}/snapshots/${snapshotId}`
  await page.route(snapshotPath, (route) =>
    route.fulfill(
      result(
        SourceSnapshotSchema.parse({
          ...snapshot,
          normalizedData: null,
          data: { contractVersion: 1, savedResponse: snapshotId },
        }),
      ),
    ),
  )
  return snapshotPath
}

test('duplicate review opens the saved response behind different recording IDs', async ({
  page,
}) => {
  const tracks = [
    {
      id: trackId,
      name: 'Faraway Light',
      creator: 'Fixture Band',
      matches: [],
    },
    {
      id: otherId,
      name: 'Faraway Light (Edit)',
      creator: 'Fixture Band',
      matches: [],
    },
  ]
  const trackIds = tracks.map(({ id }) => id)
  const groupId = 'fixture-recording-conflict'
  await page.route('**/api/v1/tracks/match-diagnostics?*', (route) =>
    route.fulfill(
      result({ providers: [], items: tracks, totalCount: 2, pageCount: 1 }),
    ),
  )
  await page.route('**/api/v1/tracks/duplicates/layout?*', (route) =>
    route.fulfill(
      result({
        totalRows: 2,
        groups: [
          {
            id: groupId,
            rule: 'key',
            evidence: ['Same artist'],
            cautions: [],
            memberCount: 2,
            scrobbles: 0,
            memberIds: trackIds,
            merge: null,
            offset: 0,
            rowCount: 2,
          },
        ],
      }),
    ),
  )
  const firstSnapshot = 'fixture-duplicate-first-response'
  const secondSnapshot = 'fixture-duplicate-second-response'
  const snapshotPath = await mockSnapshot(page, trackId, firstSnapshot)
  let comparisons = 0
  await page.route('**/api/v1/tracks/duplicates/musicbrainz', (route) => {
    comparisons++
    expect(route.request().postDataJSON()).toEqual({ groupId, trackIds })
    return route.fulfill(
      result(
        TrackDuplicateRecordingComparisonSchema.parse({
          relation: 'different',
          tracks: tracks.map(({ id, name, creator }, index) => ({
            id,
            title: name,
            by: creator,
            evidence: recordingEvidence(
              index === 0 ? firstMbid : secondMbid,
              index === 0 ? firstSnapshot : secondSnapshot,
            ),
          })),
        }),
      ),
    )
  })
  await page.goto('/tracks/matches?duplicates=true')
  await page
    .getByRole('button', { name: 'MusicBrainz evidence for this suggestion' })
    .click()
  const dialog = page.getByRole('dialog', {
    name: 'MusicBrainz evidence for this suggestion',
  })
  expect(comparisons).toBe(0)
  await dialog.getByRole('button', { name: 'Check MusicBrainz' }).click()
  await expect(
    dialog.getByText('Different MusicBrainz recordings'),
  ).toBeVisible()
  for (const mbid of [firstMbid, secondMbid]) {
    await expect(dialog.getByRole('link', { name: mbid })).toHaveAttribute(
      'href',
      `https://musicbrainz.org/recording/${mbid}`,
    )
  }
  const saved = dialog.getByRole('link', { name: 'Saved response' })
  await expect(saved.nth(1)).toHaveAttribute(
    'href',
    new RegExp(`sourceSnapshot=${secondSnapshot}`),
  )
  const response = page.waitForResponse(snapshotPath, { timeout: 12_000 })
  await saved.first().click()
  expect((await response).ok()).toBe(true)
  await expect(page.getByText('Stored response', { exact: true })).toBeVisible()
  expect(comparisons).toBe(1)
})

test('Spotify Search displays recording evidence and keeps the edited query usable', async ({
  page,
}) => {
  const snapshotId = 'fixture-spotify-musicbrainz-response'
  const snapshotPath = await mockSnapshot(page, trackId, snapshotId)
  const searches: { query: string; intent?: 'match' }[] = []
  const path = `${webOrigin}/api/v1/spotify/tracks/search/${trackId}`
  await page.route(path, (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill(
        result(
          SpotifyTrackSearchSchema.parse({
            job: null,
            query: '',
            candidates: [],
          }),
        ),
      )
    }
    const input = SpotifyInteractiveTrackSearchInputSchema.parse(
      route.request().postDataJSON(),
    )
    searches.push(input)
    const first = searches.length === 1
    return route.fulfill(
      result(
        SpotifyInteractiveTrackSearchResultSchema.parse({
          searchId: `fixture-search-${searches.length}`,
          query: input.query,
          searchedAt: date,
          musicBrainzEvidence: first
            ? recordingEvidence(firstMbid, snapshotId)
            : undefined,
          candidates: first
            ? []
            : [
                {
                  spotifyTrackId,
                  title:
                    searches.length === 2
                      ? 'Fixture edited recording'
                      : 'Fixture keyboard recording',
                  artists: ['Fixture Band'],
                  albumName: null,
                  spotifyAlbumId: null,
                  durationSec: 180,
                  artworkUrl: null,
                  isrc: null,
                  spotifyUrl: `https://open.spotify.com/track/${spotifyTrackId}`,
                },
              ],
        }),
      ),
    )
  })
  const sourcePath = `/tracks/${trackId}?tab=sources&sourceProvider=spotify`
  const openSearch = page.getByRole('button', {
    name: 'Search Spotify',
    exact: true,
  })
  const dialog = page.getByRole('dialog', { name: 'Spotify track search' })
  const query = dialog.getByRole('searchbox', { name: 'Search Spotify' })
  const submit = dialog.getByRole('button', { name: 'Search', exact: true })
  await page.goto(sourcePath)
  await openSearch.click()
  await expect(query).toHaveValue(/Faraway Light/)
  await submit.click()
  await expect(dialog.getByRole('button', { name: 'No matches' })).toBeVisible()
  const evidence = dialog.getByRole('link', {
    name: 'MusicBrainz evidence',
    exact: true,
  })
  const destination = await evidence.getAttribute('href')
  expect(decodeURIComponent(destination ?? '')).toContain(snapshotId)
  const [response] = await Promise.all([
    page.waitForResponse(snapshotPath, { timeout: 12_000 }),
    evidence.click(),
  ])
  expect(response.ok()).toBe(true)
  await expect(dialog).toBeHidden()
  await expect(page.getByText('Stored response', { exact: true })).toBeVisible()

  await page.goto(sourcePath)
  await openSearch.click()
  await query.fill('Alternative fixture query')
  await submit.click()
  await expect(
    dialog.getByText('Fixture edited recording', { exact: true }),
  ).toBeVisible()
  await expect(query).toHaveValue('Alternative fixture query')
  await query.fill('Keyboard fixture query')
  await query.press('Enter')
  await expect(
    dialog.getByText('Fixture keyboard recording', { exact: true }),
  ).toBeVisible()
  await expect(query).toHaveValue('Keyboard fixture query')
  expect(searches).toHaveLength(3)
  expect(searches[0]).toMatchObject({ intent: 'match' })
  expect(searches[1]).toEqual({ query: 'Alternative fixture query' })
  expect(searches[2]).toEqual({ query: 'Keyboard fixture query' })
})
