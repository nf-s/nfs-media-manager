import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { McpConsentDecision, McpScope } from '@repo/schemas/mcp-oauth'
import { env } from '@/env'
import type { AuthType } from '@/lib/auth'
import { db } from '@/lib/db'
import { isOwnerUser } from '@/lib/owner'
import {
  mcpOAuthClient,
  mcpOAuthGrant,
  mcpOAuthToken,
  user,
} from '@/schemas/db'
import {
  mcpAccessTokenPattern,
  mcpRefreshTokenPattern,
  type McpAuthorizationDetails,
  type McpClientCredentials,
  type McpRegistration,
  type McpTokenRequest,
} from '@/schemas/mcp-oauth'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Client = typeof mcpOAuthClient.$inferSelect
type Grant = typeof mcpOAuthGrant.$inferSelect

const requestLifetimeSeconds = 10 * 60
const codeLifetimeSeconds = 2 * 60
const accessLifetimeSeconds = 15 * 60
const grantLifetimeSeconds = 90 * 24 * 60 * 60
const grantWindowSeconds = 60
const grantWindowMaximum = 120
const readScope = 'library:read'
const writeScope = 'library:write'

const randomToken = () => randomBytes(32).toString('base64url')
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex')
const expiresAfter = (now: Date, seconds: number) =>
  new Date(now.getTime() + seconds * 1000)

function equalSecret(left: string, right: string) {
  const leftBytes = Buffer.from(left)
  const rightBytes = Buffer.from(right)
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  )
}

function issuer() {
  return new URL(env.APP_URL).origin
}

export function getMcpResourceUrl() {
  return `${issuer()}/api/mcp`
}

export function getMcpProtectedResourceMetadataUrl() {
  return `${issuer()}/.well-known/oauth-protected-resource/api/mcp`
}

export function getMcpProtectedResourceMetadata() {
  return {
    resource: getMcpResourceUrl(),
    authorization_servers: [issuer()],
    bearer_methods_supported: ['header'],
    scopes_supported: [readScope, writeScope],
  }
}

export function getMcpAuthorizationServerMetadata() {
  const origin = issuer()
  const base = `${origin}/api/mcp/oauth`
  return {
    issuer: origin,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    revocation_endpoint: `${base}/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    scopes_supported: [readScope, writeScope],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: [
      'none',
      'client_secret_basic',
      'client_secret_post',
    ],
    revocation_endpoint_auth_methods_supported: [
      'none',
      'client_secret_basic',
      'client_secret_post',
    ],
    authorization_response_iss_parameter_supported: true,
  }
}

function clientName(redirectUri: string) {
  // Use the documented host callbacks. Display names from DCR are untrusted.
  if (
    redirectUri === 'https://chatgpt.com/connector_platform_oauth_redirect' ||
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/.test(
      redirectUri,
    )
  )
    return 'ChatGPT'
  if (redirectUri === 'https://claude.ai/api/mcp/auth_callback') return 'Claude'
  return null
}

export async function registerMcpClient(input: McpRegistration) {
  const [first] = input.redirect_uris
  const name = first ? clientName(first) : null
  if (!name || input.redirect_uris.some((uri) => clientName(uri) !== name))
    return null

  const id = `mcp_cl_${randomToken()}`
  const authMethod = input.token_endpoint_auth_method
  const secret = authMethod === 'none' ? null : randomToken()
  const redirectUris = [...new Set(input.redirect_uris)]
  const now = new Date()
  await db.insert(mcpOAuthClient).values({
    id,
    name,
    redirectUris,
    authMethod,
    secretHash: secret ? digest(secret) : null,
    createdAt: now,
  })
  return {
    client_id: id,
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: `${readScope} ${writeScope}`,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
  }
}

export async function findMcpAuthorizationClient(
  id: string,
  redirectUri: string,
) {
  const [client] = await db
    .select()
    .from(mcpOAuthClient)
    .where(eq(mcpOAuthClient.id, id))
  if (!client?.redirectUris.includes(redirectUri) || !clientName(redirectUri))
    return null
  return client
}

export function createMcpCallback(
  redirectUri: string,
  state: string | undefined,
  response: { code: string } | { error: string },
) {
  const callback = new URL(redirectUri)
  for (const [name, value] of Object.entries(response))
    callback.searchParams.set(name, value)
  if (state !== undefined) callback.searchParams.set('state', state)
  callback.searchParams.set('iss', issuer())
  return callback.toString()
}

export function isMcpResourceAllowed(resource: string | undefined) {
  // This server has exactly one resource. Omitted indicators bind to it too.
  return resource === undefined || resource === getMcpResourceUrl()
}

export async function startMcpAuthorization(
  client: Client,
  redirectUri: string,
  input: McpAuthorizationDetails,
  scopes: McpScope[] = [],
) {
  const now = new Date()
  const request = randomToken()
  await db.transaction(async (tx) => {
    const expired = tx
      .select({ id: mcpOAuthGrant.id })
      .from(mcpOAuthGrant)
      .where(lte(mcpOAuthGrant.expiresAt, now))
      .limit(20)
    await tx.delete(mcpOAuthGrant).where(inArray(mcpOAuthGrant.id, expired))
    await tx.insert(mcpOAuthGrant).values({
      id: nanoid(),
      clientId: client.id,
      resource: getMcpResourceUrl(),
      scope: scopes.includes(writeScope) ? writeScope : readScope,
      redirectUri,
      state: input.state,
      codeChallenge: input.code_challenge,
      requestHash: digest(request),
      createdAt: now,
      expiresAt: expiresAfter(now, requestLifetimeSeconds),
    })
  })
  const consent = new URL('/mcp/authorize', issuer())
  consent.searchParams.set('request', request)
  return consent.toString()
}

function pendingGrant(requestHash: string, now: Date) {
  return and(
    eq(mcpOAuthGrant.requestHash, requestHash),
    eq(mcpOAuthGrant.resource, getMcpResourceUrl()),
    gt(mcpOAuthGrant.expiresAt, now),
  )
}

export async function readMcpConsent(request: string) {
  const [grant] = await db
    .select({ clientName: mcpOAuthClient.name, scope: mcpOAuthGrant.scope })
    .from(mcpOAuthGrant)
    .innerJoin(mcpOAuthClient, eq(mcpOAuthClient.id, mcpOAuthGrant.clientId))
    .where(pendingGrant(digest(request), new Date()))
  if (!grant) return null
  return { clientName: grant.clientName, canWrite: grant.scope === writeScope }
}

export async function decideMcpConsent(
  userId: string,
  input: McpConsentDecision,
) {
  const now = new Date()
  const code = input.decision === 'deny' ? null : `mcp_cd_${randomToken()}`
  const conditions = [pendingGrant(digest(input.request), now)]
  if (input.decision === 'write')
    conditions.push(eq(mcpOAuthGrant.scope, writeScope))

  return db.transaction(async (tx) => {
    const [grant] = await tx
      .select({
        id: mcpOAuthGrant.id,
        state: mcpOAuthGrant.state,
        redirectUri: mcpOAuthGrant.redirectUri,
      })
      .from(mcpOAuthGrant)
      .where(and(...conditions))
      .for('update')
    if (!grant) return null
    const filter = eq(mcpOAuthGrant.id, grant.id)
    if (code) {
      await tx
        .update(mcpOAuthGrant)
        .set({
          userId,
          scope: input.decision === 'write' ? writeScope : readScope,
          requestHash: null,
          state: null,
          codeHash: digest(code),
          expiresAt: expiresAfter(now, codeLifetimeSeconds),
        })
        .where(filter)
    } else {
      await tx.delete(mcpOAuthGrant).where(filter)
    }
    return {
      redirectTo: createMcpCallback(
        grant.redirectUri,
        grant.state ?? undefined,
        code ? { code } : { error: 'access_denied' },
      ),
    }
  })
}

export async function listMcpGrants(userId: string) {
  const grants = await db
    .select({
      id: mcpOAuthGrant.id,
      clientName: mcpOAuthClient.name,
      scope: mcpOAuthGrant.scope,
      createdAt: mcpOAuthGrant.authorizedAt,
      lastUsedAt: mcpOAuthGrant.lastUsedAt,
    })
    .from(mcpOAuthGrant)
    .innerJoin(mcpOAuthClient, eq(mcpOAuthClient.id, mcpOAuthGrant.clientId))
    .where(
      and(
        eq(mcpOAuthGrant.userId, userId),
        eq(mcpOAuthGrant.resource, getMcpResourceUrl()),
        isNotNull(mcpOAuthGrant.authorizedAt),
        isNull(mcpOAuthGrant.revokedAt),
        gt(mcpOAuthGrant.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(mcpOAuthGrant.authorizedAt), desc(mcpOAuthGrant.id))

  return {
    grants: grants.flatMap((row) =>
      row.createdAt
        ? [
            {
              ...row,
              createdAt: row.createdAt.toISOString(),
              lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
            },
          ]
        : [],
    ),
  }
}

export async function revokeMcpGrant(userId: string, grantId: string) {
  await db
    .update(mcpOAuthGrant)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(mcpOAuthGrant.id, grantId),
        eq(mcpOAuthGrant.userId, userId),
        isNull(mcpOAuthGrant.revokedAt),
      ),
    )
}

function readClientBasicCredentials(authorization: string) {
  const encoded = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization)?.[1]
  if (!encoded || encoded.length > 512) return null
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const parts = /^(mcp_cl_[\w-]{43}):([\w-]{43})$/.exec(decoded)
  return parts ? { client_id: parts[1], client_secret: parts[2] } : null
}

export async function authenticateMcpClient(
  headers: Headers,
  body: McpClientCredentials,
) {
  const authorization = headers.get('authorization')
  if (
    authorization !== null &&
    (body.client_id !== undefined || body.client_secret !== undefined)
  )
    return null

  const credentials =
    authorization === null ? body : readClientBasicCredentials(authorization)
  if (!credentials?.client_id) return null
  const [client] = await db
    .select()
    .from(mcpOAuthClient)
    .where(eq(mcpOAuthClient.id, credentials.client_id))
  const method =
    authorization !== null
      ? 'client_secret_basic'
      : credentials.client_secret === undefined
        ? 'none'
        : 'client_secret_post'
  if (!client || client.authMethod !== method) return null
  if (method === 'none') return client
  return client.secretHash !== null &&
    credentials.client_secret !== undefined &&
    equalSecret(client.secretHash, digest(credentials.client_secret))
    ? client
    : null
}

const ownerColumns = {
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
  banned: user.banned,
}

function verifyOwner(
  account:
    | Pick<typeof user.$inferSelect, keyof typeof ownerColumns>
    | undefined,
) {
  if (!account || account.banned || !isOwnerUser(account, env)) return null
  return {
    id: account.id,
    name: account.name,
    email: account.email,
    role: account.role,
  }
}

async function currentOwner(tx: Transaction, userId: string | null) {
  if (userId === null) return null
  const [account] = await tx
    .select(ownerColumns)
    .from(user)
    .where(eq(user.id, userId))
  return verifyOwner(account)
}

async function issueMcpTokens(
  tx: Transaction,
  grantId: string,
  scope: McpScope,
  now: Date,
) {
  const access = `mcp_at_${randomToken()}`
  const refresh = `mcp_rt_${randomToken()}`
  await tx.insert(mcpOAuthToken).values({
    grantId,
    refreshHash: digest(refresh),
    accessHash: digest(access),
    scope,
    accessExpiresAt: expiresAfter(now, accessLifetimeSeconds),
  })
  return {
    access_token: access,
    refresh_token: refresh,
    token_type: 'Bearer',
    expires_in: accessLifetimeSeconds,
    scope: scope === writeScope ? `${readScope} ${writeScope}` : readScope,
  }
}

function validGrant(
  grant: Pick<Grant, 'resource' | 'revokedAt' | 'expiresAt'>,
  now: Date,
) {
  return (
    grant.resource === getMcpResourceUrl() &&
    grant.revokedAt === null &&
    grant.expiresAt > now
  )
}

export async function exchangeMcpCode(
  client: Client,
  input: Extract<McpTokenRequest, { grant_type: 'authorization_code' }>,
) {
  return db.transaction(async (tx) => {
    const [grant] = await tx
      .select()
      .from(mcpOAuthGrant)
      .where(
        and(
          eq(mcpOAuthGrant.codeHash, digest(input.code)),
          eq(mcpOAuthGrant.clientId, client.id),
          eq(mcpOAuthGrant.redirectUri, input.redirect_uri),
        ),
      )
      .for('update')
    const now = new Date()
    const challenge = createHash('sha256')
      .update(input.code_verifier)
      .digest('base64url')
    if (
      !grant ||
      !validGrant(grant, now) ||
      !equalSecret(challenge, grant.codeChallenge) ||
      !(await currentOwner(tx, grant.userId))
    )
      return null

    await tx
      .update(mcpOAuthGrant)
      .set({
        codeHash: null,
        authorizedAt: now,
        expiresAt: expiresAfter(now, grantLifetimeSeconds),
      })
      .where(eq(mcpOAuthGrant.id, grant.id))
    return issueMcpTokens(tx, grant.id, grant.scope, now)
  })
}

async function lockTokenGrant(
  tx: Transaction,
  tokenHash: string,
  hashColumn: 'refreshHash' | 'accessHash',
) {
  // Grant users, rotation and revocation share this lock. Read the token again
  // after taking the lock so a concurrent refresh cannot reuse stale state.
  const [row] = await tx
    .select({ grant: mcpOAuthGrant })
    .from(mcpOAuthToken)
    .innerJoin(mcpOAuthGrant, eq(mcpOAuthGrant.id, mcpOAuthToken.grantId))
    .where(eq(mcpOAuthToken[hashColumn], tokenHash))
    .for('update', { of: mcpOAuthGrant })
  if (!row) return null
  const [current] = await tx
    .select()
    .from(mcpOAuthToken)
    .where(eq(mcpOAuthToken[hashColumn], tokenHash))
  return current ? { grant: row.grant, token: current } : null
}

export async function refreshMcpTokens(
  client: Client,
  input: Extract<McpTokenRequest, { grant_type: 'refresh_token' }>,
  scopes: McpScope[] | undefined,
) {
  return db.transaction(async (tx) => {
    const current = await lockTokenGrant(
      tx,
      digest(input.refresh_token),
      'refreshHash',
    )
    const now = new Date()
    if (
      !current ||
      current.grant.clientId !== client.id ||
      !validGrant(current.grant, now) ||
      !(await currentOwner(tx, current.grant.userId))
    )
      return { status: 'invalid_grant' }

    const { grant, token } = current
    const filter = eq(mcpOAuthGrant.id, grant.id)
    if (token.rotatedAt !== null) {
      // Retain old refresh digests until the grant expires, to detect replay.
      await tx.update(mcpOAuthGrant).set({ revokedAt: now }).where(filter)
      return { status: 'invalid_grant' }
    }
    if (grant.scope === readScope && scopes?.includes(writeScope))
      return { status: 'invalid_scope' }

    const scope =
      scopes?.length && !scopes.includes(writeScope) ? readScope : grant.scope
    await tx
      .update(mcpOAuthToken)
      .set({ rotatedAt: now })
      .where(eq(mcpOAuthToken.refreshHash, token.refreshHash))
    return {
      status: 'ok',
      tokens: await issueMcpTokens(tx, grant.id, scope, now),
    }
  })
}

export async function revokeMcpToken(client: Client, token: string) {
  const hashColumn = mcpAccessTokenPattern.test(token)
    ? 'accessHash'
    : mcpRefreshTokenPattern.test(token)
      ? 'refreshHash'
      : null
  if (hashColumn === null) return
  await db.transaction(async (tx) => {
    const current = await lockTokenGrant(tx, digest(token), hashColumn)
    if (!current || current.grant.clientId !== client.id) return
    await tx
      .update(mcpOAuthGrant)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(mcpOAuthGrant.id, current.grant.id),
          isNull(mcpOAuthGrant.revokedAt),
        ),
      )
  })
}

type McpAuthentication =
  | {
      status: 'ok'
      user: NonNullable<AuthType['user']>
      grantId: string
      scope: McpScope
    }
  | { status: 'limited'; retryAfter: number }
  | { status: 'invalid' }

export async function authenticateMcpRequest(
  request: Request,
): Promise<McpAuthentication> {
  const access = /^Bearer +([^\s,]+)$/i.exec(
    request.headers.get('authorization') ?? '',
  )?.[1]
  if (!access || !mcpAccessTokenPattern.test(access))
    return { status: 'invalid' }

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        grant: {
          id: mcpOAuthGrant.id,
          resource: mcpOAuthGrant.resource,
          expiresAt: mcpOAuthGrant.expiresAt,
          revokedAt: mcpOAuthGrant.revokedAt,
          windowStartedAt: mcpOAuthGrant.windowStartedAt,
          windowRequests: mcpOAuthGrant.windowRequests,
        },
        scope: mcpOAuthToken.scope,
        accessExpiresAt: mcpOAuthToken.accessExpiresAt,
        account: ownerColumns,
      })
      .from(mcpOAuthToken)
      .innerJoin(mcpOAuthGrant, eq(mcpOAuthGrant.id, mcpOAuthToken.grantId))
      .innerJoin(user, eq(user.id, mcpOAuthGrant.userId))
      .where(eq(mcpOAuthToken.accessHash, digest(access)))
      .for('update', { of: mcpOAuthGrant })
    const now = new Date()
    if (!row || row.accessExpiresAt <= now || !validGrant(row.grant, now))
      return { status: 'invalid' }
    const { grant } = row
    const owner = verifyOwner(row.account)
    if (!owner) return { status: 'invalid' }

    const resetAt = grant.windowStartedAt
      ? expiresAfter(grant.windowStartedAt, grantWindowSeconds)
      : now
    const elapsed = resetAt <= now
    if (!elapsed && grant.windowRequests >= grantWindowMaximum)
      return {
        status: 'limited',
        retryAfter: Math.ceil((resetAt.getTime() - now.getTime()) / 1000),
      }

    await tx
      .update(mcpOAuthGrant)
      .set({
        lastUsedAt: now,
        windowStartedAt: elapsed ? now : grant.windowStartedAt,
        windowRequests: elapsed ? 1 : grant.windowRequests + 1,
      })
      .where(eq(mcpOAuthGrant.id, grant.id))

    return { status: 'ok', user: owner, grantId: grant.id, scope: row.scope }
  })
}
