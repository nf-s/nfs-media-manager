import { afterEach, describe, expect, it, vi } from 'vitest'

const search = vi.fn()
const open = vi.fn()
const authenticateApiKey = vi.fn()
const trustedOrigin = 'http://localhost:3000'
function mockSession(authenticated: boolean) {
  vi.doMock('@/env', () => ({
    env: { TRUSTED_ORIGINS: [trustedOrigin], NODE_ENV: 'test' },
  }))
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
  vi.doMock('@/services/provider-search', () => ({
    searchProviderCatalog: search,
  }))
  vi.doMock('@/services/provider-search-open', () => ({
    openProviderSearchResult: open,
  }))
  vi.doMock(import('@/services/api-keys'), async (original) => ({
    ...(await original()),
    authenticateApiKey,
  }))
}
afterEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
})

async function request(
  body: unknown,
  origin = trustedOrigin,
  path = '/api/v1/search/provider',
  authorization?: string,
) {
  const { default: app } = await import('@/app')
  return app.request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      origin,
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify(body),
  })
}

describe('provider search endpoint', () => {
  it('requires a session', async () => {
    mockSession(false)
    expect((await request({ provider: 'spotify', q: 'night' })).status).toBe(
      401,
    )
    expect(search).not.toHaveBeenCalled()
  })

  it('refuses an untrusted origin', async () => {
    mockSession(true)
    expect(
      (
        await request(
          { provider: 'spotify', q: 'night' },
          'https://untrusted.invalid',
        )
      ).status,
    ).toBe(403)
    expect(search).not.toHaveBeenCalled()
  })

  it('rejects short text, an unknown provider, scope or field', async () => {
    mockSession(true)
    const invalid: unknown[] = [
      { provider: 'spotify', q: 'n' },
      { provider: 'spotify', q: ' n ' },
      { provider: 'spotify', q: 'x'.repeat(201) },
      { provider: 'tidal', q: 'night' },
      { provider: 'spotify', q: 'night', libraryScope: 'outside' },
      { provider: 'spotify', q: 'night', market: 'AU' },
      { q: 'night' },
    ]
    for (const body of invalid)
      expect((await request(body)).status, JSON.stringify(body)).toBe(422)
    expect(search).not.toHaveBeenCalled()
  })

  it('passes the parsed body and the signed-in user to the service', async () => {
    mockSession(true)
    const answer = {
      provider: 'spotify',
      query: 'night signal',
      status: 'ok',
      retryAt: null,
      cached: false,
      results: [
        {
          kind: 'artist',
          id: 'Artist0000000000000000',
          title: 'Night Signal',
          url: 'https://open.spotify.com/artist/Artist0000000000000000',
          artworkUrl: null,
        },
      ],
    }
    search.mockResolvedValue(answer)
    const response = await request({ provider: 'spotify', q: ' night signal ' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: answer })
    expect(search).toHaveBeenCalledExactlyOnceWith(
      { provider: 'spotify', q: 'night signal', libraryScope: 'library' },
      'fixture-user',
    )
  })
})

describe('opening a provider search result', () => {
  const path = '/api/v1/search/provider/open'
  const input = {
    kind: 'artist',
    snapshotId: 'fixture-search',
    spotifyId: 'Artist0000000000000000',
  }

  it('requires an owner browser session', async () => {
    mockSession(false)
    expect((await request(input, trustedOrigin, path)).status).toBe(401)
    authenticateApiKey.mockResolvedValueOnce({
      status: 'valid',
      id: 'fixture-key',
      user: { id: 'fixture-user' },
    })
    expect(
      (await request(input, trustedOrigin, path, 'Bearer fixture')).status,
    ).toBe(403)
    expect(open).not.toHaveBeenCalled()
  })

  it('requires a trusted origin and validates the kind, snapshot and Spotify ID', async () => {
    mockSession(true)
    expect(
      (await request(input, 'https://untrusted.invalid', path)).status,
    ).toBe(403)
    for (const malformed of [
      { ...input, kind: 'track' },
      { ...input, snapshotId: '' },
      { ...input, spotifyId: 'short' },
      { ...input, title: 'Unverified' },
    ])
      expect((await request(malformed, trustedOrigin, path)).status).toBe(422)
    expect(open).not.toHaveBeenCalled()
  })

  it('uses the requested identifiers and the signed-in owner', async () => {
    mockSession(true)
    const result = { kind: 'artist', id: 'catalog-artist-fixture' }
    open.mockResolvedValueOnce(result)
    const response = await request(input, trustedOrigin, path)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: result })
    expect(open).toHaveBeenCalledExactlyOnceWith(input, 'fixture-user')
  })
})
