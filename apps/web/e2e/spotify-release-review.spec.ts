import { expect, test } from '@playwright/test'
import { LibraryChangeSchema } from '@repo/schemas/library-changes'
import { CatalogMembershipInputSchema } from '@repo/schemas/manual-add'
import {
  SpotifyReleaseCandidateSchema,
  SpotifyReleaseChoiceSchema,
} from '@repo/schemas/spotify-release-review'
import { TrackDetailSchema } from '@repo/schemas/tracks'

const spotifyAlbumId = '1234567890ABCDEFGHIJKL'
const path = '/api/v1/manual-add/spotify-releases'
const trackId = 'fixture-review-track'
const secondTrackId = 'fixture-review-second-track'
const track = TrackDetailSchema.parse({
  id: trackId,
  mediaType: 'track',
  title: 'Release review track',
  artworkUrl: null,
  releaseDate: null,
  artists: ['Example artist'],
  albumName: 'Example release',
  album: null,
  albumLinkStrategy: null,
  albumTags: [],
  playlists: [],
  durationSec: null,
  dateAdded: null,
  spotifyTrackId: null,
  spotifyAlbumId,
  spotifyMatch: 'unmatched',
  spotifyUrl: null,
  isrc: null,
  scrobbles: 0,
  lastListenedAt: null,
  lastfmSources: [],
  scrobbledAlbums: [],
  isrcs: [],
  listedInLibrary: true,
  inLibrary: true,
  listening: {
    total: 0,
    firstListenedAt: null,
    lastListenedAt: null,
    months: [],
    sources: [],
  },
})
const chosen = SpotifyReleaseCandidateSchema.parse({
  id: 'fixture-review-album',
  title: 'Catalog edition',
  artists: track.artists,
  releaseDate: '2024-02-14',
  artworkUrl: null,
  inLibrary: false,
  hidden: false,
  editionOfId: null,
  trackCount: 4,
  listsTrack: true,
  spotifyObservation: true,
  spotifySnapshot: true,
  spotifyReference: true,
  spotifyUrl: true,
  musicBrainzRule: null,
  musicBrainzReleaseId: null,
  copiedUrl: false,
  sharedBarcode: true,
  blocked: null,
})
const protectedCandidate = SpotifyReleaseCandidateSchema.parse({
  ...chosen,
  id: 'fixture-review-protected',
  title: 'Protected edition',
  releaseDate: '2019',
  trackCount: 0,
  listsTrack: null,
  spotifyObservation: false,
  spotifySnapshot: false,
  musicBrainzRule: 'edition',
  musicBrainzReleaseId: '11111111-1111-4111-8111-111111111111',
  copiedUrl: true,
  blocked: 'An earlier decision protects this album.',
})
const change = LibraryChangeSchema.parse({
  id: 'fixture-release-decision',
  kind: 'album',
  action: 'spotify-release',
  actor: 'owner',
  rule: null,
  batchId: null,
  target: {
    id: chosen.id,
    title: chosen.title,
    by: 'Example artist',
    exists: true,
  },
  sources: [],
  names: [],
  nameCount: 0,
  scrobbles: 0,
  details: null,
  createdAt: '2026-10-02T00:00:00.000Z',
  undoneAt: null,
  reversible: true,
  canUndo: true,
  canRedo: false,
  blocked: null,
})

function success(data: unknown) {
  return { json: { statusCode: 200, message: 'OK', data } }
}

function pageOf(items: unknown[], size: number) {
  return { items, page: 1, size, totalCount: items.length, pageCount: 1 }
}

test('reviews offline, requires a fresh explicit choice and shares Undo across tracks', async ({
  page,
}) => {
  let revision = 'first-revision'
  let saved = false
  let hadChoice = false
  let expectedTrackId: string | null = trackId
  let writes = 0
  let providerWrites = 0
  for (const blockedPath of [
    '/api/v1/catalog/spotify-album-reference',
    '/api/v1/manual-add/add',
    '/api/v1/search/provider',
  ]) {
    await page.route(`**${blockedPath}`, async (route) => {
      providerWrites += 1
      await route.abort()
    })
  }
  for (const id of [trackId, secondTrackId]) {
    await page.route(`**/api/v1/tracks/${id}`, (route) =>
      route.fulfill(success({ ...track, id })),
    )
  }
  await page.route('**/api/v1/manual-add/membership', (route) => {
    const input = CatalogMembershipInputSchema.parse(
      route.request().postDataJSON(),
    )
    return route.fulfill(
      success({
        items: input.items.map(({ mediaType, externalId }) => ({
          mediaType,
          externalId,
          mediaItemId: null,
          ambiguous: !saved,
          ...(saved
            ? {
                releaseDecision: {
                  changeId: change.id,
                  targetId: chosen.id,
                  targetTitle: chosen.title,
                },
              }
            : { releaseConflict: { candidateCount: 2, hidden: false } }),
        })),
      }),
    )
  })
  await page.route(`**${path}?**`, (route) => {
    const { searchParams } = new URL(route.request().url())
    expect(searchParams.get('page')).toBe('1')
    expect(searchParams.get('size')).toBe('25')
    return route.fulfill(
      success(
        pageOf(
          saved
            ? []
            : [
                {
                  spotifyAlbumId,
                  title: track.albumName,
                  artists: track.artists,
                  libraryTracks: 2,
                  outsideTracks: 1,
                  candidateCount: 2,
                  hidden: false,
                },
              ],
          25,
        ),
      ),
    )
  })
  await page.route(`**${path}/${spotifyAlbumId}**`, (route) => {
    if (route.request().method() === 'GET') {
      expect(new URL(route.request().url()).searchParams.get('trackId')).toBe(
        expectedTrackId,
      )
      return route.fulfill(
        success({
          spotifyAlbumId,
          revision,
          previousTargetId: null,
          libraryTracks: 2,
          outsideTracks: 1,
          tracks: [
            { id: trackId, title: track.title, inLibrary: true },
            {
              id: secondTrackId,
              title: 'Second review track',
              inLibrary: true,
            },
            {
              id: 'fixture-review-outside',
              title: 'Outside review track',
              inLibrary: false,
            },
          ],
          candidates: expectedTrackId
            ? [chosen, protectedCandidate]
            : [
                {
                  ...chosen,
                  title: 'Catalog edition of the winter festival concert',
                  artists: ['North Coast Chamber Orchestra', 'Festival Chorus'],
                  sharedBarcode: undefined,
                  strongerEvidence: true,
                },
                {
                  ...protectedCandidate,
                  title: 'Another edition',
                  sharedBarcode: undefined,
                  spotifyReference: false,
                  musicBrainzRule: 'only',
                  blocked: null,
                },
              ],
          blocked: null,
        }),
      )
    }
    expect(route.request().method()).toBe('POST')
    writes += 1
    const choice = SpotifyReleaseChoiceSchema.parse(
      route.request().postDataJSON(),
    )
    expect(choice).toEqual({
      trackId: expectedTrackId ?? undefined,
      targetId: chosen.id,
      revision,
    })
    if (writes === 1) {
      revision = 'second-revision'
      return route.fulfill({
        status: 409,
        json: { statusCode: 409, message: 'The release evidence changed.' },
      })
    }
    saved = true
    hadChoice = true
    return route.fulfill(success(change))
  })
  const undone = {
    ...change,
    undoneAt: '2026-10-02T00:10:00.000Z',
    canUndo: false,
    canRedo: true,
  }
  await page.route('**/api/v1/library-changes?**', (route) => {
    const { searchParams } = new URL(route.request().url())
    const matches = hadChoice && searchParams.get('kind') === 'album'
    return route.fulfill(
      success(
        pageOf(
          matches ? [saved ? change : undone] : [],
          Number(searchParams.get('size') ?? 1),
        ),
      ),
    )
  })
  await page.route(`**/api/v1/library-changes/${change.id}/undo`, (route) => {
    expect(route.request().method()).toBe('POST')
    saved = false
    return route.fulfill(success(undone))
  })

  await page.goto(`/tracks/${trackId}`)
  const trigger = page.getByRole('button', {
    name: 'Review matches',
    exact: true,
  })
  await expect(
    page.getByText('2 albums match this Spotify release.'),
  ).toBeVisible()
  await trigger.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', {
    name: 'Review Spotify release matches',
  })
  const confirm = dialog.getByRole('button', { name: 'Use this album' })
  const choice = dialog.getByRole('radio', { name: /Catalog edition/ })
  await expect(choice).not.toBeChecked()
  await expect(
    dialog.getByText('Shares a barcode with another match.'),
  ).toHaveCount(2)
  await expect(dialog.getByText(/Stronger evidence/)).toHaveCount(0)
  await expect(confirm).toBeDisabled()
  await expect(
    dialog.getByRole('radio', { name: /Protected edition/ }),
  ).toBeDisabled()
  await expect(
    dialog.getByText('An earlier decision protects this album.'),
  ).toBeVisible()
  await expect(
    dialog.getByRole('link', { name: 'MusicBrainz source release' }),
  ).toBeVisible()
  await expect(
    dialog.getByText('Spotify URL copied from this ID'),
  ).toBeVisible()
  await dialog.getByText('2 library tracks', { exact: true }).click()
  await expect(
    dialog.getByRole('link', { name: 'Second review track' }),
  ).toHaveAttribute('href', `/tracks/${secondTrackId}`)
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  expect(writes).toBe(0)

  await page.getByRole('tab', { name: 'Sources' }).click()
  await trigger.click()
  await choice.check()
  await confirm.click()
  await expect(dialog.getByText('The release evidence changed.')).toBeVisible()
  await expect(choice).not.toBeChecked()
  await expect(confirm).toBeDisabled()
  await choice.check()
  await confirm.click()
  await expect(dialog).toHaveCount(0)
  await expect(
    page.getByText('Spotify release matched to', { exact: false }),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Undo', exact: true }),
  ).toBeEnabled()
  await expect(
    page.getByRole('button', { name: 'More actions for Catalog edition' }),
  ).toBeEnabled()

  expectedTrackId = secondTrackId
  await page.goto(`/tracks/${secondTrackId}`)
  await expect(
    page.getByText('Spotify release matched to', { exact: false }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(trigger).toBeVisible()

  expectedTrackId = null
  await page.goto('/tracks/matches?matchView=spotify-releases')
  const table = page.getByRole('table', { name: 'Spotify releases' })
  await expect(table.getByRole('row', { name: /Example release/ })).toHaveCount(
    1,
  )
  const review = table.getByRole('button', {
    name: 'Review matches for Example release',
  })
  await review.click()
  await expect(dialog.getByText(/Stronger evidence/)).toBeVisible()
  await expect(
    dialog.getByRole('link', { name: 'Sources' }).first(),
  ).toHaveAttribute('href', `/albums/${chosen.id}?tab=sources`)
  await expect(
    dialog.getByRole('link', { name: 'Open album' }).first(),
  ).toHaveAttribute('href', `/albums/${chosen.id}`)
  // A dialog inside the table inherits nowrap and clips long credits on phones.
  expect(
    await dialog.evaluate((element) =>
      [
        element,
        ...element.querySelectorAll('.dtl-dialog-body, .dtl-identity'),
      ].every((node) => node.scrollWidth <= node.clientWidth),
    ),
  ).toBe(true)
  await choice.check()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(review).toBeFocused()
  await review.click()
  await expect(choice).not.toBeChecked()
  await choice.check()
  await confirm.click()
  await expect(table.getByText('No Spotify releases to review.')).toBeVisible()
  await page
    .getByRole('link', { name: 'History', exact: true })
    .filter({ hasText: 'History' })
    .and(page.locator('a[href*="changeId"]'))
    .click()
  const row = page.getByRole('row', { name: /Matched Spotify release to/ })
  await row.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(
    row.getByRole('button', { name: 'Redo', exact: true }),
  ).toBeVisible()
  expect(writes).toBe(3)
  expect(providerWrites).toBe(0)
})
