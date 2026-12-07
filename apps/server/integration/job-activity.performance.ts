import { JobActivitySchema } from '@repo/schemas/job'
import { beforeAll, expect, it, vi } from 'vitest'
import {
  createTrackPerformanceFixture,
  ExplainSchema,
} from './fixtures/track-performance'

const { pool, database, logQuery } = createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))

beforeAll(async () => {
  await pool.query(`
    insert into scrape_job (id, provider, status, scope, options)
    select 'history-' || n, 'fixture', 'succeeded', '{"mediaType":"album"}', '{}'
    from generate_series(1, 20000) n;
    insert into scrape_job (id, provider, status, scope, options)
    select 'failed-' || n, 'fixture', 'failed', '{}', '{}'
    from generate_series(1, 1000) n;
    insert into scrape_job_item (id, job_id, provider, status, media_item_id)
    select 'failed-item-' || n, 'failed-' || n, 'fixture', 'failed', 'album-' || n
    from generate_series(1, 1000) n;
  `)
  await pool.query('vacuum analyze scrape_job, scrape_job_item, library_import')
})

it('bounds the job-activity poll and sees queue and import changes on the next request', async () => {
  const { getJobActivity } = await import('@/services/jobs')
  const idle = JobActivitySchema.parse(await getJobActivity())
  expect(idle).toMatchObject({
    queued: 0,
    running: 0,
    failed: 1000,
    completed: 20_000,
    imports: 0,
    completedImports: 0,
  })
  await pool.query(`
    insert into scrape_job (id, provider, status, scope, options)
    values ('current', 'fixture', 'queued', '{"mediaType":"film"}', '{}');
    insert into library_import (id, status, stage, result)
    values ('current', 'running', 'scan', '{"mediaType":"film","albums":0,"films":0}');
  `)

  logQuery.mockClear()
  const started = performance.now()
  const active = JobActivitySchema.parse(await getJobActivity())
  const elapsedMs = performance.now() - started
  expect(active).toMatchObject({ queued: 1, running: 0, imports: 1 })
  expect(active.libraries).toEqual([
    { mediaType: 'album', queued: 0, running: 0, failed: 1000, imports: 0 },
    { mediaType: 'film', queued: 1, running: 0, failed: 0, imports: 1 },
    { mediaType: 'artist', queued: 0, running: 0, failed: 0, imports: 0 },
    { mediaType: 'track', queued: 0, running: 0, failed: 0, imports: 0 },
    { mediaType: 'subscription', queued: 0, running: 0, failed: 0, imports: 0 },
    { mediaType: 'mix', queued: 0, running: 0, failed: 0, imports: 0 },
  ])
  const statements = logQuery.mock.calls.slice()
  let sharedBlocks = 0
  let tempBlocks = 0
  let executionMs = 0
  for (const [statement, values] of statements) {
    const { rows } = await pool.query(
      `explain (analyze, buffers, timing off, format json) ${statement}`,
      values,
    )
    const { Plan: plan, 'Execution Time': elapsed } =
      ExplainSchema.parse(rows)[0]['QUERY PLAN'][0]
    sharedBlocks += plan['Shared Hit Blocks'] + plan['Shared Read Blocks']
    tempBlocks += plan['Temp Read Blocks'] + plan['Temp Written Blocks']
    executionMs += elapsed
  }
  process.stdout.write(
    `Job activity: ${statements.length} statements, ${sharedBlocks} shared blocks, ${tempBlocks} temp blocks, ${executionMs.toFixed(1)} ms SQL, ${elapsedMs.toFixed(1)} ms service\n`,
  )
  expect(statements).toHaveLength(1)
  // PostgreSQL 18 uses about 18,000 blocks on this fixture (60,000 before).
  expect(sharedBlocks).toBeLessThanOrEqual(24_000)
  expect(tempBlocks).toBe(0)

  await pool.query(`
    update scrape_job set status = 'running' where id = 'current';
  `)
  expect(await getJobActivity()).toMatchObject({ queued: 0, running: 1 })
  await pool.query(`
    update scrape_job set status = 'succeeded' where id = 'current';
    update library_import set status = 'failed' where id = 'current';
  `)
  expect(await getJobActivity()).toEqual({
    ...idle,
    completed: 20_001,
    completedImports: 1,
  })
})
