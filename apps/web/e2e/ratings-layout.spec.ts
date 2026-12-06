import { expect, test, type Locator } from '@playwright/test'
import { BrowseFieldSchema } from '@repo/schemas/browse'
import { RatingsSourcesPageSchema } from '@repo/schemas/ratings-explorer'
import { z } from 'zod'

const fieldsResponse = z.object({ data: z.array(BrowseFieldSchema) }).loose()
const sourcesResponse = z.object({ data: RatingsSourcesPageSchema }).loose()

const viewports = [
  { width: 1440, height: 900, touch: false },
  { width: 850, height: 670, touch: false },
  { width: 320, height: 740, touch: true },
  { width: 375, height: 812, touch: true },
  { width: 412, height: 880, touch: true },
  { width: 844, height: 390, touch: true },
]

async function controlsFit(groups: Locator, childSelector: string) {
  const violations = await groups.evaluateAll(
    (groups, selector) =>
      groups.flatMap((group, groupIndex) => {
        const bounds = group.getBoundingClientRect()
        const controls = Array.from(group.querySelectorAll(selector)).filter(
          (control) => control.getClientRects().length > 0,
        )
        const boxes = controls.map((control) => control.getBoundingClientRect())
        return boxes.flatMap((box, index) => {
          if (box.left < bounds.left - 1 || box.right > bounds.right + 1)
            return [`group ${groupIndex}, control ${index} overflows`]
          const overlaps = boxes
            .slice(index + 1)
            .some(
              (next) =>
                Math.min(box.right, next.right) -
                  Math.max(box.left, next.left) >
                  1 &&
                Math.min(box.bottom, next.bottom) -
                  Math.max(box.top, next.top) >
                  1,
            )
          return overlaps
            ? [`group ${groupIndex}, control ${index} overlaps`]
            : []
        })
      }),
    childSelector,
  )
  expect(violations).toEqual([])
}

for (const library of ['films', 'albums']) {
  for (const { width, height, touch } of viewports) {
    test(`${library} Ratings controls and drawers fit at ${width}×${height}`, async ({
      page,
      isMobile,
    }) => {
      test.skip(isMobile !== touch)
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      const longLabel =
        'Fixture international editorial rating source with a long label'
      await page.route(`**/api/v1/${library}/fields`, async (route) => {
        const response = await route.fetch()
        const envelope = fieldsResponse.parse(await response.json())
        const key = library === 'films' ? 'ratingImdbValue' : 'ratingRymValue'
        for (const field of envelope.data) {
          if (field.key === key) field.label = longLabel
        }
        return route.fulfill({ response, json: envelope })
      })
      if (width === 320) {
        await page.route('**/api/v1/ratings/sources', async (route) => {
          const response = await route.fetch()
          const envelope = sourcesResponse.parse(await response.json())
          const score = envelope.data.histograms.find(
            ({ dimension }) => dimension === 'score',
          )
          if (score) {
            score.bins.forEach((bin, index) => {
              bin.count = 1_234_567 + index
            })
            score.population = score.bins.reduce(
              (sum, bin) => sum + bin.count,
              0,
            )
          }
          return route.fulfill({ response, json: envelope })
        })
      }
      await page.goto(`/${library}/ratings`)
      const score = page
        .getByRole('button', { name: /^Combined score calculation for / })
        .first()
      await expect(score).toBeVisible()
      const toolbar = page.locator('.ratings-controls')
      await controlsFit(toolbar, ':scope > *')
      await controlsFit(
        page.locator('.browse-column > .ds-toolbar'),
        ':scope > *',
      )
      if (touch) {
        const nav = page.getByRole('navigation', { name: 'Main navigation' })
        await controlsFit(
          nav.getByRole('link'),
          ':scope > span:not(.ds-count,.sr-only)',
        )
        const last = nav.getByRole('link', { name: /^Providers/ })
        await last.scrollIntoViewIfNeeded()
        await expect(last).toBeInViewport()
      }

      await page.getByRole('button', { name: 'Scoring settings' }).click()
      const scoring = page.getByRole('dialog', { name: 'Scoring', exact: true })
      const weight = scoring.getByRole('slider', { name: longLabel })
      await expect(weight).toBeVisible()
      expect(
        await scoring.evaluate((element) => element.clientWidth),
      ).toBeGreaterThanOrEqual(width <= 700 ? width : 760)
      await controlsFit(scoring.locator('.ratings-field'), 'button, select')
      await controlsFit(
        scoring.locator('.ratings-weight-row:not(.ratings-weight-head)'),
        '.ds-rating-weight > span:first-child, input, output',
      )
      await controlsFit(scoring.locator('.ratings-presets'), 'button')
      const votes = scoring.getByRole('spinbutton', {
        name: longLabel + ' minimum votes',
      })
      expect(
        await votes.evaluate((element) => element.clientWidth),
      ).toBeGreaterThanOrEqual(112)
      if (width === 320) {
        await weight.press('ArrowRight')
        await expect(weight).toHaveAttribute('aria-valuetext', '1.5×')
        await votes.fill('2147483647')
        await votes.press('Enter')
        await expect(votes).toHaveValue('2147483647')
        await scoring.getByRole('button', { name: /reset/i }).click()
      }
      await scoring.getByRole('button', { name: 'Close scoring' }).click()
      const filters = page.getByRole('button', {
        name: /Filters, columns and grid size/i,
      })
      await filters.click()
      const filterDrawer = page.getByRole('dialog', {
        name: 'Filters and view',
      })
      await filterDrawer.getByText('Columns', { exact: true }).click()
      await expect(
        filterDrawer.getByRole('checkbox', { name: 'Rank', exact: true }),
      ).toBeVisible()
      await controlsFit(filterDrawer.locator('.ds-inspector-bar'), ':scope > *')
      await filterDrawer.getByRole('button', { name: 'Close filters' }).click()

      await score.click()
      const calculation = page.getByRole('complementary', {
        name: 'Rating calculation',
      })
      await expect(
        calculation.getByRole('table', { name: 'Rating inputs' }),
      ).toBeVisible()
      await controlsFit(calculation.locator('.ds-section-head'), ':scope > *')
      await expect(
        calculation.getByRole('link', {
          name: 'Evidence for ' + longLabel,
          exact: true,
        }),
      ).toBeVisible()
      await calculation
        .getByRole('button', { name: 'Close calculation' })
        .click()

      const modes = page.getByRole('group', { name: 'Ratings view' })
      for (const mode of ['Sources', 'Agreement', 'Compare']) {
        await modes.getByRole('button', { name: mode, exact: true }).click()
        const report = page.getByRole('region', {
          name: library + ' ' + mode.toLowerCase(),
        })
        await expect(report.locator('.ds-section').first()).toBeVisible()
        await controlsFit(toolbar, ':scope > *')
        await controlsFit(
          report.locator('.ds-section-head, .ds-rating-chart-controls'),
          ':scope > *',
        )
        if (mode === 'Sources') {
          const histogram = report.getByRole('group', {
            name: 'Score distribution',
            exact: true,
          })
          await expect(histogram).toBeVisible()
          if (width === 320) {
            const bar = histogram.getByRole('button', {
              name: /1,234,567 items/,
            })
            await expect(bar.locator('.ds-hist-count')).toHaveText('1,234,567')
            const last = histogram.getByRole('button', {
              name: /1,234,576 items/,
            })
            await last.scrollIntoViewIfNeeded()
            await expect(last).toBeInViewport()
            await last.click({ trial: true })
          }
          const crossedBars = await report.locator('.ds-hist-bar').evaluateAll(
            (bars) =>
              bars.filter((bar) => {
                const bounds = bar.getBoundingClientRect()
                const text = document.createRange()
                text.selectNodeContents(bar)
                return Array.from(text.getClientRects()).some(
                  ({ left, right, width }) =>
                    width > 0 &&
                    (left < bounds.left - 1 || right > bounds.right + 1),
                )
              }).length,
          )
          expect(crossedBars).toBe(0)
          const layouts = await report
            .locator('.ds-hist')
            .evaluateAll((histograms) =>
              histograms.map((histogram) => ({
                splitCounts: Array.from(
                  histogram.querySelectorAll('.ds-hist-count'),
                ).filter((count) => {
                  const range = document.createRange()
                  range.selectNodeContents(count)
                  const lines = Array.from(range.getClientRects())
                    .filter(({ width }) => width > 0)
                    .map(({ top }) => Math.round(top))
                  return new Set(lines).size > 1
                }).length,
                baselines: new Set(
                  Array.from(
                    histogram.querySelectorAll('.ds-hist-track'),
                    (track) => Math.round(track.getBoundingClientRect().bottom),
                  ),
                ).size,
              })),
            )
          expect(layouts.length).toBeGreaterThan(0)
          expect(
            layouts.every(
              ({ splitCounts, baselines }) =>
                splitCounts === 0 && baselines === 1,
            ),
          ).toBe(true)
        }
      }
    })
  }
}
