import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  list: vi.fn(),
  report: vi.fn(),
}))
vi.mock('@/env', () => ({
  env: {
    TRUSTED_ORIGINS: ['http://localhost:3001'],
    APP_URL: 'http://localhost:3001',
  },
}))
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: mocks.session } } }))
vi.mock('@/services/match-decisions', () => ({
  listMatchDecisions: mocks.list,
  matchDecisionReport: mocks.report,
}))
import matchDecisions from '../match-decisions'

const page = { page: 1, size: 24, totalCount: 0, pageCount: 0, items: [] }

describe('match decisions API', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.session.mockResolvedValue({
      user: { id: 'owner', email: 'owner@example.com', role: 'admin' },
      session: { id: 'session', userId: 'owner' },
    })
    mocks.list.mockResolvedValue(page)
  })

  it('authenticates the pattern report and passes only validated filters', async () => {
    mocks.report.mockResolvedValue(page)
    expect((await matchDecisions.request('/report?size=101')).status).toBe(422)
    expect(mocks.report).not.toHaveBeenCalled()
    const res = await matchDecisions.request(
      '/report?provider=tmdb&reason=title-mismatch',
    )
    expect(res.status).toBe(200)
    expect(mocks.report).toHaveBeenCalledWith({
      provider: 'tmdb',
      reason: 'title-mismatch',
      page: 1,
      size: 24,
    })
    mocks.session.mockResolvedValue(null)
    expect((await matchDecisions.request('/report')).status).toBe(401)
    expect(mocks.report).toHaveBeenCalledTimes(1)
  })

  it('requires an authenticated owner', async () => {
    mocks.session.mockResolvedValue(null)
    expect((await matchDecisions.request('/')).status).toBe(401)
    expect(mocks.list).not.toHaveBeenCalled()
  })

  it('validates filters before calling the service', async () => {
    for (const query of [
      'action=merge',
      'origin=guess',
      'subjectKind=playlist',
      'subjectId=album-1',
      'from=yesterday',
      'to=2026-13-01',
      'size=101',
      'page=0',
      'provider=',
      'unknown=1',
    ])
      expect((await matchDecisions.request(`/?${query}`)).status).toBe(422)
    expect(mocks.list).not.toHaveBeenCalled()
  })

  it('lists with the parsed filters', async () => {
    const response = await matchDecisions.request(
      '/?provider=discogs&step=album-lookup&reason=title-mismatch&action=choose-candidate&origin=job-candidates&subjectKind=album&subjectId=album-1&from=2026-05-01&to=2026-05-31T12:00:00Z&page=2&size=10',
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ statusCode: 200, data: page })
    expect(mocks.list).toHaveBeenCalledWith({
      provider: 'discogs',
      step: 'album-lookup',
      reason: 'title-mismatch',
      action: 'choose-candidate',
      origin: 'job-candidates',
      subjectKind: 'album',
      subjectId: 'album-1',
      from: '2026-05-01',
      to: '2026-05-31T12:00:00Z',
      page: 2,
      size: 10,
    })
    expect((await matchDecisions.request('/')).status).toBe(200)
    expect(mocks.list).toHaveBeenLastCalledWith({ page: 1, size: 24 })
  })
})
