import { afterEach, describe, expect, it, vi } from 'vitest'

const search = vi.fn()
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
}
afterEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
})

async function request(body: unknown, origin = trustedOrigin) {
  const { default: app } = await import('@/app')
  return app.request('/api/v1/search/provider', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin },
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
