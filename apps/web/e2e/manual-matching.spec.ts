import { expect, test } from '@playwright/test'
import { NeedsMatchPageSchema } from '@repo/schemas/find-match'
import { MatchDecisionPageSchema } from '@repo/schemas/match-decisions'
import { queuedJob, routeQueuedJob } from './fixtures/jobs'
import { apiOrigin } from './preview'

test('chooses a declined saved album from the job in two clicks and opens its evidence', async ({
  page,
}, testInfo) => {
  const phone = testInfo.project.name === 'phone'
  const provider = phone ? 'serply' : 'lastfm'
  const title = phone ? 'Fixture Edition' : 'Fixture Release'
  const result = await page.request.get(
    `${apiOrigin}/api/v1/find-match/needs-match?kind=album&provider=${provider}&reason=title-mismatch`,
  )
  const [row] = NeedsMatchPageSchema.parse((await result.json()).data).items
  if (!row)
    throw new Error('The preview needs a fresh unmatched album fixture.')
  const searches: string[] = []
  await page.route('**/api/v1/find-match/search', (route) => {
    searches.push(route.request().method())
    return route.abort()
  })
  const refresh = queuedJob('fixture-match-refresh')
  await routeQueuedJob(page, refresh.id)
  await page.route('**/api/v1/media/*/rescrape', (route) =>
    route.request().method() === 'OPTIONS'
      ? route.fallback()
      : route.fulfill({
          json: { statusCode: 200, message: 'OK', data: refresh },
        }),
  )
  await page.goto(
    `/albums/${row.id}?tab=sources&sourceProvider=${provider}&sourceMode=match`,
  )
  const choose = page.getByRole('button', {
    name: 'Choose ' + title,
    exact: true,
  })
  await expect(choose).toBeVisible()
  await page.goto('/albums/matches?matchView=needs')
  const table = page.getByRole('table', { name: 'Needs match' })
  const item = table
    .getByRole('row')
    .filter({ hasText: provider })
    .filter({ hasText: 'title-mismatch' })
    .first()
  await item.getByRole('button').first().click()
  const panel = page.getByRole('dialog', { name: 'Needs match' })
  await expect(
    panel.getByRole('button', { name: 'No match at this provider' }),
  ).toBeVisible()
  await panel.getByRole('button', { name: 'No match at this provider' }).click()
  const confirm = page.getByRole('dialog', {
    name: 'No match at this provider?',
  })
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await panel.getByRole('link', { name: 'Open job' }).click()
  await expect(choose).toBeVisible()
  await choose.click()
  const question = page.getByRole('dialog', { name: 'Choose ' + title + '?' })
  await expect(question).toContainText('title-mismatch')
  const write = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/v1/albums/' + row.id) &&
      response.request().method() === 'PATCH',
  )
  await question.getByRole('button', { name: 'Choose', exact: true }).click()
  expect((await write).ok()).toBe(true)
  const decisions = await page.request.get(
    `${apiOrigin}/api/v1/match-decisions?subjectKind=album&subjectId=${row.id}&provider=${provider}`,
  )
  expect(
    MatchDecisionPageSchema.parse((await decisions.json()).data).items[0],
  ).toMatchObject({
    action: 'choose-candidate',
    origin: 'job-candidates',
    matcher: {
      jobId: row.jobId,
      reasonCode: 'title-mismatch',
      candidates: [{ title }],
    },
  })
  await page.goto('/albums/matches?matchView=decisions')
  await page
    .getByRole('table', { name: 'Decisions' })
    .getByRole('row')
    .filter({ hasText: provider })
    .first()
    .getByRole('button')
    .first()
    .click()
  await expect(page.getByRole('dialog', { name: 'Decisions' })).toContainText(
    title,
  )
  expect(searches).toEqual([])
})
