import '@hono/zod-openapi'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createMcpCatalog } from '../mcp-catalog'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
}))

vi.mock('@/env', () => ({
  env: {
    NODE_ENV: 'test',
    APP_URL: 'http://localhost:3000',
    OWNER_EMAIL: 'owner@example.com',
    OWNER_USER_ID: '',
    TRUSTED_ORIGINS: ['http://localhost:3000'],
  },
}))
vi.mock('@/lib/db', () => ({ db: {} }))
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: mocks.getSession }, handler: vi.fn() },
}))

const response = {
  description: 'Stored album',
  content: {
    'application/json': { schema: { $ref: '#/components/schemas/Album' } },
  },
}
const success = { responses: { 200: response } }
const document = {
  security: [{ ownerSession: [] }, { bearerAuth: [] }],
  paths: {
    '/api/v1/albums/{id}': {
      parameters: [
        { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
      ],
      get: { ...success, summary: 'Album by id' },
      patch: {
        ...success,
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object' } } },
        },
      },
    },
    '/api/v1/albums/browse-page': {
      get: {
        summary: 'Browse albums',
        parameters: [
          { in: 'query', name: 'filters' },
          { in: 'query', name: 'size' },
        ],
        ...success,
      },
    },
    '/api/v1/user/api-keys': {
      get: { ...success, security: [{ ownerSession: [] }] },
    },
    '/api/v1/device/pairings/exchange': { post: { ...success, security: [] } },
    '/api/v1/device/changes': { get: success },
    '/api/v1/sonos/rooms': { get: success },
    '/api/v1/tidal/similar/{kind}/{id}': { get: success },
    '/api/v1/spotify/callback': {
      get: { security: [], responses: { 302: {} } },
    },
    '/api/v1/ratings/ranking': { post: success },
  },
  components: {
    schemas: {
      Album: { properties: { title: { $ref: '#/components/schemas/Title' } } },
      Title: { type: 'string' },
      Unrelated: { type: 'boolean' },
    },
  },
}
const runtime = [
  { method: 'GET', path: '/api/v1/doc' },
  { method: 'GET', path: '/api/v1/scalar' },
  { method: 'GET', path: '/api/v1/undocumented/:id' },
  { method: 'GET', path: '/api/v1/cloud/providers/:provider/local-worker' },
  { method: 'POST', path: '/api/v1/cloud/providers/:provider/dispatch' },
  { method: 'POST', path: '/api/auth/sign-in/email' },
  { method: 'ALL', path: '/api/v1/*' },
]

const origin = 'https://media.example'
const catalog = createMcpCatalog(document, runtime)
const dispatch = vi.fn<(request: Request) => Promise<Response>>()

function call(name: string, args?: unknown) {
  return catalog.call(name, args, dispatch, origin)
}

beforeEach(() => {
  dispatch.mockReset()
  dispatch.mockImplementation(async () =>
    Response.json({ data: ['Synthetic album'] }),
  )
})

describe('MCP API catalog', () => {
  it('provides stable tools, a paginated catalog and scoped schema references', async () => {
    expect(catalog.tools.map(({ name }) => name)).toEqual([
      'operations_search',
      'operations_describe',
      'api_read',
      'api_write',
      'usage_guide',
    ])
    expect(
      (await call('operations_search', { section: 'albums', size: 1 }))
        .structuredContent,
    ).toMatchObject({ total: 3, page: 1, nextPage: 2 })
    expect(
      (await call('operations_search', { section: 'albums', page: 3, size: 1 }))
        .structuredContent,
    ).toMatchObject({ total: 3, page: 3, nextPage: null })
    expect(
      (
        await call('operations_search', {
          query: 'browse albums',
          method: 'GET',
          effect: 'read',
        })
      ).structuredContent,
    ).toMatchObject({
      operations: [{ id: 'GET /api/v1/albums/browse-page', callable: true }],
    })
    const description = await call('operations_describe', {
      id: 'GET /api/v1/albums/{id}',
    })
    expect(description.structuredContent).toMatchObject({
      operation: { parameters: [{ in: 'path', name: 'id', required: true }] },
      components: {
        schemas: {
          Album: document.components.schemas.Album,
          Title: document.components.schemas.Title,
        },
      },
    })
    expect(JSON.stringify(description.structuredContent)).not.toContain(
      'Unrelated',
    )
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('routes only known operations and accepts only documented parameters', async () => {
    expect(
      (
        await call('api_read', {
          id: 'GET /api/v1/albums/{id}',
          pathParams: { id: 'demo?sort=bad#top' },
        })
      ).structuredContent,
    ).toEqual({
      status: 200,
      body: { data: ['Synthetic album'] },
    })
    const first = dispatch.mock.calls[0]?.[0]
    expect(first?.url).toBe(`${origin}/api/v1/albums/demo%3Fsort%3Dbad%23top`)
    expect(first?.redirect).toBe('manual')
    expect(first?.headers.get('accept')).toBe('application/json')
    await call('api_read', {
      id: 'GET /api/v1/albums/browse-page',
      query: {
        filters: [{ field: 'artist', value: 'Example & Band' }],
        size: 4,
      },
    })
    const second = new URL(dispatch.mock.calls[1]?.[0].url ?? '')
    expect(second.searchParams.get('filters')).toBe(
      '[{"field":"artist","value":"Example & Band"}]',
    )
    expect(second.searchParams.get('size')).toBe('4')
    const body = { title: 'Updated synthetic album' }
    await call('api_write', {
      id: 'PATCH /api/v1/albums/{id}',
      pathParams: { id: 'demo' },
      body,
    })
    const third = dispatch.mock.calls[2]?.[0]
    expect(third?.method).toBe('PATCH')
    expect(third?.headers.get('content-type')).toBe('application/json')
    expect(await third?.json()).toEqual(body)

    for (const id of [
      '..',
      '../user/api-keys',
      '%2e%2e',
      'a%2fb',
      'a\\b',
      'browse-page',
    ]) {
      expect(
        (
          await call('api_read', {
            id: 'GET /api/v1/albums/{id}',
            pathParams: { id },
          })
        ).isError,
      ).toBe(true)
    }
    for (const extra of [
      { method: 'POST' },
      { headers: { authorization: 'x' } },
      { query: { undocumented: 'x' } },
      { body: {} },
    ]) {
      expect(
        (
          await call('api_read', {
            id: 'GET /api/v1/albums/browse-page',
            ...extra,
          })
        ).isError,
      ).toBe(true)
    }
    expect(
      (await call('api_read', { id: 'GET https://example.com/api/v1/albums' }))
        .isError,
    ).toBe(true)
    expect(dispatch).toHaveBeenCalledTimes(3)
  })

  it('separates effects and describes privileged, browser and unsupported routes without dispatching them', async () => {
    const unavailable = [
      ['GET /api/v1/user/api-keys', 'owner-browser-session'],
      ['POST /api/v1/device/pairings/exchange', 'device-pairing-code'],
      ['GET /api/v1/spotify/callback', 'public'],
      ['GET /api/v1/scalar', 'owner-api-key'],
      ['GET /api/v1/doc', 'owner-api-key'],
      ['GET /api/v1/undocumented/{id}', 'unknown'],
      ['POST /api/v1/local-worker/{provider}/poll', 'local-worker-token'],
    ]
    for (const [id, access] of unavailable) {
      expect(
        (await call('operations_describe', { id })).structuredContent,
      ).toMatchObject({ operation: { callable: false, access } })
      expect((await call('api_read', { id })).isError).toBe(true)
      expect((await call('api_write', { id })).isError).toBe(true)
    }
    for (const id of [
      'GET /api/v1/device/changes',
      'GET /api/v1/sonos/rooms',
      'GET /api/v1/tidal/similar/{kind}/{id}',
    ]) {
      expect((await call('api_read', { id })).isError).toBe(true)
      expect(
        (await call('operations_describe', { id })).structuredContent,
      ).toMatchObject({ operation: { effect: 'write', callable: true } })
    }
    expect(
      (await call('api_write', { id: 'POST /api/v1/ratings/ranking' })).isError,
    ).toBe(true)
    expect(dispatch).not.toHaveBeenCalled()
    expect(
      (await call('operations_describe', { id: 'GET /api/v1/doc' }))
        .structuredContent,
    ).toMatchObject({
      operation: { reason: expect.stringContaining('operations_describe') },
    })
    expect(
      (await call('api_write', { id: 'GET /api/v1/device/changes' })).isError,
    ).toBeUndefined()
    expect(
      (await call('api_read', { id: 'POST /api/v1/ratings/ranking' })).isError,
    ).toBeUndefined()
  })

  it('treats a provider catalog search as a write: it sends a request and saves the response', async () => {
    const providerSearch = createMcpCatalog({
      ...document,
      paths: { '/api/v1/search/provider': { post: success } },
    })
    const id = 'POST /api/v1/search/provider'
    expect(
      (
        await providerSearch.call(
          'operations_describe',
          { id },
          dispatch,
          origin,
        )
      ).structuredContent,
    ).toMatchObject({ operation: { effect: 'write', callable: true } })
    expect(
      (await providerSearch.call('api_read', { id }, dispatch, origin)).isError,
    ).toBe(true)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('returns API error bodies and retry timing and does not follow redirects', async () => {
    const args = { id: 'GET /api/v1/albums/browse-page' }
    const body = { message: 'Limit reached', details: ['Original API details'] }
    dispatch.mockResolvedValueOnce(
      Response.json(body, { status: 429, headers: { 'Retry-After': '18' } }),
    )
    expect(await call('api_read', args)).toMatchObject({
      isError: true,
      structuredContent: { status: 429, retryAfter: '18', body },
    })
    dispatch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: 'https://example.com/redirect' },
      }),
    )
    expect(await call('api_read', args)).toMatchObject({
      isError: true,
      structuredContent: {
        status: 302,
        message: expect.stringContaining('redirect'),
      },
    })
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  it('cancels oversized streamed responses with an actionable error', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(128 * 1024))
      },
      cancel,
    })
    dispatch.mockResolvedValueOnce(
      new Response(body, { headers: { 'Content-Type': 'application/json' } }),
    )
    const output = await call('api_read', {
      id: 'GET /api/v1/albums/browse-page',
    })
    expect(output).toMatchObject({
      isError: true,
      structuredContent: {
        status: 200,
        message: expect.stringContaining('smaller page'),
      },
    })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('documents all paired local worker request and response contracts', async () => {
    for (const [action, property] of Object.entries({
      poll: 'task',
      start: 'dispatchBefore',
      result: 'accepted',
      offline: 'disconnected',
    })) {
      const id = `POST /api/v1/local-worker/{provider}/${action}`
      const detail = await call('operations_describe', { id })
      expect(detail.structuredContent).toMatchObject({
        operation: {
          callable: false,
          parameters: [
            { in: 'path', name: 'provider', required: true },
            { in: 'header', name: 'Authorization', required: true },
          ],
          requestBody: { required: action === 'start' || action === 'result' },
          responses: {
            200: {
              content: {
                'application/json': {
                  schema: { properties: { [property]: expect.any(Object) } },
                },
              },
            },
            401: expect.any(Object),
            422: expect.any(Object),
            503: expect.any(Object),
          },
        },
      })
      expect(
        (await call('api_write', { id, pathParams: { provider: 'synthetic' } }))
          .isError,
      ).toBe(true)
    }
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('describes every operation and registered versioned route in the generated OpenAPI app', async () => {
    mocks.getSession.mockResolvedValue({
      user: { id: 'owner', email: 'owner@example.com', role: 'admin' },
      session: { id: 'fixture-session', userId: 'owner' },
    })
    const { default: app } = await import('@/app')
    const schema = await app.request('/api/v1/doc')
    expect(schema.status).toBe(200)
    const generated = z
      .looseObject({
        paths: z.record(z.string(), z.record(z.string(), z.unknown())),
      })
      .parse(await schema.json())
    const real = createMcpCatalog(generated, app.routes)
    const ids = new Set<string>()
    for (let page: number | null = 1; page !== null; ) {
      const result = await real.call(
        'operations_search',
        { page, size: 50 },
        dispatch,
        origin,
      )
      const data = z
        .object({
          nextPage: z.number().nullable(),
          operations: z.array(z.object({ id: z.string() })),
        })
        .parse(result.structuredContent)
      data.operations.forEach(({ id }) => ids.add(id))
      page = data.nextPage
    }
    const ownMethod = /^(get|post|put|patch|delete|head|options|trace)$/
    const routeId = (method: string, path: string) =>
      `${method.toUpperCase()} ${path.replace(/:([\w-]+)(?=\/|$)/g, '{$1}').replace(/\/$/, '')}`
    for (const [path, operations] of Object.entries(generated.paths)) {
      for (const method of Object.keys(operations).filter((key) =>
        ownMethod.test(key),
      )) {
        const id = routeId(method, path)
        expect(ids.has(id), id).toBe(true)
        expect(
          (await real.call('operations_describe', { id }, dispatch, origin))
            .isError,
          id,
        ).toBeUndefined()
      }
    }
    for (const { method, path } of app.routes) {
      if (!path.startsWith('/api/v1/') || !ownMethod.test(method.toLowerCase()))
        continue
      const id = routeId(method, path)
      expect(ids.has(id), id).toBe(true)
    }

    const protocolRoutes = {
      mcp: ['POST /api/mcp'],
      auth: [
        'POST /api/auth/sign-in/email',
        'POST /api/auth/sign-up/email',
        'GET /api/auth/get-session',
        'POST /api/auth/sign-out',
      ],
      oauth: [
        'POST /api/mcp/oauth/register',
        'GET /api/mcp/oauth/authorize',
        'POST /api/mcp/oauth/token',
        'POST /api/mcp/oauth/revoke',
        'GET /api/mcp/oauth/consent',
        'POST /api/mcp/oauth/consent',
        'GET /api/mcp/oauth/grants',
        'DELETE /api/mcp/oauth/grants/{id}',
        'GET /.well-known/oauth-authorization-server',
        'GET /.well-known/oauth-protected-resource',
        'GET /.well-known/oauth-protected-resource/api/mcp',
      ],
    }
    for (const [section, expectedIds] of Object.entries(protocolRoutes)) {
      const found = await real.call(
        'operations_search',
        { section },
        dispatch,
        origin,
      )
      const rows = z
        .array(z.object({ id: z.string(), callable: z.literal(false) }))
        .parse(found.structuredContent.operations)
      expect(rows.map(({ id }) => id).sort()).toEqual(expectedIds.sort())
      for (const id of expectedIds) {
        const detail = await real.call(
          'operations_describe',
          { id },
          dispatch,
          origin,
        )
        expect(detail.structuredContent, id).toMatchObject({
          operation: { id, callable: false, responses: expect.any(Object) },
        })
        for (const tool of ['api_read', 'api_write'])
          expect(
            (await real.call(tool, { id }, dispatch, origin)).isError,
            id,
          ).toBe(true)
      }
    }
    expect(
      (
        await real.call(
          'operations_describe',
          { id: 'GET /api/mcp/oauth/authorize' },
          dispatch,
          origin,
        )
      ).structuredContent,
    ).toMatchObject({
      operation: {
        effect: 'write',
        parameters: expect.arrayContaining([
          expect.objectContaining({
            name: 'client_id',
            in: 'query',
            required: true,
          }),
          expect.objectContaining({
            name: 'code_challenge',
            in: 'query',
            required: true,
          }),
        ]),
      },
    })
    expect(
      (
        await real.call(
          'operations_describe',
          { id: 'POST /api/mcp/oauth/token' },
          dispatch,
          origin,
        )
      ).structuredContent,
    ).toMatchObject({
      operation: {
        requestBody: {
          content: {
            'application/x-www-form-urlencoded': {
              schema: { anyOf: expect.any(Array) },
            },
          },
        },
      },
    })
    expect(dispatch).not.toHaveBeenCalled()
  })
})
