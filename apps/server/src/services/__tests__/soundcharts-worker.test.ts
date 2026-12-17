import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderRequestError } from '@repo/media-plugin-sdk'
import type {
  MediaPluginTestContext,
  MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import { soundchartsPlugin } from '@/plugins/builtin/soundcharts'
import type { TaskJobContext } from '../jobs'

const mocks = vi.hoisted(() => ({
  env: { SCRAPING_ENABLED: true },
  credentialRows: [{ key: 'clientId' }, { key: 'clientSecret' }],
  request: vi.fn<MediaPluginTestContext['request']>(),
  responseId: vi.fn<() => Promise<string | undefined>>(),
  snapshotResponses: vi.fn<() => Promise<{ id: string }[]>>(),
  getSeed: vi.fn(),
  getPlaylist: vi.fn(),
  listingRequested: vi.fn<() => Promise<boolean>>(),
  persistSeed: vi.fn(),
  publishPlacements: vi.fn(),
  publishSnapshot: vi.fn(),
}))

vi.mock('@/env', () => ({ env: mocks.env }))
vi.mock('../public-playlist-source', () => ({
  listingRequested: mocks.listingRequested,
}))
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () =>
          Object.assign(Promise.resolve(mocks.credentialRows), {
            orderBy: mocks.snapshotResponses,
          }),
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
  readExplorePlacementPage,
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
  mocks.getSeed.mockResolvedValue(seed)
  mocks.listingRequested.mockResolvedValue(true)
  mocks.snapshotResponses.mockResolvedValue([{ id: 'snapshot-response' }])
  mocks.getPlaylist.mockResolvedValue({
    playlistId: 'canonical-list',
    providerPlaylistId: playlistId,
    platform: 'spotify',
  })
  mocks.request.mockRejectedValue(new Error('Unexpected provider request'))
})

describe('Soundcharts task worker', () => {
  it('requires both credentials and enabled scraping without an explicit budget', async () => {
    await expect(soundchartsFetchConfigured()).resolves.toBe(true)
    await expect(
      prepareSoundchartsSnapshot('user', { playlistId }),
    ).resolves.toMatchObject({
      playlistId: 'canonical-list',
    })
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

  it('reads a Spotify placement page for Explore without binding the multi-track job', async () => {
    mocks.getSeed.mockResolvedValueOnce({ ...seed, recordingId: null })
    mocks.snapshotResponses
      .mockResolvedValueOnce([{ id: 'recording-response' }])
      .mockResolvedValueOnce([{ id: 'placement-response' }])
    mocks.request
      .mockResolvedValueOnce(
        Response.json({ object: { uuid: recordingId, name: seed.title } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          related: { uuid: recordingId },
          items: [
            {
              playlist: {
                uuid: playlistId,
                name: 'Example Playlist',
                platform: 'spotify',
              },
            },
          ],
          page: { offset: 20, limit: 1, total: 22 },
        }),
      )

    await expect(
      readExplorePlacementPage(context(), trackId, 20),
    ).resolves.toEqual({
      nextOffset: 21,
      recordingId,
      persist: expect.any(Function),
    })
    expect(mocks.request.mock.calls[1]?.[0]).toEqual(
      new URL(
        `https://customer.api.soundcharts.com/api/v2.20/song/${recordingId}/playlist/current/spotify?currentOnly=1&type=curators_listeners&offset=20&limit=100&sortBy=subscriberCount&sortOrder=desc`,
      ),
    )
    expect(mocks.persistSeed).not.toHaveBeenCalled()
    expect(mocks.publishPlacements).not.toHaveBeenCalled()
  })

  it('requires fresh response evidence for each Explore page', async () => {
    mocks.snapshotResponses.mockResolvedValueOnce([])
    mocks.request.mockResolvedValueOnce(
      Response.json({
        related: { uuid: recordingId },
        items: [],
        page: { offset: 0, total: 0 },
      }),
    )
    await expect(
      readExplorePlacementPage(context(), trackId, 0),
    ).rejects.toThrow('Provider response evidence could not be saved.')
    expect(mocks.publishPlacements).not.toHaveBeenCalled()
  })

  it('stops before reading when the last reader changes source', async () => {
    mocks.listingRequested.mockResolvedValue(false)
    const result = await runSoundchartsSnapshot(context(), { playlistId })
    expect(result.outcome).toBe('stopped')
    expect(mocks.request).not.toHaveBeenCalled()
    expect(mocks.publishSnapshot).not.toHaveBeenCalled()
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

  it.each(['embedded', 'separate', 'unavailable'])(
    'publishes a complete snapshot with %s playlist metadata',
    async (source) => {
      const playlist = {
        uuid: playlistId,
        name: 'Example Playlist',
        platform: 'spotify',
      }
      const metadata = {
        description: 'A synthetic playlist',
        genres: ['House'],
      }
      mocks.request.mockResolvedValueOnce(
        Response.json({
          related: {
            playlist: { ...playlist, ...(source === 'embedded' && metadata) },
          },
          items: [],
          page: { offset: 0, total: 0 },
        }),
      )
      if (source === 'separate') {
        mocks.request.mockResolvedValueOnce(
          Response.json({ object: { ...playlist, ...metadata } }),
        )
        mocks.responseId.mockResolvedValueOnce('metadata-response')
      }
      if (source === 'unavailable')
        mocks.request.mockRejectedValueOnce(
          new ProviderRequestError('Fixture rate limit', 'rate-limit'),
        )
      const result = await runSoundchartsSnapshot(context(), { playlistId })
      expect(result).toMatchObject({
        outcome: 'complete',
        persist: expect.any(Function),
      })
      expect(mocks.request).toHaveBeenCalledTimes(source === 'embedded' ? 1 : 2)
      if (source !== 'embedded')
        expect(mocks.request.mock.calls[1]?.[0]).toEqual(
          new URL(
            `https://customer.api.soundcharts.com/api/v2.8/playlist/${playlistId}`,
          ),
        )
    },
  )
})
