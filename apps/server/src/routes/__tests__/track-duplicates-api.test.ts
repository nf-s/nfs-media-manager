import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  layout: vi.fn(),
  review: vi.fn(),
  check: vi.fn(),
}))
vi.mock('@/env', () => ({
  env: {
    TRUSTED_ORIGINS: ['http://localhost:3001'],
    NODE_ENV: 'test',
    OWNER_EMAIL: 'owner@example.com',
  },
}))
vi.mock('@/lib/db', () => ({ db: {} }))
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: mocks.session } } }))
vi.mock('@/services/track-duplicates', () => ({
  checkTrackDuplicateRecording: mocks.check,
  countTrackDuplicateGroups: vi.fn(),
  keepTracksSeparate: vi.fn(),
  listTrackDuplicates: vi.fn(),
  readDuplicateReview: mocks.review,
  readTrackDuplicateLayout: mocks.layout,
}))
import { ServerError } from '@/lib/error'
import { trackDuplicates } from '../track-duplicates'

const app = new Hono()
app.route('/', trackDuplicates)
app.onError((error, c) =>
  error instanceof ServerError
    ? c.json(error.response, error.response.statusCode)
    : c.json({ message: 'Failed' }, 500),
)

describe('track duplicates API', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('Live requests forbidden')
      }),
    )
    mocks.session.mockResolvedValue({
      user: { id: 'user-1', email: 'owner@example.com', role: 'admin' },
      session: { id: 'session-1', userId: 'user-1' },
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('documents the review endpoint and its evidence schema', () => {
    const document = trackDuplicates.getOpenAPI31Document({
      openapi: '3.1.0',
      info: { title: 'Fixture', version: '1.0.0' },
    })
    expect(
      document.paths?.['/duplicates/review']?.get?.responses?.['200'],
    ).toBeDefined()
    expect(document.components?.schemas?.JsonValue).toBeDefined()
  })

  it('requires authentication and validates review filters and pagination', async () => {
    mocks.session.mockResolvedValueOnce(null)
    expect((await app.request('/duplicates/review')).status).toBe(401)
    for (const query of [
      'kind=film',
      'decision=deferred',
      'confidence=unknown',
      'size=101',
      'page=0',
      `q=${'x'.repeat(201)}`,
    ]) {
      expect((await app.request(`/duplicates/review?${query}`)).status).toBe(
        422,
      )
    }
    expect(mocks.review).not.toHaveBeenCalled()

    const page = {
      review: null,
      items: [],
      page: 1,
      size: 25,
      totalCount: 0,
      pageCount: 0,
    }
    mocks.review.mockResolvedValue(page)
    const response = await app.request('/duplicates/review')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: page })
    expect(mocks.review).toHaveBeenLastCalledWith({ page: 1, size: 25 })

    const filtered = await app.request(
      '/duplicates/review?kind=album&decision=held&confidence=medium&page=2&size=10&q=%20Fixture%20',
    )
    expect(filtered.status).toBe(200)
    expect(mocks.review).toHaveBeenLastCalledWith({
      kind: 'album',
      decision: 'held',
      confidence: 'medium',
      page: 2,
      size: 10,
      q: 'Fixture',
    })
  })

  it('reads the layout for the Matches query of the owner', async () => {
    mocks.session.mockResolvedValueOnce(null)
    expect((await app.request('/duplicates/layout')).status).toBe(401)
    for (const query of ['size=101', 'playability=fixture', 'view=fixture'])
      expect((await app.request(`/duplicates/layout?${query}`)).status).toBe(
        422,
      )
    expect(mocks.layout).not.toHaveBeenCalled()

    const layout = { totalRows: 0, groups: [] }
    mocks.layout.mockResolvedValueOnce(layout)
    const filters = [{ field: 'title', value: 'Fixture', mode: 'exclude' }]
    const params = new URLSearchParams({
      q: 'fixture',
      sortBy: 'creator',
      playability: 'direct',
      view: 'providers',
      limitResults: '40',
      filters: JSON.stringify(filters),
    })
    const response = await app.request(`/duplicates/layout?${params}`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: layout })
    expect(mocks.layout).toHaveBeenCalledWith(
      expect.objectContaining({
        q: 'fixture',
        sortBy: 'creator',
        playability: 'direct',
        view: 'providers',
        limitResults: 40,
        filters,
      }),
      'user-1',
    )
  })

  it('only checks a valid pair on an explicit authenticated request', async () => {
    const input = { groupId: 'group-a', trackIds: ['track-a', 'track-b'] }
    const compare = (body: unknown, origin = 'http://localhost:3001') =>
      app.request('/duplicates/musicbrainz', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify(body),
      })

    mocks.session.mockResolvedValueOnce(null)
    expect((await compare(input)).status).toBe(401)
    expect((await compare(input, 'https://untrusted.example')).status).toBe(403)
    expect(
      (await compare({ ...input, trackIds: ['track-a', 'track-a'] })).status,
    ).toBe(422)
    expect((await compare({ ...input, trackIds: ['track-a'] })).status).toBe(
      422,
    )
    expect(mocks.check).not.toHaveBeenCalled()

    const result = {
      relation: 'unresolved',
      tracks: input.trackIds.map((id) => ({
        id,
        title: 'Fixture track',
        by: 'Fixture artist',
        evidence: null,
      })),
    }
    mocks.check.mockResolvedValueOnce(result)
    const response = await compare(input)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: result })
    expect(mocks.check).toHaveBeenCalledExactlyOnceWith(input)
  })
})
