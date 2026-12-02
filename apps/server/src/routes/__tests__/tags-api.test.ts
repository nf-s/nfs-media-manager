import { afterEach, describe, expect, it, vi } from 'vitest'

const listTags = vi.fn()
const mergeTags = vi.fn()
const getTagProvenance = vi.fn()
const getItemTagProvenance = vi.fn()
const getTagDetail = vi.fn()
const setTagVisibility = vi.fn()
const getTagHierarchy = vi.fn()
const setTagParents = vi.fn()
const createTag = vi.fn()

async function loadApp() {
  const { default: tags } = await import('@/routes/tags')
  const { createOpenAPIApp } = await import('@/lib/openapi')
  const { ServerError } = await import('@/lib/error')
  const app = createOpenAPIApp({ strict: false }).route('/api/v1/tags', tags)
  app.onError((error, context) => {
    if (error instanceof ServerError)
      return context.json(error.response, error.response.statusCode)
    throw error
  })
  return app
}

function mockAppSession(authenticated: boolean) {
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
                  id: 'user-1',
                  email: 'admin@example.com',
                  name: 'Admin',
                },
                session: { id: 'session-1', userId: 'user-1' },
              }
            : null,
        ),
      },
      handler: vi.fn(),
    },
  }))
  vi.doMock('@/services/tags', () => ({
    listTags,
    mergeTags,
    getTagProvenance,
    getTagDetail,
    setTagVisibility,
  }))
  vi.doMock('@/services/item-tag-provenance', () => ({ getItemTagProvenance }))
  vi.doMock('@/services/tag-hierarchy', () => ({
    getTagHierarchy,
    setTagParents,
    createTag,
  }))
}

function post(body: unknown) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

describe('tag administration API', () => {
  afterEach(() => {
    vi.resetModules()
    vi.resetAllMocks()
  })

  it('requires authentication for listing and merging', async () => {
    mockAppSession(false)
    const app = await loadApp()
    expect((await app.request('/api/v1/tags')).status).toBe(401)
    expect((await app.request('/api/v1/tags/tag-id')).status).toBe(401)
    expect(
      (
        await app.request('/api/v1/tags/visibility', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mediaType: 'film',
            tagIds: ['a'],
            hidden: true,
          }),
        })
      ).status,
    ).toBe(401)
    expect(
      (await app.request('/api/v1/tags/provenance?mediaId=film&name=history'))
        .status,
    ).toBe(401)
    expect(
      (
        await app.request('/api/v1/tags/merge', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mediaType: 'film',
            sourceIds: ['a'],
            targetId: 'b',
          }),
        })
      ).status,
    ).toBe(401)
    expect(listTags).not.toHaveBeenCalled()
    expect(mergeTags).not.toHaveBeenCalled()
    expect(getTagProvenance).not.toHaveBeenCalled()
    expect(
      (
        await app.request(
          '/api/v1/tags/item-provenance?resourceType=artist&resourceId=artist-1&name=Ambient',
        )
      ).status,
    ).toBe(401)
    expect(getItemTagProvenance).not.toHaveBeenCalled()
    expect(getTagDetail).not.toHaveBeenCalled()
    expect(setTagVisibility).not.toHaveBeenCalled()
  })

  it('requires authentication for the hierarchy and its changes', async () => {
    mockAppSession(false)
    const app = await loadApp()
    expect(
      (await app.request('/api/v1/tags/hierarchy?mediaType=album')).status,
    ).toBe(401)
    expect(
      (
        await app.request(
          '/api/v1/tags/parents',
          post({
            mediaType: 'album',
            tagIds: ['a'],
            parentIds: ['b'],
            mode: 'add',
          }),
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await app.request(
          '/api/v1/tags',
          post({ mediaType: 'album', name: 'Genres' }),
        )
      ).status,
    ).toBe(401)
    expect(getTagHierarchy).not.toHaveBeenCalled()
    expect(setTagParents).not.toHaveBeenCalled()
    expect(createTag).not.toHaveBeenCalled()
  })

  it('serves the hierarchy and validates parent changes and new tags', async () => {
    mockAppSession(true)
    const app = await loadApp()
    const tree = {
      mediaType: 'album',
      nodes: [
        {
          id: 'rock',
          name: 'Rock',
          hidden: false,
          mediaCount: 2,
          totalCount: 5,
          parentIds: [],
        },
      ],
      unplacedCount: 3,
    }
    getTagHierarchy.mockResolvedValue(tree)
    const response = await app.request('/api/v1/tags/hierarchy?mediaType=album')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: tree })
    expect(getTagHierarchy).toHaveBeenCalledExactlyOnceWith({
      mediaType: 'album',
    })
    expect(
      (await app.request('/api/v1/tags/hierarchy?mediaType=music')).status,
    ).toBe(422)
    getTagHierarchy.mockClear()
    expect(
      (
        await app.request(
          '/api/v1/tags/hierarchy?mediaType=film&withItems=true',
        )
      ).status,
    ).toBe(200)
    expect(getTagHierarchy).toHaveBeenCalledExactlyOnceWith({
      mediaType: 'film',
      withItems: 'true',
    })
    expect(
      (
        await app.request(
          '/api/v1/tags/hierarchy?mediaType=album&withItems=yes',
        )
      ).status,
    ).toBe(422)

    setTagParents.mockResolvedValue({ updated: 2 })
    const change = {
      mediaType: 'album',
      tagIds: ['a', 'b'],
      parentIds: ['rock'],
      mode: 'replace',
    }
    expect(
      (await app.request('/api/v1/tags/parents', post(change))).status,
    ).toBe(200)
    expect(setTagParents).toHaveBeenCalledExactlyOnceWith(change)
    // No parents with replace makes the tags top-level.
    expect(
      (
        await app.request(
          '/api/v1/tags/parents',
          post({ ...change, parentIds: [] }),
        )
      ).status,
    ).toBe(200)
    setTagParents.mockClear()
    for (const invalid of [
      { ...change, mode: 'add', parentIds: [] },
      { ...change, parentIds: ['a'] },
      { ...change, tagIds: [] },
      { ...change, tagIds: ['a', 'a'] },
      { ...change, mode: 'move' },
      { ...change, mediaType: 'track' },
    ])
      expect(
        (await app.request('/api/v1/tags/parents', post(invalid))).status,
      ).toBe(422)
    expect(setTagParents).not.toHaveBeenCalled()

    createTag.mockResolvedValue({ id: 'genres', name: 'Genres' })
    expect(
      (
        await app.request(
          '/api/v1/tags',
          post({ mediaType: 'album', name: 'Genres' }),
        )
      ).status,
    ).toBe(200)
    expect(createTag).toHaveBeenCalledExactlyOnceWith({
      mediaType: 'album',
      name: 'Genres',
      parentIds: [],
    })
    createTag.mockClear()
    for (const invalid of [
      { mediaType: 'album', name: '   ' },
      { mediaType: 'album', name: 'x'.repeat(201) },
      { mediaType: 'album' },
    ])
      expect((await app.request('/api/v1/tags', post(invalid))).status).toBe(
        422,
      )
    expect(createTag).not.toHaveBeenCalled()
  })

  it('validates and forwards pagination/search and returns bounded provenance', async () => {
    mockAppSession(true)
    const app = await loadApp()
    const page = {
      items: [
        {
          id: 'a',
          name: 'history of spain',
          kind: 'keyword',
          mediaCount: 2,
          sourceCount: 1,
          sources: [
            {
              provider: 'mdblist',
              source: 'imdb',
              rawName: 'imdb.history-of-spain',
              kind: 'keyword',
            },
          ],
        },
      ],
      totalCount: 1,
      pageCount: 1,
      page: 1,
      size: 25,
    }
    listTags.mockResolvedValue(page)
    const response = await app.request(
      '/api/v1/tags?q=imdb.history-of-spain&page=1&size=25',
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: page })
    expect(listTags).toHaveBeenCalledWith({
      mediaType: 'film',
      q: 'imdb.history-of-spain',
      visibility: 'visible',
      placement: 'any',
      page: 1,
      size: 25,
      sortBy: 'name',
      direction: 'asc',
    })
    listTags.mockClear()
    for (const query of [
      'mediaType=music',
      'size=101',
      'page=0',
      'size=bad',
      'visibility=invalid',
      'sortBy=unknown',
      'direction=reverse',
      `q=${'x'.repeat(201)}`,
    ])
      expect((await app.request(`/api/v1/tags?${query}`)).status).toBe(422)
    expect(listTags).not.toHaveBeenCalled()
  })

  it('forwards explicit tag sorting alongside scope and pagination', async () => {
    mockAppSession(true)
    const app = await loadApp()
    listTags.mockResolvedValue({ items: [], totalCount: 0, pageCount: 0 })
    expect(
      (
        await app.request(
          '/api/v1/tags?mediaType=album&page=2&size=10&sortBy=mediaCount&direction=desc',
        )
      ).status,
    ).toBe(200)
    expect(listTags).toHaveBeenCalledExactlyOnceWith({
      mediaType: 'album',
      page: 2,
      size: 10,
      visibility: 'visible',
      placement: 'any',
      sortBy: 'mediaCount',
      direction: 'desc',
    })
  })

  it('forwards hidden lists, ID detail pagination and validated reversible visibility changes', async () => {
    mockAppSession(true)
    const app = await loadApp()
    listTags.mockResolvedValue({
      items: [],
      totalCount: 0,
      page: 1,
      size: 25,
      pageCount: 0,
    })
    expect((await app.request('/api/v1/tags?visibility=hidden')).status).toBe(
      200,
    )
    expect(listTags).toHaveBeenCalledWith({
      mediaType: 'film',
      page: 1,
      size: 25,
      visibility: 'hidden',
      placement: 'any',
      sortBy: 'name',
      direction: 'asc',
    })
    getTagDetail.mockResolvedValue({
      tag: { id: 'a', hidden: true },
      aliases: [],
      provenance: { items: [] },
    })
    expect(
      (await app.request('/api/v1/tags/a?mediaType=album&page=2&size=10'))
        .status,
    ).toBe(200)
    expect(getTagDetail).toHaveBeenCalledWith('a', {
      mediaType: 'album',
      page: 2,
      size: 10,
    })
    getTagDetail.mockClear()
    expect((await app.request('/api/v1/tags/a?size=101')).status).toBe(422)
    expect(getTagDetail).not.toHaveBeenCalled()
    const request = (body: unknown) =>
      app.request('/api/v1/tags/visibility', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    for (const body of [
      { mediaType: 'film', tagIds: [], hidden: true },
      { mediaType: 'film', tagIds: ['a', 'a'], hidden: true },
      { mediaType: 'film', tagIds: ['a'], hidden: 'false' },
    ])
      expect((await request(body)).status).toBe(422)
    expect(setTagVisibility).not.toHaveBeenCalled()
    for (const hidden of [true, false]) {
      setTagVisibility.mockResolvedValue({ updated: 1, hidden })
      const response = await request({
        mediaType: 'film',
        tagIds: ['a'],
        hidden,
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        data: { updated: 1, hidden },
      })
      expect(setTagVisibility).toHaveBeenLastCalledWith({
        mediaType: 'film',
        tagIds: ['a'],
        hidden,
      })
    }
    const { ServerError: AppServerError } = await import('@/lib/error')
    for (const statusCode of [404, 409]) {
      setTagVisibility.mockRejectedValue(
        new AppServerError({
          statusCode: statusCode === 404 ? 404 : 409,
          message: 'Tag unavailable',
        }),
      )
      expect(
        (await request({ mediaType: 'film', tagIds: ['a'], hidden: true }))
          .status,
      ).toBe(statusCode)
    }
  })

  it('validates exact item/tag provenance queries and forwards all source pages', async () => {
    mockAppSession(true)
    const app = await loadApp()
    const data = { items: [], totalCount: 0, page: 2, size: 25, pageCount: 0 }
    getTagProvenance.mockResolvedValue(data)
    const response = await app.request(
      '/api/v1/tags/provenance?mediaId=film-1&name=History%20of%20Spain&page=2',
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data })
    expect(getTagProvenance).toHaveBeenCalledWith({
      mediaId: 'film-1',
      name: 'History of Spain',
      page: 2,
      size: 25,
    })
    expect(
      (
        await app.request(
          '/api/v1/tags/provenance?mediaType=album&name=History&page=3',
        )
      ).status,
    ).toBe(200)
    expect(getTagProvenance).toHaveBeenLastCalledWith({
      mediaType: 'album',
      name: 'History',
      page: 3,
      size: 25,
    })
    getTagProvenance.mockClear()
    for (const query of [
      'name=History',
      'mediaType=music&name=History',
      'mediaId=film',
      'mediaId=&name=History',
      'mediaId=film&name=',
      'mediaId=film&name=History&size=101',
    ])
      expect(
        (await app.request(`/api/v1/tags/provenance?${query}`)).status,
      ).toBe(422)
    expect(getTagProvenance).not.toHaveBeenCalled()
  })

  it('validates and forwards paginated provenance for a displayed item tag', async () => {
    mockAppSession(true)
    const app = await loadApp()
    const data = {
      items: [],
      totalCount: 0,
      page: 2,
      size: 25,
      pageCount: 0,
      originType: 'album',
      reason: 'linked-album',
      linkedAlbum: { id: 'album-1', title: 'Fixture album' },
    }
    getItemTagProvenance.mockResolvedValue(data)
    const response = await app.request(
      '/api/v1/tags/item-provenance?resourceType=track&resourceId=track-1&name=Ambient&page=2',
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data })
    expect(getItemTagProvenance).toHaveBeenCalledWith({
      resourceType: 'track',
      resourceId: 'track-1',
      name: 'Ambient',
      page: 2,
      size: 25,
    })
    getItemTagProvenance.mockClear()
    for (const query of [
      'resourceType=playlist&resourceId=fixture&name=Ambient',
      'resourceType=album&name=Ambient',
      'resourceId=fixture&name=Ambient',
      'resourceType=film&resourceId=fixture&name=Ambient&size=101',
    ]) {
      expect(
        (await app.request(`/api/v1/tags/item-provenance?${query}`)).status,
      ).toBe(422)
    }
    expect(getItemTagProvenance).not.toHaveBeenCalled()
  })

  it('rejects empty, duplicate, self and oversized selections before calling the service', async () => {
    mockAppSession(true)
    const app = await loadApp()
    for (const body of [
      {},
      { mediaType: 'film', sourceIds: [], targetId: 'b' },
      { mediaType: 'film', sourceIds: ['a', 'a'], targetId: 'b' },
      { mediaType: 'film', sourceIds: ['a'], targetId: 'a' },
      { mediaType: 'film', sourceIds: [''], targetId: 'b' },
      {
        sourceIds: Array.from({ length: 101 }, (_, index) => String(index)),
        targetId: 'b',
      },
    ])
      expect(
        (
          await app.request('/api/v1/tags/merge', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        ).status,
      ).toBe(422)
    expect(mergeTags).not.toHaveBeenCalled()
  })

  it('uses the authenticated actor and reports domain failures without hiding them', async () => {
    mockAppSession(true)
    const app = await loadApp()
    mergeTags.mockResolvedValue({ merged: 1, targetId: 'b' })
    const request = () =>
      app.request('/api/v1/tags/merge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mediaType: 'film',
          sourceIds: ['a'],
          targetId: 'b',
          userId: 'forged',
        }),
      })
    const response = await request()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      data: { merged: 1, targetId: 'b' },
    })
    expect(mergeTags).toHaveBeenCalledWith(
      { mediaType: 'film', sourceIds: ['a'], targetId: 'b' },
      'user-1',
    )
    const { ServerError: AppServerError } = await import('@/lib/error')
    for (const statusCode of [404, 409]) {
      mergeTags.mockRejectedValue(
        new AppServerError({
          statusCode: statusCode === 404 ? 404 : 409,
          message: 'Tag cannot be merged',
        }),
      )
      expect((await request()).status).toBe(statusCode)
    }
  })
})
