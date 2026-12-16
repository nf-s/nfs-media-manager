import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type {
  MediaPluginManifest,
  MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import {
  JobEntryPageSchema,
  JobListQuerySchema,
  JobPageSchema,
  JobSchema,
  type Job,
} from '@repo/schemas/job'
import type { JsonValue } from '@repo/schemas/common'
import { ProviderOverviewSchema } from '@repo/schemas/provider'
import { env } from '@/env'
import { encryptSecretValue } from '@/lib/crypto'
import type { ProviderCatalogEntry } from '@/lib/provider-catalog'
import { fixedRequestWindow, HOUR_MS } from '@/lib/request-policy'
import * as schema from '@/schemas/db'

vi.mock('@/lib/load-workspace-env', () => ({ loadWorkspaceEnv: () => {} }))

const database = `media_job_ops_test_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
let statements = 0
const databaseClient = drizzle(pool, {
  schema,
  logger: {
    logQuery() {
      statements += 1
    },
  },
})
const network = vi.fn(() => {
  throw new Error('Network forbidden in job operation tests')
})

function manifest(
  id: string,
  overrides: Partial<MediaPluginManifest> = {},
): MediaPluginManifest {
  return {
    id,
    displayName: id.replace('fixture-', 'Fixture '),
    description: 'Synthetic provider',
    mediaTypes: ['album'],
    secrets: [],
    rateLimit: { maxConcurrent: 1, minTimeMs: 1000 },
    ...overrides,
  }
}
const scrape = vi.fn<NonNullable<MediaProviderPlugin['scrapeMediaItem']>>()
const plugins = new Map<string, MediaProviderPlugin>(
  [
    manifest('fixture-healthy', {
      secrets: [{ key: 'apiKey', label: 'API key', required: true }],
    }),
    manifest('fixture-keyless', {
      secrets: [{ key: 'apiKey', label: 'API key', required: true }],
    }),
    manifest('fixture-open'),
    manifest('fixture-cooling'),
    manifest('fixture-halted'),
    manifest('fixture-stopped'),
    manifest('fixture-paused'),
    manifest('fixture-selected'),
    manifest('fixture-worker'),
    manifest('fixture-busy'),
    manifest('fixture-budget', {
      rateLimit: {
        maxConcurrent: 1,
        minTimeMs: 1000,
        requestBudget: { period: 'day', limit: 2 },
      },
    }),
    manifest('fixture-hourly', {
      rateLimit: { maxConcurrent: 1, minTimeMs: 1000, maxRequestsPerHour: 1 },
    }),
    manifest('fixture-window', {
      rateLimit: {
        maxConcurrent: 1,
        minTimeMs: 1000,
        fixedWindow: { durationMs: HOUR_MS, reads: 1, writes: 1 },
      },
    }),
    manifest('fixture-account', { mediaTypes: [] }),
  ].map((entry) => [entry.id, { manifest: entry, scrapeMediaItem: scrape }]),
)
function catalogEntry(id: string): ProviderCatalogEntry {
  const plugin = plugins.get(id)
  if (!plugin) throw new Error(`Unknown fixture provider ${id}`)
  return {
    ...plugin.manifest,
    surface: 'provider',
    subscriptions: false,
    mixes: false,
    supportsScrape: true,
    supportsLegacyImport: false,
    pluginPath: null,
  }
}
const catalog = vi.fn<() => Promise<ProviderCatalogEntry[]>>()
const account = vi.fn()

vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) => plugins.get(id) ?? null,
  listLoadedScrapePlugins: async () => [...plugins.values()],
  listProviderCatalog: () => catalog(),
}))
vi.mock('@/services/provider-connections', () => ({
  hasAccountSignIn: (id: string) => id === 'fixture-account',
  isAccountProvider: (id: string, mediaTypes: readonly string[]) =>
    id === 'fixture-account' || mediaTypes.length === 0,
  readAccountConnection: (...args: unknown[]) => account(...args),
}))

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', network)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
})
beforeEach(async () => {
  await databaseClient.delete(schema.scrapeJob)
  await databaseClient.delete(schema.providerRequestState)
  await databaseClient.delete(schema.providerRequestEvent)
  await databaseClient.delete(schema.providerSecret)
  await databaseClient.delete(schema.libraryImport)
  catalog.mockResolvedValue([])
  account.mockReset()
  network.mockClear()
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

const base = Date.parse('2026-11-16T10:00:00.000Z')
async function seedJob(
  id: string,
  provider: string,
  status: Job['status'],
  values: {
    batchId?: string
    createdAt?: number
    finishedAt?: number
    mediaType?: 'album' | 'film'
    options?: Record<string, JsonValue>
  } = {},
) {
  await databaseClient.insert(schema.scrapeJob).values({
    id,
    provider,
    status,
    scope: {
      mediaItemIds: [],
      mediaType: values.mediaType ?? 'album',
      limit: 1,
    },
    options: {
      ...(values.batchId ? { batchId: values.batchId } : {}),
      ...values.options,
    },
    createdAt: new Date(values.createdAt ?? base),
    startedAt:
      status === 'queued' ? null : new Date((values.createdAt ?? base) + 1000),
    finishedAt:
      values.finishedAt !== undefined
        ? new Date(values.finishedAt)
        : status === 'succeeded' ||
            status === 'failed' ||
            status === 'cancelled'
          ? new Date((values.createdAt ?? base) + 2000)
          : null,
  })
}

async function waitingFor(provider: string) {
  const { listJobs } = await import('@/services/jobs')
  const page = JobPageSchema.parse(
    await listJobs({ providers: [provider], statuses: ['queued'] }),
  )
  return page.items[0]?.waiting
}

describe('why queued jobs wait', () => {
  it('reports a healthy provider as queued and leaves other statuses empty', async () => {
    await seedJob('queued-job', 'fixture-healthy', 'queued')
    await seedJob('done-job', 'fixture-healthy', 'succeeded', {
      createdAt: base - 1000,
    })
    const { listJobs } = await import('@/services/jobs')
    const page = JobPageSchema.parse(
      await listJobs({ providers: ['fixture-healthy'] }),
    )
    expect(page.items.map((job) => [job.id, job.waiting])).toEqual([
      [
        'queued-job',
        {
          reason: 'queued',
          until: null,
          detail: 'Queued; nothing is blocking this provider',
        },
      ],
      ['done-job', null],
    ])
  })

  it('derives each provider-state reason from stored request state', async () => {
    const now = Date.now()
    const cooldownUntil = new Date(now + 30 * 60000)
    await databaseClient.insert(schema.providerRequestState).values([
      {
        provider: 'fixture-cooling',
        cooldownUntil,
        lastError: 'Provider rate limit reached (HTTP 429)',
      },
      { provider: 'fixture-halted', halted: true },
      { provider: 'fixture-hourly', requests: [now - 60000] },
    ])
    await databaseClient.insert(schema.providerRequestEvent).values([
      {
        id: 'budget-1',
        provider: 'fixture-budget',
        requestedAt: new Date(now - 1000),
      },
      {
        id: 'budget-2',
        provider: 'fixture-budget',
        requestedAt: new Date(now - 500),
      },
      {
        id: 'window-1',
        provider: 'fixture-window',
        requestedAt: new Date(fixedRequestWindow(HOUR_MS, now).from),
      },
    ])
    for (const provider of [
      'fixture-cooling',
      'fixture-halted',
      'fixture-budget',
      'fixture-hourly',
      'fixture-window',
      'fixture-busy',
      'fixture-missing',
    ])
      await seedJob(`${provider}-queued`, provider, 'queued')
    await seedJob('busy-running', 'fixture-busy', 'running')

    expect(await waitingFor('fixture-cooling')).toEqual({
      reason: 'cooldown',
      until: cooldownUntil.toISOString(),
      detail: 'Cooling down: Provider rate limit reached (HTTP 429)',
    })
    expect(await waitingFor('fixture-halted')).toMatchObject({
      reason: 'access-denied',
      until: null,
    })
    const budget = await waitingFor('fixture-budget')
    expect(budget).toMatchObject({
      reason: 'budget',
      detail: 'Daily request budget used',
    })
    expect(budget?.until?.endsWith('T00:00:00.000Z')).toBe(true)
    expect(await waitingFor('fixture-hourly')).toEqual({
      reason: 'rate-limit',
      until: new Date(now - 60000 + HOUR_MS).toISOString(),
      detail: 'Hourly request limit reached',
    })
    expect(await waitingFor('fixture-window')).toEqual({
      reason: 'rate-limit',
      until: new Date(fixedRequestWindow(HOUR_MS, now).resetsAt).toISOString(),
      detail: 'Request window limit reached',
    })
    expect(await waitingFor('fixture-busy')).toEqual({
      reason: 'concurrency',
      until: null,
      detail: 'Waiting for 1 running job',
    })
    expect(await waitingFor('fixture-missing')).toMatchObject({
      reason: 'not-configured',
      until: null,
    })
  })

  it('reports dispatcher pauses, stops, selections and offline workers', async () => {
    for (const provider of [
      'fixture-stopped',
      'fixture-paused',
      'fixture-worker',
    ])
      await seedJob(`${provider}-queued`, provider, 'queued')
    await seedJob('selected-in', 'fixture-selected', 'queued')
    await seedJob('selected-out', 'fixture-selected', 'queued', {
      createdAt: base + 1000,
    })
    const dispatch = (provider: string) => ({
      provider,
      paused: provider === 'fixture-paused',
      allowedJobIds: provider === 'fixture-selected' ? ['selected-in'] : null,
      stopped: provider === 'fixture-stopped',
      failures: provider === 'fixture-stopped' ? 5 : 0,
      infrastructureFailures: 0,
      slots: [],
    })
    const { withDispatchStatusReader } =
      await import('@/services/dispatch-status')
    const { listJobs } = await import('@/services/jobs')
    const page = JobPageSchema.parse(
      await withDispatchStatusReader(
        async (provider) => ({
          dispatch: dispatch(provider),
          worker:
            provider === 'fixture-worker'
              ? { mode: 'local', paired: true, online: false, blocked: false }
              : null,
        }),
        () => listJobs({ statuses: ['queued'], sortBy: 'createdAt' }),
      ),
    )
    expect(
      Object.fromEntries(page.items.map((job) => [job.id, job.waiting])),
    ).toEqual({
      'fixture-stopped-queued': {
        reason: 'stopped',
        until: null,
        detail: 'Stopped after 5 failed jobs in a row',
      },
      'fixture-paused-queued': {
        reason: 'paused',
        until: null,
        detail: 'Queue paused',
      },
      'fixture-worker-queued': {
        reason: 'worker-offline',
        until: null,
        detail: 'The local worker is offline',
      },
      'selected-in': {
        reason: 'queued',
        until: null,
        detail: 'Queued; nothing is blocking this provider',
      },
      'selected-out': {
        reason: 'paused',
        until: null,
        detail: 'Not in the jobs selected to run',
      },
    })
  })

  it('counts individual waiting jobs in the selected library without loading a page', async () => {
    const { countJobs, listJobs, getJobActivity } =
      await import('@/services/jobs')
    const { withDispatchStatusReader } =
      await import('@/services/dispatch-status')
    await seedJob('allowed', 'fixture-selected', 'queued')
    await seedJob('held', 'fixture-selected', 'queued')
    await seedJob('album', 'fixture-paused', 'queued', { batchId: 'scope' })
    for (const status of ['running', 'failed'] as const) {
      await seedJob('album-' + status, 'fixture-paused', status, {
        batchId: 'scope',
      })
      await seedJob('other-' + status, 'fixture-selected', status)
    }
    await seedJob('film', 'fixture-paused', 'queued', { mediaType: 'film' })

    await withDispatchStatusReader(
      async (provider) => ({
        dispatch: {
          provider,
          paused: provider === 'fixture-paused',
          allowedJobIds: provider === 'fixture-selected' ? ['allowed'] : null,
          stopped: false,
          failures: 0,
          infrastructureFailures: 0,
          slots: [],
        },
        worker: null,
      }),
      async () => {
        const query = JobListQuerySchema.parse({
          status: 'waiting',
          mediaType: 'album',
          size: 1,
        })
        statements = 0
        const page = await listJobs(query)
        const pageStatements = statements
        statements = 0
        const count = await countJobs({ mediaType: 'album' })
        expect(statements).toBeLessThan(pageStatements)
        expect(page.totalCount).toBe(2)
        expect(count.waiting).toBe(page.totalCount)
        expect(await countJobs({ mediaType: 'film' })).toEqual({ waiting: 1 })
        expect(await countJobs({})).toEqual({ waiting: 3 })
        const activity = (await getJobActivity()).libraries.find(
          (row) => row.mediaType === 'album',
        )
        expect(activity).toMatchObject({ running: 2, failed: 2 })
        for (const filter of [
          { providers: ['fixture-paused'] },
          { q: 'album' },
          { batchId: 'scope' },
        ]) {
          statements = 0
          const counts = await countJobs({ ...filter, mediaType: 'album' })
          expect(statements).toBeLessThan(pageStatements)
          expect(counts).toEqual({
            queued: 1,
            waiting: 1,
            running: 1,
            attention: 1,
          })
          for (const status of [
            'queued',
            'waiting',
            'running',
            'attention',
          ] as const) {
            const scoped = await listJobs({ ...query, ...filter, status })
            expect(counts).toMatchObject({ [status]: scoped.totalCount })
          }
        }
        expect(await countJobs({ mediaType: 'album', q: 'failed' })).toEqual({
          queued: 0,
          waiting: 0,
          running: 0,
          attention: 2,
        })
      },
    )
    expect(network).not.toHaveBeenCalled()
  })

  it('normalizes task progress and leaves ordinary jobs without progress', async () => {
    await seedJob('task-job', 'fixture-account', 'running', {
      options: {
        task: 'fixture-account-sync',
        progress: { pagesRead: 3, totalPages: null },
      },
    })
    await seedJob('item-job', 'fixture-healthy', 'succeeded', {
      createdAt: base - 1000,
    })
    const { listJobs } = await import('@/services/jobs')
    const page = JobPageSchema.parse(await listJobs({}))
    expect(page.items.map((job) => [job.id, job.progress])).toEqual([
      ['task-job', { done: 3, total: null }],
      ['item-job', null],
    ])
  })

  it('leads job detail with a summary derived from the stored error and provider state', async () => {
    await databaseClient.insert(schema.providerRequestState).values({
      provider: 'fixture-cooling',
      cooldownUntil: new Date(Date.now() + 60000),
      lastError: 'Provider rate limit reached (HTTP 429)',
    })
    await seedJob('limited', 'fixture-cooling', 'failed')
    await databaseClient.insert(schema.scrapeJobLog).values({
      id: 'limited-log',
      jobId: 'limited',
      level: 'error',
      message: 'ProviderRequestError: Provider rate limit reached (HTTP 429)',
      metadata: {
        error: {
          name: 'ProviderRequestError',
          message: 'Provider rate limit reached (HTTP 429)',
          stack: null,
          code: 'rate-limit',
          retryAt: Date.parse('2026-11-16T14:20:00.000Z'),
          causes: [],
        },
      },
    })
    const { getJob } = await import('@/services/jobs')
    const job = JobSchema.parse(await getJob('limited'))
    expect(job.summary).toEqual({
      headline: 'The provider rate limited this request',
      code: 'rate-limit',
      retryAt: '2026-11-16T14:20:00.000Z',
      actions: ['resume-provider', 'open-provider'],
    })
    expect(job.waiting).toBeNull()
    const { listJobs } = await import('@/services/jobs')
    const listed = JobPageSchema.parse(await listJobs({ status: 'attention' }))
    expect(listed.items[0]?.summary).toEqual(job.summary)
  })

  it('lists the inspector reason in grouped and flat Jobs without response payloads', async () => {
    const cases: [string, string][] = [
      ['access-denied', 'The provider denied access'],
      ['cooldown', 'The provider was cooling down'],
      ['rate-limit', 'The provider rate limited this request'],
      ['request-failed', 'ProviderRequestError: Request failed'],
      ['not-found', 'No matching item at the provider'],
      ['ambiguous', 'Several possible matches at the provider'],
      ['needs-review', 'A possible match at the provider needs review'],
      ['no-identifier', 'No identifier to look up at the provider'],
      ['quota', 'Spotify quota exhausted'],
      ['cancelled', 'Cancelled'],
    ]
    for (const [id] of cases) {
      await seedJob(
        id,
        'fixture-open',
        id === 'cancelled' ? 'cancelled' : 'failed',
      )
      if (id === 'cancelled') continue
      const error = {
        name: 'ProviderRequestError',
        message: 'Request failed',
        stack: null,
      }
      const quota = {
        ...error,
        code: 'rate-limit',
        diagnostics: {
          source: 'provider-response',
          httpStatus: 429,
          responseReceivedAt: new Date(base).toISOString(),
          quotaError: true,
          spotifyLimit: 'quota',
        },
      }
      const classified = [
        'not-found',
        'ambiguous',
        'needs-review',
        'no-identifier',
      ].includes(id)
      await databaseClient.insert(schema.scrapeJobLog).values({
        id: `${id}-log`,
        jobId: id,
        level: 'error',
        message: 'ProviderRequestError: Request failed',
        metadata: {
          diagnostics: [{ stage: 'response' }],
          ...(classified ? { classification: id } : {}),
          error: {
            ...error,
            ...(!classified && id !== 'quota' ? { code: id } : {}),
            causes: id === 'quota' ? [quota] : [],
          },
        },
      })
    }
    await seedJob('interrupted', 'fixture-open', 'cancelled')
    await databaseClient.insert(schema.scrapeJobLog).values([
      {
        id: 'interrupted-error',
        jobId: 'interrupted',
        level: 'error',
        message: 'Cancelled during sync',
        createdAt: new Date(base + 1000),
        metadata: {
          error: {
            name: 'Error',
            message: 'Sync interrupted',
            stack: null,
            code: 'access-denied',
            causes: [],
          },
        },
      },
      {
        id: 'interrupted-warning',
        jobId: 'interrupted',
        level: 'warn',
        message: 'Waiting for cleanup',
        createdAt: new Date(base + 2000),
      },
    ])
    cases.push(['interrupted', 'Cancelled during sync'])
    const { listJobs } = await import('@/services/jobs')
    const { listJobEntries } = await import('@/services/job-entries')
    const query = JobListQuerySchema.parse({
      sortBy: 'result',
      direction: 'asc',
    })
    const flat = JobPageSchema.parse(await listJobs(query))
    const grouped = JobEntryPageSchema.parse(await listJobEntries(query))
    for (const jobs of [
      flat.items,
      grouped.items.flatMap((entry) =>
        entry.kind === 'job' ? [entry.job] : [],
      ),
    ]) {
      expect(
        Object.fromEntries(jobs.map((job) => [job.id, job.summary?.headline])),
      ).toEqual(Object.fromEntries(cases))
      const visible = cases.map(([id, headline]) => ({
        id,
        text: headline.replace(/^ProviderRequestError: /, ''),
      }))
      expect(jobs.map((job) => job.id)).toEqual(
        visible
          .sort((a, b) => a.text.localeCompare(b.text))
          .map(({ id }) => id),
      )
      for (const job of jobs) {
        expect(job.logs[0]?.metadata ?? {}).not.toHaveProperty('diagnostics')
      }
    }
    expect(network).not.toHaveBeenCalled()
  })
})

describe('job entries', () => {
  async function seedBatches() {
    // Batch of three on one provider: one queued, nothing running.
    await seedJob('a-1', 'fixture-healthy', 'succeeded', {
      batchId: 'batch-a',
      createdAt: base,
    })
    await seedJob('a-2', 'fixture-healthy', 'failed', {
      batchId: 'batch-a',
      createdAt: base + 1000,
    })
    await seedJob('a-3', 'fixture-healthy', 'queued', {
      batchId: 'batch-a',
      createdAt: base + 2000,
    })
    // Batch across two providers, one running, films.
    await seedJob('b-1', 'fixture-open', 'running', {
      batchId: 'batch-b',
      createdAt: base + 5000,
      mediaType: 'film',
    })
    await seedJob('b-2', 'fixture-cooling', 'queued', {
      batchId: 'batch-b',
      createdAt: base + 6000,
      mediaType: 'film',
    })
    // A batch of one stays a job row.
    await seedJob('solo', 'fixture-open', 'failed', {
      batchId: 'batch-solo',
      createdAt: base + 3000,
    })
    await seedJob('plain', 'fixture-open', 'succeeded', {
      createdAt: base + 4000,
    })
  }
  const keys = (page: ReturnType<typeof JobEntryPageSchema.parse>) =>
    page.items.map((entry) =>
      entry.kind === 'job' ? entry.job.id : entry.batchId,
    )

  it('groups batches of several jobs and keeps a batch of one as a job', async () => {
    await seedBatches()
    await databaseClient.insert(schema.libraryImport).values({
      id: 'import-a',
      status: 'succeeded',
      stage: 'Done',
      result: { albums: 3, films: 0, jobBatchId: 'batch-a' },
    })
    const { listJobEntries } = await import('@/services/job-entries')
    const page = JobEntryPageSchema.parse(await listJobEntries({}))
    expect(keys(page)).toEqual(['batch-b', 'plain', 'solo', 'batch-a'])
    expect(page.totalCount).toBe(4)
    const batchA = page.items.find(
      (entry) => entry.kind === 'batch' && entry.batchId === 'batch-a',
    )
    expect(batchA).toEqual({
      kind: 'batch',
      batchId: 'batch-a',
      provider: 'fixture-healthy',
      providers: ['fixture-healthy'],
      mediaType: 'album',
      label: 'Library import',
      task: null,
      importId: 'import-a',
      total: 3,
      matching: 3,
      queued: 1,
      running: 0,
      succeeded: 1,
      failed: 1,
      cancelled: 0,
      createdAt: new Date(base).toISOString(),
      startedAt: new Date(base + 1000).toISOString(),
      finishedAt: null,
      waiting: {
        reason: 'queued',
        until: null,
        detail: 'Queued; nothing is blocking this provider',
      },
    })
    const batchB = page.items.find(
      (entry) => entry.kind === 'batch' && entry.batchId === 'batch-b',
    )
    expect(batchB).toMatchObject({
      provider: null,
      providers: ['fixture-cooling', 'fixture-open'],
      mediaType: 'film',
      running: 1,
      waiting: null,
    })
    const solo = page.items.find(
      (entry) => entry.kind === 'job' && entry.job.id === 'solo',
    )
    expect(solo?.kind === 'job' && solo.job.options.batchId).toBe('batch-solo')
  })

  it('applies filters before grouping and paginating', async () => {
    await seedBatches()
    const { listJobEntries } = await import('@/services/job-entries')
    const failed = JobEntryPageSchema.parse(
      await listJobEntries({ statuses: ['failed'] }),
    )
    expect(keys(failed)).toEqual(['solo', 'batch-a'])
    expect(failed.items[1]).toMatchObject({ total: 3, matching: 1 })
    const films = JobEntryPageSchema.parse(
      await listJobEntries({ mediaType: 'film' }),
    )
    expect(keys(films)).toEqual(['batch-b'])
    const provider = JobEntryPageSchema.parse(
      await listJobEntries({ providers: ['fixture-cooling'] }),
    )
    expect(keys(provider)).toEqual(['batch-b'])
    expect(provider.items[0]).toMatchObject({ total: 2, matching: 1 })
    const search = JobEntryPageSchema.parse(await listJobEntries({ q: 'sol' }))
    expect(keys(search)).toEqual(['solo'])
    const active = JobEntryPageSchema.parse(
      await listJobEntries({ statuses: ['active'], size: 1, page: 2 }),
    )
    expect(active.totalCount).toBe(2)
    expect(keys(active)).toEqual(['batch-a'])
  })

  it('sorts batch rows by their aggregate value in both directions', async () => {
    await seedBatches()
    const { listJobEntries } = await import('@/services/job-entries')
    const byStatus = JobEntryPageSchema.parse(
      await listJobEntries({ sortBy: 'status', direction: 'asc' }),
    )
    // failed (solo), queued (batch-a), running (batch-b), succeeded (plain)
    expect(keys(byStatus)).toEqual(['solo', 'batch-a', 'batch-b', 'plain'])
    const byCreated = JobEntryPageSchema.parse(
      await listJobEntries({ sortBy: 'createdAt', direction: 'asc' }),
    )
    expect(keys(byCreated)).toEqual(['batch-a', 'solo', 'plain', 'batch-b'])
  })

  it('names the subject of task jobs and the task a batch runs', async () => {
    await databaseClient.delete(schema.mediaItem)
    await databaseClient.delete(schema.artist)
    await databaseClient.insert(schema.mediaItem).values([
      {
        id: 'album-1',
        slug: 'album-1',
        title: 'Fixture Album',
        mediaType: 'album',
      },
      {
        id: 'track-1',
        slug: 'track-1',
        title: 'Fixture Song',
        mediaType: 'track',
      },
    ])
    await databaseClient.insert(schema.artist).values([
      { id: 'artist-b', name: 'Second Band' },
      { id: 'artist-a', name: 'First Band' },
    ])
    await databaseClient.insert(schema.mediaCredit).values([
      {
        mediaItemId: 'album-1',
        artistId: 'artist-b',
        role: 'artist',
        billingOrder: 1,
      },
      { mediaItemId: 'album-1', artistId: 'artist-a', role: 'artist' },
    ])
    await seedJob('album-a', 'fixture-open', 'succeeded', {
      batchId: 'albums',
      options: { task: 'sonovault-album-lookup', albumId: 'album-1' },
    })
    await seedJob('album-b', 'fixture-open', 'queued', {
      batchId: 'albums',
      options: { task: 'sonovault-album-lookup', albumId: 'album-gone' },
    })
    await seedJob('tracks', 'fixture-open', 'succeeded', {
      createdAt: base + 1000,
      options: {
        task: 'sonovault-track-lookup',
        trackIds: ['track-1', 'track-2'],
      },
    })
    await seedJob('mixed-1', 'fixture-open', 'succeeded', {
      batchId: 'mixed',
      options: { task: 'tidal-similar', itemId: 'track-1' },
    })
    await seedJob('mixed-2', 'fixture-open', 'succeeded', { batchId: 'mixed' })
    const { listJobEntries } = await import('@/services/job-entries')
    const { getJob, listJobs } = await import('@/services/jobs')
    const page = JobEntryPageSchema.parse(await listJobEntries({}))
    const batch = (id: string) =>
      page.items.find((entry) => entry.kind === 'batch' && entry.batchId === id)
    expect(batch('albums')).toMatchObject({ task: 'sonovault-album-lookup' })
    expect(batch('mixed')).not.toHaveProperty('task')
    const tracks = page.items.find(
      (entry) => entry.kind === 'job' && entry.job.id === 'tracks',
    )
    expect(tracks?.kind === 'job' && tracks.job.subject).toEqual({
      title: 'Fixture Song',
      artists: null,
    })
    const jobs = JobPageSchema.parse(
      await listJobs({ batchId: 'albums', sortBy: 'createdAt' }),
    )
    expect(
      Object.fromEntries(jobs.items.map((job) => [job.id, job.subject])),
    ).toEqual({
      'album-a': { title: 'Fixture Album', artists: 'First Band, Second Band' },
      'album-b': null,
    })
    expect((await getJob('album-a'))?.subject).toEqual({
      title: 'Fixture Album',
      artists: 'First Band, Second Band',
    })
    expect((await getJob('mixed-2'))?.subject).toBeUndefined()
  })

  it('keeps single-job batches in job order and counts entries past the last page', async () => {
    await seedJob('active-solo', 'fixture-open', 'queued', {
      batchId: 'solo-batch',
      finishedAt: base + 5000,
    })
    await seedJob('active-batch-member', 'fixture-open', 'queued', {
      batchId: 'active-batch',
    })
    await seedJob('finished-batch-member', 'fixture-open', 'succeeded', {
      batchId: 'active-batch',
      finishedAt: base + 6000,
    })
    await seedJob('ordinary-job', 'fixture-open', 'succeeded')
    const { listJobEntries } = await import('@/services/job-entries')
    const input = JobListQuerySchema.parse({ sortBy: 'finishedAt', size: 2 })
    const first = JobEntryPageSchema.parse(await listJobEntries(input))
    expect(keys(first)).toEqual(['active-solo', 'ordinary-job'])
    const second = JobEntryPageSchema.parse(
      await listJobEntries({ ...input, page: 2 }),
    )
    expect(second.items).toMatchObject([
      { kind: 'batch', batchId: 'active-batch', total: 2, matching: 2 },
    ])
    expect(await listJobEntries({ ...input, page: 3 })).toMatchObject({
      items: [],
      totalCount: 3,
      pageCount: 2,
    })
  })

  it('breaks ties on the entry key across a page boundary', async () => {
    for (const id of ['tie-a', 'tie-b', 'tie-c'])
      await seedJob(id, 'fixture-open', 'succeeded', { createdAt: base })
    await seedJob('tie-batch-1', 'fixture-open', 'succeeded', {
      batchId: 'tie-batch',
      createdAt: base,
    })
    await seedJob('tie-batch-2', 'fixture-open', 'succeeded', {
      batchId: 'tie-batch',
      createdAt: base + 1000,
    })
    const { listJobEntries } = await import('@/services/job-entries')
    const directions: ('asc' | 'desc')[] = ['asc', 'desc']
    for (const direction of directions) {
      const pages = await Promise.all(
        [1, 2].map(async (page) =>
          keys(
            JobEntryPageSchema.parse(
              await listJobEntries({
                sortBy: 'createdAt',
                direction,
                size: 2,
                page,
              }),
            ),
          ),
        ),
      )
      const expected = ['tie-a', 'tie-b', 'tie-batch', 'tie-c']
      expect(pages.flat()).toEqual(
        direction === 'asc' ? expected : [...expected].reverse(),
      )
    }
  })
})

describe('providers overview', () => {
  it('distinguishes unresolved cancellations from historical failures', async () => {
    catalog.mockResolvedValue(['fixture-open'].map(catalogEntry))
    await seedJob('dismissed', 'fixture-open', 'failed', {
      options: { dismissal: { dismissedAt: new Date(base).toISOString() } },
    })
    await seedJob('requested', 'fixture-open', 'cancelled', {
      options: { cancellation: { requestedByUser: true } },
    })
    await seedJob('interrupted', 'fixture-open', 'cancelled')
    const { getProvidersOverview } =
      await import('@/services/providers-overview')
    const read = async () =>
      ProviderOverviewSchema.parse(await getProvidersOverview({}, null))
        .providers[0]?.jobs
    expect(await read()).toMatchObject({
      failed: 1,
      attention: 1,
      unresolvedCancellations: 1,
    })
    await seedJob('unresolved', 'fixture-open', 'failed')
    expect(await read()).toMatchObject({
      failed: 2,
      attention: 2,
      unresolvedCancellations: 1,
    })
  })

  it('reads queue status before an account connection lookup completes', async () => {
    catalog.mockResolvedValue(['fixture-account'].map(catalogEntry))
    const connection = Promise.withResolvers<{
      configured: boolean
      connected: boolean
    }>()
    account.mockReturnValue(connection.promise)
    const readDispatch = vi
      .fn()
      .mockRejectedValue(new Error('Coordinator unavailable'))
    const { withDispatchStatusReader } =
      await import('@/services/dispatch-status')
    const { getProvidersOverview } =
      await import('@/services/providers-overview')
    const pending = withDispatchStatusReader(readDispatch, () =>
      getProvidersOverview({}, 'user-1'),
    )
    try {
      await vi.waitFor(() => {
        expect(account).toHaveBeenCalledWith('fixture-account', 'user-1')
        expect(readDispatch).toHaveBeenCalledWith('fixture-account')
      })
    } finally {
      connection.resolve({ configured: true, connected: true })
      expect((await pending).providers[0]).toMatchObject({
        connection: { state: 'connected' },
        queue: { state: 'idle' },
        worker: null,
      })
    }
  })

  it('composes connection, queue, jobs, budget and hourly requests without secrets', async () => {
    const now = Date.now()
    catalog.mockResolvedValue(
      [
        'fixture-account',
        'fixture-budget',
        'fixture-cooling',
        'fixture-healthy',
        'fixture-keyless',
        'fixture-open',
        'fixture-paused',
      ].map(catalogEntry),
    )
    account.mockResolvedValue({ configured: true, connected: false })
    const secretValue = 'synthetic-secret-value-1234'
    await databaseClient.insert(schema.providerSecret).values({
      id: 'secret-healthy',
      provider: 'fixture-healthy',
      key: 'apiKey',
      encryptedValue: encryptSecretValue(secretValue),
    })
    const cooldownUntil = new Date(now + 20 * 60000)
    await databaseClient.insert(schema.providerRequestState).values({
      provider: 'fixture-cooling',
      cooldownUntil,
      lastError: 'Provider rate limit reached (HTTP 429)',
    })
    await databaseClient.insert(schema.providerRequestEvent).values([
      {
        id: 'event-old',
        provider: 'fixture-healthy',
        requestedAt: new Date(now - 25 * HOUR_MS),
      },
      {
        id: 'event-first',
        provider: 'fixture-healthy',
        requestedAt: new Date(now - 24 * HOUR_MS + 60000),
      },
      {
        id: 'event-last-1',
        provider: 'fixture-healthy',
        requestedAt: new Date(now - 60000),
      },
      {
        id: 'event-last-2',
        provider: 'fixture-healthy',
        requestedAt: new Date(now - 30000),
      },
      {
        id: 'event-budget',
        provider: 'fixture-budget',
        requestedAt: new Date(now - 1000),
      },
    ])
    await seedJob('healthy-done', 'fixture-healthy', 'succeeded', {
      finishedAt: base + 9000,
    })
    await seedJob('healthy-failed', 'fixture-healthy', 'failed')
    await seedJob('healthy-running', 'fixture-healthy', 'running')
    await seedJob('cooling-queued', 'fixture-cooling', 'queued')

    const { withDispatchStatusReader } =
      await import('@/services/dispatch-status')
    const { getProvidersOverview } =
      await import('@/services/providers-overview')
    const response = await withDispatchStatusReader(
      async (provider) => ({
        dispatch: {
          provider,
          paused: provider === 'fixture-paused',
          allowedJobIds: null,
          stopped: false,
          failures: 0,
          infrastructureFailures: 0,
          slots: [],
        },
        worker: null,
      }),
      () => getProvidersOverview({}, 'user-1'),
    )
    const overview = ProviderOverviewSchema.parse(response)
    const byId = new Map(overview.providers.map((item) => [item.id, item]))

    const healthy = byId.get('fixture-healthy')
    expect(healthy).toMatchObject({
      group: 'metadata',
      roles: ['album'],
      connection: { state: 'connected', method: 'key', detail: 'Key set' },
      queue: { state: 'running', reason: null, until: null, detail: null },
      jobs: { queued: 0, running: 1, failed: 1, attention: 1 },
      lastSuccessAt: new Date(base + 9000).toISOString(),
      budget: null,
      runsOn: 'server',
      worker: null,
      concurrency: 1,
    })
    expect(healthy?.requests24h).toHaveLength(24)
    expect(healthy?.requests24h[0]).toBe(1)
    expect(healthy?.requests24h[23]).toBe(2)
    expect(healthy?.requests24h.reduce((sum, count) => sum + count, 0)).toBe(3)

    expect(byId.get('fixture-keyless')?.connection).toEqual({
      state: 'needs-key',
      method: 'key',
      detail: 'Add the required credentials',
    })
    expect(byId.get('fixture-open')?.connection.state).toBe('not-required')
    expect(byId.get('fixture-account')).toMatchObject({
      group: 'account',
      roles: ['account'],
      connection: {
        state: 'needs-sign-in',
        method: 'account',
        detail: 'Not signed in',
      },
    })
    expect(account).toHaveBeenCalledWith('fixture-account', 'user-1')
    expect(byId.get('fixture-paused')?.queue).toEqual({
      state: 'paused',
      reason: 'paused',
      until: null,
      detail: 'Queue paused',
    })
    expect(byId.get('fixture-cooling')).toMatchObject({
      queue: {
        state: 'waiting',
        reason: 'cooldown',
        until: cooldownUntil.toISOString(),
        detail: 'Cooling down: Provider rate limit reached (HTTP 429)',
      },
      jobs: { queued: 1, running: 0, failed: 0, attention: 0 },
    })
    expect(byId.get('fixture-budget')?.budget).toMatchObject({
      used: 1,
      limit: 2,
      period: 'day',
    })

    const text = JSON.stringify(overview)
    const [stored] = await databaseClient.select().from(schema.providerSecret)
    expect(text).not.toContain(secretValue)
    expect(text).not.toContain(secretValue.slice(-8))
    expect(stored && text.includes(stored.encryptedValue)).toBe(false)
    expect(network).not.toHaveBeenCalled()
  })

  it('scopes providers to a library like the Providers page', async () => {
    catalog.mockResolvedValue(
      ['fixture-account', 'fixture-healthy'].map(catalogEntry),
    )
    const { getProvidersOverview } =
      await import('@/services/providers-overview')
    const films = ProviderOverviewSchema.parse(
      await getProvidersOverview({ mediaType: 'film' }, null),
    )
    expect(films.providers.map((item) => item.id)).toEqual(['fixture-account'])
    expect(films.providers[0]?.connection.state).toBe('unavailable')
    const albums = ProviderOverviewSchema.parse(
      await getProvidersOverview({ mediaType: 'album' }, null),
    )
    expect(albums.providers.map((item) => item.id)).toEqual([
      'fixture-account',
      'fixture-healthy',
    ])
  })
})
