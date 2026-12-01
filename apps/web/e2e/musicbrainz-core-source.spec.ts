import { expect, test } from '@playwright/test'
import type { JsonValue } from '@repo/schemas/common'
import { MusicBrainzCoreAlbumDataSchema } from '@repo/schemas/musicbrainz-core-album-data'

const groupId = '11111111-1111-4111-8111-111111111111'
const releaseId = '22222222-2222-4222-8222-222222222222'
const pin = {
  groupId,
  revision: 'core-fixture-v1',
  snapshotDate: '2026-11-28',
}
const lastFmUrl = 'https://www.last.fm/music/Fixture+Artist/Fixture+Album'

const groupSections: Record<string, JsonValue[][]> = {
  identity: [[{ raw: { name: 'Fixture Album' } }]],
  editions: [[{ id: releaseId, title: 'Fixture Edition' }]],
  relationships: [
    [
      {
        direction: 'forward',
        type: { name: 'DJ mix' },
        entity1: { name: 'Fixture Mix' },
      },
    ],
    [
      {
        direction: 'backward',
        type: { name: 'Part of series' },
        entity0: { name: 'Fixture Series' },
      },
    ],
  ],
  annotations: [[{ annotation: { text: 'Fixture annotation' } }]],
}
const editionSections: Record<string, JsonValue[][]> = {
  identity: [[{ raw: { name: 'Fixture Edition' } }]],
  dates: [
    [{ raw: { date_year: 2005 }, country: 'US' }],
    [{ raw: { date_year: 2006, date_month: 9 }, area: { name: 'Australia' } }],
  ],
  tracks: [
    [
      {
        raw: { number: 'A1', name: 'Fixture Opening Track', length: 84000 },
        mediumPosition: 1,
      },
    ],
  ],
  credits: [[{ raw: { name: 'Fixture Artist' } }]],
}

test('shows the pinned series import and opens its source data and editions', async ({
  page,
}) => {
  let releaseMatch = () => {}
  const heldMatch = new Promise<void>((resolve) => {
    releaseMatch = resolve
  })
  await page.route('**/api/v1/find-match/musicbrainz?**', async (route) => {
    await heldMatch
    await route.fulfill({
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
    })
  })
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
      const page = Number(params.get('page'))
      const sections = Object.entries(edition ? editionSections : groupSections)
      const pages = sections.flatMap(([section, items]) =>
        items.map((entries, index) => ({
          section,
          page: index + 1,
          pages: items.length,
          items: entries,
        })),
      )
      expect(pages[page - 1]).toBeDefined()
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
            record: {
              index: {
                kind: edition ? 'edition' : 'group',
                id: edition ? releaseId : groupId,
                title: edition ? 'Fixture Edition' : 'Fixture Album',
                sections: Object.fromEntries(
                  sections.map(([name, items]) => [name, items.length]),
                ),
              },
              ...pages[page - 1],
            },
            editions: edition
              ? []
              : [{ id: releaseId, title: 'Fixture Edition' }],
            nextPage: page < pages.length ? page + 1 : null,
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
  try {
    await expect(core.getByText('Loading match', { exact: true })).toBeVisible()
    await expect(core.getByText('Needs ID', { exact: true })).toHaveCount(0)
  } finally {
    releaseMatch()
  }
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
  await expect(core.getByText(/"identity"/)).toBeVisible()
  await expect(
    core.getByRole('link', { name: 'CC BY-NC-SA 3.0' }),
  ).toBeVisible()

  await core.getByRole('button', { name: 'Next page' }).click()
  await expect(core.getByText('Page 2', { exact: true })).toBeVisible()
  expect(calls.at(-1)).toEqual({ page: '2', releaseId: null })
  const section = core.getByRole('combobox', { name: 'Source section' })
  await expect(section).toHaveValue('editions')
  await section.selectOption({ label: 'Annotations' })
  await expect(
    core.getByText('Fixture annotation', { exact: true }),
  ).toBeVisible()
  expect(calls.at(-1)).toEqual({ page: '5', releaseId: null })
  await core.getByRole('button', { name: 'Previous page' }).click()
  await expect(core.getByText('Fixture Series', { exact: true })).toBeVisible()
  await expect(section).toHaveValue('relationships')
  expect(calls.at(-1)).toEqual({ page: '4', releaseId: null })
  await core
    .locator('summary')
    .filter({ hasText: /^Editions$/ })
    .click()
  await core.getByRole('button', { name: 'Fixture Edition' }).click()
  await expect(section).toHaveValue('identity')
  expect(calls.at(-1)).toEqual({ page: '1', releaseId })
  await section.selectOption({ label: 'Tracks' })
  await expect(core.getByText('Fixture Opening Track · 1:24')).toBeVisible()
  expect(calls.at(-1)).toEqual({ page: '4', releaseId })
  await core.getByRole('button', { name: 'Previous page' }).click()
  await expect(core.getByText('2006-09', { exact: true })).toBeVisible()
  await expect(section).toHaveValue('dates')
  expect(calls.at(-1)).toEqual({ page: '3', releaseId })
  await core.getByRole('button', { name: 'Back to release group' }).click()
  await expect(core.getByText('Fixture Series', { exact: true })).toBeVisible()
  await expect(section).toHaveValue('relationships')
})
