import { createMiddleware } from 'hono/factory'
import type { Context } from 'hono'
import { APIError } from 'better-auth/api'
import { auth, type AuthType } from '@/lib/auth'
import { ServerError } from '@/lib/error'
import { env } from '@/env'
import { measureRequestPhase } from '@/lib/request-log'
import { isMutationOriginAllowed, isOwnerUser } from '@/lib/owner'
import { authenticateApiKey } from '@/services/api-keys'

type AuthContext = Context<{ Variables: AuthType }>

type McpPrincipal = { user: NonNullable<AuthType['user']>; grantId: string }
const mcpRequests = new WeakMap<Request, McpPrincipal>()

/** Only requests constructed inside the MCP dispatcher can carry this identity. */
export async function dispatchMcpRequest(
  request: Request,
  principal: McpPrincipal,
  dispatch: (request: Request) => Promise<Response> | Response,
) {
  const url = new URL(request.url)
  if (
    url.origin !== new URL(env.APP_URL).origin ||
    !url.pathname.startsWith('/api/v1/')
  ) {
    throw new Error('Unknown API operation')
  }
  mcpRequests.set(request, principal)
  try {
    return await dispatch(request)
  } finally {
    mcpRequests.delete(request)
  }
}

function readBearerKey(headers: Headers): string | undefined {
  return /^Bearer +([^\s,]+)$/i.exec(headers.get('authorization') ?? '')?.[1]
}

export function requireOwnerUser(c: AuthContext) {
  const user = c.get('user')
  if (!user)
    throw new ServerError({
      statusCode: 401,
      message: 'Unauthorized',
      description: 'An owner session or valid API key is required.',
    })
  return user
}

export function requireBrowserSession(c: AuthContext) {
  const session = c.get('session')
  if (!session)
    throw new ServerError({
      statusCode: c.get('apiKeyId') ? 403 : 401,
      message: 'An owner browser session is required',
    })
  return { user: requireOwnerUser(c), session }
}

async function resolveCredentials(c: AuthContext) {
  const principal = mcpRequests.get(c.req.raw)
  if (principal) {
    c.set('user', principal.user)
    c.set('apiKeyId', principal.grantId)
    c.set('session', null)
    return
  }
  const headers = c.req.raw.headers
  if (headers.has('authorization')) {
    const key = readBearerKey(headers)
    const result = key ? await authenticateApiKey(key) : null
    if (result?.status === 'limited') {
      c.header('Retry-After', String(result.retryAfter))
      throw new ServerError({
        statusCode: 429,
        message: 'API key request limit reached',
      })
    }
    c.set('apiKeyId', result?.id ?? null)
    c.set('user', result?.user ?? null)
    c.set('session', null)
    return
  }

  let session
  try {
    session = await auth.api.getSession({ headers })
  } catch (error) {
    if (error instanceof APIError && error.status === 'FORBIDDEN') {
      throw new ServerError({ statusCode: 403, message: 'Forbidden' })
    }
    throw error
  }
  if (
    session &&
    (session.user.id !== session.session.userId ||
      !isOwnerUser(session.user, env))
  ) {
    throw new ServerError({ statusCode: 403, message: 'Forbidden' })
  }
  c.set('apiKeyId', null)
  c.set('user', session?.user ?? null)
  c.set('session', session?.session ?? null)
}

export function authMiddleware({ sessionOnly = false } = {}) {
  return createMiddleware<{ Variables: AuthType }>(async (c, next) => {
    c.header('Cache-Control', 'no-store')
    if (c.get('session') === undefined)
      await measureRequestPhase('accessCheck', () => resolveCredentials(c))
    requireOwnerUser(c)
    if (sessionOnly) requireBrowserSession(c)
    await next()
  })
}

/** The one unauthenticated device request: the pairing code is its credential. */
export function isDevicePairingExchange(method: string, path: string) {
  return (
    method === 'POST' &&
    (path === '/api/v1/device/pairings/exchange' ||
      path === '/api/v1/device/pairings/exchange/')
  )
}

function hasBrowserOriginHeaders(headers: Headers) {
  return (
    headers.has('origin') ||
    headers.has('referer') ||
    headers.has('sec-fetch-site') ||
    headers.has('sec-fetch-mode')
  )
}

export function mutationOriginMiddleware() {
  return createMiddleware(async (c, next) => {
    const headers = c.req.raw.headers
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) &&
      !mcpRequests.has(c.req.raw) &&
      !isMutationOriginAllowed(headers, env) &&
      !(
        // A pairing exchange sends no cookie or key. It comes from a device
        // origin or, from a native client, without browser origin headers.
        (
          isDevicePairingExchange(c.req.method, c.req.path) &&
          (env.DEVICE_ALLOWED_ORIGINS.includes(headers.get('origin') ?? '') ||
            !hasBrowserOriginHeaders(headers))
        )
      ) &&
      !(
        // Versioned API middleware must verify the explicit bearer credential.
        // Never use a session if this request supplies an Authorization header.
        (
          c.req.path.startsWith('/api/v1/') &&
          readBearerKey(headers) &&
          !hasBrowserOriginHeaders(headers)
        )
      )
    ) {
      throw new ServerError({
        statusCode: 403,
        message: 'Request origin is not allowed',
      })
    }
    await next()
  })
}
