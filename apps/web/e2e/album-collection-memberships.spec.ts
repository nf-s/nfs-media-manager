import { expect, test } from '@playwright/test'
import {
  AlbumCollectionMembershipPageSchema,
  SeriesAlbumMemberDetailSchema,
} from '@repo/schemas/musicbrainz-series-directory'

const albumId = 'pv-album-01'
const ordinaryId = 'fixture-ordinary-collection'
const ordinaryName = 'Studio Listening Shelf'
const seriesId = '11111111-1111-4111-8111-111111111211'
const groupId = '11111111-1111-4111-8111-111111111212'
const secondSeriesId = '11111111-1111-4111-8111-111111111213'
const seriesName = 'Regional Recordings'
const secondSeriesName = 'Studio Session Awards'
const sourceTitle = 'Harbour Session Original'
const revision = 'fixture-membership-v1'
const snapshotDate = '2026-01-01'
const relationId = 53
const sourcePage = 2
const sourceRoute = '/api/v1/musicbrainz-core/series'

function response<T>(data: T) {
  return { statusCode: 200, message: 'OK', data }
}

test('album badges retain collection links and open stored series membership evidence', async ({
  page,
}) => {
  const requestedPages = new Set<number>()
  const requestedSourcePages = new Set<string>()
  await page.route(
    new RegExp(`/api/v1/albums/${albumId}(?:\\?|$)`),
    async (route) => {
      const original = await route.fetch()
      const { data } = await original.json()
      await route.fulfill({
        response: original,
        json: response({
          ...data,
          playlists: [
            ...data.playlists,
            {
              kind: 'collection',
              id: ordinaryId,
              name: ordinaryName,
              position: 3,
            },
          ],
        }),
      })
    },
  )
  await page.route(
    `**/api/v1/albums/${albumId}/collection-memberships?**`,
    async (route) => {
      const query = new URL(route.request().url()).searchParams
      const membershipPage = Number(query.get('page'))
      requestedPages.add(membershipPage)
      const data = AlbumCollectionMembershipPageSchema.parse(
        membershipPage === 1
          ? {
              items: [
                {
                  name: ordinaryName,
                  collectionId: ordinaryId,
                  seriesId: null,
                  evidence: [
                    {
                      provider: 'library',
                      source: 'Saved collection membership',
                      rank: '3',
                      sourceId: ordinaryId,
                    },
                  ],
                },
                {
                  name: seriesName,
                  collectionId: null,
                  seriesId,
                  evidence: [
                    {
                      provider: 'musicbrainz-core',
                      source: 'Pinned MusicBrainz series roster',
                      rank: '11.5',
                      entityType: 'release_group',
                      entityId: groupId,
                      seriesId,
                      relationId,
                      rosterPage: sourcePage,
                      sourceOrder: 52,
                      sourcePosition: 53,
                      revision,
                      snapshotDate,
                    },
                    {
                      provider: 'musicbrainz-core',
                      source: 'Pinned MusicBrainz series roster',
                      rank: '2013 winner',
                      entityType: 'release_group',
                      entityId: groupId,
                      seriesId,
                      relationId: relationId + 1,
                      rosterPage: sourcePage,
                      sourceOrder: 52,
                      sourcePosition: 54,
                      revision,
                      snapshotDate,
                    },
                  ],
                },
              ],
              nextPage: 2,
            }
          : {
              items: [
                {
                  name: secondSeriesName,
                  collectionId: null,
                  seriesId: secondSeriesId,
                  evidence: [
                    {
                      provider: 'musicbrainz-core',
                      source: 'Pinned MusicBrainz series roster',
                      rank: '7',
                    },
                  ],
                },
              ],
              nextPage: null,
            },
      )
      await route.fulfill({ json: response(data) })
    },
  )
  await page.route(
    `**${sourceRoute}/${seriesId}/members/${relationId}?**`,
    async (route) => {
      const sourcePage = new URL(route.request().url()).searchParams.get('page')
      if (sourcePage) requestedSourcePages.add(sourcePage)
      const data = SeriesAlbumMemberDetailSchema.parse({
        series: {
          id: seriesId,
          name: seriesName,
          type: 'Release group series',
          typeId: seriesId,
          entityType: 'release_group',
          ordering: 'automatic',
          disambiguation: '',
          aliases: [],
          collectionId: null,
          revision,
          snapshotDate,
        },
        member: {
          id: groupId,
          relationId,
          entityType: 'release_group',
          title: sourceTitle,
          artist: 'Harbour Studio Trio',
          number: '11.5',
          sourceOrder: 52,
          ended: false,
          savedAlbumId: albumId,
          matchId: null,
        },
        revision,
        snapshotDate,
        albumPin: null,
        artworkUrl: null,
      })
      await route.fulfill({ json: response(data) })
    },
  )
  await page.route(`**/api/v1/album-collections/${ordinaryId}?**`, (route) =>
    route.fulfill({
      json: response({
        id: ordinaryId,
        name: ordinaryName,
        albumCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        items: { items: [], page: 1, size: 100, pageCount: 0, totalCount: 0 },
      }),
    }),
  )

  await page.goto(`/albums/${albumId}`)
  await expect(
    page.getByRole('heading', { name: 'Harbour Lights' }),
  ).toBeVisible()
  const badges = page.getByRole('group', { name: 'Collections' })
  const ordinary = badges.getByRole('link', { name: ordinaryName })
  await expect(ordinary).toBeVisible()
  const series = badges.getByRole('link', { name: seriesName })
  await expect(series).toHaveAttribute(
    'data-workspace-href',
    `/playlists/collections/${encodeURIComponent(`musicbrainz-series:${seriesId}`)}?mediaType=album`,
  )
  const more = page.getByRole('button', { name: 'More collections' })
  await expect(more).toBeVisible()
  expect([...requestedPages]).toEqual([1])
  await more.click()
  await expect(
    badges.getByRole('link', { name: secondSeriesName }),
  ).toBeVisible()
  await expect(more).toHaveCount(0)
  await expect(ordinary).toBeVisible()
  await expect(series).toBeVisible()
  expect([...requestedPages]).toEqual([1, 2])

  await badges
    .getByRole('button', { name: `Sources for ${ordinaryName}` })
    .click()
  const ordinaryEvidence = page.getByRole('region', { name: ordinaryName })
  await expect(
    ordinaryEvidence.getByText('Saved collection membership'),
  ).toBeVisible()
  await ordinaryEvidence
    .getByRole('button', { name: `Close sources for ${ordinaryName}` })
    .click()
  await badges
    .getByRole('button', { name: `Sources for ${seriesName}` })
    .click()
  const evidence = page.getByRole('region', { name: seriesName })
  for (const value of [
    'MusicBrainz Core',
    '11.5',
    '2013 winner',
    groupId,
    revision,
    snapshotDate,
  ])
    await expect(
      evidence.getByText(value, { exact: true }).first(),
    ).toBeVisible()
  await expect(
    evidence.getByText('Series position', { exact: true }),
  ).toHaveCount(2)
  expect([...requestedSourcePages]).toEqual([])
  const occurrences = evidence.getByRole('link', { name: 'View source album' })
  await expect(occurrences).toHaveCount(2)
  await occurrences.first().click()
  await expect(page.getByRole('heading', { name: sourceTitle })).toBeVisible()
  expect([...requestedSourcePages]).toEqual([String(sourcePage)])

  await page.goto(`/albums/${albumId}`)
  await ordinary.click()
  await expect(page.getByRole('heading', { name: ordinaryName })).toBeVisible()
})
