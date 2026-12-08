import { AsyncLocalStorage } from 'node:async_hooks'
import { neon, Pool } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-serverless'
import * as schema from '@/schemas/db'
import { env } from '@/env'
import { requestQueryLogger } from '@/lib/request-log'

function createDatabase(connectionString: string) {
  const pool = new Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 10000,
  })
  return drizzle(pool, { schema, logger: requestQueryLogger })
}

type Database = ReturnType<typeof createDatabase>
const context = new AsyncLocalStorage<Database>()

// The proxy contains no shared connection. Every operation resolves the current
// invocation's database, including calls made by the existing service layer.
const target = createDatabase(
  'postgresql://unconfigured@localhost/unconfigured',
)
export const db = new Proxy(target, {
  get(_target, property) {
    const current = context.getStore()
    if (!current)
      throw new Error('Database accessed outside a Worker invocation')
    const value = Reflect.get(current, property, current)
    return typeof value === 'function' ? value.bind(current) : value
  },
})

// Each invocation already has a private pool; competing clicks cannot take
// the connections its provider gate and evidence writes need.
export const providerLookupDb = db

// The diagnostic uses a short independent read and leaves the invocation's
// pool free for the catalog transaction and its normal cleanup.
export async function queryCatalogLockProbe(
  statement: string,
  values: number[],
) {
  if (!context.getStore() || !env.DATABASE_URL) return { rows: [] }
  const query = neon(env.DATABASE_URL, {
    fetchOptions: { signal: AbortSignal.timeout(400) },
  })
  return { rows: await query.query(statement, values) }
}

export async function withCloudDatabase<T>(
  execute: () => Promise<T>,
): Promise<T> {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  const url = new URL(env.DATABASE_URL)
  if (
    !url.hostname.endsWith('.neon.tech') &&
    !url.hostname.endsWith('.neon.build')
  ) {
    throw new Error('Cloud deployment requires a Neon database connection')
  }
  const database = createDatabase(env.DATABASE_URL)
  try {
    return await context.run(database, execute)
  } finally {
    await database.$client.end()
  }
}
