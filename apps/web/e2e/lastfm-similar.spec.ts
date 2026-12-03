import { expect, test, type Page } from '@playwright/test'
import { z } from 'zod'
import { LASTFM_SIMILAR_TASK, LastfmSimilarSchema } from '@repo/schemas/tidal'
import { webOrigin } from './preview'

// The preview seed stores three Last.fm Similar reads: one beside a TIDAL
// list (7 suggestions), one for a track with no TIDAL match (5) and an
// empty one. Find their tracks through their jobs.
async function lastfmSeeds(page: Page) {
  const response = await page.request.get(
    `${webOrigin}/api/v1/scrape/jobs?provider=lastfm&size=100`,
  )
  if (!response.ok())
    throw new Error(`Jobs ${response.status()}: ${await response.text()}`)
  const { data } = z
    .object({
      data: z.object({
        items: z.array(
          z.object({ options: z.record(z.string(), z.unknown()) }),
        ),
      }),
    })
    .parse(await response.json())
  const byCount = new Map<number, string>()
  for (const { options } of data.items) {
    const parsed = z
      .object({
        task: z.literal(LASTFM_SIMILAR_TASK),
        itemId: z.string(),
        count: z.number(),
      })
      .safeParse(options)
    if (parsed.success) byCount.set(parsed.data.count, parsed.data.itemId)
  }
  const seed = (count: number) => {
    const id = byCount.get(count)
    if (!id) throw new Error(`No Last.fm Similar seed with ${count} tracks`)
    return id
  }
  return { withTidal: seed(7), withoutTidal: seed(5), empty: seed(0) }
}

const shot = (page: Page, name: string, project: string) =>
  page.screenshot({
    path: `test-results/lastfm-similar/${project}-${name}.png`,
    fullPage: false,
  })

const sourceSwitch = (page: Page) =>
  page.getByRole('group', { name: 'Similar tracks from' })

test('a track with a TIDAL list shows both sources, Match sorts and the response opens', async ({
  page,
}, testInfo) => {
  const seeds = await lastfmSeeds(page)
  await page.goto(`/tracks/${seeds.withTidal}?tab=similar&view=table`)
  const choice = sourceSwitch(page)
  await expect(choice.getByRole('button', { name: 'TIDAL' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(page.getByText(/\d+ from TIDAL/)).toBeVisible()
  await shot(page, 'tidal', testInfo.project.name)

  await choice.getByRole('button', { name: 'Last.fm' }).click()
  await expect(page).toHaveURL(/similarSource=lastfm/)
  await expect(page.getByText('7 from Last.fm')).toBeVisible()
  await expect(choice.getByRole('button', { name: 'Last.fm' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  // The Last.fm list remembers its own layout: ask for Table.
  await page.goto(
    `/tracks/${seeds.withTidal}?tab=similar&similarSource=lastfm&view=table`,
  )
  const table = page.getByRole('table')
  const matchHeader = table.getByRole('columnheader', { name: /Match/ })
  await expect(matchHeader).toBeVisible()
  await shot(page, 'lastfm-table', testInfo.project.name)

  const matches = async () =>
    (
      await table
        .getByRole('cell')
        .filter({ hasText: /^\d+\.\d%$/ })
        .allTextContents()
    ).map((value) => Number.parseFloat(value))
  const provider = await matches()
  expect(provider).toHaveLength(7)
  expect(provider).toEqual([...provider].sort((a, b) => b - a))
  const sort = matchHeader.getByRole('button').first()
  await sort.click()
  await expect(page).toHaveURL(/sortBy=similarMatch/)
  const once = await matches()
  await sort.click()
  await expect
    .poll(async () => JSON.stringify(await matches()))
    .not.toBe(JSON.stringify(once))
  const twice = await matches()
  const ascending = [...twice].sort((a, b) => a - b)
  const descending = [...twice].sort((a, b) => b - a)
  expect([ascending, descending]).toContainEqual(twice)
  expect([ascending, descending]).toContainEqual(once)
  await shot(page, 'lastfm-sorted', testInfo.project.name)

  // The stored response opens as the list's evidence.
  await page.getByRole('link', { name: 'Last.fm response' }).click()
  await expect(page.getByText(/similartracks/).first()).toBeVisible()
  await shot(page, 'lastfm-response', testInfo.project.name)
})

test('a track with no TIDAL match starts on Last.fm and a mapped suggestion opens its track', async ({
  page,
}, testInfo) => {
  const seeds = await lastfmSeeds(page)
  await page.goto(`/tracks/${seeds.withoutTidal}?tab=similar&view=table`)
  await expect(
    sourceSwitch(page).getByRole('button', { name: 'Last.fm' }),
  ).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('5 from Last.fm')).toBeVisible()
  const table = page.getByRole('table')
  // Suggestions outside the app stay text and cannot play.
  await expect(table.getByText('Paper Lanterns')).toBeVisible()
  await expect(
    table.getByRole('link', { name: 'Paper Lanterns', exact: true }),
  ).toHaveCount(0)
  await expect(table.getByText('Unavailable').first()).toBeVisible()
  await shot(page, 'no-tidal', testInfo.project.name)

  const mapped = table.locator('a.ds-cell-title').first()
  const title = (await mapped.textContent())?.trim()
  if (!title) throw new Error('No mapped Last.fm suggestion')
  // It plays through the library track's own Spotify ID.
  const mappedRow = table.getByRole('row').filter({
    has: page.getByRole('link', { name: title, exact: true }),
  })
  await expect(mappedRow).toHaveCount(1)
  await expect(mappedRow).not.toContainText('Unavailable')
  await mapped.click()
  await expect(page.getByRole('heading', { name: title }).first()).toBeVisible()
  await shot(page, 'mapped-opened', testInfo.project.name)
})

test('an empty Last.fm read shows that Last.fm has no similar tracks', async ({
  page,
}, testInfo) => {
  const seeds = await lastfmSeeds(page)
  await page.goto(`/tracks/${seeds.empty}?tab=similar&similarSource=lastfm`)
  await expect(page.getByText('Last.fm has no similar tracks')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Read again' })).toBeVisible()
  await shot(page, 'empty', testInfo.project.name)
})

test('a track never read from Last.fm is read only when asked', async ({
  page,
}) => {
  const seeds = await lastfmSeeds(page)
  let reads = 0
  // The stored empty read, shown as never read until Read from Last.fm.
  await page.route('**/api/v1/lastfm/similar/tracks/*', async (route) => {
    if (route.request().method() === 'POST') reads += 1
    const response = await route.fetch({ method: 'GET' })
    if (reads > 0) {
      await route.fulfill({ response })
      return
    }
    const payload = z
      .object({
        statusCode: z.number(),
        message: z.string(),
        data: LastfmSimilarSchema,
      })
      .parse(await response.json())
    await route.fulfill({
      response,
      json: {
        ...payload,
        data: { ...payload.data, job: null, readAt: null, response: null },
      },
    })
  })
  await page.goto(`/tracks/${seeds.empty}?tab=similar&similarSource=lastfm`)
  await expect(page.getByText('Not read from Last.fm')).toBeVisible()
  expect(reads).toBe(0)
  await page.getByRole('button', { name: 'Read from Last.fm' }).click()
  await expect(page.getByText('None found')).toBeVisible()
  expect(reads).toBe(1)
})
