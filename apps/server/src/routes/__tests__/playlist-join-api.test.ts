import { beforeEach, it, expect, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  job: vi.fn(),
  queue: vi.fn(),
  choose: vi.fn(),
  allowed: vi.fn(),
}))
vi.mock('@/env', () => ({
  env: {
    TRUSTED_ORIGINS: ['http://localhost:3001'],
    APP_URL: 'http://localhost:3001',
  },
}))
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: async () => ({
        user: { id: 'owner', role: 'admin', email: 'owner@example.test' },
        session: { id: 'session', userId: 'owner' },
      }),
    },
  },
}))
vi.mock('@/services/api-keys', () => ({ authenticateApiKey: vi.fn() }))
vi.mock('@/lib/db', () => ({ db: {} }))
vi.mock('@/services/public-playlist-source', () => ({
  publicPlaylistSource: async () => ({
    platform: 'spotify',
    playlistId: 'fixture',
    selectedProvider: 'social-fetch',
  }),
  playlistSources: async () => [
    { provider: 'social-fetch', unavailableReason: null },
  ],
  choosePlaylistProvider: mocks.choose,
}))
vi.mock('@/services/jobs', () => ({ createTaskJob: mocks.queue }))
vi.mock('@/services/soundcharts-worker', () => ({
  soundchartsFetchConfigured: vi.fn(),
  soundchartsPlacementJobSubject: vi.fn(),
}))
vi.mock('@/services/soundcharts-catalogue', () => ({
  readPublicPlaylistEntries: vi.fn(),
  getSoundchartsPlacements: vi.fn(),
  getSoundchartsPlaylist: async () => ({ checkedAt: null, snapshot: null }),
  readSoundchartsCatalogue: async (read: (tx: unknown) => unknown) => {
    const query = {
      from: () => query,
      where: () => query,
      orderBy: () => query,
      limit: async () => [mocks.job()],
    }
    return read({ select: () => query })
  },
}))
vi.mock('@/services/tidal-similar', () => ({
  similarJobColumns: {},
  summarizeSimilarJob: (job: unknown) => job,
}))
vi.mock('@/services/public-spotify-playlist-catalog', () => ({
  assertPublicSpotifyReadAllowed: mocks.allowed,
}))
import soundcharts from '../soundcharts'

const request = (query: string) =>
  soundcharts.request('/playlists/fixture/snapshot' + query, {
    method: 'POST',
    headers: { origin: 'http://localhost:3001' },
  })
beforeEach(() => {
  vi.resetAllMocks()
  mocks.job.mockReturnValue({
    jobId: 'read',
    requester: 'owner',
    status: 'failed',
    createdAt: '2026-01-01T00:00:00Z',
  })
})
it('does not start a paid read when a job finishes before the view can join it', async () => {
  expect((await request('?joinJobId=read')).status).toBe(200)
  expect(mocks.queue).not.toHaveBeenCalled()
  expect(mocks.allowed).not.toHaveBeenCalled()
  expect(mocks.choose).not.toHaveBeenCalled()
})
it('hides a different owner’s active read and does not join it', async () => {
  mocks.job.mockReturnValue({
    jobId: 'foreign',
    requester: 'other',
    status: 'running',
    createdAt: '2026-01-01T00:00:00Z',
  })
  const response = await request('?joinJobId=foreign')
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ data: { job: null } })
  expect(mocks.choose).not.toHaveBeenCalled()
  expect(mocks.queue).not.toHaveBeenCalled()
})
it('joins only the indicated active read and still allows an explicit first read', async () => {
  mocks.job.mockReturnValue({
    jobId: 'read',
    requester: 'owner',
    status: 'running',
    createdAt: '2026-01-01T00:00:00Z',
  })
  expect((await request('?joinJobId=different')).status).toBe(200)
  expect(mocks.choose).not.toHaveBeenCalled()
  expect((await request('?joinJobId=read')).status).toBe(200)
  expect(mocks.choose).toHaveBeenCalledTimes(1)
  expect(mocks.queue).not.toHaveBeenCalled()
  mocks.job.mockReturnValue(null)
  expect((await request('')).status).toBe(200)
  expect(mocks.queue).toHaveBeenCalledTimes(1)
})
