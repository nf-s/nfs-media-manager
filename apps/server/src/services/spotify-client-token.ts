import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { ProviderRequestError } from '@repo/media-plugin-sdk'
import { decryptSecretValue, encryptSecretValue } from '@/lib/crypto'
import { db } from '@/lib/db'
import { IN_REQUEST_SLOT_WAIT_MS } from '@/lib/request-policy'
import {
  spotifyClientGrant,
  type SpotifyClientCredentials,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import { providerSecret } from '@/schemas/db'

// Keep the app grant separate from provider settings and user OAuth tokens.
const namespace = 'spotify-client-credentials'
const key = 'token'
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

function appGrant() {
  return and(
    eq(providerSecret.provider, namespace),
    eq(providerSecret.key, key),
  )
}

const GrantSchema = z.object({
  fingerprint: z.string(),
  accessToken: z.string().min(1),
  expiresAt: z.number().int(),
})

async function readGrant(database: Pick<typeof db, 'select'>) {
  const [row] = await database
    .select({ encryptedValue: providerSecret.encryptedValue })
    .from(providerSecret)
    .where(appGrant())
  if (!row) return null
  try {
    const grant = GrantSchema.safeParse(
      JSON.parse(decryptSecretValue(row.encryptedValue)),
    )
    return grant.success ? { ...grant.data, ...row } : null
  } catch {
    // An unreadable cache entry is replaceable. Never surface its contents.
    return null
  }
}

async function withGrantLock<T>(
  execute: (tx: Transaction) => Promise<T>,
  cached?: () => Promise<T | null>,
): Promise<T> {
  const deadline = Date.now() + IN_REQUEST_SLOT_WAIT_MS
  do {
    const available = await cached?.()
    if (available) return available
    const result = await db.transaction(async (tx) => {
      // A first grant has no row to lock. Waiting callers must leave the pool
      // free for the winner's request gate (see the concurrent grant test).
      const lock = await tx.execute(
        sql`select 1 where pg_try_advisory_xact_lock(hashtext(${namespace}))`,
      )
      if (!lock.rows.length) return null
      return execute(tx)
    })
    if (result !== null) return result
    await new Promise<void>((resolve) => setTimeout(resolve, 250))
  } while (Date.now() < deadline)
  throw new ProviderRequestError(
    'Spotify is busy with other requests',
    'cooldown',
    Date.now() + 1000,
    true,
    { diagnostics: { source: 'local-cooldown' } },
  )
}

export async function clearSpotifyClientToken() {
  await withGrantLock(async (tx) => {
    await tx.delete(providerSecret).where(appGrant())
  })
}

export async function reuseSpotifyClientToken(
  { clientId, clientSecret }: SpotifyClientCredentials,
  request: SpotifyRequest,
): Promise<string> {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([clientId, clientSecret]))
    .digest('hex')
  const current = async (database: Pick<typeof db, 'select'>) => {
    const grant = await readGrant(database)
    return grant?.fingerprint === fingerprint &&
      grant.expiresAt > Date.now() + 60_000
      ? grant.accessToken
      : null
  }
  return withGrantLock(
    async (tx) => {
      const shared = await current(tx)
      if (shared) return shared
      const startedAt = Date.now()
      const token = await spotifyClientGrant(
        { clientId, clientSecret },
        request,
      )
      const encryptedValue = encryptSecretValue(
        JSON.stringify({
          fingerprint,
          accessToken: token.access_token,
          expiresAt: startedAt + token.expires_in * 1000,
        }),
      )
      await tx
        .insert(providerSecret)
        .values({ id: nanoid(), provider: namespace, key, encryptedValue })
        .onConflictDoUpdate({
          target: [providerSecret.provider, providerSecret.key],
          set: { encryptedValue, updatedAt: new Date() },
        })
      return token.access_token
    },
    () => current(db),
  )
}

/** A late 401 must not discard a newer grant or a connected account. */
export async function invalidateSpotifyClientToken(bearer: string) {
  const grant = await readGrant(db)
  if (!grant || grant.accessToken !== bearer) return
  await db
    .delete(providerSecret)
    .where(
      and(appGrant(), eq(providerSecret.encryptedValue, grant.encryptedValue)),
    )
}
