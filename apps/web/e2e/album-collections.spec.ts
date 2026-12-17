import { routeQueuedBatch, routeQueuedJob } from './fixtures/jobs'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  AlbumCollectionMetadataInputSchema,
  QueueAlbumCollectionMetadataSchema,
  type AlbumCollectionMetadataInput,
  type QueueAlbumCollectionMetadata,
} from '@repo/schemas/album-collections'
import type { SeriesMember } from '@repo/schemas/musicbrainz-series-directory'

const fixtureId = 'synthetic-album-collection'
const jobId = 'synthetic-collection-scan'
const count = 600
const seriesId = '11111111-1111-4111-8111-111111111101'
const archiveSeriesId = '11111111-1111-4111-8111-111111111103'
const sourceAlbum = '11111111-1111-4111-8111-111111111110'
const seriesCount = 500
const firstSeriesTitle = 'Synthetic Source Album'
const lastSeriesTitle = 'Last Source Album'
const firstSeriesArtist = 'The Lantern Choir feat. Studio Quartet'
const linkedPreviewAlbumId = 'pv-album-01'
const seriesArtwork = 'https://fixture.invalid/series-cover.gif'
const seriesSnapshot = '2026-01-01'
const seriesRevision = 'series-fixture-v1'
const albumRevision = 'core-album-fixture-v1'
const date = '2025-01-01T00:00:00.000Z'
const sources = [
  {
    provider: 'fixture',
    providerLabel: 'Fixture Provider',
    name: 'Fixture Collection',
    url: 'https://fixture.invalid/collection',
  },
  {
    provider: 'unverified',
    providerLabel: 'Other Source',
    name: 'Other Collection',
    url: 'https://fixture.invalid/other-collection',
  },
]

test('saved collection sources and series types work across the directory and detail', async ({
  page,
}) => {
  await page.goto('/collections?mediaType=album')
  const table = page.getByRole('table', { name: 'Collections & series' })
  const core = table.getByRole('link', { name: 'Harbour Sessions Series' })
  const live = table.getByRole('link', { name: 'Lantern Sessions Series' })
  const filters = page.getByRole('button', {
    name: /^Filters, columns and grid size/,
  })
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await expect(core).toBeVisible()
  await expect(live).toBeVisible()

  await filters.click()
  await drawer
    .getByRole('combobox', { name: 'Column', exact: true })
    .selectOption('source')
  await drawer.getByRole('checkbox', { name: 'MusicBrainz Core' }).check()
  await drawer
    .getByRole('combobox', { name: 'Column', exact: true })
    .selectOption('seriesType')
  await drawer.getByRole('checkbox', { name: 'Release group series' }).check()
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(core).toBeVisible()
  await expect(live).toHaveCount(0)
  await expect(page.getByText('1 result', { exact: true })).toBeVisible()
  await page.reload()
  await expect(core).toBeVisible()
  await expect(live).toHaveCount(0)
  await expect(
    page.getByRole('button', { name: 'Remove Source filter' }),
  ).toBeVisible()

  await core.click()
  await expect(
    page.getByRole('link', {
      name: 'Open on MusicBrainz Core: Harbour Sessions Series (opens in a new tab)',
    }),
  ).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Series' })).toBeVisible()

  await page.goto('/collections?mediaType=album')
  const search = page.getByRole('combobox', {
    name: 'Search and filter library',
  })
  await search.fill('MusicBrainz live')
  await search.press('Enter')
  await expect(live).toBeVisible()
  await expect(core).toHaveCount(0)
  await expect(
    table.getByRole('link', { name: 'Harbour Pressings' }),
  ).toBeVisible()
  await expect(page.getByText('2 results', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('Search · MusicBrainz live')).toBeVisible()
  await expect(live).toBeVisible()
  await expect(core).toHaveCount(0)
})

test('Film Collections can be filtered by their saved sources', async ({
  page,
}) => {
  await page.goto('/collections?mediaType=film&libraryScope=all')
  const table = page.getByRole('table', { name: 'Collections & series' })
  await expect(table.getByRole('row').nth(1)).toBeVisible()
  await page
    .getByRole('button', { name: /^Filters, columns and grid size/ })
    .click()
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await drawer
    .getByRole('combobox', { name: 'Column', exact: true })
    .selectOption('source')
  await drawer.getByRole('checkbox', { name: 'TMDb' }).check()
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(table.getByRole('row').nth(1)).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Remove Source filter' }),
  ).toBeVisible()
  await page.reload()
  await expect(
    page.getByRole('button', { name: 'Remove Source filter' }),
  ).toBeVisible()
  await expect(table.getByRole('row').nth(1)).toBeVisible()
})

function seriesMember(index: number, linked: boolean): SeriesMember {
  return {
    relationId: index + 1,
    entityType: 'release_group',
    id:
      index === 0
        ? sourceAlbum
        : `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
    title:
      index === 0
        ? firstSeriesTitle
        : index === seriesCount - 1
          ? lastSeriesTitle
          : `Source Album ${String(index + 1).padStart(3, '0')}`,
    artist: index === 0 ? firstSeriesArtist : 'The Studio Quartet',
    number: index === 0 ? '2a' : String(index + 1),
    sourceOrder: index,
    ended: false,
    savedAlbumId: linked ? linkedPreviewAlbumId : null,
    matchId: linked ? 'fixture-match' : null,
    ...(linked && { matchReason: 'Unique title and credited artist.' }),
  }
}

async function savedSeriesFixture(page: Page, withWorkSeries = false) {
  const requestedPages = new Set<number>()
  const directoryReads: string[] = []
  const sourcePages: string[] = []
  const summary = {
    ...collection(0),
    name: 'Synthetic Ranked Series',
    albumCount: 1,
    series: {
      id: seriesId,
      type: 'Release group series',
      entityType: 'release_group',
    },
  }
  const directory = withWorkSeries
    ? [
        summary,
        {
          ...summary,
          id: `musicbrainz-series:${archiveSeriesId}`,
          name: 'Synthetic Work Series',
          albumCount: 2,
          sourceMemberCount: 2,
          createdAt: null,
          series: {
            id: archiveSeriesId,
            type: 'Work series',
            entityType: 'work',
          },
        },
      ]
    : [summary]
  let undone = false
  await page.route('**/api/v1/{album-collections,playlists}/**', (route) => {
    const url = new URL(route.request().url())
    const last = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    if (last === 'browse-count')
      return route.fulfill({ json: response({ totalCount: directory.length }) })
    if (last === 'browse-page')
      return route.fulfill({
        json: response({
          items: directory.map(directoryItem),
          page: 1,
          size: 100,
          hasMore: false,
        }),
      })
    if (last === summary.id)
      return route.fulfill({
        json: response({
          ...summary,
          items: {
            items: undone
              ? []
              : [
                  {
                    ...album(0),
                    id: linkedPreviewAlbumId,
                    title: 'Harbour Lights',
                  },
                ],
            page: 1,
            size: 1,
            pageCount: undone ? 0 : 1,
            totalCount: undone ? 0 : 1,
          },
        }),
      })
    if (last !== 'series-members') return route.fallback()

    const pageNumber = Number(url.searchParams.get('page') ?? 1)
    const pageSize = 50
    const start = (pageNumber - 1) * pageSize
    const query = url.searchParams.get('q')?.toLowerCase() ?? ''
    const libraryOnly = url.searchParams.get('libraryScope') === 'library'
    const matches = Array.from({ length: seriesCount }, (_, index) =>
      seriesMember(index, index === 0 && !undone),
    )
      .filter((member) => !libraryOnly || member.savedAlbumId !== null)
      .filter((member) =>
        [member.title, member.artist].some((value) =>
          value?.toLowerCase().includes(query),
        ),
      )
    if (url.searchParams.get('sortBy') === 'title')
      matches.sort((left, right) => left.title.localeCompare(right.title))
    if (url.searchParams.get('direction') === 'desc') matches.reverse()

    requestedPages.add(pageNumber)
    return route.fulfill({
      json: response({
        page: pageNumber,
        pageSize,
        total: matches.length,
        sourceTotal: seriesCount,
        items: matches.slice(start, start + pageSize).map((member) => ({
          ...album(member.sourceOrder),
          id: `series-row-${member.relationId}`,
          title: member.title,
          artists: member.artist ? [member.artist] : [],
          artworkUrl: seriesArtwork,
          releaseDate: '1981-03-01T00:00:00.000Z',
          partialReleaseDate: '1981-03',
          seriesMember: member,
        })),
      }),
    })
  })
  await page.route(
    `**/api/v1/musicbrainz-core/series/${seriesId}/members?**`,
    (route) => {
      directoryReads.push(new URL(route.request().url()).pathname)
      return route.abort()
    },
  )
  await page.route(
    `**/api/v1/musicbrainz-core/series/${seriesId}/members/*?**`,
    (route) => {
      const url = new URL(route.request().url())
      const relationId = Number(url.pathname.split('/').at(-1))
      const sourcePage = url.searchParams.get('page')
      sourcePages.push(`${relationId}:${sourcePage}`)
      if (sourcePage !== String(Math.ceil(relationId / 50)))
        return route.fulfill({
          status: 404,
          json: { statusCode: 404, message: 'Wrong source page.' },
        })
      const member = seriesMember(relationId - 1, relationId === 1 && !undone)
      return route.fulfill({
        json: response({
          member,
          series: {
            ...summary.series,
            name: summary.name,
            typeId: seriesId,
            ordering: 'automatic',
            disambiguation: '',
            aliases: [],
            collectionId: fixtureId,
            revision: seriesRevision,
            snapshotDate: seriesSnapshot,
          },
          revision: seriesRevision,
          snapshotDate: seriesSnapshot,
          albumPin: {
            groupId: member.id,
            revision: albumRevision,
            snapshotDate: seriesSnapshot,
          },
          artworkUrl: seriesArtwork,
        }),
      })
    },
  )
  await page.route('**/api/v1/musicbrainz-core/albums/*/data?**', (route) => {
    const url = new URL(route.request().url())
    const groupId = url.pathname.split('/').at(-2)
    expect(url.searchParams.get('revision')).toBe(albumRevision)
    expect(url.searchParams.get('snapshotDate')).toBe(seriesSnapshot)
    return route.fulfill({
      json: response({
        groupId,
        revision: albumRevision,
        snapshotDate: seriesSnapshot,
        details: {
          provider: 'musicbrainz-core',
          facts: [{ label: 'Release type', value: 'Fixture Core album type' }],
        },
        record: {},
        editions: [],
        nextPage: null,
        detailCoverage: 'reference-record',
      }),
    })
  })
  await page.route(seriesArtwork, (route) =>
    route.fulfill({
      contentType: 'image/gif',
      body: Buffer.from(
        'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
        'base64',
      ),
    }),
  )
  await page.route(
    '**/api/v1/musicbrainz-series-matches/fixture-match/undo',
    (route) => {
      expect(route.request().method()).toBe('POST')
      undone = true
      return route.fulfill({ json: response({ undone: true }) })
    },
  )
  return { directoryReads, requestedPages, sourcePages, summary }
}

test('album series open their roster and a series without a collection opens in the collection detail', async ({
  page,
}) => {
  const { summary } = await savedSeriesFixture(page, true)
  await page.goto('/collections?mediaType=album&libraryScope=all')
  const directory = page.getByRole('table', { name: 'Collections & series' })
  const albumSeries = directory
    .getByRole('row')
    .filter({ hasText: summary.name })
  await expect(
    directory.getByRole('link', { name: 'Synthetic Work Series' }),
  ).toHaveAttribute(
    'data-workspace-href',
    `/playlists/collections/${encodeURIComponent(`musicbrainz-series:${archiveSeriesId}`)}?mediaType=album`,
  )
  await albumSeries.getByRole('link', { name: summary.name }).click()
  await expect(page).toHaveURL(/inspect=/)
  const members = page.getByRole('region', {
    name: 'Collection albums',
    exact: true,
  })
  await expect(
    members.getByRole('link', { name: firstSeriesTitle }),
  ).toBeVisible()
  await jumpToEnd(members)
  await expect(
    members.getByRole('link', { name: lastSeriesTitle }),
  ).toBeVisible()
  await expect(
    page
      .getByRole('complementary', { name: 'Album collection details' })
      .getByRole('button', { name: 'Select all matching' }),
  ).toHaveCount(0)
})

test('the stacked saved series shows the ranked roster and can undo an inferred match', async ({
  page,
}) => {
  const { directoryReads, requestedPages, summary } =
    await savedSeriesFixture(page)
  await page.goto('/collections?mediaType=album')
  await page.getByRole('link', { name: summary.name, exact: true }).click()
  await expect(page).toHaveURL(/inspect=/)
  await page
    .getByRole('complementary', { name: 'Album collection details' })
    .getByRole('tabpanel', { name: 'Overview' })
    .getByRole('button', { name: 'Table view', exact: true })
    .click()

  const table = page.getByRole('table', { name: 'Collection albums' })
  const row = table.getByRole('row').filter({ hasText: firstSeriesTitle })
  await expect(row.getByText('2a', { exact: true })).toBeVisible()
  await expect(row.getByText(firstSeriesArtist, { exact: true })).toBeVisible()
  const linkedAlbum = row.getByRole('link', { name: firstSeriesTitle })
  await expect(linkedAlbum).toHaveAttribute(
    'data-workspace-href',
    `/albums/${linkedPreviewAlbumId}?seriesId=${seriesId}&seriesPage=1&seriesRelation=1`,
  )
  await linkedAlbum.click()
  await expect(
    page.getByRole('heading', { name: 'Harbour Lights', exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(row).toBeVisible()
  await expect(
    page.getByRole('link', { name: /View complete source list/ }),
  ).toHaveCount(0)
  await row.getByRole('button', { name: 'Linked album', exact: true }).click()
  await expect(
    page.getByText('Unique title and credited artist.'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Undo match' }).click()
  await expect(row.getByText('Match open')).toBeVisible()
  await expect(
    row.getByRole('link', { name: firstSeriesTitle }),
  ).toHaveAttribute(
    'data-workspace-href',
    `/playlists/musicbrainz-series/${seriesId}/albums/1?page=1`,
  )
  await row.getByRole('link', { name: firstSeriesTitle }).click()
  const source = page.getByRole('complementary', { name: 'Album details' })
  await expect(
    source.getByRole('heading', { name: firstSeriesTitle, exact: true }),
  ).toBeVisible()
  await expect(
    source.getByRole('link', { name: /^Open on MusicBrainz:/ }),
  ).toHaveAttribute(
    'href',
    `https://musicbrainz.org/release-group/${sourceAlbum}`,
  )
  await expect(source.locator('.ds-detail-by')).toHaveText(
    `by ${firstSeriesArtist}`,
  )
  await expect(source.getByText('2a', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(
    row.getByRole('button', { name: 'Match open', exact: true }),
  ).toBeVisible()
  expect(requestedPages.has(1)).toBe(true)
  expect(directoryReads).toEqual([])
})

test('opening a saved series from the directory does not wait for its record or sources', async ({
  page,
}) => {
  const { summary } = await savedSeriesFixture(page)
  let releaseRecord: () => void = () => {}
  const heldRecord = new Promise<void>((resolve) => {
    releaseRecord = resolve
  })
  await page.route(
    `**/api/v1/album-collections/${fixtureId}?*`,
    async (route) => {
      const url = new URL(route.request().url())
      if (url.searchParams.get('includeSources') === 'false') {
        await heldRecord
        return route.fallback()
      }
      return route.fulfill({
        status: 503,
        json: { statusCode: 503, message: 'Fixture sources unavailable.' },
      })
    },
  )

  try {
    await page.goto('/collections?mediaType=album')
    await page.getByRole('link', { name: summary.name, exact: true }).click()
    const first = page.getByRole('link', {
      name: firstSeriesTitle,
      exact: true,
    })
    await expect(first).toBeVisible()
    const filterOptions = page.getByRole('button', { name: 'Filter options' })
    await expect(filterOptions).toHaveCount(0)
    await expect(
      page.getByText('Could not load collection sources.'),
    ).toBeVisible()
    await expect(first).toBeVisible()
    releaseRecord()
    await filterOptions.click()
    await expect(
      page.getByRole('menuitem', { name: 'Show in Albums' }),
    ).toBeVisible()
  } finally {
    releaseRecord()
  }
})

test('the standalone saved series reaches the end and keeps search, sort and scope', async ({
  page,
}) => {
  const { directoryReads, requestedPages } = await savedSeriesFixture(page)
  await page.goto(`/collections/${fixtureId}?mediaType=album&view=grid`)
  const members = page.getByRole('region', {
    name: 'Collection albums',
    exact: true,
  })
  await expect(
    members.getByRole('link', { name: firstSeriesTitle }),
  ).toBeVisible()
  const rank = 'No. 2a'
  async function expectRankVisible() {
    const subtitle = members.getByText(`${rank} · #1 · ${firstSeriesArtist}`)
    await expect(subtitle).toBeVisible()
    const fits = await subtitle.evaluate((element, rank) => {
      const text = element.firstChild
      if (!text?.textContent?.startsWith(rank)) return false
      const range = document.createRange()
      range.setStart(text, 0)
      range.setEnd(text, rank.length)
      const bounds = range.getBoundingClientRect()
      const clip = element.getBoundingClientRect()
      return (
        bounds.width > 0 &&
        bounds.left >= clip.left &&
        bounds.right <= clip.right
      )
    }, rank)
    expect(fits).toBe(true)
  }
  await expectRankVisible()
  await jumpToEnd(members)
  const finalEntry = members.getByRole('link', { name: lastSeriesTitle })
  await expect(finalEntry).toBeVisible()
  await expect(members.getByText(/No\. 500\b/)).toBeVisible()
  expect(requestedPages.has(10)).toBe(true)

  await page.getByRole('button', { name: 'List view', exact: true }).click()
  await members.evaluate((element) => element.scrollTo({ top: 0 }))
  await expectRankVisible()
  const search = page.getByRole('searchbox', {
    name: 'Search collection albums',
  })
  await search.fill(lastSeriesTitle)
  await expect(finalEntry).toBeVisible()
  await expect(
    members.getByRole('link', { name: firstSeriesTitle }),
  ).toHaveCount(0)
  await page.reload()
  await expect(search).toHaveValue(lastSeriesTitle)
  await expect(finalEntry).toBeVisible()
  await search.clear()

  await page.getByRole('button', { name: 'Table view', exact: true }).click()
  const table = members.getByRole('table', { name: 'Collection albums' })
  const titleSort = table.getByRole('button', { name: 'Title', exact: true })
  await titleSort.click()
  await expect(page).toHaveURL(/sortBy=title/)
  await expect(table.getByRole('row').nth(1)).toContainText(lastSeriesTitle)

  const filters = page.getByRole('button', { name: /^Filters(?:,|$)/ })
  await filters.click()
  const drawer = page.getByRole('dialog', { name: 'Filters and view' })
  await drawer.getByRole('combobox', { name: 'Show' }).selectOption('library')
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(page).toHaveURL(/libraryScope=library/)
  await expect(table.getByRole('row').nth(1)).toContainText(firstSeriesTitle)
  await expect(finalEntry).toHaveCount(0)
  await page.reload()
  await expect(table.getByRole('row').nth(1)).toContainText(firstSeriesTitle)
  await expect(finalEntry).toHaveCount(0)

  await filters.click()
  await drawer.getByRole('combobox', { name: 'Show' }).selectOption('all')
  await drawer.getByText('Spotify link', { exact: true }).click()
  await drawer
    .getByRole('checkbox', { name: 'No confirmed Spotify link' })
    .check()
  await drawer.getByRole('button', { name: 'Close filters' }).click()
  await expect(page).toHaveURL(/spotifyLink=missing/)
  const eligible = table.getByRole('checkbox', {
    name: 'Select Harbour Lights',
  })
  await expect(eligible).toBeVisible()
  await expect(finalEntry).toHaveCount(0)
  await eligible.check()
  await expect(page.getByText(/^1 selected of 1\b/)).toBeVisible()
  expect(directoryReads).toEqual([])
})

test('a deep source album opens inside the app with cover and pinned evidence in every view', async ({
  page,
}) => {
  const { directoryReads, sourcePages } = await savedSeriesFixture(page)
  const collectionHref = `/collections/${fixtureId}?mediaType=album&q=${encodeURIComponent(lastSeriesTitle)}&sortBy=title`
  const detailHref = `/playlists/musicbrainz-series/${seriesId}/albums/500?page=10`
  await page.goto(`${collectionHref}&view=grid`)
  for (const view of ['Grid', 'List', 'Table']) {
    await page
      .getByRole('button', { name: `${view} view`, exact: true })
      .click()
    const members = page.getByRole('region', {
      name: 'Collection albums',
      exact: true,
    })
    const album = members.getByRole('link', { name: lastSeriesTitle })
    await expect(album).toHaveAttribute('data-workspace-href', detailHref)
    if (view === 'Table') {
      await expect(members.locator('time[datetime="1981-03"]')).toHaveText(
        'Mar 1981',
      )
    }
    const cover = members.locator(`img[src="${seriesArtwork}"]`)
    await expect(cover).toHaveJSProperty('naturalWidth', 1)
    await album.click()
    const source = page.getByRole('complementary', { name: 'Album details' })
    await expect(
      source.getByRole('heading', { name: lastSeriesTitle, exact: true }),
    ).toBeVisible()
    await expect(source.getByText(/by The Studio Quartet/)).toBeVisible()
    await source.getByRole('tab', { name: 'Overview', exact: true }).click()
    await expect(source.getByText('500', { exact: true })).toBeVisible()
    await source.getByRole('tab', { name: 'Sources', exact: true }).click()
    await expect(
      source.getByText(seriesRevision, { exact: true }),
    ).toBeVisible()
    await expect(
      source.getByText('Fixture Core album type', { exact: true }),
    ).toBeVisible()
    await expect(
      source.locator(`img[src="${seriesArtwork}"]`),
    ).toHaveJSProperty('naturalWidth', 1)
    await expect(
      source.getByRole('link', { name: /^Open on MusicBrainz:/ }),
    ).toHaveAttribute(
      'href',
      `https://musicbrainz.org/release-group/${seriesMember(499, false).id}`,
    )
    await source.getByRole('button', { name: 'Close details' }).click()
    await expect(album).toBeVisible()
  }
  await page.goto(detailHref)
  await expect(page.getByRole('combobox', { name: 'Library' })).toHaveValue(
    'album',
  )
  await expect(
    page.getByRole('heading', { name: lastSeriesTitle, exact: true }),
  ).toBeVisible()
  await page.getByRole('tab', { name: 'Sources', exact: true }).click()
  await expect(
    page.getByText('Fixture Core album type', { exact: true }),
  ).toBeVisible()
  expect([...new Set(sourcePages)]).toEqual(['500:10'])
  expect(directoryReads).toEqual([])
})

function directoryItem(collection: {
  id: string
  name: string
  albumCount: number
  createdAt: string | null
  series?: { type: string }
}) {
  return {
    id: collection.id,
    name: collection.name,
    createdAt: collection.createdAt,
    origin: 'collection',
    type: collection.series ? 'series' : 'collection',
    source: null,
    ownerName: null,
    description: null,
    artworkUrl: null,
    spotifyUrl: null,
    importedAt: null,
    albumCount: collection.albumCount,
    itemCount: collection.albumCount,
    trackCount: 0,
    linkedTrackCount: 0,
    durationSec: 0,
    collection,
  }
}
const collection = (index: number) => ({
  id: index === 0 ? fixtureId : `collection-${index}`,
  name: `Collection ${String(index + 1).padStart(3, '0')}`,
  albumCount: count,
  createdAt: date,
  sourceLinks: [],
})
const album = (index: number) => ({
  id: `synthetic-member-${index}`,
  title: `Album ${String(index + 1).padStart(3, '0')}`,
  position: index + 1,
  artworkUrl: null,
  releaseDate: null,
  source: null,
  dateAdded: null,
  artists: ['Fixture Artist'],
  durationSec: null,
  browseItem: null,
})
const film = (index: number) => ({
  ...album(index),
  id: `synthetic-film-${index}`,
  title: `Film ${String(index + 1).padStart(3, '0')}`,
  runtimeMinutes: null,
  watched: false,
})

function response<T>(data: T) {
  return { statusCode: 200, message: 'OK', data }
}

async function collectionFixture(page: Page) {
  await routeQueuedJob(page, jobId)
  const requestedPages = new Set<number>()
  const submissions: unknown[] = []
  const lookups: QueueAlbumCollectionMetadata[] = []
  let batchId: string | null = null
  const token = 'a'.repeat(64)
  function metadataPreview(input: AlbumCollectionMetadataInput) {
    const { selection, query } = input
    const matched = Array.from({ length: count }, (_, index) => index).filter(
      (index) =>
        (query.spotifyLink !== 'missing' || index !== 0) &&
        (query.libraryScope !== 'outside' || index % 2 === 1) &&
        (selection.kind === 'explicit'
          ? selection.ids.includes(album(index).id)
          : !selection.excludedIds.includes(album(index).id)),
    )
    const outsideCount = matched.filter((index) => index % 2 === 1).length
    const planned = Math.min(
      outsideCount,
      input.limit === 'all' ? outsideCount : Number(input.limit),
    )
    return {
      total: matched.length,
      outsideCount,
      token,
      providers: [
        {
          id: 'spotify',
          label: 'Spotify',
          have: 0,
          missing: outsideCount,
          eligible: outsideCount,
        },
      ],
      items: matched.map((index) => ({
        ...album(index),
        inLibrary: index % 2 === 0,
        have: [],
        eligible: ['spotify'],
        queued: ['spotify'],
        failed: [],
        review: [],
        blocked: [],
      })),
      jobCount: planned,
      albumCount: planned,
      paidCount: 0,
    }
  }
  const unexpectedProviderRequests: string[] = []
  await page.route(
    /^https:\/\/(?:[^/]+\.)?(?:spotify\.com|fixture\.invalid)\//,
    (route) => {
      unexpectedProviderRequests.push(new URL(route.request().url()).hostname)
      return route.abort()
    },
  )
  await page.route('**/api/v1/{jobs,spotify}/**', (route) => {
    const request = route.request()
    if (request.method() === 'GET' || request.method() === 'OPTIONS')
      return route.fallback()
    unexpectedProviderRequests.push(new URL(request.url()).pathname)
    return route.abort()
  })
  await page.route(
    '**/api/v1/{album-collections,collections,playlists}/**',
    async (route) => {
      const url = new URL(route.request().url())
      const last = url.pathname.split('/').at(-1)
      const films = url.pathname.startsWith('/api/v1/collections/')
      if (last === 'browse-count')
        return route.fulfill({ json: response({ totalCount: count }) })

      if (last === 'scan') {
        if (route.request().method() === 'GET')
          return route.fulfill({
            json: response({
              providers: [{ id: 'fixture', label: 'Fixture Provider' }],
            }),
          })
        submissions.push(route.request().postDataJSON())
        return submissions.length === 1
          ? route.fulfill({
              status: 503,
              json: { statusCode: 503, message: 'Fixture queue unavailable.' },
            })
          : route.fulfill({ json: response({ jobId }) })
      }

      if (last === 'activity')
        return route.fulfill({
          json: response({
            scanJobId: submissions.length > 1 ? jobId : null,
            batchId,
            paused: false,
          }),
        })
      if (last === 'metadata-preview' && route.request().method() === 'POST')
        return route.fulfill({
          json: response(
            metadataPreview(
              AlbumCollectionMetadataInputSchema.parse(
                route.request().postDataJSON(),
              ),
            ),
          ),
        })
      if (last === 'metadata-jobs' && route.request().method() === 'POST') {
        expect(url.pathname).toBe(
          `/api/v1/album-collections/${fixtureId}/metadata-jobs`,
        )
        const lookup = QueueAlbumCollectionMetadataSchema.parse(
          route.request().postDataJSON(),
        )
        lookups.push(lookup)
        const planned = metadataPreview(lookup).jobCount
        batchId = lookup.batchId
        await routeQueuedBatch(page, batchId, planned)
        return route.fulfill({
          json: response({
            batchId: lookup.batchId,
            queued: planned,
            skipped: 0,
            warnings: [],
          }),
        })
      }

      const pageNumber = Number(url.searchParams.get('page') ?? 1)
      const size = Number(url.searchParams.get('size') ?? 100)
      const start = (pageNumber - 1) * size
      const length = Math.max(0, Math.min(size, count - start))

      if (last === 'browse-page')
        return route.fulfill({
          json: response({
            items: Array.from({ length }, (_, offset) =>
              directoryItem(collection(start + offset)),
            ),
            page: pageNumber,
            size,
            hasMore: start + length < count,
          }),
        })

      if (last !== fixtureId) return route.fallback()
      const includeSources = url.searchParams.get('includeSources') === 'true'
      if (!includeSources) requestedPages.add(pageNumber)
      const query = url.searchParams.get('q')?.toLowerCase()
      const missing = url.searchParams.get('spotifyLink') === 'missing'
      const scope = url.searchParams.get('libraryScope')
      // Album 001 has a confirmed link. Album 002 has a rejected link, so
      // it remains eligible along with albums without a saved link.
      const matches = Array.from({ length: count }, (_, index) => index).filter(
        (index) =>
          (films || !missing || index !== 0) &&
          (scope !== 'outside' || index % 2 === 1) &&
          (!query ||
            (films ? film : album)(index).title.toLowerCase().includes(query)),
      )
      return route.fulfill({
        json: response({
          ...collection(0),
          ...(films ? { filmCount: count } : {}),
          ...(includeSources && !films ? { sourceLinks: sources } : {}),
          items: {
            items: matches.slice(start, start + size).map(films ? film : album),
            page: pageNumber,
            size,
            pageCount: Math.ceil(matches.length / size),
            totalCount: matches.length,
          },
        }),
      })
    },
  )
  return { requestedPages, submissions, lookups, unexpectedProviderRequests }
}

async function jumpToEnd(region: Locator) {
  await region.evaluate((element) =>
    element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }),
  )
}

test('opening an ordinary album collection uses one member request before sources', async ({
  page,
}) => {
  await collectionFixture(page)
  const requests: { sources: string | null; size: string | null }[] = []
  let releaseSources: () => void = () => {}
  const heldSources = new Promise<void>((resolve) => {
    releaseSources = resolve
  })
  await page.route(
    `**/api/v1/album-collections/${fixtureId}?*`,
    async (route) => {
      const url = new URL(route.request().url())
      const sources = url.searchParams.get('includeSources')
      requests.push({ sources, size: url.searchParams.get('size') })
      if (sources === 'true') await heldSources
      return route.fallback()
    },
  )
  try {
    await page.goto(`/collections/${fixtureId}?mediaType=album&view=list`)
    await expect(page.getByRole('link', { name: 'Album 001' })).toBeVisible()
    await expect
      .poll(() => requests)
      .toEqual([
        { sources: 'false', size: '100' },
        { sources: 'true', size: '1' },
      ])
    releaseSources()
    await expect(
      page.getByRole('link', { name: /Open on Fixture Provider/ }),
    ).toBeVisible()
    await page.getByRole('tab', { name: 'Sources' }).click()
    await expect(
      page.getByRole('button', {
        name: 'Scrape collection with Fixture Provider',
      }),
    ).toBeVisible()
  } finally {
    releaseSources()
  }
})

test('the collection directory and drawer scroll within their own viewports', async ({
  page,
}) => {
  const { requestedPages } = await collectionFixture(page)
  await page.goto('/collections?mediaType=album')
  const directory = page.getByRole('region', {
    name: 'Playlists',
    exact: true,
  })
  const first = directory.getByRole('link', { name: 'Collection 001' })
  await expect(first).toBeVisible()
  await directory.press('End')
  await expect(
    directory.getByRole('link', { name: 'Collection 600' }),
  ).toBeVisible()
  await directory.evaluate((element) =>
    element.scrollTo({ top: 0, behavior: 'instant' }),
  )
  await first.click()

  const members = page.getByRole('region', {
    name: 'Collection albums',
    exact: true,
  })
  await expect(members.getByRole('link', { name: 'Album 001' })).toBeVisible()
  await jumpToEnd(members)
  const last = members.getByRole('link', { name: 'Album 600' })
  await expect(last).toBeVisible()
  expect(requestedPages.has(3)).toBe(false)
  const end = await members.evaluate((el) => el.scrollTop)
  expect(end).toBeGreaterThan(0)
  await last.click()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(last).toBeVisible()
  await expect
    .poll(() => members.evaluate((el) => el.scrollTop))
    .toBeGreaterThanOrEqual(end - 2)
})

for (const view of ['grid', 'list', 'table']) {
  test(`standalone collection ${view} loads distant members on scroll`, async ({
    page,
  }) => {
    const { requestedPages } = await collectionFixture(page)
    await page.goto(`/collections/${fixtureId}?mediaType=album&view=${view}`)
    const members = page.getByRole('region', {
      name: 'Collection albums',
      exact: true,
    })
    await expect(members.getByRole('link', { name: 'Album 001' })).toBeVisible()
    await jumpToEnd(members)
    await expect(members.getByRole('link', { name: 'Album 600' })).toBeVisible()
    expect(requestedPages.has(3)).toBe(false)
    expect(await members.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    if (view === 'table') {
      const header = members.getByRole('columnheader').first()
      await expect(header).toBeInViewport()
      await expect
        .poll(() =>
          members.evaluate((element) => {
            const firstHeader = element.querySelector('th')
            return firstHeader
              ? Math.abs(
                  firstHeader.getBoundingClientRect().top -
                    element.getBoundingClientRect().top,
                )
              : Infinity
          }),
        )
        .toBeLessThan(2)
      const width = await members.evaluate((element) => ({
        viewport: element.clientWidth,
        scroll: element.scrollWidth,
      }))
      if (width.scroll > width.viewport) {
        await members.evaluate((element) =>
          element.scrollTo({ left: element.scrollWidth, behavior: 'instant' }),
        )
        expect(
          await members.evaluate((element) => element.scrollLeft),
        ).toBeGreaterThan(0)
      }
    }
  })
}

test('film collection Grid uses the same member viewport', async ({ page }) => {
  const { requestedPages } = await collectionFixture(page)
  await page.goto(`/collections/${fixtureId}?mediaType=film&view=grid`)
  const members = page.getByRole('region', {
    name: 'Collection films',
    exact: true,
  })
  await expect(members.getByRole('link', { name: 'Film 001' })).toBeVisible()
  await jumpToEnd(members)
  await expect(members.getByRole('link', { name: 'Film 600' })).toBeVisible()
  expect(requestedPages.has(3)).toBe(false)
  await expect(
    page.getByRole('button', { name: /^(?:Scan|Scrape) collection/ }),
  ).toHaveCount(0)
})

test('only the verified collection source can be scraped and a queue failure can be retried', async ({
  page,
}) => {
  const { submissions, lookups, unexpectedProviderRequests } =
    await collectionFixture(page)
  await page.goto(`/collections/${fixtureId}?mediaType=album`)
  await expect(page.getByRole('link', { name: 'Album 001' })).toBeVisible()
  await expect(
    page.getByRole('button', { name: /^(?:Scan|Scrape) collection/ }),
  ).toHaveCount(0)
  await page.getByRole('tab', { name: 'Sources' }).click()
  const scan = page.getByRole('button', {
    name: 'Scrape collection with Fixture Provider',
    exact: true,
  })
  await expect(scan).toBeVisible()
  await expect(page.getByText('Other Source', { exact: true })).toBeVisible()
  await expect(
    page.getByRole('button', { name: /^Scrape collection/ }),
  ).toHaveCount(1)
  expect(submissions).toEqual([])
  expect(lookups).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])

  await scan.click()
  await expect(
    page.getByRole('alert').getByText('Fixture queue unavailable.'),
  ).toBeVisible()
  await scan.click()
  await expect(scan).toBeDisabled()
  const open = page.getByRole('link', {
    name: 'Queued. Open job: Collection scan',
    exact: true,
  })
  await expect(open).toHaveAttribute('data-workspace-href', `/jobs/${jobId}`)
  await expect(open).toHaveAttribute('href', new RegExp(`inspect=.*${jobId}`))
  await open.click()
  await expect(page).toHaveURL(new RegExp(`inspect=.*${jobId}`))
  expect(submissions).toEqual([
    { provider: 'fixture' },
    { provider: 'fixture' },
  ])
  expect(lookups).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])
})

// Grid keeps its title checkbox; List has its row action.
for (const view of ['grid', 'list'])
  test(`the missing Spotify link filter permits a single album lookup and reports its batch in ${view}`, async ({
    page,
  }) => {
    const { submissions, lookups, unexpectedProviderRequests } =
      await collectionFixture(page)
    await page.goto(`/collections/${fixtureId}?mediaType=album&view=${view}`)
    const members = page.getByRole('region', {
      name: 'Collection albums',
      exact: true,
    })
    await expect(members.getByRole('link', { name: 'Album 001' })).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Select all matching' }),
    ).toHaveCount(0)
    await page.getByRole('button', { name: /^Filters(?:,|$)/ }).click()
    const filters = page.getByRole('dialog', { name: 'Filters and view' })
    await filters.getByText('Spotify link', { exact: true }).click()
    await filters
      .getByRole('checkbox', { name: 'No confirmed Spotify link' })
      .check()
    await filters.getByRole('button', { name: 'Close filters' }).click()
    await expect(page).toHaveURL(/spotifyLink=missing/)
    await expect(members.getByRole('link', { name: 'Album 001' })).toHaveCount(
      0,
    )
    const rejected = members.getByRole('checkbox', { name: 'Select Album 002' })
    await rejected.check()
    await expect(page.getByText(/^1 selected of 599\b/)).toBeVisible()
    expect(submissions).toEqual([])
    expect(lookups).toEqual([])
    expect(unexpectedProviderRequests).toEqual([])

    await page.getByRole('button', { name: 'Scrape albums…' }).click()
    await page
      .getByRole('dialog', { name: 'Scrape albums' })
      .getByRole('button', { name: 'Queue 1 job' })
      .click()
    const receipt = page
      .getByRole('link', {
        name: 'Queued. Open job: Album metadata',
      })
      .first()
    await expect(receipt).toBeVisible()
    await expect(page.getByText('1 queued · 0 skipped')).toBeVisible()
    expect(lookups).toEqual([
      {
        query: { sortBy: 'position', direction: 'asc', spotifyLink: 'missing' },
        selection: { kind: 'explicit', ids: [album(1).id] },
        providers: ['spotify'],
        limit: 'all',
        token: 'a'.repeat(64),
        confirmBroadRun: false,
        batchId: expect.any(String),
      },
    ])
    await expect(receipt).toHaveAttribute('href', /lookup-job/)
    expect(submissions).toEqual([])
    expect(unexpectedProviderRequests).toEqual([])
  })

test('scoped select-all keeps unloaded albums and exclusions and waits for confirmation', async ({
  page,
}) => {
  const { requestedPages, submissions, lookups, unexpectedProviderRequests } =
    await collectionFixture(page)
  await page.goto(
    `/collections/${fixtureId}?mediaType=album&view=list&libraryScope=outside&spotifyLink=missing`,
  )
  const members = page.getByRole('region', {
    name: 'Collection albums',
    exact: true,
  })
  const rejected = members.getByRole('checkbox', { name: 'Select Album 002' })
  await expect(rejected).toBeVisible()
  await page.getByRole('button', { name: 'Select all matching' }).click()
  await expect(rejected).toBeChecked()
  await expect(page.getByText(/^300 selected of 300\b/)).toBeVisible()
  await rejected.uncheck()
  await expect(page.getByText(/^299 selected of 300\b/)).toBeVisible()
  expect(requestedPages.has(3)).toBe(false)

  await page.getByRole('button', { name: 'Table view', exact: true }).click()
  await expect(
    members.getByRole('table', { name: 'Collection albums' }),
  ).toBeVisible()
  await expect(rejected).not.toBeChecked()
  await jumpToEnd(members)
  await expect(
    members.getByRole('checkbox', { name: 'Select Album 600' }),
  ).toBeChecked()
  expect(
    await members.evaluate((element) => element.scrollTop),
  ).toBeGreaterThan(0)
  await expect(page.getByText(/^299 selected of 300\b/)).toBeVisible()
  expect(submissions).toEqual([])
  expect(lookups).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])

  await page.getByRole('button', { name: 'Scrape albums…' }).click()
  const dialog = page.getByRole('dialog', {
    name: 'Scrape albums',
  })
  const confirm = dialog.getByRole('button', { name: 'Queue 299 jobs' })
  await expect(confirm).toBeVisible()
  expect(lookups).toEqual([])
  await confirm.click()
  await expect(
    page
      .getByRole('link', {
        name: 'Queued, 0 of 299. Open batch: Album metadata',
      })
      .first(),
  ).toBeVisible()
  expect(lookups).toEqual([
    {
      query: {
        libraryScope: 'outside',
        sortBy: 'position',
        direction: 'asc',
        spotifyLink: 'missing',
      },
      selection: { kind: 'matching', excludedIds: [album(1).id] },
      providers: ['spotify'],
      limit: 'all',
      token: 'a'.repeat(64),
      confirmBroadRun: true,
      batchId: expect.any(String),
    },
  ])
  expect(submissions).toEqual([])
  expect(unexpectedProviderRequests).toEqual([])
})
