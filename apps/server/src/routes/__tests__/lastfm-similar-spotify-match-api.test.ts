import { afterEach, describe, expect, it, vi } from 'vitest'

const search = vi.fn()
const match = vi.fn()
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
  vi.doMock('@/services/lastfm-similar-spotify-match', () => ({
    searchLastfmSimilarSpotify: search,
    matchLastfmSimilarSpotify: match,
  }))
  vi.doMock('@/services/lastfm-similar', () => ({
    getLastfmSimilar: vi.fn(),
    refreshLastfmSimilar: vi.fn(),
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

const spotifyTrackId = 'fixturespotify00000001'
const searchResult = {
  query: 'track:"Paper Plane" artist:"Kite Club"',
  lastfmPath: 'kite club/paper plane',
  searchId: 'fixture-search',
  searchedAt: '2026-01-01T00:00:00.000Z',
  candidates: [],
}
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

async function post(path: string, body: unknown, origin?: string) {
  const { default: app } = await import('../lastfm')
  return app.request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify(body),
  })
}

describe('SIMILAR-18: manual Spotify search for a Last.fm suggestion', () => {
  it('requires a session and a same-origin request', async () => {
    mockSession(false)
    expect(
      (
        await post(
          '/similar/tracks/fixture-track/spotify-search',
          { lastfmPath: 'kite club/paper plane' },
          'http://localhost:3000',
        )
      ).status,
    ).toBe(401)
    vi.resetModules()
    mockSession(true)
    expect(
      (
        await post(
          '/similar/tracks/fixture-track/spotify-match',
          {
            lastfmPath: 'kite club/paper plane',
            searchId: 'fixture-search',
            spotifyTrackId,
          },
          'https://untrusted.example',
        )
      ).status,
    ).toBe(403)
    expect(search).not.toHaveBeenCalled()
    expect(match).not.toHaveBeenCalled()
  })

  it('searches for the suggestion and answers the candidates with the search ID', async () => {
    mockSession(true)
    search.mockResolvedValue(searchResult)
    const response = await post(
      '/similar/tracks/fixture-track/spotify-search',
      { lastfmPath: 'kite club/paper plane', query: 'Paper Plane' },
      'http://localhost:3000',
    )
    expect(response.status).toBe(200)
    expect(search).toHaveBeenCalledWith(
      {
        id: 'fixture-track',
        lastfmPath: 'kite club/paper plane',
        query: 'Paper Plane',
      },
      'fixture-user',
    )
    expect(await response.json()).toMatchObject({ data: searchResult })
  })

  it('refuses a body with unknown or invalid fields before searching', async () => {
    mockSession(true)
    for (const body of [
      {},
      { lastfmPath: 'kite club/paper plane', extra: true },
      { lastfmPath: 'kite club/paper plane', market: 'au' },
    ])
      expect(
        (
          await post(
            '/similar/tracks/fixture-track/spotify-search',
            body,
            'http://localhost:3000',
          )
        ).status,
      ).toBe(422)
    expect(
      (
        await post(
          '/similar/tracks/fixture-track/spotify-match',
          {
            lastfmPath: 'kite club/paper plane',
            searchId: 'fixture-search',
            spotifyTrackId: 'not-a-spotify-id',
          },
          'http://localhost:3000',
        )
      ).status,
    ).toBe(422)
    expect(search).not.toHaveBeenCalled()
    expect(match).not.toHaveBeenCalled()
  })

  it('saves the chosen candidate and answers the list, passing refusals through', async () => {
    mockSession(true)
    match.mockResolvedValueOnce(similar)
    const body = {
      lastfmPath: 'kite club/paper plane',
      searchId: 'fixture-search',
      spotifyTrackId,
    }
    const response = await post(
      '/similar/tracks/fixture-track/spotify-match',
      body,
      'http://localhost:3000',
    )
    expect(response.status).toBe(200)
    expect(match).toHaveBeenCalledWith(
      { id: 'fixture-track', ...body },
      'fixture-user',
    )
    expect(await response.json()).toMatchObject({ data: similar })

    // The app's own error class, loaded after the mocks.
    const { ServerError } = await import('@/lib/error')
    match.mockRejectedValueOnce(
      new ServerError({
        statusCode: 409,
        message: 'The Spotify search was made for another suggestion.',
      }),
    )
    expect(
      (
        await post(
          '/similar/tracks/fixture-track/spotify-match',
          body,
          'http://localhost:3000',
        )
      ).status,
    ).toBe(409)
  })
})
