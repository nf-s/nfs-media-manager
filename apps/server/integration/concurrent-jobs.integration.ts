import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { eq, inArray } from 'drizzle-orm'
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
import {
  PluginResultSchema,
  ProviderItemNotFoundError,
  type MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import { CreateJobSchema } from '@repo/schemas/job'
import { SPOTIFY_PLAYLIST_IMPORT_TASK } from '@repo/schemas/tracks'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import type {
  QueuedJobExecution,
  TaskJobContext,
  TaskJobResult,
} from '@/services/jobs'
import {
  CLOUD_JOB_LEASE_MS,
  CloudJobCoordinator,
  type CloudJobCoordinatorState,
} from '@/services/cloud-job-coordinator'
import type { CloudJobMessage } from '@/services/cloud-job-contract'

const database = `concurrent_jobs_test_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: 'postgres' })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
const execute = vi.fn<NonNullable<MediaProviderPlugin['scrapeMediaItem']>>()
const network = vi.fn<typeof fetch>()
const runPlaylist = vi.fn<(context: TaskJobContext) => Promise<TaskJobResult>>()
const plugin: MediaProviderPlugin = {
  manifest: {
    id: 'fixture-concurrent',
    displayName: 'Fixture concurrent',
    description: '',
    mediaTypes: ['film'],
    secrets: [],
    rateLimit: {
      concurrentRequests: true,
      maxConcurrent: 3,
      minTimeMs: 25,
      failureCooldownMs: 0,
      errorBackoffMs: 0,
    },
  },
  scrapeMediaItem: execute,
}
const serialPlugin: MediaProviderPlugin = {
  ...plugin,
  manifest: {
    ...plugin.manifest,
    id: 'fixture-serial',
    rateLimit: {
      ...plugin.manifest.rateLimit,
      concurrentRequests: false,
      minTimeMs: 0,
    },
  },
}

vi.mock('@/lib/load-workspace-env', () => ({ loadWorkspaceEnv: () => {} }))
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === serialPlugin.manifest.id ? serialPlugin : plugin,
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({}),
}))
vi.mock('@/services/spotify-playlists', async (loadOriginal) => ({
  ...(await loadOriginal<typeof import('@/services/spotify-playlists')>()),
  runSpotifyPlaylistImport: runPlaylist,
}))
let holdResponseEvidence: ((status: number | null) => Promise<void>) | null =
  null
vi.mock('@/services/provider-response-history', async (loadOriginal) => {
  const original =
    await loadOriginal<typeof import('@/services/provider-response-history')>()
  return {
    ...original,
    saveProviderResponseCapture: async (
      ...args: Parameters<typeof original.saveProviderResponseCapture>
    ) => {
      await holdResponseEvidence?.(args[0].capture.response.status)
      return original.saveProviderResponseCapture(...args)
    },
  }
})

function holdRequests() {
  const pending: Array<{
    url: string
    release: (response: Response) => void
  }> = []
  const starts: number[] = []
  let active = 0
  let peak = 0
  network.mockImplementation(async (input) => {
    starts.push(Date.now())
    active += 1
    peak = Math.max(peak, active)
    try {
      return await new Promise<Response>((resolve) => {
        pending.push({
          url: input instanceof Request ? input.url : String(input),
          release: resolve,
        })
      })
    } finally {
      active -= 1
    }
  })
  return {
    pending,
    starts,
    peak: () => peak,
    releaseAll: () => {
      network.mockImplementation(async () => Response.json({ fixture: true }))
      for (const request of pending)
        request.release(Response.json({ fixture: true }))
    },
  }
}

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', network)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
})
beforeEach(async () => {
  vi.resetModules()
  runPlaylist.mockReset()
  plugin.manifest.rateLimit.concurrentRequests = true
  plugin.manifest.rateLimit.maxConcurrent = 3
  plugin.manifest.rateLimit.minTimeMs = 25
  plugin.manifest.rateLimit.failureCooldownMs = 0
  delete plugin.manifest.rateLimit.maxRequestsPerHour
  execute.mockReset().mockImplementation(async ({ request, mediaItemId }) => {
    await request(`https://fixture.invalid/${mediaItemId}`)
    return PluginResultSchema.parse({
      payload: { mediaItemId },
      normalized: {},
    })
  })
  network.mockReset().mockRejectedValue(new Error('Outbound network forbidden'))
  await databaseClient.delete(schema.scrapeJob)
  await databaseClient.delete(schema.providerSnapshot)
  await databaseClient.delete(schema.mediaItem)
  await databaseClient.delete(schema.providerRequestState)
  await databaseClient.delete(schema.providerRequestEvent)
  await databaseClient.insert(schema.mediaItem).values(
    Array.from(
      { length: 8 },
      (_, index): typeof schema.mediaItem.$inferInsert => ({
        id: `film-${index}`,
        slug: `fixture-${index}`,
        title: `Fixture ${index}`,
        mediaType: 'film',
      }),
    ),
  )
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

async function createFixtureJob(start = 0, provider = plugin.manifest.id) {
  const jobs = await import('@/services/jobs')
  return jobs.createJob(
    CreateJobSchema.parse({
      provider,
      scope: {
        mediaItemIds: [`film-${start}`],
        limit: 1,
      },
    }),
    null,
  )
}

async function playlistRun() {
  const id = 'fixture-playlist-import'
  await databaseClient.insert(schema.scrapeJob).values({
    id,
    provider: 'spotify',
    scope: {},
    options: { task: SPOTIFY_PLAYLIST_IMPORT_TASK },
  })
  return {
    id,
    stored: () =>
      databaseClient.query.scrapeJob.findFirst({
        where: eq(schema.scrapeJob.id, id),
        with: { logs: true },
      }),
  }
}

describe('checkpointed playlist dispatch', () => {
  it('preserves one row, progress and the first start across queue invocations', async () => {
    const jobs = await import('@/services/jobs')
    const { id, stored } = await playlistRun()
    const progress = { pagesRead: 2, totalPages: 4 }
    runPlaylist
      .mockImplementationOnce(async (context) => {
        const checkpoint = await context.checkpoint(async (tx) => {
          await jobs.logJob(id, 'info', 'Saved a fixture checkpoint', {}, tx)
          return progress
        }, progress)
        expect(checkpoint).toEqual(progress)
        return { outcome: 'continue' }
      })
      .mockResolvedValueOnce({
        outcome: 'complete',
        message: 'Fixture finished',
      })
    const control = {
      canContinue: async () => true,
      activeUntil: async () => Date.now() + 60_000,
      recordOutcome: vi.fn(),
    }

    await jobs.processQueuedJobById(id, 'spotify', control)
    const first = await stored()
    expect(first).toMatchObject({
      id,
      status: 'queued',
      finishedAt: null,
      options: { progress },
    })
    expect(first?.startedAt).toBeInstanceOf(Date)
    expect(first?.logs.map((log) => log.message)).toContain(
      'Saved a fixture checkpoint',
    )
    expect(control.recordOutcome).not.toHaveBeenCalled()

    await jobs.processQueuedJobById(id, 'spotify', control)
    await jobs.processQueuedJobById(id, 'spotify', control)
    const finished = await stored()
    expect(finished).toMatchObject({
      id,
      status: 'succeeded',
      startedAt: first?.startedAt,
      options: { progress },
    })
    expect(finished?.finishedAt).toBeInstanceOf(Date)
    expect(
      finished?.logs.filter((log) => log.message === 'Started job for spotify'),
    ).toHaveLength(1)
    expect(await databaseClient.select().from(schema.scrapeJob)).toHaveLength(1)
    expect(runPlaylist).toHaveBeenCalledTimes(2)
    expect(control.recordOutcome).toHaveBeenCalledExactlyOnceWith('success')
  })

  it('drains a checkpointed continuation through the local dispatcher', async () => {
    const jobs = await import('@/services/jobs')
    const { stored } = await playlistRun()
    runPlaylist
      .mockResolvedValueOnce({ outcome: 'continue' })
      .mockResolvedValueOnce({
        outcome: 'complete',
        message: 'Fixture finished',
      })
    await jobs.processQueuedJobs()
    expect(await stored()).toMatchObject({ status: 'succeeded' })
    expect(runPlaylist).toHaveBeenCalledTimes(2)
    expect(network).not.toHaveBeenCalled()
  })

  it('records upstream success on a download and preserves it during local continuation and completion', async () => {
    const jobs = await import('@/services/jobs')
    const { id, stored } = await playlistRun()
    runPlaylist
      .mockResolvedValueOnce({ outcome: 'continue', noProviderRequests: false })
      .mockResolvedValueOnce({ outcome: 'continue' })
      .mockResolvedValueOnce({
        outcome: 'complete',
        message: 'Saved',
        noProviderRequests: true,
      })
    const control = {
      canContinue: async () => true,
      activeUntil: async () => Date.now() + 60_000,
      recordOutcome: vi.fn(),
    }
    await jobs.processQueuedJobById(id, 'spotify', control)
    expect(control.recordOutcome).toHaveBeenCalledExactlyOnceWith('success')
    await jobs.processQueuedJobById(id, 'spotify', control)
    await jobs.processQueuedJobById(id, 'spotify', control)
    expect((await stored())?.status).toBe('succeeded')
    expect(control.recordOutcome).toHaveBeenCalledTimes(1)
  })

  it('preserves user cancellation after the checkpoint commits', async () => {
    const jobs = await import('@/services/jobs')
    const { id, stored } = await playlistRun()
    const progress = { pagesRead: 2, totalPages: 4 }
    runPlaylist.mockImplementationOnce(async (context) => {
      await context.checkpoint(async () => {}, progress)
      await jobs.bulkCancelJobs({ jobIds: [id], confirmRunning: true }, null)
      return { outcome: 'continue' }
    })
    const control = { canContinue: async () => true, recordOutcome: vi.fn() }
    await jobs.processQueuedJobById(id, 'spotify', control)
    await jobs.processQueuedJobById(id, 'spotify', control)
    expect(await stored()).toMatchObject({
      status: 'cancelled',
      options: { progress },
    })
    expect(control.recordOutcome).not.toHaveBeenCalled()
    expect(runPlaylist).toHaveBeenCalledOnce()
  })

  it('leaves a provider failure terminal even after committing a checkpoint', async () => {
    const jobs = await import('@/services/jobs')
    const { id, stored } = await playlistRun()
    const progress = { pagesRead: 2, totalPages: 4 }
    runPlaylist.mockImplementationOnce(async (context) => {
      await context.checkpoint(async () => {}, progress)
      return { outcome: 'failed', error: new Error('Fixture provider failed') }
    })
    const control = { canContinue: async () => true, recordOutcome: vi.fn() }
    await jobs.processQueuedJobById(id, 'spotify', control)
    await jobs.processQueuedJobById(id, 'spotify', control)
    expect(await stored()).toMatchObject({
      status: 'failed',
      options: { progress },
    })
    expect(control.recordOutcome).toHaveBeenCalledExactlyOnceWith('failure')
    expect(runPlaylist).toHaveBeenCalledOnce()
  })

  it('rolls back writes if the hosted slot expires inside the checkpoint', async () => {
    const jobs = await import('@/services/jobs')
    const { id, stored } = await playlistRun()
    const deadline = Date.now() + 60_000
    const clock = vi.spyOn(Date, 'now')
    runPlaylist.mockImplementationOnce(async (context) => {
      await context.checkpoint(
        async (tx) => {
          await jobs.logJob(id, 'info', 'Expired fixture checkpoint', {}, tx)
          clock.mockReturnValue(deadline)
        },
        { pagesRead: 2, totalPages: 4 },
      )
      return { outcome: 'continue' }
    })
    const control = {
      canContinue: async () => true,
      activeUntil: async () => deadline,
      recordOutcome: vi.fn(),
    }
    try {
      await expect(
        jobs.processQueuedJobById(id, 'spotify', control),
      ).rejects.toThrow('Job dispatch ownership has ended')
    } finally {
      clock.mockRestore()
    }
    const job = await stored()
    expect(job?.status).toBe('running')
    expect(job?.options.progress).toBeUndefined()
    expect(job?.logs.map((log) => log.message)).not.toContain(
      'Expired fixture checkpoint',
    )
    expect(control.recordOutcome).not.toHaveBeenCalled()
  })

  it.each([
    { outcome: 'stopped' },
    { outcome: 'failed', error: new Error('Stale provider failure') },
    { outcome: 'complete', message: 'Stale success' },
  ] satisfies TaskJobResult[])(
    'fences a stale $outcome after a new slot reclaims the same job',
    async (staleResult) => {
      const { listCloudQueuedJobIds, recoverCloudJobById } =
        await import('@/services/cloud-job-store')
      const { consumeCloudJobMessage } =
        await import('@/services/cloud-job-queue')
      const { id, stored } = await playlistRun()
      let state: CloudJobCoordinatorState | undefined
      let now = Date.now()
      const messages: CloudJobMessage[] = []
      const recover = vi.fn(recoverCloudJobById)
      const coordinator = new CloudJobCoordinator({
        storage: {
          load: async () => structuredClone(state),
          save: async (next) => {
            state = structuredClone(next)
          },
        },
        send: async (message) => {
          messages.push(message)
        },
        policy: async () => ({
          maxConcurrent: 1,
          blocked: false,
          wakeAt: null,
        }),
        queued: listCloudQueuedJobIds,
        recover,
        now: () => now,
      })
      const outcomes = vi.spyOn(coordinator, 'recordOutcome')
      const control = { getByName: () => coordinator }
      let releaseOld = () => {}
      let releaseNew = () => {}
      const oldFinishes = new Promise<void>((resolve) => {
        releaseOld = resolve
      })
      const newFinishes = new Promise<void>((resolve) => {
        releaseNew = resolve
      })
      runPlaylist
        .mockImplementationOnce(async () => {
          await oldFinishes
          return staleResult
        })
        .mockImplementationOnce(async () => {
          await newFinishes
          return { outcome: 'complete', message: 'Current delivery finished' }
        })
      await coordinator.setPaused('spotify', false, [id])
      await coordinator.alarm()
      const oldBody = messages.shift()
      if (!oldBody) throw new Error('Expected an original dispatch')
      const oldDelivery = { body: oldBody, ack: vi.fn(), retry: vi.fn() }
      const oldRun = consumeCloudJobMessage(oldDelivery, control)
      let newRun: Promise<void> | undefined
      try {
        await vi.waitFor(() => expect(runPlaylist).toHaveBeenCalledOnce())
        // Inject a committed requeue whose original invocation has not yet
        // received its result, then allow recovery to re-offer the job.
        await databaseClient
          .update(schema.scrapeJob)
          .set({ status: 'queued' })
          .where(eq(schema.scrapeJob.id, id))
        now += CLOUD_JOB_LEASE_MS
        await coordinator.alarm()
        const newBody = messages.shift()
        if (!newBody) throw new Error('Expected a replacement dispatch')
        expect(newBody.jobId).toBe(oldBody.jobId)
        expect(newBody.token).not.toBe(oldBody.token)
        const newDelivery = { body: newBody, ack: vi.fn(), retry: vi.fn() }
        newRun = consumeCloudJobMessage(newDelivery, control)
        await vi.waitFor(() => expect(runPlaylist).toHaveBeenCalledTimes(2))
        const current = await stored()
        expect(current).toMatchObject({ status: 'running' })

        releaseOld()
        await oldRun
        expect(oldDelivery.ack).toHaveBeenCalledOnce()
        expect(oldDelivery.retry).not.toHaveBeenCalled()
        expect(await stored()).toEqual(current)
        expect(recover).toHaveBeenCalledExactlyOnceWith(id, 'spotify')
        expect(outcomes).not.toHaveBeenCalled()

        releaseNew()
        await newRun
        expect(await stored()).toMatchObject({ status: 'succeeded' })
        expect(outcomes).toHaveBeenCalledExactlyOnceWith(newBody, 'success')
      } finally {
        releaseOld()
        releaseNew()
        await Promise.all([oldRun, newRun])
      }
    },
  )

  it('passes a control error returned by a task through to the dispatcher', async () => {
    const jobs = await import('@/services/jobs')
    const { id, stored } = await playlistRun()
    const error = new jobs.JobExecutionControlError('Fixture dispatch failed')
    runPlaylist.mockResolvedValueOnce({ outcome: 'failed', error })
    const control = { canContinue: async () => true, recordOutcome: vi.fn() }
    await expect(
      jobs.processQueuedJobById(id, 'spotify', control),
    ).rejects.toBe(error)
    expect(await stored()).toMatchObject({
      status: 'running',
      errorMessage: null,
      finishedAt: null,
    })
    expect(control.recordOutcome).not.toHaveBeenCalled()
  })
})

async function createFixtureJobs(
  count = 6,
  start = 0,
  provider = plugin.manifest.id,
) {
  const queued = []
  for (let index = 0; index < count; index++)
    queued.push(await createFixtureJob(start + index, provider))
  return queued
}

describe('bounded concurrent one-item jobs', () => {
  it('claims a queued ID only once across independent Queue executions', async () => {
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    const job = await createFixtureJob()
    const control = {
      canContinue: vi.fn(async () => true),
      recordOutcome: vi.fn(async () => {}),
    }
    const work = Promise.all([
      jobs.processQueuedJobById(job.id, job.provider, control),
      jobs.processQueuedJobById(job.id, job.provider, control),
    ])
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(1))
      expect((await jobs.getJob(job.id))?.options.activity).toMatchObject({
        stage: 'Fetching provider metadata',
        startedAt: expect.any(String),
      })
      requests.releaseAll()
      await work
      await jobs.processQueuedJobById(job.id, job.provider, control)
      expect(execute).toHaveBeenCalledOnce()
      expect(network).toHaveBeenCalledOnce()
      expect(control.recordOutcome).toHaveBeenCalledExactlyOnceWith('success')
      const finished = await jobs.getJob(job.id)
      expect(finished?.items[0]).toMatchObject({
        status: 'succeeded',
        attemptCount: 1,
      })
      expect(finished?.logs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: 'Saving provider metadata',
            metadata: expect.objectContaining({
              previousActivity: expect.objectContaining({
                stage: 'Fetching provider metadata',
                durationMs: expect.any(Number),
              }),
            }),
          }),
          expect.objectContaining({
            message: 'Saved provider metadata.',
            metadata: expect.objectContaining({
              previousActivity: expect.objectContaining({
                stage: 'Saving provider metadata',
                durationMs: expect.any(Number),
              }),
            }),
          }),
        ]),
      )
    } finally {
      requests.releaseAll()
      await work
    }
  })

  it('does not claim a Queue job for the wrong provider or a fenced delivery', async () => {
    const jobs = await import('@/services/jobs')
    const job = await createFixtureJob()
    const control = {
      canContinue: vi.fn(async () => true),
      recordOutcome: vi.fn(async () => {}),
    }
    await jobs.processQueuedJobById(job.id, 'other-provider', control)
    control.canContinue.mockResolvedValue(false)
    await jobs.processQueuedJobById(job.id, job.provider, control)
    expect((await jobs.getJob(job.id))?.status).toBe('queued')
    expect(execute).not.toHaveBeenCalled()
    expect(network).not.toHaveBeenCalled()
  })

  it.each(['access-denied', 'five failures'])(
    'stops controlled dispatch after %s without mutating the unselected backlog',
    async (failure) => {
      const jobs = await import('@/services/jobs')
      const { ProviderRequestError } = await import('@repo/media-plugin-sdk')
      const { getProviderSafety } = await import('@/services/provider-requests')
      const canaries = await createFixtureJobs(
        failure === 'access-denied' ? 1 : 5,
      )
      const backlog = [
        ...(await createFixtureJobs(2, canaries.length)),
        ...(await createFixtureJobs(1, 7, serialPlugin.manifest.id)),
      ]
      const backlogIds = backlog.map((job) => job.id)
      const readBacklog = async () => ({
        jobs: await databaseClient
          .select()
          .from(schema.scrapeJob)
          .where(inArray(schema.scrapeJob.id, backlogIds))
          .orderBy(schema.scrapeJob.id),
        items: await databaseClient
          .select()
          .from(schema.scrapeJobItem)
          .where(inArray(schema.scrapeJobItem.jobId, backlogIds))
          .orderBy(schema.scrapeJobItem.id),
        logs: await databaseClient
          .select()
          .from(schema.scrapeJobLog)
          .where(inArray(schema.scrapeJobLog.jobId, backlogIds))
          .orderBy(schema.scrapeJobLog.id),
      })
      const before = await readBacklog()
      execute.mockRejectedValue(
        failure === 'access-denied'
          ? new ProviderRequestError('Fixture access denial', 'access-denied')
          : new Error('Fixture adapter failure'),
      )
      let stopped = false
      const control = {
        canContinue: vi.fn(async () => !stopped),
        recordOutcome: vi.fn<QueuedJobExecution['recordOutcome']>(
          async (outcome) => {
            if (outcome === 'stopped') stopped = true
          },
        ),
      }

      for (const job of canaries) {
        await jobs.processQueuedJobById(job.id, job.provider, control)
        expect((await jobs.getJob(job.id))?.status).toBe('failed')
      }

      expect(await readBacklog()).toEqual(before)
      for (const [index] of canaries.entries())
        expect(control.recordOutcome).toHaveBeenNthCalledWith(
          index + 1,
          index === canaries.length - 1 ? 'stopped' : 'failure',
        )

      expect(stopped).toBe(true)
      expect(await getProviderSafety(plugin.manifest.id)).toMatchObject({
        consecutiveFailures: canaries.length,
        halted: failure === 'access-denied',
        cooldownUntil: null,
      })
      for (const job of backlog.filter(
        (job) => job.provider === plugin.manifest.id,
      ))
        await jobs.processQueuedJobById(job.id, job.provider, control)
      expect(await readBacklog()).toEqual(before)
      expect(execute).toHaveBeenCalledTimes(canaries.length)
      expect(control.recordOutcome).toHaveBeenCalledTimes(canaries.length)
      expect(network).not.toHaveBeenCalled()
    },
  )

  it('does not record benign lookup misses as cloud provider failures or retry them', async () => {
    const jobs = await import('@/services/jobs')
    const { getProviderSafety } = await import('@/services/provider-requests')
    network.mockImplementation(async () => Response.json({ matches: [] }))
    execute.mockImplementation(async ({ request }) => {
      await request('https://fixture.invalid/missing')
      throw new ProviderItemNotFoundError('No fixture match')
    })
    const job = await createFixtureJob()
    const control = {
      canContinue: vi.fn(async () => true),
      recordOutcome: vi.fn(async () => {}),
    }
    await jobs.processQueuedJobById(job.id, job.provider, control)
    await jobs.processQueuedJobById(job.id, job.provider, control)
    expect((await jobs.getJob(job.id))?.status).toBe('failed')
    expect((await getProviderSafety(job.provider)).consecutiveFailures).toBe(0)
    expect(control.recordOutcome).not.toHaveBeenCalled()
    expect(network).toHaveBeenCalledOnce()
  })

  it('retains the warning for a recovered serial request within one job attempt', async () => {
    const jobs = await import('@/services/jobs')
    network
      .mockResolvedValueOnce(new Response('Unavailable', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ fixture: true }))
    const job = await createFixtureJob(0, serialPlugin.manifest.id)
    const control = {
      canContinue: vi.fn(async () => true),
      recordOutcome: vi.fn(async () => {}),
    }
    await jobs.processQueuedJobById(job.id, job.provider, control)
    const completed = await jobs.getJob(job.id)
    expect(completed?.status).toBe('succeeded')
    expect(completed?.items[0]).toMatchObject({
      status: 'succeeded',
      attemptCount: 1,
    })
    expect(completed?.logs).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message:
          'Retrying request (attempt 2) after ProviderRequestError: Provider request failed (HTTP 503)',
        metadata: expect.objectContaining({
          mediaItemId: 'film-0',
          attempt: 2,
          retryAt: expect.any(String),
          error: expect.objectContaining({
            code: 'request-failed',
            diagnostics: expect.objectContaining({ httpStatus: 503 }),
          }),
        }),
      }),
    )
    expect(execute).toHaveBeenCalledOnce()
    expect(network).toHaveBeenCalledTimes(2)
    expect(
      await databaseClient.select().from(schema.providerRequestEvent),
    ).toHaveLength(2)
    expect(control.recordOutcome).toHaveBeenCalledExactlyOnceWith('success')
  })

  it('preserves cancellation fences for Queue execution results and logs', async () => {
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    const job = await createFixtureJob()
    const control = {
      canContinue: vi.fn(async () => true),
      recordOutcome: vi.fn(async () => {}),
    }
    const work = jobs.processQueuedJobById(job.id, job.provider, control)
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(1))
      await jobs.bulkCancelJobs(
        { jobIds: [job.id], confirmRunning: true },
        null,
      )
      const cancelled = await jobs.getJob(job.id)
      requests.releaseAll()
      await work
      expect(await jobs.getJob(job.id)).toEqual(cancelled)
      expect(
        await databaseClient.select().from(schema.providerSnapshot),
      ).toHaveLength(0)
      expect(control.recordOutcome).not.toHaveBeenCalled()
    } finally {
      requests.releaseAll()
      await work
    }
  })

  it('recovers a saved result when the completion RPC fails without recording a provider failure', async () => {
    const jobs = await import('@/services/jobs')
    const { recoverCloudJobById } = await import('@/services/cloud-job-store')
    const { getProviderSafety } = await import('@/services/provider-requests')
    network.mockImplementation(async () => Response.json({ fixture: true }))
    const job = await createFixtureJob()
    const control = {
      canContinue: vi.fn(async () => true),
      recordOutcome: vi.fn(async () => {
        throw new Error('Coordinator unavailable')
      }),
    }
    await expect(
      jobs.processQueuedJobById(job.id, job.provider, control),
    ).rejects.toThrow('Coordinator unavailable')
    expect((await jobs.getJob(job.id))?.items[0]?.status).toBe('succeeded')
    await recoverCloudJobById(job.id, job.provider)
    const recovered = await jobs.getJob(job.id)
    await recoverCloudJobById(job.id, job.provider)
    expect(await jobs.getJob(job.id)).toEqual(recovered)
    expect(recovered?.status).toBe('succeeded')
    expect(recovered?.logs.at(-1)?.metadata).toMatchObject({
      reason: 'worker_recovered_completed',
    })
    expect((await getProviderSafety(job.provider)).consecutiveFailures).toBe(0)
    expect(network).toHaveBeenCalledOnce()
  })

  it('recovers a lost Queue execution without spending any provider requests', async () => {
    const jobs = await import('@/services/jobs')
    const { recoverCloudJobById } = await import('@/services/cloud-job-store')
    const { getProviderSafety } = await import('@/services/provider-requests')
    const job = await createFixtureJob()
    let checks = 0
    const control = {
      canContinue: vi.fn(async () => {
        checks += 1
        if (checks > 1) throw new Error('Coordinator unavailable')
        return true
      }),
      recordOutcome: vi.fn(async () => {}),
    }
    await expect(
      jobs.processQueuedJobById(job.id, job.provider, control),
    ).rejects.toThrow('ownership check failed')
    await recoverCloudJobById(job.id, job.provider)
    const recovered = await jobs.getJob(job.id)
    await recoverCloudJobById(job.id, job.provider)
    expect(await jobs.getJob(job.id)).toEqual(recovered)
    expect(recovered?.status).toBe('failed')
    expect(recovered?.logs.at(-1)?.metadata).toMatchObject({
      reason: 'worker_interrupted',
    })
    expect((await getProviderSafety(job.provider)).consecutiveFailures).toBe(0)
    expect(execute).not.toHaveBeenCalled()
    expect(network).not.toHaveBeenCalled()
  })

  it('drains in-flight work on shutdown without claiming the remaining queue', async () => {
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    await createFixtureJobs()
    let dispatch = true
    const worker = jobs.processQueuedJobs(() => dispatch)
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(3), {
        timeout: 3000,
      })
      dispatch = false
      requests.releaseAll()
      await worker
      expect(execute).toHaveBeenCalledTimes(3)
      expect(await jobs.getJobActivity()).toMatchObject({
        running: 0,
        queued: 3,
        completed: 3,
      })
      await jobs.processQueuedJobs(() => false)
      expect(execute).toHaveBeenCalledTimes(3)
    } finally {
      dispatch = false
      requests.releaseAll()
      await worker
    }
  })
  it('overlaps one-item jobs and immediately drains queued siblings without duplicate claims', async () => {
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    const queued = await createFixtureJobs()
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(3), {
        timeout: 3000,
      })
      await jobs.processQueuedJobs()
      expect(execute).toHaveBeenCalledTimes(3)
      expect(await jobs.getJobActivity()).toMatchObject({
        running: 3,
        queued: 3,
      })
      requests.pending[0]?.release(Response.json({ fixture: true }))
      await vi.waitFor(() => expect(requests.pending).toHaveLength(4), {
        timeout: 1000,
      })
      expect(requests.peak()).toBe(3)
      requests.releaseAll()
      await worker
      for (const job of queued) {
        const completed = await jobs.getJob(job.id)
        expect(completed?.status).toBe('succeeded')
        expect(completed?.items).toHaveLength(1)
        expect(completed?.items[0]?.attemptCount).toBe(1)
      }
      expect(network).toHaveBeenCalledTimes(6)
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it('overlaps exactly three requests, refills one slot, and retains accurate counters', async () => {
    plugin.manifest.rateLimit.minTimeMs = 350
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    const queued = await createFixtureJobs()
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(3), {
        timeout: 3000,
      })
      expect(requests.peak()).toBe(3)
      expect(execute).toHaveBeenCalledTimes(3)
      expect(await jobs.getJobActivity()).toMatchObject({
        running: 3,
        queued: 3,
        completed: 0,
        failed: 0,
      })
      requests.pending[0]?.release(Response.json({ fixture: true }))
      await vi.waitFor(() => expect(requests.pending).toHaveLength(4), {
        timeout: 3000,
      })
      expect(await jobs.getJobActivity()).toMatchObject({
        running: 3,
        queued: 2,
        completed: 1,
      })
      expect(requests.peak()).toBe(3)
      requests.releaseAll()
      await worker
      for (const job of queued) {
        const completed = await jobs.getJob(job.id)
        expect(completed?.status).toBe('succeeded')
        expect(completed?.items).toHaveLength(1)
        expect(completed?.items[0]).toMatchObject({
          status: 'succeeded',
          attemptCount: 1,
        })
      }
      expect(await jobs.getJobActivity()).toMatchObject({
        running: 0,
        completed: 6,
        failed: 0,
      })
      expect(
        await databaseClient.select().from(schema.providerSnapshot),
      ).toHaveLength(6)
      expect(
        await databaseClient.select().from(schema.providerRequestEvent),
      ).toHaveLength(6)
      expect(network).toHaveBeenCalledTimes(6)
      for (const [index, start] of requests.starts.entries()) {
        const previous = requests.starts[index - 1]
        if (previous !== undefined)
          expect(start - previous).toBeGreaterThanOrEqual(345)
      }
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it('discovers new one-item jobs while all provider slots are occupied', async () => {
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    await createFixtureJobs(3)
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(3))
      expect(execute).toHaveBeenCalledTimes(3)
      await createFixtureJobs(5, 3)
      expect(await jobs.getJobActivity()).toMatchObject({
        running: 3,
        queued: 5,
      })
      requests.releaseAll()
      await worker
      expect(requests.peak()).toBe(3)
      expect(network).toHaveBeenCalledTimes(8)
      expect(await jobs.getJobActivity()).toMatchObject({ completed: 8 })
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it('keeps separate jobs serial without the concurrency opt-in', async () => {
    plugin.manifest.rateLimit.concurrentRequests = false
    plugin.manifest.rateLimit.maxConcurrent = 5
    plugin.manifest.rateLimit.minTimeMs = 0
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    await createFixtureJobs(3)
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(1))
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(execute).toHaveBeenCalledTimes(1)
      expect(await jobs.getJobActivity()).toMatchObject({
        running: 1,
        queued: 2,
      })
      requests.releaseAll()
      await worker
      expect(requests.peak()).toBe(1)
      expect(network).toHaveBeenCalledTimes(3)
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it.each([429, 403, 500])(
    'stops sibling job refills after HTTP %s',
    async (status) => {
      // A provider with a failure cooldown treats Retry-After on HTTP 500
      // as a provider-wide pause before it reaches the failure threshold.
      if (status === 500) plugin.manifest.rateLimit.failureCooldownMs = 60000
      const jobs = await import('@/services/jobs')
      const requests = holdRequests()
      await createFixtureJobs()
      const worker = jobs.processQueuedJobs()
      try {
        await vi.waitFor(() => expect(requests.pending).toHaveLength(3))
        requests.pending[0]?.release(
          new Response('Blocked', {
            status,
            headers: { 'retry-after': '60' },
          }),
        )
        await vi.waitFor(async () => {
          const records = await databaseClient.select().from(schema.scrapeJob)
          expect(records.filter((job) => job.status === 'failed')).toHaveLength(
            1,
          )
        })
        requests.releaseAll()
        await worker
        expect(network).toHaveBeenCalledTimes(3)
        expect(execute).toHaveBeenCalledTimes(3)
        expect(await jobs.getJobActivity()).toMatchObject({
          completed: 2,
          queued: status === 403 ? 0 : 3,
        })
        const { getProviderSafety } =
          await import('@/services/provider-requests')
        const safety = await getProviderSafety(plugin.manifest.id)
        if (status === 429 || status === 500)
          expect(safety.cooldownUntil).not.toBeNull()
        if (status === 403) expect(safety.halted).toBe(true)
      } finally {
        requests.releaseAll()
        await worker
      }
    },
  )

  it('stops sibling spacing waiters without counting blocked requests as new failures', async () => {
    plugin.manifest.rateLimit.minTimeMs = 10000
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    await createFixtureJobs()
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => {
        expect(requests.pending).toHaveLength(1)
        expect(execute).toHaveBeenCalledTimes(3)
      })
      requests.pending[0]?.release(new Response('Limited', { status: 429 }))
      await worker
      expect(network).toHaveBeenCalledTimes(1)
      const { getProviderSafety } = await import('@/services/provider-requests')
      expect(
        (await getProviderSafety(plugin.manifest.id)).consecutiveFailures,
      ).toBe(1)
      expect(await jobs.getJobActivity()).toMatchObject({
        failed: 3,
        completed: 0,
        queued: 3,
      })
      const records = await databaseClient.select().from(schema.scrapeJob)
      expect(records.filter((job) => job.status === 'cancelled')).toHaveLength(
        2,
      )
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it('cancels spacing waiters that wake after the cooldown is stored and before the failure is handled', async () => {
    plugin.manifest.rateLimit.minTimeMs = 10000
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    let releaseEvidence = () => {}
    const evidence = new Promise<void>((resolve) => {
      releaseEvidence = resolve
    })
    let evidenceHeld = false
    holdResponseEvidence = async (status) => {
      if (status !== 429) return
      evidenceHeld = true
      await evidence
    }
    const queued = await createFixtureJobs()
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => {
        expect(requests.pending).toHaveLength(1)
        expect(execute).toHaveBeenCalledTimes(3)
      })
      requests.pending[0]?.release(new Response('Limited', { status: 429 }))
      // The 429's cooldown is stored before its evidence is written, so both
      // waiting siblings meet that cooldown while the evidence write is held.
      await vi.waitFor(
        async () => {
          expect(evidenceHeld).toBe(true)
          const ended = await Promise.all(
            queued.map((job) => jobs.getJob(job.id)),
          )
          expect(
            ended.filter(
              (job) => job?.status === 'cancelled' || job?.status === 'failed',
            ),
          ).toHaveLength(2)
        },
        { timeout: 5000 },
      )
      releaseEvidence()
      await worker
      const stopped = await Promise.all(
        queued.map((job) => jobs.getJob(job.id)),
      )
      expect(stopped.map((job) => job?.status).sort()).toEqual([
        'cancelled',
        'cancelled',
        'failed',
        'queued',
        'queued',
        'queued',
      ])
      const messages = (
        await databaseClient
          .select()
          .from(schema.scrapeJobItem)
          .where(
            inArray(
              schema.scrapeJobItem.jobId,
              queued.map((job) => job.id),
            ),
          )
      ).map((item) => item.message ?? '')
      expect(
        messages.filter((message) =>
          message.includes('Stopped to protect provider limits'),
        ),
      ).toHaveLength(2)
      expect(
        messages.some((message) =>
          message.includes('Provider cooldown is active'),
        ),
      ).toBe(false)
      expect(network).toHaveBeenCalledTimes(1)
      const { getProviderSafety } = await import('@/services/provider-requests')
      expect(
        (await getProviderSafety(plugin.manifest.id)).consecutiveFailures,
      ).toBe(1)
    } finally {
      holdResponseEvidence = null
      releaseEvidence()
      requests.releaseAll()
      await worker
    }
  })

  it('fails a later job refused by a cooldown after an earlier failure that stored none', async () => {
    plugin.manifest.rateLimit.maxConcurrent = 1
    const jobs = await import('@/services/jobs')
    execute.mockImplementation(async ({ request, mediaItemId }) => {
      // Another caller stores a cooldown after the first job has ended.
      if (mediaItemId === 'film-1')
        await databaseClient
          .update(schema.providerRequestState)
          .set({ cooldownUntil: new Date(Date.now() + 60000) })
          .where(eq(schema.providerRequestState.provider, plugin.manifest.id))
      await request(`https://fixture.invalid/${mediaItemId}`)
      return PluginResultSchema.parse({
        payload: { mediaItemId },
        normalized: {},
      })
    })
    const queued = await createFixtureJobs(2)
    await jobs.processQueuedJobs()
    expect(network).toHaveBeenCalledTimes(1)
    const ended = await Promise.all(queued.map((job) => jobs.getJob(job.id)))
    expect(ended.map((job) => job?.status)).toEqual(['failed', 'failed'])
    const items = await databaseClient
      .select()
      .from(schema.scrapeJobItem)
      .where(
        inArray(
          schema.scrapeJobItem.jobId,
          queued.map((job) => job.id),
        ),
      )
    const later = items.find((item) => item.mediaItemId === 'film-1')
    expect(later?.status).toBe('failed')
    expect(later?.message).toContain('Provider cooldown is active')
  })

  it('fails a job refused by the cooldown its own rate-limited request stored', async () => {
    const jobs = await import('@/services/jobs')
    network.mockResolvedValue(new Response('Limited', { status: 429 }))
    execute.mockImplementation(async ({ request, mediaItemId }) => {
      const url = `https://fixture.invalid/${mediaItemId}`
      try {
        await request(url)
      } catch {
        await request(url)
      }
      return PluginResultSchema.parse({
        payload: { mediaItemId },
        normalized: {},
      })
    })
    const job = await createFixtureJob()
    await jobs.processQueuedJobs()
    expect(network).toHaveBeenCalledTimes(1)
    expect((await jobs.getJob(job.id))?.status).toBe('failed')
    const [item] = await databaseClient
      .select()
      .from(schema.scrapeJobItem)
      .where(eq(schema.scrapeJobItem.jobId, job.id))
    expect(item?.status).toBe('failed')
    expect(item?.message).toContain('Provider cooldown is active')
  })

  it('fails a spacing waiter refused by another cooldown while a failure that stored none is handled', async () => {
    plugin.manifest.rateLimit.minTimeMs = 10000
    plugin.manifest.rateLimit.maxConcurrent = 2
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    let releaseEvidence = () => {}
    const evidence = new Promise<void>((resolve) => {
      releaseEvidence = resolve
    })
    let evidenceHeld = false
    holdResponseEvidence = async (status) => {
      if (status !== 500) return
      evidenceHeld = true
      await evidence
    }
    const queued = await createFixtureJobs(2)
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => {
        expect(requests.pending).toHaveLength(1)
        expect(execute).toHaveBeenCalledTimes(2)
      })
      requests.pending[0]?.release(new Response('Failed', { status: 500 }))
      await vi.waitFor(() => expect(evidenceHeld).toBe(true))
      // Another caller stores a cooldown while the 500 is still being handled.
      await databaseClient
        .update(schema.providerRequestState)
        .set({ cooldownUntil: new Date(Date.now() + 60000) })
        .where(eq(schema.providerRequestState.provider, plugin.manifest.id))
      await vi.waitFor(
        async () => {
          const ended = await Promise.all(
            queued.map((job) => jobs.getJob(job.id)),
          )
          expect(ended.filter((job) => job?.status === 'failed')).toHaveLength(
            1,
          )
        },
        { timeout: 5000 },
      )
      releaseEvidence()
      await worker
      const items = await databaseClient
        .select()
        .from(schema.scrapeJobItem)
        .where(
          inArray(
            schema.scrapeJobItem.jobId,
            queued.map((job) => job.id),
          ),
        )
      expect(items.map((item) => item.status).sort()).toEqual([
        'failed',
        'failed',
      ])
      expect(
        items.filter((item) =>
          item.message?.includes('Provider cooldown is active'),
        ),
      ).toHaveLength(1)
      expect(network).toHaveBeenCalledTimes(1)
    } finally {
      holdResponseEvidence = null
      releaseEvidence()
      requests.releaseAll()
      await worker
    }
  })

  it('fails a job refused by a cooldown stored by another party while a failing request was in flight', async () => {
    plugin.manifest.rateLimit.maxConcurrent = 2
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    let releaseEvidence = () => {}
    const evidence = new Promise<void>((resolve) => {
      releaseEvidence = resolve
    })
    let evidenceHeld = false
    holdResponseEvidence = async (status) => {
      if (status !== 500) return
      evidenceHeld = true
      await evidence
    }
    let releaseSibling = () => {}
    const siblingHeld = new Promise<void>((resolve) => {
      releaseSibling = resolve
    })
    let calls = 0
    execute.mockImplementation(async ({ request, mediaItemId }) => {
      calls += 1
      // The second job requests only after the first job's failure is recorded.
      if (calls === 2) await siblingHeld
      await request(`https://fixture.invalid/${mediaItemId}`)
      return PluginResultSchema.parse({
        payload: { mediaItemId },
        normalized: {},
      })
    })
    const queued = await createFixtureJobs(2)
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => {
        expect(requests.pending).toHaveLength(1)
        expect(execute).toHaveBeenCalledTimes(2)
      })
      // Another party stores a cooldown while the first request is in flight.
      await databaseClient
        .update(schema.providerRequestState)
        .set({ cooldownUntil: new Date(Date.now() + 60000) })
        .where(eq(schema.providerRequestState.provider, plugin.manifest.id))
      requests.pending[0]?.release(new Response('Failed', { status: 500 }))
      await vi.waitFor(() => expect(evidenceHeld).toBe(true))
      releaseSibling()
      await vi.waitFor(async () => {
        const ended = await Promise.all(
          queued.map((job) => jobs.getJob(job.id)),
        )
        expect(
          ended.filter(
            (job) => job?.status === 'failed' || job?.status === 'cancelled',
          ),
        ).toHaveLength(1)
      })
      releaseEvidence()
      await worker
      const items = await databaseClient
        .select()
        .from(schema.scrapeJobItem)
        .where(
          inArray(
            schema.scrapeJobItem.jobId,
            queued.map((job) => job.id),
          ),
        )
      expect(items.map((item) => item.status)).toEqual(['failed', 'failed'])
      expect(
        items.filter((item) =>
          item.message?.includes('Provider cooldown is active'),
        ),
      ).toHaveLength(1)
      expect(network).toHaveBeenCalledTimes(1)
    } finally {
      holdResponseEvidence = null
      releaseEvidence()
      releaseSibling()
      requests.releaseAll()
      await worker
    }
  })

  it('fails every job refused by a cooldown that no job of the drain stored', async () => {
    const jobs = await import('@/services/jobs')
    let releaseRequests = () => {}
    const requestsReleased = new Promise<void>((resolve) => {
      releaseRequests = resolve
    })
    let releaseRefusals = () => {}
    const refusalsHeld = new Promise<void>((resolve) => {
      releaseRefusals = resolve
    })
    let refusals = 0
    execute.mockImplementation(async ({ request, mediaItemId }) => {
      await requestsReleased
      const refusal = await request(
        `https://fixture.invalid/${mediaItemId}`,
      ).then(
        () => null,
        (error: unknown) => error,
      )
      // Both jobs are refused before either one handles its refusal.
      refusals += 1
      if (refusals === 2) releaseRefusals()
      await refusalsHeld
      if (refusal instanceof Error) throw refusal
      return PluginResultSchema.parse({
        payload: { mediaItemId },
        normalized: {},
      })
    })
    const queued = await createFixtureJobs(2)
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))
      const cooldownUntil = new Date(Date.now() + 60000)
      await databaseClient
        .insert(schema.providerRequestState)
        .values({ provider: plugin.manifest.id, cooldownUntil })
        .onConflictDoUpdate({
          target: schema.providerRequestState.provider,
          set: { cooldownUntil },
        })
      releaseRequests()
      await worker
      const ended = await Promise.all(queued.map((job) => jobs.getJob(job.id)))
      expect(ended.map((job) => job?.status)).toEqual(['failed', 'failed'])
      const items = await databaseClient
        .select()
        .from(schema.scrapeJobItem)
        .where(
          inArray(
            schema.scrapeJobItem.jobId,
            queued.map((job) => job.id),
          ),
        )
      expect(
        items.filter((item) =>
          item.message?.includes('Provider cooldown is active'),
        ),
      ).toHaveLength(2)
      expect(network).not.toHaveBeenCalled()
    } finally {
      releaseRequests()
      releaseRefusals()
      await worker
    }
  })

  it('resets shared failures after success instead of accumulating errors across the drain', async () => {
    plugin.manifest.rateLimit.concurrentRequests = false
    plugin.manifest.rateLimit.minTimeMs = 0
    const jobs = await import('@/services/jobs')
    network.mockImplementation(async () => Response.json({ fixture: true }))
    execute.mockImplementation(async ({ request, mediaItemId }) => {
      await request(`https://fixture.invalid/${mediaItemId}`)
      if (mediaItemId === 'film-0' || mediaItemId === 'film-2')
        throw new Error('Isolated fixture error')
      return PluginResultSchema.parse({ payload: {}, normalized: {} })
    })
    await createFixtureJobs(4)
    await jobs.processQueuedJobs()
    expect(execute).toHaveBeenCalledTimes(4)
    expect(await jobs.getJobActivity()).toMatchObject({
      failed: 2,
      completed: 2,
      queued: 0,
    })
  })

  it('does not let queued serial jobs starve concurrent provider jobs', async () => {
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    await createFixtureJobs(6, 0, serialPlugin.manifest.id)
    await createFixtureJobs(2, 6)
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(3))
      expect(execute).toHaveBeenCalledTimes(3)
      expect(await jobs.getJobActivity()).toMatchObject({ running: 3 })
      requests.releaseAll()
      await worker
      expect(await jobs.getJobActivity()).toMatchObject({ completed: 8 })
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it.each([false, undefined])(
    'runs different providers independently while each stays serial with opt-in %s',
    async (flag) => {
      plugin.manifest.rateLimit.concurrentRequests = flag
      plugin.manifest.rateLimit.maxConcurrent = 5
      plugin.manifest.rateLimit.minTimeMs = 0
      const jobs = await import('@/services/jobs')
      const requests = holdRequests()
      await createFixtureJobs(3)
      await createFixtureJobs(3, 3, serialPlugin.manifest.id)
      const worker = jobs.processQueuedJobs()
      try {
        await vi.waitFor(() => expect(requests.pending).toHaveLength(2))
        expect(requests.pending.map((request) => request.url)).toEqual(
          expect.arrayContaining([
            'https://fixture.invalid/film-0',
            'https://fixture.invalid/film-3',
          ]),
        )
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(execute).toHaveBeenCalledTimes(2)
        expect(await jobs.getJobActivity()).toMatchObject({
          running: 2,
          queued: 4,
        })
        requests.pending
          .find((request) => request.url.endsWith('/film-0'))
          ?.release(Response.json({ fixture: true }))
        await vi.waitFor(() => expect(requests.pending).toHaveLength(3))
        expect(requests.pending[2]?.url).toBe('https://fixture.invalid/film-1')
        requests.pending[2]?.release(Response.json({ fixture: true }))
        await vi.waitFor(() => expect(requests.pending).toHaveLength(4))
        expect(requests.pending[3]?.url).toBe('https://fixture.invalid/film-2')
        requests.pending
          .find((request) => request.url.endsWith('/film-3'))
          ?.release(Response.json({ fixture: true }))
        await vi.waitFor(() => expect(requests.pending).toHaveLength(5))
        expect(requests.pending[4]?.url).toBe('https://fixture.invalid/film-4')
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(execute).toHaveBeenCalledTimes(5)
        expect(requests.peak()).toBe(2)
        requests.releaseAll()
        await worker
        expect(network).toHaveBeenCalledTimes(6)
        expect(await jobs.getJobActivity()).toMatchObject({
          completed: 6,
          queued: 0,
        })
      } finally {
        requests.releaseAll()
        await worker
      }
    },
  )

  it('shares the hourly request budget across one-item jobs', async () => {
    plugin.manifest.rateLimit.maxRequestsPerHour = 2
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    await createFixtureJobs()
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(2))
      const { getProviderSafety } = await import('@/services/provider-requests')
      await vi.waitFor(async () => {
        expect(
          (await getProviderSafety(plugin.manifest.id)).cooldownUntil,
        ).not.toBeNull()
      })
      requests.releaseAll()
      await worker
      await jobs.processQueuedJobs()
      expect(network).toHaveBeenCalledTimes(2)
      expect(
        await databaseClient.select().from(schema.providerRequestEvent),
      ).toHaveLength(2)
      expect(
        await databaseClient.select().from(schema.providerSnapshot),
      ).toHaveLength(2)
      expect(await jobs.getJobActivity()).toMatchObject({
        completed: 2,
        queued: 3,
      })
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it('refills a cancelled one-item job only after its in-flight result is discarded', async () => {
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    const first = await createFixtureJob()
    await createFixtureJobs(5, 1)
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(3))
      await jobs.bulkCancelJobs(
        { jobIds: [first.id], confirmRunning: true },
        null,
      )
      const cancelled = await jobs.getJob(first.id)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(execute).toHaveBeenCalledTimes(3)
      requests.pending
        .find((request) => request.url.endsWith('/film-0'))
        ?.release(Response.json({ fixture: true }))
      await vi.waitFor(() => expect(requests.pending).toHaveLength(4))
      expect(await jobs.getJob(first.id)).toEqual(cancelled)
      expect(
        await databaseClient.select().from(schema.providerSnapshot),
      ).toHaveLength(0)
      requests.releaseAll()
      await worker
      expect(await jobs.getJob(first.id)).toEqual(cancelled)
      expect(requests.peak()).toBe(3)
      expect(
        await databaseClient.select().from(schema.providerSnapshot),
      ).toHaveLength(5)
      expect(network).toHaveBeenCalledTimes(6)
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it('does not count a cancelled job late adapter error toward sibling fail-fast', async () => {
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    execute.mockImplementation(async ({ request, mediaItemId }) => {
      await request(`https://fixture.invalid/${mediaItemId}`)
      if (mediaItemId === 'film-0' || mediaItemId === 'film-1')
        throw new Error('Fixture adapter error')
      return PluginResultSchema.parse({ payload: {}, normalized: {} })
    })
    const first = await createFixtureJob()
    await createFixtureJobs(5, 1)
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(3))
      await jobs.bulkCancelJobs(
        { jobIds: [first.id], confirmRunning: true },
        null,
      )
      requests.pending
        .find((request) => request.url.endsWith('/film-0'))
        ?.release(Response.json({ fixture: true }))
      await vi.waitFor(() => expect(requests.pending).toHaveLength(4))
      requests.pending
        .find((request) => request.url.endsWith('/film-1'))
        ?.release(Response.json({ fixture: true }))
      await vi.waitFor(() => expect(requests.pending).toHaveLength(5))
      requests.releaseAll()
      await worker
      expect(await jobs.getJobActivity()).toMatchObject({
        completed: 4,
        failed: 1,
      })
      expect((await jobs.getJob(first.id))?.status).toBe('cancelled')
      expect(network).toHaveBeenCalledTimes(6)
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it.each([false, undefined])(
    'keeps maxConcurrent five serial when opt-in is %s',
    async (flag) => {
      plugin.manifest.rateLimit.maxConcurrent = 5
      plugin.manifest.rateLimit.concurrentRequests = flag
      plugin.manifest.rateLimit.minTimeMs = 0
      const jobs = await import('@/services/jobs')
      const requests = holdRequests()
      const queued = await createFixtureJobs(3)
      const worker = jobs.processQueuedJobs()
      try {
        await vi.waitFor(() => expect(requests.pending).toHaveLength(1))
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(execute).toHaveBeenCalledTimes(1)
        expect(requests.peak()).toBe(1)
        requests.releaseAll()
        await worker
        for (const job of queued)
          expect((await jobs.getJob(job.id))?.status).toBe('succeeded')
        expect(network).toHaveBeenCalledTimes(3)
      } finally {
        requests.releaseAll()
        await worker
      }
    },
  )

  it('discards all in-flight results and logs after user cancellation', async () => {
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    execute.mockImplementation(async ({ request, log, mediaItemId }) => {
      await request(`https://fixture.invalid/${mediaItemId}`)
      await log('info', 'Late result must not be logged')
      return PluginResultSchema.parse({ payload: {}, normalized: {} })
    })
    const queued = await createFixtureJobs()
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(3), {
        timeout: 3000,
      })
      await jobs.cancelQueuedJobs({ provider: plugin.manifest.id })
      const cancellation = await jobs.bulkCancelJobs(
        {
          jobIds: queued.slice(0, 3).map((job) => job.id),
          confirmRunning: true,
        },
        null,
      )
      expect(cancellation).toMatchObject({ cancelled: 3, skipped: 0 })
      const cancelled = await Promise.all(
        queued.map((job) => jobs.getJob(job.id)),
      )
      requests.releaseAll()
      await worker
      expect(
        await Promise.all(queued.map((job) => jobs.getJob(job.id))),
      ).toEqual(cancelled)
      for (const job of cancelled) {
        expect(job?.status).toBe('cancelled')
        expect(job?.items).toHaveLength(1)
        expect(job?.items[0]?.status).toBe('cancelled')
      }
      expect(
        await databaseClient.select().from(schema.providerSnapshot),
      ).toHaveLength(0)
      expect(network).toHaveBeenCalledTimes(3)
      expect(execute).toHaveBeenCalledTimes(3)
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it.each([429, 403])(
    'stops after HTTP %s without losing other in-flight results',
    async (status) => {
      const jobs = await import('@/services/jobs')
      const requests = holdRequests()
      const queued = await createFixtureJobs()
      const worker = jobs.processQueuedJobs()
      try {
        await vi.waitFor(() => expect(requests.pending).toHaveLength(3), {
          timeout: 3000,
        })
        requests.pending[0]?.release(
          new Response('Blocked', { status, headers: { 'retry-after': '60' } }),
        )
        await vi.waitFor(async () => {
          const records = await databaseClient.select().from(schema.scrapeJob)
          expect(records.filter((job) => job.status === 'failed')).toHaveLength(
            1,
          )
          expect(
            records.filter((job) => job.status === 'running'),
          ).toHaveLength(2)
        })
        requests.releaseAll()
        await worker
        const stopped = await Promise.all(
          queued.map((job) => jobs.getJob(job.id)),
        )
        expect(stopped.filter((job) => job?.status === 'failed')).toHaveLength(
          1,
        )
        expect(
          stopped.filter((job) => job?.status === 'succeeded'),
        ).toHaveLength(2)
        expect(
          stopped.filter(
            (job) => job?.status === (status === 429 ? 'queued' : 'cancelled'),
          ),
        ).toHaveLength(3)
        expect(
          stopped.filter((job) => job?.items[0]?.attemptCount === 0),
        ).toHaveLength(3)
        expect(
          await databaseClient.select().from(schema.providerSnapshot),
        ).toHaveLength(2)
        expect(network).toHaveBeenCalledTimes(3)
        expect(execute).toHaveBeenCalledTimes(3)
        const { getProviderSafety } =
          await import('@/services/provider-requests')
        expect(
          (await getProviderSafety(plugin.manifest.id)).consecutiveFailures,
        ).toBe(1)
      } finally {
        requests.releaseAll()
        await worker
      }
    },
  )

  it.each(['cancellation', 'rate-limit'])(
    'stops spacing waiters after %s without spending more requests',
    async (outcome) => {
      plugin.manifest.rateLimit.minTimeMs = 10000
      const jobs = await import('@/services/jobs')
      const requests = holdRequests()
      const queued = await createFixtureJobs()
      const worker = jobs.processQueuedJobs()
      try {
        await vi.waitFor(() => {
          expect(requests.pending).toHaveLength(1)
          expect(execute).toHaveBeenCalledTimes(3)
        })
        if (outcome === 'cancellation') {
          await jobs.cancelQueuedJobs({ provider: plugin.manifest.id })
          const cancellation = await jobs.bulkCancelJobs(
            {
              jobIds: queued.slice(0, 3).map((job) => job.id),
              confirmRunning: true,
            },
            null,
          )
          expect(cancellation).toMatchObject({ cancelled: 3, skipped: 0 })
          requests.releaseAll()
        } else {
          requests.pending[0]?.release(new Response('Limited', { status: 429 }))
        }
        await worker
        const stopped = await Promise.all(
          queued.map((job) => jobs.getJob(job.id)),
        )
        expect(
          stopped.filter((job) => job?.status === 'cancelled'),
        ).toHaveLength(outcome === 'cancellation' ? 6 : 2)
        expect(stopped.filter((job) => job?.status === 'failed')).toHaveLength(
          outcome === 'cancellation' ? 0 : 1,
        )
        expect(stopped.filter((job) => job?.status === 'queued')).toHaveLength(
          outcome === 'cancellation' ? 0 : 3,
        )
        expect(
          await databaseClient.select().from(schema.providerSnapshot),
        ).toHaveLength(0)
        expect(
          await databaseClient.select().from(schema.providerRequestEvent),
        ).toHaveLength(1)
        expect(network).toHaveBeenCalledTimes(1)
        const { getProviderSafety } =
          await import('@/services/provider-requests')
        expect(
          (await getProviderSafety(plugin.manifest.id)).consecutiveFailures,
        ).toBe(outcome === 'cancellation' ? 0 : 1)
      } finally {
        requests.releaseAll()
        await worker
      }
    },
  )

  it('keeps the five-error stop latched after an in-flight success and cancels queued sibling jobs', async () => {
    plugin.manifest.rateLimit.maxConcurrent = 2
    const jobs = await import('@/services/jobs')
    const requests = holdRequests()
    const queued = await createFixtureJobs(8)
    const worker = jobs.processQueuedJobs()
    try {
      await vi.waitFor(() => expect(requests.pending).toHaveLength(2), {
        timeout: 3000,
      })
      // Hold the second request while its sibling slot processes five failures.
      for (const index of [0, 2, 3, 4, 5]) {
        await vi.waitFor(() => expect(requests.pending[index]).toBeDefined())
        requests.pending[index]?.release(
          new Response('Failure', { status: 500 }),
        )
      }
      await vi.waitFor(async () => {
        const records = await databaseClient.select().from(schema.scrapeJob)
        expect(records.filter((job) => job.status === 'failed')).toHaveLength(5)
      })
      requests.releaseAll()
      await worker
      const stopped = await Promise.all(
        queued.map((job) => jobs.getJob(job.id)),
      )
      expect(stopped.filter((job) => job?.status === 'succeeded')).toHaveLength(
        1,
      )
      expect(stopped.filter((job) => job?.status === 'cancelled')).toHaveLength(
        2,
      )
      expect(
        stopped.filter((job) => job?.items[0]?.attemptCount === 0),
      ).toHaveLength(2)
      expect(network).toHaveBeenCalledTimes(6)
      expect(execute).toHaveBeenCalledTimes(6)
    } finally {
      requests.releaseAll()
      await worker
    }
  })

  it('continues after lookup misses without counting them toward fail-fast', async () => {
    const jobs = await import('@/services/jobs')
    network.mockImplementation(async () => Response.json({ matches: [] }))
    execute.mockImplementation(async ({ request, mediaItemId }) => {
      await request(`https://fixture.invalid/${mediaItemId}`)
      throw new ProviderItemNotFoundError('No fixture match')
    })
    const queued = await createFixtureJobs()
    await jobs.processQueuedJobs()
    for (const job of queued) {
      const result = await jobs.getJob(job.id)
      expect(result?.status).toBe('failed')
      expect(result?.items).toHaveLength(1)
      expect(result?.items[0]?.attemptCount).toBe(1)
    }
    expect(network).toHaveBeenCalledTimes(6)
    const { getProviderSafety } = await import('@/services/provider-requests')
    expect(await getProviderSafety(plugin.manifest.id)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      halted: false,
    })
  })
})
