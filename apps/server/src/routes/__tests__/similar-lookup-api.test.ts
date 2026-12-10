import { afterEach, describe, expect, it, vi } from 'vitest'

const plan = vi.fn()
const lookUp = vi.fn()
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
  vi.doMock('@/services/similar-lookup', () => ({
    planSimilarLookup: plan,
    lookUpSimilarRows: lookUp,
  }))
}
afterEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
})

const origin = 'http://localhost:3000'
const rows = [
  { provider: 'tidal', key: '940101' },
  { provider: 'lastfm', key: 'hop band/hop song' },
]
const counts = { rows: 2, skipped: 0, sonovault: 1, spotify: 1, spotifyMax: 2 }

async function post(path: string, body: unknown, from?: string) {
  const { default: app } = await import('@/app')
  return app.request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(from ? { origin: from } : {}),
    },
    body: JSON.stringify(body),
  })
}

describe('SIMILAR-24: Match on Explore rows', () => {
  it('requires a session and a same-origin request', async () => {
    mockSession(false)
    expect(
      (
        await post(
          '/api/v1/tidal/similar/tracks/seed-track/lookup',
          { rows },
          origin,
        )
      ).status,
    ).toBe(401)
    vi.resetModules()
    mockSession(true)
    expect(
      (
        await post(
          '/api/v1/tidal/similar/tracks/seed-track/lookup/plan',
          { rows },
          'https://untrusted.example',
        )
      ).status,
    ).toBe(403)
    expect(plan).not.toHaveBeenCalled()
    expect(lookUp).not.toHaveBeenCalled()
  })

  it('refuses no rows, too many rows, a repeated row and unknown fields', async () => {
    mockSession(true)
    // Loaded after the app, which extends zod for OpenAPI first.
    const { SIMILAR_LOOKUP_ROW_LIMIT } = await import('@repo/schemas/tidal')
    const many = Array.from(
      { length: SIMILAR_LOOKUP_ROW_LIMIT + 1 },
      (_, index) => ({ provider: 'tidal', key: String(900000 + index) }),
    )
    for (const body of [
      { rows: [] },
      { rows: many },
      { rows: [rows[0], rows[1], rows[0]] },
      { rows: [{ provider: 'spotify', key: 'x' }] },
      { rows, extra: true },
    ])
      for (const path of [
        '/api/v1/tidal/similar/tracks/seed-track/lookup',
        '/api/v1/tidal/similar/tracks/seed-track/lookup/plan',
      ])
        expect((await post(path, body, origin)).status).toBe(422)
    expect(plan).not.toHaveBeenCalled()
    expect(lookUp).not.toHaveBeenCalled()
  })

  it('answers the plan and the click from the service', async () => {
    mockSession(true)
    plan.mockResolvedValue(counts)
    const planned = await post(
      '/api/v1/tidal/similar/tracks/seed-track/lookup/plan',
      { rows },
      origin,
    )
    expect(planned.status).toBe(200)
    expect(plan).toHaveBeenCalledWith({ id: 'seed-track', rows })
    expect(await planned.json()).toMatchObject({ data: counts })
    expect(lookUp).not.toHaveBeenCalled()

    const result = { ...counts, jobs: [], refused: null }
    lookUp.mockResolvedValue(result)
    const clicked = await post(
      '/api/v1/tidal/similar/tracks/seed-track/lookup',
      { rows },
      origin,
    )
    expect(clicked.status).toBe(200)
    expect(lookUp).toHaveBeenCalledWith('fixture-user', {
      id: 'seed-track',
      rows,
    })
    expect(await clicked.json()).toMatchObject({ data: result })
  })
})
