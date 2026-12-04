import { afterEach, describe, expect, it, vi } from 'vitest'

const read = vi.fn()
const refresh = vi.fn()
function mockSession(authenticated: boolean) {
  vi.doMock('@/env', () => ({
    env: { TRUSTED_ORIGINS: ['http://localhost:3000'], NODE_ENV: 'test' },
  }))
  vi.doMock('@/lib/db', () => ({ db: {} }))
  vi.doMock('@/lib/auth', () => ({
    auth: {
      api: {
        getSession: vi.fn().mockResolvedValue(
          authenticated
            ? {
                user: {
                  id: 'fixture-user',
                  email: 'fixture@example.com',
                  name: 'Fixture',
                },
                session: { id: 'fixture-session', userId: 'fixture-user' },
              }
            : null,
        ),
      },
      handler: vi.fn(),
    },
  }))
  vi.doMock('@/services/lastfm-similar', () => ({
    getLastfmSimilar: read,
    refreshLastfmSimilar: refresh,
  }))
  vi.doMock('@/services/lastfm-similar-spotify-match', () => ({
    searchLastfmSimilarSpotify: vi.fn(),
    matchLastfmSimilarSpotify: vi.fn(),
  }))
  vi.doMock('@/services/lastfm-spotify-search', () => ({
    queueLastfmSpotifySearches: vi.fn(),
    getLastfmSpotifySearch: vi.fn(),
  }))
  vi.doMock('@/services/lastfm-scrobbles', () => ({
    getLastfmLinkReport: vi.fn(),
    getLastfmSyncStatus: vi.fn(),
    relinkLastfmScrobbles: vi.fn(),
    setLastfmAlbumLink: vi.fn(),
    setLastfmSyncSchedule: vi.fn(),
  }))
  vi.doMock('@/services/lastfm-sync-jobs', () => ({ queueLastfmSync: vi.fn() }))
  vi.doMock('@/services/lastfm-track-facts', () => ({
    queueLastfmTrackStats: vi.fn(),
  }))
}
afterEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
})

const similar = {
  provider: 'lastfm',
  kind: 'track',
  itemId: 'fixture-track',
  job: null,
  lookupJob: null,
  readAt: null,
  response: null,
  items: [],
}
async function call(method: 'GET' | 'POST', path: string, origin?: string) {
  const { default: app } = await import('../lastfm')
  return app.request(path, {
    method,
    headers: origin ? { origin } : {},
  })
}

describe('Last.fm similar tracks endpoints', () => {
  it('requires a session, and a same-origin request to read from Last.fm', async () => {
    mockSession(false)
    expect((await call('GET', '/similar/tracks/fixture-track')).status).toBe(
      401,
    )
    vi.resetModules()
    mockSession(true)
    expect(
      (
        await call(
          'POST',
          '/similar/tracks/fixture-track',
          'https://untrusted.example',
        )
      ).status,
    ).toBe(403)
    expect(read).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('reads the stored list, with Browse values when asked', async () => {
    mockSession(true)
    read.mockResolvedValue(similar)
    const response = await call(
      'GET',
      '/similar/tracks/fixture-track?browse=true',
    )
    expect(response.status).toBe(200)
    expect(read).toHaveBeenCalledWith({ id: 'fixture-track', browse: true })
    expect(await response.json()).toMatchObject({ data: similar })
  })

  it('reads from Last.fm for the signed-in owner', async () => {
    mockSession(true)
    refresh.mockResolvedValue(similar)
    const response = await call(
      'POST',
      '/similar/tracks/fixture-track',
      'http://localhost:3000',
    )
    expect(response.status).toBe(200)
    expect(refresh).toHaveBeenCalledWith(
      { id: 'fixture-track' },
      'fixture-user',
    )
  })
})
