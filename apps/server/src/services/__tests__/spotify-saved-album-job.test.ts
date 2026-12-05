import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SpotifySavedAlbumsInputSchema } from '@repo/schemas/spotify'
import type { SpotifyRequest } from '@/lib/spotify-api'
import { spotifyAlbumFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import type { TaskJobContext } from '../jobs'

const mocks = vi.hoisted(() => ({
  request: vi.fn<SpotifyRequest>(),
  token: vi.fn(),
  status: vi.fn(),
  save: vi.fn(),
  finishSchedule: vi.fn(),
  currentSchedule: vi.fn(),
}))

vi.mock('../jobs', () => ({}))
vi.mock('../spotify-saved-album-store', () => ({
  saveSpotifySavedAlbumJobPage: mocks.save,
}))
vi.mock('../spotify-saved-album-schedule', () => ({
  finishSpotifySavedAlbumSchedule: mocks.finishSchedule,
  isSpotifySavedAlbumScheduleCurrent: mocks.currentSchedule,
}))
vi.mock('../spotify-oauth', () => ({
  getSpotifyAccountStatus: mocks.status,
  spotifyAccountToken: mocks.token,
  spotifyOperation: (
    execute: (request: SpotifyRequest) => Promise<unknown>,
    _jobId: string,
    assertActive: () => Promise<void>,
  ) =>
    execute(async (...args) => {
      await assertActive()
      return mocks.request(...args)
    }),
}))

import {
  prepareSpotifySavedAlbumJob,
  runSpotifySavedAlbumJob,
} from '../spotify-saved-album-job'

const owner = 'fixture-owner'
const fullScan = SpotifySavedAlbumsInputSchema.parse({
  scanAll: true,
  confirmBroadRun: true,
  limit: 1,
})

function page(offset: number, count: number, total: number) {
  return {
    offset,
    total,
    next: offset + count < total ? 'https://example.test/unused' : null,
    items: Array.from({ length: count }, (_, index) => ({
      added_at: '2024-06-15T00:00:00.000Z',
      album: {
        ...spotifyAlbumFixture(),
        id: String(offset + index).padStart(22, '0'),
      },
    })),
  }
}

function jobContext(jobId = 'fixture-job', requestedByUserId = owner) {
  let active = true
  const context = {
    jobId,
    requestedByUserId,
    assertActive: vi.fn(async () => {
      if (!active) throw new Error('Job cancelled')
    }),
    isActive: vi.fn(async () => active),
    checkpoint: async () => {
      throw new Error('Unexpected checkpoint in saved-album sync')
    },
    progress: vi.fn<TaskJobContext['progress']>(),
    activity: vi.fn<TaskJobContext['activity']>(),
    log: vi.fn<TaskJobContext['log']>(),
  }
  return {
    context,
    cancel: () => {
      active = false
    },
  }
}

function mockPageResponses(total: number) {
  mocks.request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    expect(url.origin + url.pathname).toBe(
      'https://api.spotify.com/v1/me/albums',
    )
    const offset = Number(url.searchParams.get('offset'))
    const limit = Number(url.searchParams.get('limit'))
    return Response.json(page(offset, Math.min(limit, total - offset), total))
  })
}

describe('saved Spotify album discovery job', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.status.mockResolvedValue({ configured: true, connected: true })
    mocks.token.mockResolvedValue('fixture-token')
    mocks.save.mockResolvedValue(undefined)
    mocks.currentSchedule.mockResolvedValue(true)
  })

  it('reads at most 20 albums by default with no automatic next page', async () => {
    mockPageResponses(300)
    const options = await prepareSpotifySavedAlbumJob(owner, { discovery: {} })
    const { context } = jobContext()
    await expect(
      runSpotifySavedAlbumJob(context, options),
    ).resolves.toMatchObject({
      outcome: 'complete',
    })
    expect(mocks.request).toHaveBeenCalledTimes(1)
    expect(String(mocks.request.mock.calls[0]?.[0])).toBe(
      'https://api.spotify.com/v1/me/albums?limit=20&offset=0',
    )
    expect(mocks.save).toHaveBeenCalledWith(
      owner,
      context.jobId,
      page(0, 20, 300),
      undefined,
    )
    expect(context.progress).toHaveBeenLastCalledWith({
      pagesRead: 1,
      totalPages: 1,
    })
  })

  it('retains all pages, resumes across jobs and preserves the whole scan progress', async () => {
    mockPageResponses(252)
    const options = await prepareSpotifySavedAlbumJob(owner, {
      discovery: fullScan,
    })
    const { context } = jobContext()
    const first = await runSpotifySavedAlbumJob(context, options)
    expect(first.outcome).toBe('continue')
    expect(mocks.request).toHaveBeenCalledTimes(5)
    expect(mocks.save).toHaveBeenCalledTimes(5)
    expect(context.progress).toHaveBeenLastCalledWith({
      pagesRead: 5,
      totalPages: 6,
    })

    const retry = await prepareSpotifySavedAlbumJob(
      owner,
      first.nextOptions ?? {},
    )
    const next = jobContext('next-fixture-job').context
    await expect(runSpotifySavedAlbumJob(next, retry)).resolves.toMatchObject({
      outcome: 'complete',
      message: 'Saved 252 Spotify albums.',
    })
    expect(String(mocks.request.mock.calls[5]?.[0])).toBe(
      'https://api.spotify.com/v1/me/albums?limit=2&offset=250',
    )
    expect(next.progress).toHaveBeenNthCalledWith(1, {
      pagesRead: 5,
      totalPages: 6,
    })
    expect(next.progress).toHaveBeenLastCalledWith({
      pagesRead: 6,
      totalPages: 6,
    })
    expect(mocks.save).toHaveBeenLastCalledWith(
      owner,
      next.jobId,
      page(250, 2, 252),
      undefined,
    )
  })

  it('rejects an album repeated after a continuation without saving the invalid page', async () => {
    mockPageResponses(251)
    const options = await prepareSpotifySavedAlbumJob(owner, {
      discovery: fullScan,
    })
    const { context } = jobContext()
    const first = await runSpotifySavedAlbumJob(context, options)
    mocks.request.mockResolvedValueOnce(
      Response.json({ ...page(250, 1, 251), items: page(0, 1, 251).items }),
    )
    const next = jobContext('next-fixture-job').context
    await expect(
      runSpotifySavedAlbumJob(next, first.nextOptions ?? {}),
    ).resolves.toMatchObject({
      outcome: 'failed',
      error: { message: expect.stringContaining('library order changed') },
    })
    expect(mocks.save).toHaveBeenCalledTimes(5)
  })

  it.each([
    [page(0, 1, 10001), '10,000-album scan limit'],
    [{ ...page(0, 1, 2), next: null }, 'incomplete saved library'],
    [{ ...page(0, 1, 1), offset: 2 }, 'Invalid Spotify saved album pagination'],
  ])(
    'rejects an invalid full-scan page before saving it',
    async (invalidPage, message) => {
      const options = await prepareSpotifySavedAlbumJob(owner, {
        discovery: fullScan,
      })
      mocks.request.mockResolvedValueOnce(Response.json(invalidPage))
      await expect(
        runSpotifySavedAlbumJob(jobContext().context, options),
      ).resolves.toMatchObject({
        outcome: 'failed',
        error: { message: expect.stringContaining(message) },
      })
      expect(mocks.save).not.toHaveBeenCalled()
    },
  )

  it('keeps an earlier saved page when a later total changes', async () => {
    const options = await prepareSpotifySavedAlbumJob(owner, {
      discovery: fullScan,
    })
    mocks.request
      .mockResolvedValueOnce(Response.json(page(0, 50, 52)))
      .mockResolvedValueOnce(Response.json(page(50, 2, 53)))
    await expect(
      runSpotifySavedAlbumJob(jobContext().context, options),
    ).resolves.toMatchObject({
      outcome: 'failed',
      error: { message: expect.stringContaining('library changed') },
    })
    expect(mocks.save).toHaveBeenCalledTimes(1)
  })

  it('discards a page after cancellation and sends no later requests', async () => {
    const options = await prepareSpotifySavedAlbumJob(owner, {
      discovery: fullScan,
    })
    const { context, cancel } = jobContext()
    mocks.request.mockImplementationOnce(async () => {
      cancel()
      return Response.json(page(0, 50, 52))
    })
    await expect(runSpotifySavedAlbumJob(context, options)).resolves.toEqual({
      outcome: 'stopped',
    })
    expect(mocks.request).toHaveBeenCalledTimes(1)
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it('checks ownership before reading an account and before retrying a stored job', async () => {
    const options = await prepareSpotifySavedAlbumJob(owner, { discovery: {} })
    const otherOwner = 'other-fixture-owner'
    await expect(
      prepareSpotifySavedAlbumJob(otherOwner, options),
    ).rejects.toThrow('Job not found')
    await expect(
      runSpotifySavedAlbumJob(
        jobContext('fixture-job', otherOwner).context,
        options,
      ),
    ).resolves.toMatchObject({
      outcome: 'failed',
      error: { message: 'Job not found' },
    })
    expect(mocks.token).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('keeps the same schedule generation through full-scan continuations', async () => {
    const autoImportSince = '2024-05-01T00:00:00.000Z'
    const options = await prepareSpotifySavedAlbumJob(owner, {
      discovery: fullScan,
      autoImportSince,
    })
    mockPageResponses(251)
    const first = jobContext().context
    const continued = await runSpotifySavedAlbumJob(first, options)
    expect(continued).toMatchObject({
      outcome: 'continue',
      nextOptions: { autoImportSince },
    })
    expect(mocks.save).toHaveBeenLastCalledWith(
      owner,
      first.jobId,
      page(200, 50, 251),
      autoImportSince,
    )
    const next = jobContext('scheduled-continuation').context
    const completed = await runSpotifySavedAlbumJob(
      next,
      continued.nextOptions ?? {},
    )
    expect(completed).toMatchObject({
      outcome: 'complete',
      persist: expect.any(Function),
    })
    expect(mocks.save).toHaveBeenLastCalledWith(
      owner,
      next.jobId,
      page(250, 1, 251),
      autoImportSince,
    )
  })

  it('stops a schedule whose generation changed before any provider request', async () => {
    const options = await prepareSpotifySavedAlbumJob(owner, {
      discovery: fullScan,
      autoImportSince: '2024-05-01T00:00:00.000Z',
    })
    mocks.currentSchedule.mockResolvedValue(false)
    await expect(
      runSpotifySavedAlbumJob(jobContext().context, options),
    ).resolves.toEqual({
      outcome: 'stopped',
      stoppedMessage: 'The Spotify saved album schedule changed.',
    })
    expect(mocks.request).not.toHaveBeenCalled()
    expect(mocks.save).not.toHaveBeenCalled()
  })
})
