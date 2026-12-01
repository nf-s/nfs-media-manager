import { expect, test } from '@playwright/test'
import { MusicBrainzCoreAlbumDataSchema } from '@repo/schemas/musicbrainz-core-album-data'

const groupId = '11111111-1111-4111-8111-111111111111'
const releaseId = '22222222-2222-4222-8222-222222222222'
const pin = {
  groupId,
  revision: 'core-fixture-v1',
  snapshotDate: '2026-11-28',
}
const lastFmUrl = 'https://www.last.fm/music/Fixture+Artist/Fixture+Album'

test('shows the pinned series import and opens its source data and editions', async ({
  page,
}) => {
  await page.route('**/api/v1/find-match/musicbrainz?**', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          core: null,
          coreAlbum: pin,
          coreImport: { ...pin, updatedAt: '2026-11-29T00:00:00.000Z' },
          liveRecording: null,
        },
      },
    }),
  )
  const calls: { page: string | null; releaseId: string | null }[] = []
  await page.route(
    `**/api/v1/musicbrainz-core/albums/${groupId}/data?**`,
    (route) => {
      const params = new URL(route.request().url()).searchParams
      expect(params.get('revision')).toBe(pin.revision)
      expect(params.get('snapshotDate')).toBe(pin.snapshotDate)
      calls.push({
        page: params.get('page'),
        releaseId: params.get('releaseId'),
      })
      const edition = params.get('releaseId') === releaseId
      const first = params.get('page') === '1'
      return route.fulfill({
        json: {
          statusCode: 200,
          message: 'OK',
          data: MusicBrainzCoreAlbumDataSchema.parse({
            ...pin,
            ...(edition ? { releaseId } : {}),
            details: {
              provider: 'musicbrainz-core',
              facts: [
                {
                  label: 'Title',
                  value: edition ? 'Fixture Edition' : 'Fixture Album',
                },
              ],
              links: [{ label: 'Last.fm', url: lastFmUrl }],
            },
            record: edition
              ? { packaging: 'Fixture sleeve' }
              : {
                  aliases: ['Fixture alias'],
                  annotations: ['Fixture annotation'],
                },
            editions:
              edition || !first
                ? []
                : [{ id: releaseId, title: 'Fixture Edition' }],
            nextPage: !edition && first ? 2 : null,
            detailCoverage: 'expanded',
          }),
        },
      })
    },
  )

  await page.goto('/albums/pv-album-01?tab=sources')
  const sources = page.getByRole('list', { name: 'Sources', exact: true })
  const core = sources
    .getByRole('listitem')
    .filter({ has: page.getByText('MusicBrainz Core', { exact: true }) })
  await expect(core.getByText('Imported', { exact: true })).toBeVisible()
  expect(calls).toEqual([])
  await core.locator('summary').first().click()
  await expect(core.getByText(pin.revision, { exact: true })).toBeVisible()
  await expect(core.getByRole('link', { name: /Last.fm/ })).toHaveAttribute(
    'href',
    lastFmUrl,
  )
  // The development React mount can abort an in-flight request and remount.
  expect(calls.length).toBeGreaterThan(0)
  expect(
    calls.every(({ page, releaseId }) => page === '1' && releaseId === null),
  ).toBe(true)
  await core.getByText('Open source data', { exact: true }).click()
  await expect(core.getByText(/"annotations"/)).toBeVisible()
  await expect(
    core.getByRole('link', { name: 'CC BY-NC-SA 3.0' }),
  ).toBeVisible()

  await core.getByRole('button', { name: 'Next page' }).click()
  await expect(core.getByText('Page 2', { exact: true })).toBeVisible()
  expect(calls.at(-1)).toEqual({ page: '2', releaseId: null })
  await core.getByRole('button', { name: 'Previous page' }).click()
  await core.getByText('Editions', { exact: true }).click()
  await core.getByRole('button', { name: 'Fixture Edition' }).click()
  await expect(core.getByText('Fixture sleeve', { exact: false })).toBeVisible()
  expect(calls.at(-1)).toEqual({ page: '1', releaseId })
  await core.getByRole('button', { name: 'Back to release group' }).click()
  await expect(core.getByText('Fixture Album', { exact: true })).toBeVisible()
})
