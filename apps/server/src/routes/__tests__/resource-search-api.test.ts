import { afterEach, describe, expect, it, vi } from 'vitest'

const search = vi.fn()
const database = { fixture: true }
function mockSession(authenticated: boolean) {
  vi.doMock('@/env', () => ({
    env: { TRUSTED_ORIGINS: ['http://localhost:3000'], NODE_ENV: 'test' },
  }))
  vi.doMock('@/lib/db', () => ({ db: database }))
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
  vi.doMock('@/services/resource-search', () => ({ searchResources: search }))
}
afterEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
})

async function request(query: Record<string, string>) {
  const { default: app } = await import('@/app')
  return app.request(`/api/v1/search?${new URLSearchParams(query)}`)
}

describe('resource search endpoint', () => {
  it('requires a session', async () => {
    mockSession(false)
    expect((await request({ q: 'example' })).status).toBe(401)
    expect(search).not.toHaveBeenCalled()
  })

  it('rejects an unknown scope or kind and out-of-range paging', async () => {
    mockSession(true)
    const invalid: Record<string, string>[] = [
      { q: 'example', libraryScope: 'outside' },
      { q: 'example', kind: 'tag' },
      { q: 'example', kind: 'album', limit: '0' },
      { q: 'example', kind: 'album', offset: '-1' },
      { q: 'x'.repeat(201) },
    ]
    for (const query of invalid)
      expect((await request(query)).status, JSON.stringify(query)).toBe(422)
    expect(search).not.toHaveBeenCalled()
  })

  it('passes the parsed query to the service and returns its answer', async () => {
    mockSession(true)
    const answer = {
      query: 'example',
      libraryScope: 'all',
      groups: [{ kind: 'track', total: 60, outsideTotal: 12, results: [] }],
      indexing: false,
    }
    search.mockResolvedValue(answer)
    const response = await request({
      q: '  example ',
      libraryScope: 'all',
      kind: 'track',
      limit: '20',
      offset: '40',
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: answer })
    expect(search).toHaveBeenCalledWith(database, {
      q: 'example',
      libraryScope: 'all',
      kind: 'track',
      limit: 20,
      offset: 40,
    })
  })

  it('defaults to the library scope', async () => {
    mockSession(true)
    search.mockResolvedValue({
      query: '',
      libraryScope: 'library',
      groups: [],
      indexing: false,
    })
    expect((await request({})).status).toBe(200)
    expect(search).toHaveBeenCalledWith(database, {
      q: '',
      libraryScope: 'library',
      limit: 50,
      offset: 0,
    })
  })
})
