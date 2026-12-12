import { expect, test } from '@playwright/test'
import { ArtistDetailSchema, PersonDetailSchema } from '@repo/schemas/creators'
import { ListeningSeriesSchema } from '@repo/schemas/lastfm'
import { SubscriptionSourceDetailSchema } from '@repo/schemas/subscriptions'

const identity = {
  inLibrary: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  sortName: null,
}
const artist = ArtistDetailSchema.parse({
  ...identity,
  id: 'outside-artist',
  name: 'Synthetic Artist',
  artworkUrl: null,
  albumCount: 0,
  trackCount: 0,
  playlistCount: 0,
  outsideTrackCount: 2,
  profile: { tags: [] },
  identifiers: [],
  history: [],
  providers: [],
})
test('long Artist facts stay on one line when listening figures arrive', async ({
  page,
}) => {
  const detail = ArtistDetailSchema.parse({
    ...artist,
    keptNames: Array.from({ length: 10 }, (_, index) => ({
      id: `alias-${index}`,
      name: `Synthetic Ensemble ${index + 1}`,
    })),
  })
  const series = ListeningSeriesSchema.parse({
    total: 12345,
    firstDate: '2026-08-15',
    lastDate: '2026-08-15',
    historyFrom: '2026-08-15',
    daysFrom: '2026-08-15',
    daysTo: '2026-08-15',
    days: [{ date: '2026-08-15', count: 12345 }],
    months: [{ month: '2026-08', count: 12345 }],
  })
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const path = `/api/v1/artists/${detail.id}`
  await page.route(
    (url) => url.pathname === path,
    (route) =>
      route.fulfill({
        json: { statusCode: 200, message: 'OK', data: detail },
      }),
  )
  await page.route(`**${path}/listening/series`, async (route) => {
    await held
    await route.fulfill({
      json: { statusCode: 200, message: 'OK', data: series },
    })
  })
  const facts = page.getByRole('group', { name: 'Artist facts' })
  const tab = page.getByRole('tab', { name: 'Overview', exact: true })
  const top = () =>
    tab.evaluate((element) => element.getBoundingClientRect().top)
  let before: number
  try {
    await page.goto(`/artists/${detail.id}`)
    await expect(tab).toBeVisible()
    await expect(facts).toContainText('Synthetic Ensemble 10')
    await expect(facts).toContainText('– scrobbles')
    await page.evaluate(() => document.fonts.ready.then(() => true))
    before = await top()
  } finally {
    release()
  }
  await expect(facts).toContainText('12,345 scrobbles')
  await expect(facts).toContainText('Last played 15 Aug 2026')
  expect(await top()).toBeCloseTo(before, 0)
  expect(
    await facts.evaluate((element) => {
      const items = Array.from(element.children)
      return {
        singleLine:
          items.every(
            (item) =>
              Math.abs(
                item.getBoundingClientRect().top -
                  element.getBoundingClientRect().top,
              ) <= 1,
          ) && element.scrollHeight <= element.clientHeight + 1,
        overflows: element.scrollWidth > element.clientWidth,
        pageFits: document.documentElement.scrollWidth <= window.innerWidth,
      }
    }),
  ).toEqual({ singleLine: true, overflows: true, pageFits: true })
  await expect(facts.getByText('Outside library')).toBeInViewport({ ratio: 1 })
  await facts.focus()
  await page.keyboard.press('Tab')
  const listening = facts.getByRole('link', { name: /scrobbles/ })
  await expect(listening).toBeFocused()
  await expect(listening).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Tab')
  const playlists = facts.getByRole('link', { name: /playlists/ })
  await expect(playlists).toBeFocused()
  await expect(playlists).toBeInViewport({ ratio: 1 })
  await facts.getByText('Outside library').scrollIntoViewIfNeeded()
  await expect(facts.getByText('Outside library')).toBeInViewport({ ratio: 1 })
})

const person = PersonDetailSchema.parse({
  ...identity,
  id: 'outside-person',
  name: 'Synthetic Director',
  roles: ['director'],
  filmCount: 1,
  directorCount: 1,
  actorCount: 0,
})
const channel = SubscriptionSourceDetailSchema.parse({
  source: {
    type: 'spotify',
    inLibrary: false,
    id: 'c'.repeat(22),
    title: 'Synthetic Podcast',
    description: null,
    thumbnailUrl: null,
    url: 'https://example.test/podcast',
    storedItems: 0,
    latestItemAt: null,
    historyComplete: true,
    itemTotal: null,
  },
  items: {
    items: [],
    page: 1,
    size: 1,
    hasMore: false,
    totalCount: 0,
    pageCount: 0,
  },
})

for (const fixture of [
  {
    pagePath: `/artists/${artist.id}?tab=tracks`,
    detail: `artists/${artist.id}`,
    data: artist,
    list: 'tracks',
    id: artist.id,
  },
  {
    pagePath: `/people/${person.id}`,
    detail: `people/${person.id}`,
    data: person,
    list: 'films',
    id: person.id,
  },
  {
    pagePath: `/channels/${channel.source.id}`,
    detail: `subscriptions/sources/${channel.source.id}`,
    data: channel,
    list: 'subscriptions',
    id: channel.source.id,
  },
]) {
  test(`outside ${fixture.list} start at All known without a provider lookup`, async ({
    page,
  }) => {
    const lookups: string[] = []
    const scopes: (string | null)[] = []
    const parent = fixture.list === 'subscriptions' ? 'sourceId' : 'creatorId'
    await page.route('**/api/v1/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const path = url.pathname.slice('/api/v1/'.length)
      if (
        request.method() === 'POST' &&
        /^(artists|people|subscriptions|tracks|films|catalog|jobs|search\/provider|soundcharts|tidal|spotify)\//.test(
          path,
        )
      ) {
        lookups.push(path)
        return route.abort()
      }
      if (path === fixture.detail)
        return route.fulfill({
          json: { statusCode: 200, message: 'OK', data: fixture.data },
        })
      if (
        path === `${fixture.list}/browse-page` ||
        path === `${fixture.list}/browse-count`
      ) {
        expect(url.searchParams.get(parent)).toBe(fixture.id)
        scopes.push(url.searchParams.get('libraryScope'))
        const data = path.endsWith('browse-page')
          ? { items: [], page: 1, size: 100, hasMore: false, totalCount: 0 }
          : { totalCount: 0, unfilteredCount: 0 }
        return route.fulfill({ json: { statusCode: 200, message: 'OK', data } })
      }
      return route.fallback()
    })
    await page.goto(fixture.pagePath)
    const facts = page.locator('.ds-detail-facts')
    await expect(
      facts.getByText('Outside library', { exact: true }),
    ).toBeVisible()
    if (fixture.list === 'tracks') await expect(facts).toContainText('2 tracks')
    await expect(page.getByRole('tab', { name: 'Sources' })).toBeVisible()
    await expect.poll(() => scopes.length).toBeGreaterThan(0)
    const link = page.getByRole('link', { name: /^Show in / })
    await expect(link).toHaveAttribute('href', /libraryScope=all/)
    await link.scrollIntoViewIfNeeded()
    expect(scopes.every((scope) => scope === 'all')).toBe(true)
    expect(lookups).toEqual([])
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true)
  })
}
