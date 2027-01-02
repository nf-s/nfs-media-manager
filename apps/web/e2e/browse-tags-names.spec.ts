import { expect, test, type Locator, type Page } from '@playwright/test'
import { deepTags, longestDeepName } from './deep-tags'
import { urlFilters } from './preview'

// The tags panel with a tag tree of a real one's size and depth (TAGP-21 to
// TAGP-25). The preview library's own tree has three levels and short names,
// so the counts read is answered from an invented tree here.

const panelName = 'Tags of these results'
const tags = deepTags()
const deepest = tags.filter((tag) => tag.level === 8)
// The longest names among the deep tags, and some on the last level.
const filtered = [
  ...tags.filter(
    (tag) => tag.level >= 3 && tag.name.length >= longestDeepName - 2,
  ),
  ...deepest,
].slice(0, 30)

test.beforeEach(async ({ page }) => {
  await page.route(/\/tag-counts\?/, async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    const url = new URL(route.request().url())
    const albums = url.pathname.includes('/albums/')
    const tracks = url.pathname.includes('/tracks/')
    const filters = url.searchParams.get('filters') ?? ''
    // The first tag, when it is excluded, moves below the others.
    const moved = filters.includes('"exclude"') ? tags[0]?.key : undefined
    const cells = (count: number) => ({
      count,
      ...(albums || tracks ? { album: count, artist: count } : {}),
      ...(tracks ? { track: count } : {}),
    })
    const subtags = new Map<string, number>()
    for (const tag of tags)
      if (tag.parent)
        subtags.set(tag.parent, (subtags.get(tag.parent) ?? 0) + 1)
    await route.fulfill({
      response,
      json: {
        ...body,
        data: {
          ...body.data,
          total: 234_567,
          withTags: cells(198_765),
          outside: cells(0),
          tags: tags.map((tag, index) => ({
            key: tag.key,
            name: tag.name,
            parents: tag.parent ? [tag.parent] : [],
            placed: true,
            subtags: subtags.get(tag.key) ?? 0,
            ...cells(
              tag.key === moved
                ? 1
                : Math.max(
                    1,
                    Math.round(198_765 / (1 + tag.level * 40 + (index % 90))),
                  ),
            ),
          })),
        },
      },
    })
  })
})

function panel(page: Page, isMobile: boolean) {
  return isMobile
    ? page.getByRole('dialog', { name: panelName })
    : page.getByRole('complementary', { name: panelName })
}

async function openPanel(page: Page, isMobile: boolean, url: string) {
  await page.goto(url)
  if (isMobile) await page.getByRole('button', { name: 'Tags panel' }).click()
  const root = panel(page, isMobile)
  await expect(root.getByText('With tags', { exact: true })).toBeVisible()
  return root
}

/** Names not wholly readable: cut by their cell, or broken inside a word. */
function unreadable(root: Locator) {
  return root.evaluate((element) => {
    const names = [
      ...element.querySelectorAll('tbody .ds-tag-name, tbody .ds-pill-label'),
    ]
    const range = document.createRange()
    const faults = names.flatMap((name) => {
      const text = name.firstChild
      const cell = name.closest('td')?.getBoundingClientRect()
      const box = name.getBoundingClientRect()
      if (!(text instanceof Text) || !cell) return [name.outerHTML]
      const cut =
        name.scrollWidth > name.clientWidth + 1 ||
        box.right > cell.right + 1 ||
        box.bottom > cell.bottom + 1
      const broken = [...text.data.matchAll(/[^\s-]+-?/g)].some((word) => {
        range.setStart(text, word.index)
        range.setEnd(text, word.index + word[0].length)
        const lines = [...range.getClientRects()].map((line) =>
          Math.round(line.top),
        )
        return new Set(lines).size > 1
      })
      return cut || broken ? [text.data] : []
    })
    // A count is whole when its digits start inside its cell.
    const counts = [...element.querySelectorAll('.browse-tags-number')].filter(
      (count) => {
        const cell = count.closest('td')?.getBoundingClientRect()
        range.selectNodeContents(count)
        return !cell || range.getBoundingClientRect().left < cell.left
      },
    )
    return {
      names: names.length,
      faults,
      counts: counts.map((count) => count.textContent),
    }
  })
}

async function expectReadable(root: Locator) {
  await expect
    .poll(() => root.locator('tbody tr').count())
    .toBeGreaterThan(tags.length)
  const result = await unreadable(root)
  expect(result.names).toBe(tags.length + 2)
  expect(result.faults).toEqual([])
  expect(result.counts).toEqual([])
}

const filters = JSON.stringify(
  filtered.map((tag, index) => ({
    field: 'genre',
    value: tag.name,
    ...(index % 3 === 0
      ? {}
      : { mode: index % 3 === 1 ? 'required' : 'exclude' }),
  })),
)

for (const library of ['albums', 'films', 'tracks'])
  test(`every name of a nine-level tree is readable in ${library}`, async ({
    page,
    isMobile,
  }) => {
    test.slow()
    for (const query of [
      new URLSearchParams(),
      new URLSearchParams({ filters }),
    ]) {
      if (!isMobile) query.set('tagPanel', 'true')
      const root = await openPanel(page, isMobile, `/${library}?${query}`)
      await root.getByRole('button', { name: 'Expand all' }).click()
      await expectReadable(root)
      if (isMobile) continue
      const divider = page.getByRole('separator', { name: 'Resize tags panel' })
      const widen = root.getByRole('button', {
        name: 'Counts per tag location and in the library',
      })
      await divider.press('Home')
      await expectReadable(root)
      await widen.click()
      await expect(page).toHaveURL(/tagPanelWide=true/)
      await expectReadable(root)
      const size = page.viewportSize()
      await page.setViewportSize({ width: 1024, height: 768 })
      await expectReadable(root)
      if (size) await page.setViewportSize(size)
      await divider.press('Home')
      await expectReadable(root)
      // Back to the usual widths for the next query.
      await divider.dblclick()
      await widen.click()
      await divider.dblclick()
    }
  })

test('Require and Exclude take the percentage’s place and keep the focus', async ({
  page,
  isMobile,
}) => {
  const root = await openPanel(
    page,
    isMobile,
    isMobile ? '/albums' : '/albums?tagPanel=true',
  )
  const first = tags[0]?.name ?? ''
  const row = root.locator('tbody tr').filter({
    has: page.getByRole('button', { name: first, exact: true }),
  })
  const share = row.locator('.ds-count-share-value')
  const actions = row.locator('.ds-cell-actions')
  const require = row.getByRole('button', { name: `Require ${first}` })
  const exclude = row.getByRole('button', { name: `Exclude ${first}` })
  await expect(share).toBeVisible()
  if (isMobile) await expect(actions).toHaveCSS('opacity', '1')
  else {
    await expect(actions).toHaveCSS('opacity', '0')
    await row.hover()
    await expect(actions).toHaveCSS('opacity', '1')
    await expect(share).toBeHidden()
  }
  const name = row.getByRole('button', { name: first, exact: true })
  await name.focus()
  await name.press('Enter')
  await expect(name).toHaveAttribute('data-mode', 'any')
  await expect(name).toBeFocused()
  await require.focus()
  await require.press('Enter')
  await expect(name).toHaveAttribute('data-mode', 'required')
  await expect(require).toBeFocused()
  await name.focus()
  await name.press('Enter')
  await expect.poll(() => urlFilters(page)).toEqual([])
  await expect(name).toBeFocused()
  // The recount moves the row, and the button used keeps the focus.
  const position = () =>
    row.evaluate((element) =>
      element.parentElement
        ? [...element.parentElement.children].indexOf(element)
        : -1,
    )
  const before = await position()
  await exclude.focus()
  await exclude.press('Enter')
  await expect.poll(position).toBeGreaterThan(before)
  await expect(name).toHaveAttribute('data-mode', 'exclude')
  await expect(exclude).toBeFocused()
  await exclude.press('Enter')
  await expect.poll(position).toBe(before)
  await expect(exclude).toBeFocused()
  // At rest a row shows its percentage again.
  await exclude.blur()
  await page.mouse.move(0, 0)
  await expect(share).toBeVisible()
})

test('Find a tag keeps the tags above a match and hides the totals', async ({
  page,
  isMobile,
}) => {
  const root = await openPanel(
    page,
    isMobile,
    isMobile ? '/albums' : '/albums?tagPanel=true',
  )
  const target = deepest[0]
  const name = target?.name ?? ''
  // The matches are in view from wherever the list was scrolled to.
  const scroller = root.getByRole('region', { name: panelName })
  const scrolledTo = () => scroller.evaluate((element) => element.scrollTop)
  await root.getByRole('button', { name: 'Expand all' }).click()
  await scroller.evaluate((element) => element.scrollTo({ top: 9000 }))
  await expect.poll(scrolledTo).toBeGreaterThan(8000)
  const find = root.getByRole('searchbox', { name: 'Find a tag' })
  await find.fill(name.toUpperCase())
  await expect(root.locator('tbody tr')).toHaveCount(9)
  await expect.poll(scrolledTo).toBe(0)
  await expect(root.getByRole('button', { name, exact: true })).toBeVisible()
  await expect(root.locator('tbody tr[data-context]')).toHaveCount(8)
  await expect(root.getByText('With tags', { exact: true })).toHaveCount(0)
  await expect(
    root.getByRole('button', { name: 'Collapse all' }),
  ).toBeDisabled()
  await expect(find).toBeFocused()
  // A row can be closed and opened by hand while finding.
  const toggle = root.locator('tbody tr').first().getByRole('button').first()
  await toggle.click()
  await expect(root.locator('tbody tr')).toHaveCount(1)
  await expect(toggle).toBeFocused()
  await toggle.click()
  await expect(root.locator('tbody tr')).toHaveCount(9)
  await find.fill('zither')
  await expect(root.getByText('No tags match.')).toBeVisible()
  await find.fill('')
  await expect(root.getByText('With tags', { exact: true })).toBeVisible()
})

test('the divider sets a width for each form and keeps it', async ({
  page,
  isMobile,
}) => {
  if (isMobile) {
    await openPanel(page, true, '/albums')
    await expect(page.getByRole('separator')).toHaveCount(0)
    return
  }
  const root = await openPanel(page, false, '/albums?tagPanel=true')
  const divider = page.getByRole('separator', { name: 'Resize tags panel' })
  const width = () => root.evaluate((element) => element.clientWidth + 1)
  const usual = await width()
  const drag = async (by: number) => {
    const box = await divider.boundingBox()
    if (!box) throw new Error('The divider is not shown.')
    await page.mouse.move(box.x + box.width / 2, box.y + 200)
    await page.mouse.down()
    if (by) await page.mouse.move(box.x + box.width / 2 + by, box.y + 200)
    await page.mouse.up()
  }
  await drag(0)
  expect(await width()).toBe(usual)
  await drag(100)
  await expect.poll(width).toBe(usual + 100)
  await expect(divider).toBeFocused()
  await divider.press('ArrowLeft')
  await expect.poll(width).toBe(usual + 80)
  await divider.press('Shift+ArrowRight')
  await expect.poll(width).toBe(usual + 180)
  await divider.press('Home')
  await expect.poll(width).toBe(320)
  await divider.press('End')
  const results = () =>
    page
      .locator('.ds-workarea > :last-child')
      .evaluate((element) => element.getBoundingClientRect().width)
  await expect.poll(results).toBe(300)
  const widest = await width()

  // A smaller window narrows the panel and does not change its width.
  const size = page.viewportSize()
  if (!size) throw new Error('The window has no size.')
  await page.setViewportSize({ ...size, width: 1000 })
  await expect.poll(results).toBe(300)
  await page.setViewportSize(size)
  await expect.poll(width).toBe(widest)

  // The wide form has its own width, and both outlast a reload.
  const widen = root.getByRole('button', {
    name: 'Counts per tag location and in the library',
  })
  await widen.click()
  await expect.poll(width).not.toBe(widest)
  await divider.press('Home')
  await divider.press('ArrowRight')
  await expect.poll(width).toBe(340)
  await widen.click()
  await expect.poll(width).toBe(widest)
  await page.reload()
  await expect(root.getByText('With tags', { exact: true })).toBeVisible()
  await expect.poll(width).toBe(widest)
  await divider.dblclick()
  await expect.poll(width).toBe(usual)
  await widen.click()
  await expect.poll(width).toBe(340)
})
