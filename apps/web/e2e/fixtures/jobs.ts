import type { Page } from '@playwright/test'
import { JobSchema, JobEntryPageSchema } from '@repo/schemas/job'

const createdAt = '2026-01-01T00:00:00.000Z'
export function queuedJob(id: string) {
  return JobSchema.parse({
    id,
    provider: 'fixture',
    status: 'queued',
    createdAt,
    startedAt: null,
    finishedAt: null,
    errorMessage: null,
    scope: {},
    options: {},
    confirmBroadRun: false,
    items: [],
    logs: [],
    waiting: null,
  })
}

/** Follow an accepted action without putting work on the preview queue. */
export async function routeQueuedJob(page: Page, id: string) {
  await page.route(`**/api/v1/scrape/jobs/${id}`, (route) =>
    route.fulfill({
      json: { statusCode: 200, message: 'OK', data: queuedJob(id) },
    }),
  )
}

export async function routeQueuedBatch(page: Page, id: string, total: number) {
  await page.route(`**/api/v1/scrape/jobs/entries?batchId=${id}&*`, (route) =>
    route.fulfill({
      json: {
        statusCode: 200,
        message: 'OK',
        data: JobEntryPageSchema.parse({
          page: 1,
          size: 1,
          totalCount: 1,
          pageCount: 1,
          items: [
            total === 1
              ? { kind: 'job', job: queuedJob('lookup-job') }
              : {
                  kind: 'batch',
                  batchId: id,
                  provider: 'fixture',
                  providers: ['fixture'],
                  mediaType: null,
                  label: null,
                  importId: null,
                  total,
                  matching: total,
                  queued: total,
                  running: 0,
                  succeeded: 0,
                  failed: 0,
                  cancelled: 0,
                  createdAt,
                  startedAt: null,
                  finishedAt: null,
                  waiting: null,
                },
          ],
        }),
      },
    }),
  )
}
