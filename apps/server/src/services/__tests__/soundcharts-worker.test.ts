import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  MediaPluginTestContext,
  MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import { soundchartsPlugin } from '@/plugins/builtin/soundcharts'
import { providerRequestState } from '@/schemas/db'
import type { TaskJobContext } from '../jobs'

const mocks = vi.hoisted(() => ({
  env: { SCRAPING_ENABLED: true },
  credentialRows: [{ key: 'clientId' }, { key: 'clientSecret' }],
  budgetRows: [{ budget: { period: 'day', limit: 8 } }],
  request: vi.fn<MediaPluginTestContext['request']>(),
  responseId: vi.fn<() => Promise<string | undefined>>(),
  getSeed: vi.fn(),
  getPlaylist: vi.fn(),
  persistSeed: vi.fn(),
  publishPlacements: vi.fn(),
  publishSnapshot: vi.fn(),
}))

vi.mock('@/env', () => ({ env: mocks.env }))
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: async () =>
          table === providerRequestState
            ? mocks.budgetRows
            : mocks.credentialRows,
      }),
    }),
  },
}))
vi.mock('../manual-add', () => ({
  providerOperation: async <T>(
    _provider: string,
    run: (
      context: MediaPluginTestContext,
      plugin: MediaProviderPlugin,
    ) => Promise<T>,
  ) => run({ secrets: {}, request: mocks.request }, soundchartsPlugin),
}))
vi.mock('@/plugins/builtin/soundcharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/plugins/builtin/soundcharts')>()),
  soundchartsToken: async () => 'fixture-token',
}))
vi.mock('../provider-requests', () => ({
  createProviderRequest: () => mocks.request,
}))
vi.mock('../provider-response-history', () => ({
  nextTaskResponseOrdinal: async () => 1,
  saveProviderResponseCapture: vi.fn(),
}))
vi.mock('../music-catalog-observations', () => ({
  latestCatalogResponseId: mocks.responseId,
}))
vi.mock('../soundcharts-catalogue', () => ({
  getSoundchartsSeed: mocks.getSeed,
  getSoundchartsPlaylistSource: mocks.getPlaylist,
  bindSoundchartsPlacementJob: mocks.persistSeed,
  publishSoundchartsPlacements: mocks.publishPlacements,
  publishSoundchartsSnapshot: mocks.publishSnapshot,
}))

import {
  prepareSoundchartsPlacements,
  prepareSoundchartsSnapshot,
  runSoundchartsPlacements,
  runSoundchartsSnapshot,
  soundchartsFetchConfigured,
} from '../soundcharts-worker'

const recordingId = '13131313-1313-4131-8131-131313131313'
const playlistId = '24242424-2424-4242-8242-242424242424'
const trackId = 'canonical-track'
const jobId = 'fixture-job'
const seed = {
  itemId: trackId,
  recordingId,
  spotifyId: 'Xbcdefghijklmnopqrst03',
  isrc: null,
  title: 'Test Track',
  artists: ['Test Artist'],
  durationSec: 180,
}

function context(): TaskJobContext {
  return {
    jobId,
    requestedByUserId: 'test-user',
    assertActive: async () => undefined,
    isActive: async () => true,
    checkpoint: async () => {
      throw new Error('Unexpected checkpoint in Soundcharts discovery')
    },
    log: async () => undefined,
    progress: async () => undefined,
    activity: async () => undefined,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.env.SCRAPING_ENABLED = true
  mocks.credentialRows = [{ key: 'clientId' }, { key: 'clientSecret' }]
  mocks.budgetRows = [{ budget: { period: 'day', limit: 8 } }]
  mocks.getSeed.mockResolvedValue(seed)
  mocks.getPlaylist.mockResolvedValue({
    playlistId: 'canonical-list',
    providerPlaylistId: playlistId,
    platform: 'spotify',
  })
  mocks.request.mockRejectedValue(new Error('Unexpected provider request'))
})

describe('Soundcharts task worker', () => {
  it('requires both credentials, an explicit budget and enabled scraping', async () => {
    await expect(soundchartsFetchConfigured()).resolves.toBe(true)
    mocks.budgetRows = []
    await expect(soundchartsFetchConfigured()).resolves.toBe(false)
    await expect(
      prepareSoundchartsSnapshot('user', { playlistId }),
    ).rejects.toThrow('request budget')
    mocks.budgetRows = [{ budget: { period: 'day', limit: 8 } }]
    mocks.credentialRows = [{ key: 'clientId' }]
    await expect(soundchartsFetchConfigured()).resolves.toBe(false)
    mocks.credentialRows.push({ key: 'clientSecret' })
    mocks.env.SCRAPING_ENABLED = false
    await expect(soundchartsFetchConfigured()).resolves.toBe(false)
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('scopes placement and snapshot jobs by canonical subject, platform and page', async () => {
    const options = { itemId: trackId, platform: 'spotify', offset: 0 }
    const spotify = await prepareSoundchartsPlacements('first-user', options)
    const alias = await prepareSoundchartsPlacements('second-user', {
      ...options,
      itemId: 'alias-track',
    })
    const apple = await prepareSoundchartsPlacements('first-user', {
      ...options,
      platform: 'apple-music',
    })
    const nextPage = await prepareSoundchartsPlacements('first-user', {
      ...options,
      offset: 20,
    })
    expect(alias).toEqual(spotify)
    expect(apple.groupKey).not.toBe(spotify.groupKey)
    expect(nextPage.groupKey).not.toBe(spotify.groupKey)
    expect(
      (
        await prepareSoundchartsSnapshot('first-user', {
          playlistId: 'old-address',
        })
      ).playlistId,
    ).toBe('canonical-list')
  })

  it('retains a resolved recording when its placement request fails', async () => {
    mocks.getSeed.mockResolvedValueOnce({ ...seed, recordingId: null })
    mocks.responseId.mockResolvedValueOnce('recording-response')
    mocks.request.mockResolvedValueOnce(
      Response.json({ object: { uuid: recordingId, name: seed.title } }),
    )
    const result = await runSoundchartsPlacements(context(), {
      itemId: trackId,
      platform: 'spotify',
      offset: 0,
    })
    expect(result.outcome).toBe('failed')
    expect(mocks.persistSeed).toHaveBeenCalledExactlyOnceWith(
      jobId,
      recordingId,
      expect.objectContaining({
        itemId: trackId,
        responseId: 'recording-response',
      }),
    )
    expect(mocks.publishPlacements).not.toHaveBeenCalled()
  })

  it('preserves previous results when a playlist returns incomplete coverage', async () => {
    mocks.request.mockResolvedValueOnce(
      Response.json({
        related: {
          playlist: {
            uuid: playlistId,
            name: 'Example Playlist',
            platform: 'spotify',
          },
        },
        items: [],
        page: { offset: 0, total: 2 },
      }),
    )
    const result = await runSoundchartsSnapshot(context(), { playlistId })
    expect(result).toMatchObject({
      outcome: 'failed',
      error: expect.objectContaining({
        message: expect.stringContaining('incomplete'),
      }),
    })
    expect(mocks.publishSnapshot).not.toHaveBeenCalled()
  })
})
