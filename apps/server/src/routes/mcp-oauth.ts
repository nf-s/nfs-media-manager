import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
  McpConsentDecisionSchema,
  McpConsentRequestSchema,
  McpGrantIdSchema,
} from '@repo/schemas/mcp-oauth'
import { type AuthType } from '@/lib/auth'
import {
  authMiddleware,
  mutationOriginMiddleware,
  requireBrowserSession,
} from '@/middlewares/auth'
import {
  mcpAuthorizationDetailsSchema,
  mcpAuthorizationSchema,
  mcpClientCredentialsSchema,
  mcpRegistrationSchema,
  mcpRequestedScopeSchema,
  mcpRevocationSchema,
  mcpTokenRequestSchema,
} from '@/schemas/mcp-oauth'
import {
  authenticateMcpClient,
  createMcpCallback,
  decideMcpConsent,
  exchangeMcpCode,
  findMcpAuthorizationClient,
  getMcpAuthorizationServerMetadata,
  getMcpProtectedResourceMetadata,
  isMcpResourceAllowed,
  listMcpGrants,
  readMcpConsent,
  refreshMcpTokens,
  registerMcpClient,
  revokeMcpGrant,
  revokeMcpToken,
  startMcpAuthorization,
} from '@/services/mcp-oauth'

const mcpOAuthRoutes = new Hono<{ Variables: AuthType }>({ strict: false })
const oauth = mcpOAuthRoutes.basePath('/api/mcp/oauth')
const browserOnly = authMiddleware({ sessionOnly: true })
const sameOrigin = mutationOriginMiddleware()
const oauthBodyLimit = bodyLimit({
  maxSize: 8192,
  onError: (c) => c.json({ error: 'invalid_request' }, 413),
})

function oauthParams(params: URLSearchParams) {
  const values = Object.fromEntries(params)
  return Object.keys(values).length === params.size ? values : null
}

function isContentType(request: Request, mediaType: string) {
  return (
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ===
    mediaType
  )
}

async function formParameters(request: Request) {
  if (!isContentType(request, 'application/x-www-form-urlencoded')) return null
  return oauthParams(new URLSearchParams(await request.text()))
}

mcpOAuthRoutes.get('/.well-known/oauth-authorization-server', (c) =>
  c.json(getMcpAuthorizationServerMetadata()),
)
mcpOAuthRoutes.get('/.well-known/oauth-protected-resource/api/mcp', (c) =>
  c.json(getMcpProtectedResourceMetadata()),
)
mcpOAuthRoutes.get('/.well-known/oauth-protected-resource', (c) =>
  c.json(getMcpProtectedResourceMetadata()),
)

oauth.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store')
  c.header('Pragma', 'no-cache')
  c.header('Referrer-Policy', 'no-referrer')
  await next()
})

oauth.post('/register', oauthBodyLimit, async (c) => {
  if (!isContentType(c.req.raw, 'application/json'))
    return c.json({ error: 'invalid_client_metadata' }, 400)
  const parsed = mcpRegistrationSchema.safeParse(
    await c.req.json().catch(() => null),
  )
  if (!parsed.success) return c.json({ error: 'invalid_client_metadata' }, 400)
  const client = await registerMcpClient(parsed.data)
  return client
    ? c.json(client, 201)
    : c.json({ error: 'invalid_redirect_uri' }, 400)
})

oauth.get('/authorize', async (c) => {
  const query = new URL(c.req.url).searchParams
  if (query.toString().length > 8192)
    return c.json({ error: 'invalid_request' }, 400)
  const params = oauthParams(query)
  const target = mcpAuthorizationSchema.safeParse(params)
  if (!target.success) return c.json({ error: 'invalid_request' }, 400)
  const { client_id, redirect_uri } = target.data
  const client = await findMcpAuthorizationClient(client_id, redirect_uri)
  if (!client) return c.json({ error: 'invalid_request' }, 400)

  const state = params?.state
  const safeState =
    state !== undefined && state.length <= 2048 ? state : undefined
  const details = mcpAuthorizationDetailsSchema.safeParse(params)
  const scopes = mcpRequestedScopeSchema.safeParse(params)
  if (!details.success)
    return c.redirect(
      createMcpCallback(redirect_uri, safeState, { error: 'invalid_request' }),
    )
  if (!scopes.success)
    return c.redirect(
      createMcpCallback(redirect_uri, safeState, { error: 'invalid_scope' }),
    )
  if (!isMcpResourceAllowed(details.data.resource))
    return c.redirect(
      createMcpCallback(redirect_uri, safeState, { error: 'invalid_target' }),
    )
  if (details.data.prompt === 'none')
    return c.redirect(
      createMcpCallback(redirect_uri, safeState, { error: 'consent_required' }),
    )

  return c.redirect(
    await startMcpAuthorization(
      client,
      redirect_uri,
      details.data,
      scopes.data.scope,
    ),
  )
})

oauth.post('/token', oauthBodyLimit, async (c) => {
  const params = await formParameters(c.req.raw)
  const credentials = mcpClientCredentialsSchema.safeParse(params)
  if (!credentials.success) return c.json({ error: 'invalid_request' }, 400)
  const client = await authenticateMcpClient(
    c.req.raw.headers,
    credentials.data,
  )
  if (!client) {
    if (c.req.header('authorization'))
      c.header('WWW-Authenticate', 'Basic realm="MCP OAuth"')
    return c.json({ error: 'invalid_client' }, 401)
  }
  const grantType = params?.grant_type
  if (
    grantType &&
    grantType !== 'authorization_code' &&
    grantType !== 'refresh_token'
  )
    return c.json({ error: 'unsupported_grant_type' }, 400)
  const input = mcpTokenRequestSchema.safeParse(params)
  if (!input.success) return c.json({ error: 'invalid_request' }, 400)
  if (!isMcpResourceAllowed(input.data.resource))
    return c.json({ error: 'invalid_target' }, 400)
  if (input.data.grant_type === 'authorization_code') {
    const tokens = await exchangeMcpCode(client, input.data)
    return tokens ? c.json(tokens) : c.json({ error: 'invalid_grant' }, 400)
  }

  const scopes = mcpRequestedScopeSchema.safeParse(params)
  if (!scopes.success) return c.json({ error: 'invalid_scope' }, 400)
  const result = await refreshMcpTokens(client, input.data, scopes.data.scope)
  return result.status === 'ok'
    ? c.json(result.tokens)
    : c.json({ error: result.status }, 400)
})

oauth.post('/revoke', oauthBodyLimit, async (c) => {
  const params = await formParameters(c.req.raw)
  const credentials = mcpClientCredentialsSchema.safeParse(params)
  const input = mcpRevocationSchema.safeParse(params)
  if (!credentials.success || !input.success)
    return c.json({ error: 'invalid_request' }, 400)
  const client = await authenticateMcpClient(
    c.req.raw.headers,
    credentials.data,
  )
  if (!client) {
    if (c.req.header('authorization'))
      c.header('WWW-Authenticate', 'Basic realm="MCP OAuth"')
    return c.json({ error: 'invalid_client' }, 401)
  }
  await revokeMcpToken(client, input.data.token)
  return c.body(null, 200)
})

oauth.get('/consent', browserOnly, async (c) => {
  const query = new URL(c.req.url).searchParams.getAll('request')
  const input = McpConsentRequestSchema.safeParse(
    query.length === 1 ? query[0] : undefined,
  )
  if (!input.success) return c.json({ error: 'invalid_request' }, 400)
  const prompt = await readMcpConsent(input.data)
  return prompt ? c.json(prompt) : c.json({ error: 'invalid_request' }, 404)
})

oauth.post('/consent', sameOrigin, browserOnly, oauthBodyLimit, async (c) => {
  if (!isContentType(c.req.raw, 'application/json'))
    return c.json({ error: 'invalid_request' }, 400)
  const input = McpConsentDecisionSchema.safeParse(
    await c.req.json().catch(() => null),
  )
  if (!input.success) return c.json({ error: 'invalid_request' }, 400)
  const result = await decideMcpConsent(
    requireBrowserSession(c).user.id,
    input.data,
  )
  return result ? c.json(result) : c.json({ error: 'invalid_request' }, 404)
})

oauth.get('/grants', browserOnly, async (c) =>
  c.json(await listMcpGrants(requireBrowserSession(c).user.id)),
)

oauth.delete('/grants/:id', sameOrigin, browserOnly, async (c) => {
  const id = McpGrantIdSchema.safeParse(c.req.param('id'))
  if (!id.success) return c.json({ error: 'invalid_request' }, 400)
  await revokeMcpGrant(requireBrowserSession(c).user.id, id.data)
  return c.body(null, 204)
})

export default mcpOAuthRoutes
