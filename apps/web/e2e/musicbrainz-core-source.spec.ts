import { expect, test } from '@playwright/test'
import type { JsonValue } from '@repo/schemas/common'
import { MusicBrainzCoreAlbumDataSchema } from '@repo/schemas/musicbrainz-core-album-data'
import { AlbumDetailSchema, MediaSourcesSchema } from '@repo/schemas/media'

const groupId = '11111111-1111-4111-8111-111111111111'
const releaseId = '22222222-2222-4222-8222-222222222222'
const pin = {
  groupId,
  revision: 'core-fixture-v1',
  snapshotDate: '2026-11-28',
}
const lastFmUrl = 'https://www.last.fm/music/Fixture+Artist/Fixture+Album'
const discogsAddress = {
  service: 'discogs',
  referenceType: 'master',
  externalId: '12345',
  url: 'https://www.discogs.com/master/12345-fixture',
  scope: 'release-group',
  musicBrainzId: groupId,
}

const groupSections: Record<string, JsonValue[][]> = {
  identity: [
    [
      {
        table: 'release_group',
        raw: { name: 'Fixture Album' },
        primaryType: { name: 'Album' },
        artistCredit: { name: 'Fixture Group Artist', artist_count: 1 },
      },
    ],
  ],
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
        entity0: { kind: 'series', name: 'Fixture Series' },
        entity1: { kind: 'release_group', id: groupId },
        link: { end_date_year: 2000, ended: false },
        attributes: [
          {
            type: { name: 'number' },
            text: { text_value: '001' },
            credit: { credited_as: 'Fixture Relationship Credit' },
          },
        ],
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
        table: 'track',
        raw: {
          number: 'A1',
          name: 'Fixture Opening Track',
          length: 84000,
          is_data_track: false,
        },
        mediumPosition: 1,
        recording: { name: 'Fixture Recording', video: false },
        credits: [
          {
            table: 'artist_credit_name',
            raw: { position: 0, name: 'Fixture Track Credit', join_phrase: '' },
            artist: { name: 'Fixture Canonical Artist' },
          },
        ],
      },
    ],
  ],
  credits: [[{ raw: { name: 'Fixture Edition Credit', position: 0 } }]],
}

test('shows the pinned series import and opens its source data and editions', async ({
  page,
}) => {
  await page.route('**/api/v1/albums/pv-album-01', async (route) => {
    const response = await route.fetch()
    const album = AlbumDetailSchema.parse((await response.json()).data)
    await route.fulfill({
      response,
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          ...album,
          providerReferences: album.providerReferences.filter(
            ({ provider }) => provider !== 'discogs',
          ),
          links: album.links.filter(({ provider }) => provider !== 'discogs'),
        },
      },
    })
  })
  await page.route('**/api/v1/media/pv-album-01/sources', async (route) => {
    const response = await route.fetch()
    const sources = MediaSourcesSchema.parse((await response.json()).data)
    await route.fulfill({
      response,
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          ...sources,
          providers: sources.providers.filter(({ id }) => id !== 'discogs'),
        },
      },
    })
  })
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
          coreAlbumAddresses: [discogsAddress],
          coreProviderAddresses: [{ ...discogsAddress, provider: 'discogs' }],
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
                {
                  label: 'Source artists',
                  value: edition
                    ? 'Fixture Edition Artist'
                    : 'Fixture Group Artist',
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
  const discogs = sources
    .getByRole('listitem')
    .filter({ has: page.getByText('Discogs', { exact: true }) })
  await expect(discogs.getByText('ID known', { exact: true })).toBeVisible()
  await discogs.locator('summary').first().click()
  await expect(
    discogs.getByRole('link', { name: 'MusicBrainz Core · Release group' }),
  ).toHaveAttribute('href', `https://musicbrainz.org/release-group/${groupId}`)
  expect(calls).toEqual([])
  await core.locator('summary').first().click()
  await expect(
    core.getByRole('link', { name: discogsAddress.externalId }),
  ).toHaveAttribute('href', discogsAddress.url)
  await expect(core.getByText(pin.revision, { exact: true })).toBeVisible()
  await expect(
    core
      .getByRole('region', { name: 'MusicBrainz Core', exact: true })
      .getByText('Fixture Group Artist', { exact: true }),
  ).toBeVisible()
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
  await core.getByText('Open source data', { exact: true }).click()
  await section.selectOption({ label: 'Annotations' })
  await expect(
    core.getByText('Fixture annotation', { exact: true }),
  ).toBeVisible()
  expect(calls.at(-1)).toEqual({ page: '5', releaseId: null })
  await core.getByRole('button', { name: 'Previous page' }).click()
  await expect(core.getByText('Fixture Series', { exact: true })).toBeVisible()
  const relationships = core.getByRole('region', { name: 'Relationships' })
  await expect(relationships.getByText('001', { exact: true })).toBeVisible()
  await expect(
    relationships.getByText('Fixture Relationship Credit'),
  ).toBeVisible()
  await expect(relationships.getByText('2000', { exact: true })).toBeVisible()
  await expect(section).toHaveValue('relationships')
  expect(calls.at(-1)).toEqual({ page: '4', releaseId: null })
  await core
    .locator('summary')
    .filter({ hasText: /^Editions$/ })
    .click()
  await core.getByRole('button', { name: 'Fixture Edition' }).click()
  await expect(section).toHaveValue('identity')
  await expect(core.getByText('Fixture Edition Artist')).toBeVisible()
  expect(calls.at(-1)).toEqual({ page: '1', releaseId })
  await section.selectOption({ label: 'Tracks' })
  await expect(core.getByText('Fixture Opening Track · 1:24')).toBeVisible()
  const tracks = core.getByRole('region', { name: 'Tracks' })
  await expect(tracks.getByText('Fixture Recording')).toBeVisible()
  await expect(tracks.getByText('Fixture Track Credit')).toBeVisible()
  await expect(tracks.getByText('Fixture Canonical Artist')).toBeVisible()
  await expect(tracks.getByText('0', { exact: true })).toBeVisible()
  expect(calls.at(-1)).toEqual({ page: '4', releaseId })
  await core.getByRole('button', { name: 'Previous page' }).click()
  await expect(
    core
      .getByRole('region', { name: 'Release dates' })
      .getByText('Sep 2006', { exact: true }),
  ).toBeVisible()
  await expect(section).toHaveValue('dates')
  expect(calls.at(-1)).toEqual({ page: '3', releaseId })
  await core.getByRole('button', { name: 'Back to release group' }).click()
  await expect(core.getByText('Fixture Series', { exact: true })).toBeVisible()
  await expect(section).toHaveValue('relationships')
})

test('shows the reference record when the snapshot has no expanded pack', async ({
  page,
}) => {
  await page.route('**/api/v1/find-match/musicbrainz?**', (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: {
          core: null,
          coreAlbum: { ...pin, releaseId },
          coreImport: { ...pin, updatedAt: '2026-11-29T00:00:00.000Z' },
          liveRecording: null,
        },
      },
    }),
  )
  await page.route(
    `**/api/v1/musicbrainz-core/albums/${groupId}/data?**`,
    (route) => {
      const edition = new URL(route.request().url()).searchParams.has(
        'releaseId',
      )
      const group = {
        id: groupId,
        title: 'Fixture Reference Group',
        'secondary-types': ['Compilation', 'Live'],
        relations: [
          { type: 'discography entry', url: { resource: lastFmUrl } },
        ],
      }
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
                  label: 'Source artists',
                  value: edition
                    ? 'Fixture Reference Edition Artist'
                    : 'Fixture Reference Group Artist',
                },
              ],
            },
            record: edition
              ? {
                  group,
                  edition: {
                    groupId,
                    kind: 'edition',
                    edition: {
                      id: releaseId,
                      'track-count': 0,
                      barcode: '00123456',
                    },
                  },
                }
              : group,
            editions: [],
            nextPage: null,
            detailCoverage: 'reference-record',
          }),
        },
      })
    },
  )
  await page.goto('/albums/pv-album-01?tab=sources')
  const core = page
    .getByRole('list', { name: 'Sources', exact: true })
    .getByRole('listitem')
    .filter({ has: page.getByText('MusicBrainz Core', { exact: true }) })
  await expect(core.getByText('Imported', { exact: true })).toBeVisible()
  await core.locator('summary').first().click()
  await expect(core.getByText('Fixture Reference Edition Artist')).toBeVisible()
  const reference = core.getByRole('region', { name: 'Reference record' })
  await expect(reference.getByText('0', { exact: true })).toBeVisible()
  await expect(reference.getByText('00123456')).toBeVisible()
  await expect(
    reference.getByRole('link', { name: lastFmUrl }),
  ).toHaveAttribute('href', lastFmUrl)
  await core.getByRole('button', { name: 'Back to release group' }).click()
  await expect(core.getByText('Fixture Reference Group Artist')).toBeVisible()
  await expect(reference.getByText('Compilation')).toBeVisible()
  await expect(reference.getByText('Live', { exact: true })).toBeVisible()
  await expect(reference.getByText('00123456')).toHaveCount(0)
})
