import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  status: vi.fn(),
  authorize: vi.fn(),
  destination: vi.fn(),
  callback: vi.fn(),
  disconnect: vi.fn(),
  playbackToken: vi.fn(),
  albumTracks: vi.fn(),
  preview: vi.fn(),
  csv: vi.fn(),
  commit: vi.fn(),
}))
vi.mock('@/env', () => ({
  env: {
    APP_URL: 'http://localhost:3001',
    AUTH_BASE_URL: 'http://localhost:4001',
    TRUSTED_ORIGINS: ['http://localhost:3001', 'http://localhost:4001'],
  },
}))
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: mocks.session } } }))
vi.mock('@/services/spotify-oauth', () => ({
  getSpotifyAccountStatus: mocks.status,
  authorizeSpotify: mocks.authorize,
  spotifyCallbackDestination: mocks.destination,
  finishSpotifyAuthorization: mocks.callback,
  disconnectSpotify: mocks.disconnect,
  spotifyPlaybackToken: mocks.playbackToken,
}))
vi.mock('@/services/spotify-imports', () => ({
  previewSpotifyAlbums: mocks.preview,
}))
vi.mock('@/services/spotify-connect-transport', () => ({
  resolveConnectAlbumTracks: mocks.albumTracks,
}))
vi.mock('@/services/album-imports', () => ({
  prepareAlbumCsv: mocks.csv,
  confirmAlbumImport: mocks.commit,
  albumImportFormats: [],
}))
import { ServerError } from '@/lib/error'
import spotify from '../spotify'
import albumImports from '../album-imports'

function post(path: string, body: unknown, origin = 'http://localhost:3001') {
  return new Request(`http://localhost:4001${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin },
    body: JSON.stringify(body),
  })
}
describe('Spotify and album import API security', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('Live requests forbidden')
      }),
    )
    mocks.session.mockResolvedValue({
      user: { id: 'user-1', email: 'admin@example.com', role: 'admin' },
      session: { id: 'session-1', userId: 'user-1' },
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('requires the admin session on completion and private OAuth/discovery/import endpoints', async () => {
    mocks.session.mockResolvedValue(null)
    for (const path of [
      '/status',
      `/complete?state=${'a'.repeat(43)}&code=code`,
    ])
      expect(
        (await spotify.request(`http://localhost:4001${path}`)).status,
      ).toBe(401)
    for (const path of [
      '/authorize',
      '/preview',
      '/playback/token',
      '/playback/album-tracks',
    ])
      expect((await spotify.request(post(path, {}))).status).toBe(401)
    expect(
      (
        await spotify.request('http://localhost:4001/account', {
          method: 'DELETE',
        })
      ).status,
    ).toBe(401)
    expect(
      (await albumImports.request('http://localhost:4001/formats')).status,
    ).toBe(401)
    for (const path of ['/preview', '/commit'])
      expect((await albumImports.request(post(path, {}))).status).toBe(401)
    for (const fn of [
      mocks.status,
      mocks.authorize,
      mocks.destination,
      mocks.callback,
      mocks.disconnect,
      mocks.playbackToken,
      mocks.albumTracks,
      mocks.preview,
      mocks.csv,
      mocks.commit,
    ])
      expect(fn).not.toHaveBeenCalled()
  })

  it('rejects cross-site connection mutations before any service work', async () => {
    expect(
      (await spotify.request(post('/authorize', {}, 'https://evil.invalid')))
        .status,
    ).toBe(403)
    expect(mocks.authorize).not.toHaveBeenCalled()
    expect(
      (
        await spotify.request(
          post('/playback/token', undefined, 'https://evil.invalid'),
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await spotify.request('http://localhost:4001/playback/token', {
          method: 'POST',
          headers: { 'sec-fetch-site': 'cross-site' },
        })
      ).status,
    ).toBe(403)
    expect(mocks.playbackToken).not.toHaveBeenCalled()
  })

  it('binds authorization to authenticated user/session and browser origin', async () => {
    mocks.authorize.mockResolvedValue({
      url: 'https://accounts.spotify.com/authorize',
      expiresAt: new Date().toISOString(),
    })
    const response = await spotify.request(post('/authorize', {}))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(mocks.authorize).toHaveBeenCalledWith(
      'user-1',
      'session-1',
      'http://localhost:3001',
      {},
    )
  })

  it.each([true, false])(
    'passes an explicit playback choice of %s to authorization',
    async (playback) => {
      mocks.authorize.mockResolvedValue({
        url: 'https://accounts.spotify.com/authorize',
        expiresAt: new Date().toISOString(),
      })
      expect(
        (await spotify.request(post('/authorize', { playback }))).status,
      ).toBe(200)
      expect(mocks.authorize).toHaveBeenCalledWith(
        'user-1',
        'session-1',
        'http://localhost:3001',
        { playback },
      )
    },
  )

  it('rejects malformed authorization options before service work', async () => {
    for (const body of [
      { playback: 'yes' },
      { playback: true, returnTo: 'https://evil.invalid' },
    ])
      expect((await spotify.request(post('/authorize', body))).status).toBe(422)
    expect(mocks.authorize).not.toHaveBeenCalled()
  })

  it('validates the album before loading its ordered tracks for the signed-in account', async () => {
    const path = '/playback/album-tracks'
    const album = {
      kind: 'album',
      uri: 'spotify:album:' + '1'.repeat(22),
      title: 'Release',
      artist: 'Artist',
      albumTitle: 'Release',
      albumId: null,
      artworkUrl: null,
      trackCount: 2,
    }
    expect(
      (await spotify.request(post(path, album, 'https://evil.invalid'))).status,
    ).toBe(403)
    expect(
      (await spotify.request(post(path, { ...album, uri: 'invalid' }))).status,
    ).toBe(422)
    expect(mocks.albumTracks).not.toHaveBeenCalled()
    const tracks = ['2', '3'].map((id) => ({
      ...album,
      kind: 'track',
      uri: 'spotify:track:' + id.repeat(22),
    }))
    mocks.albumTracks.mockResolvedValueOnce(tracks)
    const response = await spotify.request(post(path, album))
    expect(response.status).toBe(200)
    expect((await response.json()).data).toEqual(tracks)
    expect(mocks.albumTracks).toHaveBeenCalledExactlyOnceWith('user-1', album)
  })

  it('returns a playback token for the authenticated owner without caching', async () => {
    const token = {
      accessToken: 'fake-access-token',
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    }
    mocks.playbackToken.mockResolvedValue(token)
    const response = await spotify.request(post('/playback/token', undefined))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toMatchObject({ data: token })
    expect(mocks.playbackToken).toHaveBeenCalledExactlyOnceWith('user-1')
  })

  it('returns playback availability errors without leaking provider errors', async () => {
    mocks.playbackToken.mockRejectedValueOnce(
      new ServerError({
        statusCode: 422,
        message: 'Connect Spotify playback in the player first',
      }),
    )
    const unavailable = await spotify.request(
      post('/playback/token', undefined),
    )
    expect(unavailable.status).toBe(422)
    expect(await unavailable.text()).toContain(
      'Connect Spotify playback in the player first',
    )
    mocks.playbackToken.mockRejectedValueOnce(new Error('fake-sensitive-token'))
    const failed = await spotify.request(post('/playback/token', undefined))
    expect(failed.status).toBe(500)
    expect(failed.headers.get('cache-control')).toBe('no-store')
    expect(await failed.text()).not.toContain('fake-sensitive-token')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('relays an unauthenticated callback to the service destination with only validated fields', async () => {
    mocks.session.mockResolvedValue(null)
    const state = 'a'.repeat(43)
    const destination = `http://localhost:4001/api/v1/spotify/complete?state=${state}&code=secret-code`
    mocks.destination.mockReturnValue(destination)
    const response = await spotify.request(
      `http://127.0.0.1:4001/callback?state=${state}&code=secret-code&returnTo=https://evil.invalid&redirect_uri=https://evil.invalid&error_description=private-detail`,
      {
        headers: {
          host: 'evil.invalid',
          'x-forwarded-host': 'evil.invalid',
          'x-forwarded-proto': 'https',
          origin: 'https://evil.invalid',
          'sec-fetch-site': 'cross-site',
        },
      },
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(destination)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(mocks.destination).toHaveBeenCalledExactlyOnceWith({
      state,
      code: 'secret-code',
    })
    expect(mocks.callback).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('relays denial without consuming state or invoking authenticated completion', async () => {
    const state = 'a'.repeat(43)
    const destination = `http://localhost:4001/api/v1/spotify/complete?state=${state}&error=access_denied`
    mocks.destination.mockReturnValue(destination)
    const response = await spotify.request(
      `http://127.0.0.1:4001/callback?state=${state}&error=access_denied`,
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(destination)
    expect(mocks.destination).toHaveBeenCalledExactlyOnceWith({
      state,
      error: 'access_denied',
    })
    expect(mocks.callback).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects malformed callback and completion queries before service work', async () => {
    const state = 'a'.repeat(43)
    for (const path of ['/callback', '/complete']) {
      for (const query of [
        'code=code',
        'state=invalid&code=code',
        `state=${state}`,
        `state=${state}&code=`,
        `state=${state}&code=code&error=access_denied`,
        `state=${state}&code=${'x'.repeat(4097)}`,
        `state=${state}&error=${'x'.repeat(257)}`,
      ]) {
        const response = await spotify.request(
          `http://localhost:4001${path}?${query}`,
        )
        expect(response.status).toBe(422)
        expect(response.headers.get('location')).toBeNull()
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      }
    }
    expect(mocks.destination).not.toHaveBeenCalled()
    expect(mocks.callback).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects broad discovery, server file paths and arbitrary commit payloads', async () => {
    expect(
      (await spotify.request(post('/preview', { limit: 100 }))).status,
    ).toBe(422)
    expect(
      (
        await albumImports.request(
          post('/preview', {
            format: 'album-csv',
            fileName: 'file.csv',
            content: 'title,artist\nAlbum,Artist',
            path: '/private',
          }),
        )
      ).status,
    ).toBe(422)
    expect(
      (
        await albumImports.request(
          post('/commit', { previewId: 'p', rows: [] }),
        )
      ).status,
    ).toBe(422)
    expect(mocks.preview).not.toHaveBeenCalled()
    expect(mocks.csv).not.toHaveBeenCalled()
    expect(mocks.commit).not.toHaveBeenCalled()
  })

  it('completes with the original actor and redirects to the fixed import path without OAuth secrets', async () => {
    mocks.callback.mockResolvedValue({
      connected: true,
      returnOrigin: 'http://localhost:3001',
      returnTo: 'imports',
    })
    const response = await spotify.request(
      `http://localhost:4001/complete?state=${'a'.repeat(43)}&code=secret-code&returnTo=https://evil.invalid`,
      { headers: { 'sec-fetch-site': 'cross-site' } },
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      'http://localhost:3001/imports/spotify?mediaType=album&spotify=connected',
    )
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('location')).not.toContain('secret-code')
    expect(response.headers.get('location')).not.toContain('state=')
    expect(mocks.callback).toHaveBeenCalledExactlyOnceWith(
      { state: 'a'.repeat(43), code: 'secret-code' },
      'user-1',
      'session-1',
    )
    expect(mocks.destination).not.toHaveBeenCalled()
  })

  it('completes denial with the authenticated actor and returns only a sanitized outcome', async () => {
    mocks.callback.mockResolvedValue({
      connected: false,
      returnOrigin: 'http://localhost:3001',
      returnTo: 'imports',
    })
    const state = 'a'.repeat(43)
    const response = await spotify.request(
      `http://localhost:4001/complete?state=${state}&error=access_denied`,
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      'http://localhost:3001/imports/spotify?mediaType=album&spotify=error',
    )
    expect(mocks.callback).toHaveBeenCalledExactlyOnceWith(
      { state, error: 'access_denied' },
      'user-1',
      'session-1',
    )
    expect(mocks.destination).not.toHaveBeenCalled()
  })

  it('keeps the Tracks playlist import context through authorization and completion', async () => {
    mocks.authorize.mockResolvedValue({
      url: 'https://accounts.spotify.com/authorize',
      expiresAt: '2030-01-01T00:00:00.000Z',
    })
    const options = { playlists: true, playlistLibrary: 'track' }
    expect((await spotify.request(post('/authorize', options))).status).toBe(
      200,
    )
    expect(mocks.authorize).toHaveBeenCalledWith(
      'user-1',
      'session-1',
      'http://localhost:3001',
      options,
    )
    for (const connected of [true, false]) {
      mocks.callback.mockResolvedValue({
        connected,
        returnOrigin: 'http://localhost:3001',
        returnTo: 'track-playlists',
      })
      const response = await spotify.request(
        `http://localhost:4001/complete?state=${'a'.repeat(43)}&code=fixture-code`,
      )
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(
        `http://localhost:3001/imports/spotify-playlists?mediaType=track&spotify=${connected ? 'connected' : 'error'}`,
      )
    }
  })

  it('rejects invalid playlist return libraries', async () => {
    for (const input of [
      { playlists: true, playlistLibrary: 'film' },
      { playlists: true, playlistLibrary: 'https://example.test' },
      { playlistLibrary: 'track' },
    ])
      expect((await spotify.request(post('/authorize', input))).status).toBe(
        422,
      )
    expect(mocks.authorize).not.toHaveBeenCalled()
  })

  it.each([
    { connected: true, outcome: 'connected' },
    { connected: false, outcome: 'error' },
  ])(
    'returns playback-initiated completion ($outcome) to the fixed player path',
    async ({ connected, outcome }) => {
      mocks.callback.mockResolvedValue({
        connected,
        returnOrigin: 'http://localhost:3001',
        returnTo: 'player',
      })
      const response = await spotify.request(
        `http://localhost:4001/complete?state=${'a'.repeat(43)}&code=secret-code&returnTo=https://evil.invalid`,
      )
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(
        `http://localhost:3001/albums?player=spotify-${outcome}`,
      )
      expect(response.headers.get('location')).not.toContain('secret-code')
      expect(response.headers.get('location')).not.toContain('state=')
    },
  )

  it('returns a connection started on the podcast import page to that page', async () => {
    mocks.callback.mockResolvedValue({
      connected: true,
      returnOrigin: 'http://localhost:3001',
      returnTo: 'podcasts',
    })
    const response = await spotify.request(
      `http://localhost:4001/complete?state=${'a'.repeat(43)}&code=secret-code`,
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      'http://localhost:3001/imports/spotify-podcasts?mediaType=subscription&spotify=connected',
    )
  })

  it('does not leak token/provider errors in responses or failure redirects', async () => {
    mocks.callback.mockRejectedValue(new Error('fake-sensitive-token'))
    const response = await spotify.request(
      `http://localhost:4001/complete?state=${'a'.repeat(43)}&code=code`,
    )
    expect(response.headers.get('location')).toBe(
      'http://localhost:3001/imports/spotify?mediaType=album&spotify=error',
    )
    mocks.status.mockRejectedValue(new Error('fake-sensitive-token'))
    expect(
      await (await spotify.request('http://localhost:4001/status')).text(),
    ).not.toContain('fake-sensitive-token')
    expect(fetch).not.toHaveBeenCalled()
  })
})
