import { createHash, randomUUID } from 'node:crypto'
import { hashPassword } from 'better-auth/crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  McpConsentPromptSchema,
  McpConsentRequestSchema,
  McpConsentResultSchema,
  McpGrantsSchema,
} from '@repo/schemas/mcp-oauth'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { authenticateMcpRequest } from '@/services/mcp-oauth'

const fixture = vi.hoisted(() => ({
  ownerId: 'fixture-owner',
  ownerEmail: 'owner@example.test',
  origin: 'https://media.example.test',
}))
const { ownerId, ownerEmail, origin } = fixture
const oauthPath = '/api/mcp/oauth'
const resource = `${origin}/api/mcp`
const claudeCallback = 'https://claude.ai/api/mcp/auth_callback'
const chatGptStableCallback =
  'https://chatgpt.com/connector_platform_oauth_redirect'
const chatGptSpecificCallback =
  'https://chatgpt.com/connector/oauth/fixture-callback'
const verifier = 'v'.repeat(43)
const challenge = createHash('sha256').update(verifier).digest('base64url')
const password = 'fixture-sign-in-password'

vi.mock('@/lib/load-workspace-env', () => ({
  loadWorkspaceEnv: () => {},
  findWorkspaceRootPath: () => null,
}))
vi.mock('@/env', async (importOriginal) => {
  const { env } = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...env,
      NODE_ENV: 'production',
      RUNTIME_KIND: 'node',
      APP_URL: fixture.origin,
      AUTH_BASE_URL: fixture.origin,
      TRUSTED_ORIGINS: [fixture.origin],
      OWNER_USER_ID: fixture.ownerId,
      OWNER_EMAIL: fixture.ownerEmail,
    },
  }
})
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))

const database = `media_mcp_oauth_test_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: 'postgres' })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
let created = false
let cookie = ''

async function request(path: string, init?: RequestInit) {
  const { default: app } = await import('@/app')
  return app.request(new URL(path, origin), init)
}

const registrationSchema = z.object({
  client_id: z.string(),
  client_secret: z.string().optional(),
})
const issuedTokenSchema = z.object({
  token_type: z.literal('Bearer'),
  access_token: z.string(),
  refresh_token: z.string(),
  expires_in: z.number().positive(),
  scope: z.string(),
})
const errorSchema = z.object({ error: z.string() })
const bearerHeaders = (token: string) => ({ authorization: `Bearer ${token}` })
const digest = (token: string) =>
  createHash('sha256').update(token).digest('hex')

function postJson(path: string, body: object, headers?: HeadersInit) {
  const requestHeaders = new Headers(headers)
  requestHeaders.set('content-type', 'application/json')
  return request(`${oauthPath}${path}`, {
    method: 'POST',
    headers: requestHeaders,
    body: JSON.stringify(body),
  })
}

function postForm(
  path: string,
  fields: Record<string, string>,
  headers?: HeadersInit,
) {
  return request(`${oauthPath}${path}`, {
    method: 'POST',
    headers,
    body: new URLSearchParams(fields),
  })
}

async function register(callback: string, method = 'none') {
  const result = await postJson('/register', {
    redirect_uris: [callback],
    token_endpoint_auth_method: method,
    grant_types: ['authorization_code', 'refresh_token'],
  })
  expect(result.status).toBe(201)
  return registrationSchema.parse(await result.json())
}

function authorize(
  client: string,
  callback: string,
  overrides: Record<string, string> = {},
) {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: client,
    redirect_uri: callback,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    state: 'fixture-state',
    resource,
    ...overrides,
  })
  return request(`${oauthPath}/authorize?${query}`)
}

async function consentRequest(response: Response) {
  expect(response.status).toBe(302)
  const location = new URL(z.url().parse(response.headers.get('location')))
  expect(`${location.origin}${location.pathname}`).toBe(
    `${origin}/mcp/authorize`,
  )
  return McpConsentRequestSchema.parse(location.searchParams.get('request'))
}

async function approve(pending: string, decision: 'read' | 'write' | 'deny') {
  const result = await postJson(
    '/consent',
    { request: pending, decision },
    { origin, cookie },
  )
  expect(result.status).toBe(200)
  const { redirectTo } = McpConsentResultSchema.parse(await result.json())
  const callback = new URL(redirectTo)
  expect(callback.searchParams.get('state')).toBe('fixture-state')
  expect(callback.searchParams.get('iss')).toBe(origin)
  return callback
}

function codeFields(callback: string, code: string) {
  return {
    grant_type: 'authorization_code',
    code,
    redirect_uri: callback,
    code_verifier: verifier,
    resource,
  }
}

function refreshFields(refreshToken: string) {
  return { grant_type: 'refresh_token', refresh_token: refreshToken, resource }
}

async function issueReadGrant() {
  const client = await register(claudeCallback)
  const pending = await consentRequest(
    await authorize(client.client_id, claudeCallback),
  )
  const code = z
    .string()
    .parse((await approve(pending, 'read')).searchParams.get('code'))
  const result = await postForm('/token', {
    ...codeFields(claudeCallback, code),
    client_id: client.client_id,
  })
  expect(result.status).toBe(200)
  return { client, tokens: issuedTokenSchema.parse(await result.json()) }
}

function authenticate(token: string) {
  return authenticateMcpRequest(
    new Request(resource, { headers: bearerHeaders(token) }),
  )
}

const fetchMock = vi.fn(() => {
  throw new Error('Outbound requests are blocked in MCP OAuth tests')
})

beforeAll(async () => {
  vi.stubGlobal('fetch', fetchMock)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await databaseClient
    .insert(schema.user)
    .values({ id: ownerId, name: 'Owner', email: ownerEmail, role: 'admin' })
  await databaseClient.insert(schema.account).values({
    id: 'fixture-owner-account',
    userId: ownerId,
    providerId: 'credential',
    accountId: ownerId,
    password: await hashPassword(password),
    updatedAt: new Date(),
  })
  const login = await request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: ownerEmail, password }),
  })
  expect(login.status).toBe(200)
  cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
  expect(fetchMock).not.toHaveBeenCalled()
})

describe('MCP OAuth', () => {
  it('publishes discovery with the canonical resource and accepts only the documented client redirects', async () => {
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/api/mcp',
    ]) {
      const response = await request(path, {
        headers: { 'x-forwarded-host': 'other.example.test' },
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        resource,
        authorization_servers: [origin],
        scopes_supported: ['library:read', 'library:write'],
      })
    }
    const response = await request('/.well-known/oauth-authorization-server')
    expect(await response.json()).toMatchObject({
      issuer: origin,
      authorization_endpoint: `${origin}${oauthPath}/authorize`,
      registration_endpoint: `${origin}${oauthPath}/register`,
      token_endpoint: `${origin}${oauthPath}/token`,
      revocation_endpoint: `${origin}${oauthPath}/revoke`,
      authorization_response_iss_parameter_supported: true,
      code_challenge_methods_supported: ['S256'],
    })
    const invalid = await postJson('/register', {
      redirect_uris: ['https://claude.ai.example.test/api/mcp/auth_callback'],
    })
    expect(errorSchema.parse(await invalid.json()).error).toBe(
      'invalid_redirect_uri',
    )
    const client = await register(chatGptStableCallback)
    const mismatch = await authorize(client.client_id, chatGptSpecificCallback)
    expect(mismatch.status).toBe(400)
    expect(mismatch.headers.get('location')).toBeNull()
    const offResource = await authorize(
      client.client_id,
      chatGptStableCallback,
      { resource: `${origin}/unrelated` },
    )
    const target = new URL(z.url().parse(offResource.headers.get('location')))
    expect(target.searchParams.get('error')).toBe('invalid_target')
    expect(target.searchParams.get('iss')).toBe(origin)
    const plainPkce = await authorize(client.client_id, chatGptStableCallback, {
      code_challenge_method: 'plain',
    })
    expect(
      new URL(
        z.url().parse(plainPkce.headers.get('location')),
      ).searchParams.get('error'),
    ).toBe('invalid_request')
  })

  it('requires the current browser session and trusted origin for consent, and redeems an approved code once with its own PKCE verifier', async () => {
    const client = await register(chatGptStableCallback)
    const pending = await consentRequest(
      await authorize(client.client_id, chatGptStableCallback, {
        scope: 'library:read library:write',
      }),
    )
    const promptPath = `${oauthPath}/consent?request=${pending}`
    expect((await request(promptPath)).status).toBe(401)
    const prompt = await request(promptPath, { headers: { cookie } })
    expect(McpConsentPromptSchema.parse(await prompt.json())).toEqual({
      clientName: 'ChatGPT',
      canWrite: true,
    })
    const crossOrigin = await postJson(
      '/consent',
      { request: pending, decision: 'write' },
      { origin: 'https://other.example.test', cookie },
    )
    expect(crossOrigin.status).toBe(403)
    const callback = await approve(pending, 'read')
    expect(`${callback.origin}${callback.pathname}`).toBe(chatGptStableCallback)
    const code = z.string().parse(callback.searchParams.get('code'))
    expect((await request(promptPath, { headers: { cookie } })).status).toBe(
      404,
    )
    const fields = {
      ...codeFields(chatGptStableCallback, code),
      client_id: client.client_id,
    }
    const mismatch = await postForm('/token', {
      ...fields,
      code_verifier: 'x'.repeat(43),
    })
    expect(errorSchema.parse(await mismatch.json()).error).toBe('invalid_grant')
    const wrongResource = await postForm('/token', {
      ...fields,
      resource: `${origin}/unrelated`,
    })
    expect(errorSchema.parse(await wrongResource.json()).error).toBe(
      'invalid_target',
    )
    const [first, second] = await Promise.all([
      postForm('/token', fields),
      postForm('/token', fields),
    ])
    expect([first.status, second.status].sort()).toEqual([200, 400])
    const tokens = issuedTokenSchema.parse(
      await (first.ok ? first : second).json(),
    )
    expect(tokens.scope).toBe('library:read')
    expect((await authenticate(tokens.access_token)).status).toBe('ok')
    const escalation = await postForm('/token', {
      ...refreshFields(tokens.refresh_token),
      client_id: client.client_id,
      scope: 'library:write',
    })
    expect(errorSchema.parse(await escalation.json()).error).toBe(
      'invalid_scope',
    )
    expect(
      (
        await request('/api/v1/user/me', {
          headers: bearerHeaders(tokens.access_token),
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await request(`${oauthPath}/grants`, {
          headers: { cookie, ...bearerHeaders(tokens.access_token) },
        })
      ).status,
    ).toBe(401)
  })

  it('rotates refresh tokens, preserves their original scope, and revokes the family on replay', async () => {
    const client = await register(
      chatGptSpecificCallback,
      'client_secret_basic',
    )
    const secret = z.string().parse(client.client_secret)
    const basic = {
      authorization: `Basic ${Buffer.from(`${client.client_id}:${secret}`).toString('base64')}`,
    }
    const pending = await consentRequest(
      await authorize(client.client_id, chatGptSpecificCallback, {
        scope: 'library:read library:write',
      }),
    )
    const code = z
      .string()
      .parse((await approve(pending, 'write')).searchParams.get('code'))
    const fields = codeFields(chatGptSpecificCallback, code)
    expect(
      (await postForm('/token', { ...fields, client_id: client.client_id }))
        .status,
    ).toBe(401)
    const issued = issuedTokenSchema.parse(
      await (await postForm('/token', fields, basic)).json(),
    )
    expect(issued.scope).toBe('library:read library:write')
    const rotated = issuedTokenSchema.parse(
      await (
        await postForm(
          '/token',
          { ...refreshFields(issued.refresh_token), scope: 'library:read' },
          basic,
        )
      ).json(),
    )
    expect(rotated.scope).toBe('library:read')
    expect(await authenticate(rotated.access_token)).toMatchObject({
      status: 'ok',
      scope: 'library:read',
    })
    const resumed = issuedTokenSchema.parse(
      await (
        await postForm('/token', refreshFields(rotated.refresh_token), basic)
      ).json(),
    )
    expect(resumed.scope).toBe('library:read library:write')
    expect((await authenticate(resumed.access_token)).status).toBe('ok')
    const replay = await postForm(
      '/token',
      refreshFields(issued.refresh_token),
      basic,
    )
    expect(errorSchema.parse(await replay.json()).error).toBe('invalid_grant')
    expect(await authenticate(rotated.access_token)).toEqual({
      status: 'invalid',
    })
    expect(await authenticate(resumed.access_token)).toEqual({
      status: 'invalid',
    })
    expect(
      (await postForm('/token', refreshFields(resumed.refresh_token), basic))
        .status,
    ).toBe(400)
  })

  it('lists grants without credentials, applies the per-grant limit, and revokes through browser settings', async () => {
    const { client, tokens } = await issueReadGrant()
    const authenticated = await authenticate(tokens.access_token)
    expect(authenticated.status).toBe('ok')
    if (authenticated.status !== 'ok')
      throw new Error('Expected granted access')
    const filter = eq(schema.mcpOAuthGrant.id, authenticated.grantId)
    await databaseClient
      .update(schema.mcpOAuthGrant)
      .set({ windowRequests: 119 })
      .where(filter)
    const [a, b] = await Promise.all([
      authenticate(tokens.access_token),
      authenticate(tokens.access_token),
    ])
    expect([a.status, b.status].sort()).toEqual(['limited', 'ok'])
    await databaseClient
      .update(schema.mcpOAuthGrant)
      .set({ windowStartedAt: new Date(0) })
      .where(filter)
    expect((await authenticate(tokens.access_token)).status).toBe('ok')
    const result = await request(`${oauthPath}/grants`, { headers: { cookie } })
    const payload: unknown = await result.json()
    for (const token of [
      tokens.access_token,
      tokens.refresh_token,
      client.client_id,
    ])
      expect(JSON.stringify(payload).includes(token)).toBe(false)
    const grants = McpGrantsSchema.parse(payload).grants
    expect(grants.find(({ id }) => id === authenticated.grantId)).toMatchObject(
      {
        clientName: 'Claude',
        scope: 'library:read',
        lastUsedAt: expect.any(String),
      },
    )
    const revoked = await request(
      `${oauthPath}/grants/${authenticated.grantId}`,
      { method: 'DELETE', headers: { origin, cookie } },
    )
    expect(revoked.status).toBe(204)
    expect((await authenticate(tokens.access_token)).status).toBe('invalid')
    const refresh = await postForm('/token', {
      ...refreshFields(tokens.refresh_token),
      client_id: client.client_id,
    })
    expect(errorSchema.parse(await refresh.json()).error).toBe('invalid_grant')
  })

  it('checks changes to the owner and access expiry, requires the issuing client to revoke, and stores only token digests', async () => {
    const { client, tokens } = await issueReadGrant()
    const ownerFilter = eq(schema.user.id, ownerId)
    await databaseClient
      .update(schema.user)
      .set({ role: 'viewer' })
      .where(ownerFilter)
    try {
      expect((await authenticate(tokens.access_token)).status).toBe('invalid')
      const refresh = await postForm('/token', {
        ...refreshFields(tokens.refresh_token),
        client_id: client.client_id,
      })
      expect(errorSchema.parse(await refresh.json()).error).toBe(
        'invalid_grant',
      )
    } finally {
      await databaseClient
        .update(schema.user)
        .set({ role: 'admin' })
        .where(ownerFilter)
    }
    const other = await register(claudeCallback)
    expect(
      (
        await postForm('/revoke', {
          token: tokens.refresh_token,
          client_id: other.client_id,
        })
      ).status,
    ).toBe(200)
    expect((await authenticate(tokens.access_token)).status).toBe('ok')
    const tokenFilter = eq(
      schema.mcpOAuthToken.refreshHash,
      digest(tokens.refresh_token),
    )
    const record = await databaseClient.query.mcpOAuthToken.findFirst({
      where: tokenFilter,
    })
    expect(record?.accessHash === digest(tokens.access_token)).toBe(true)
    await databaseClient
      .update(schema.mcpOAuthToken)
      .set({ accessExpiresAt: new Date(0) })
      .where(tokenFilter)
    expect((await authenticate(tokens.access_token)).status).toBe('invalid')
    expect(
      (
        await postForm('/revoke', {
          token: tokens.refresh_token,
          client_id: client.client_id,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await postForm('/token', {
          ...refreshFields(tokens.refresh_token),
          client_id: client.client_id,
        })
      ).status,
    ).toBe(400)
  })

  it('supports Claude DCR with a post secret and returns denial with state and issuer', async () => {
    const client = await register(claudeCallback, 'client_secret_post')
    const pending = await consentRequest(
      await authorize(client.client_id, claudeCallback),
    )
    const escalation = await postJson(
      '/consent',
      { request: pending, decision: 'write' },
      { origin, cookie },
    )
    expect(escalation.status).toBe(404)
    const denied = await approve(pending, 'deny')
    expect(`${denied.origin}${denied.pathname}`).toBe(claudeCallback)
    expect(denied.searchParams.get('error')).toBe('access_denied')
    expect(denied.searchParams.has('code')).toBe(false)
    expect(
      (
        await postJson(
          '/consent',
          { request: pending, decision: 'read' },
          { origin, cookie },
        )
      ).status,
    ).toBe(404)

    const approved = await consentRequest(
      await authorize(client.client_id, claudeCallback),
    )
    const toggle = await approve(approved, 'read')
    const response = await postForm('/token', {
      grant_type: 'authorization_code',
      code: z.string().parse(toggle.searchParams.get('code')),
      redirect_uri: claudeCallback,
      code_verifier: verifier,
      client_id: client.client_id,
      client_secret: z.string().parse(client.client_secret),
    })
    expect(response.status).toBe(200)
    const tokens = issuedTokenSchema.parse(await response.json())
    expect(tokens.scope).toBe('library:read')
    expect((await authenticate(tokens.access_token)).status).toBe('ok')
  })
})
