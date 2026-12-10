import pg from 'pg'
import { z } from 'zod'
import type { env } from '@/env'

/** Every database the preview command creates starts with this name. */
export const previewDatabasePrefix = 'media_preview_run_'
export const previewDatabasePattern = /^media_preview_run_[0-9a-f]{8}$/

/**
 * Opens the connection a running preview keeps to its own database until it
 * stops. A preview's app pool can sit with no connection open, so without it
 * another preview's start would take the database for a leftover and drop it.
 * When the preview process dies, PostgreSQL closes this connection with it.
 */
export async function claimPreviewDatabase(
  connection: pg.ClientConfig,
  name: string,
  onLost: (error: Error) => void,
): Promise<pg.Client> {
  const client = new pg.Client({ ...connection, database: name })
  client.on('error', onLost)
  await client.connect()
  return client
}

/**
 * Drops each preview database that no process is connected to: one left by a
 * preview that was killed or crashed. A running preview always holds its
 * claim connection, so its database is never taken. `admin` is connected to
 * another database on the same server. Returns the names it dropped.
 */
export async function removeLeftoverDatabases(
  admin: pg.Client,
  pattern: RegExp = previewDatabasePattern,
): Promise<string[]> {
  const NamesSchema = z.array(z.object({ datname: z.string() }))
  const names = NamesSchema.parse(
    (
      await admin.query(
        `select datname from pg_database d
         where starts_with(datname, $1)
           and not exists (
             select 1 from pg_stat_activity a where a.datname = d.datname
           )`,
        [previewDatabasePrefix],
      )
    ).rows,
  )
  const dropped: string[] = []
  for (const { datname } of names) {
    if (!previewDatabasePattern.test(datname) || !pattern.test(datname))
      continue
    // Without (force): a connection that opened since the query keeps it.
    await admin
      .query(`drop database if exists "${datname}"`)
      .then(() => dropped.push(datname))
      .catch(() => undefined)
  }
  return dropped
}

/**
 * The PostgreSQL server that the workspace settings name, as `src/env.ts`
 * reads them: `DATABASE_URL` first, then the `DATABASE_*` keys and their
 * defaults.
 */
export function workspaceDatabaseConnection(values: Record<string, string>): {
  host: string
  port: number
  user: string
  password: string
} {
  const url = values.DATABASE_URL ? new URL(values.DATABASE_URL) : null
  // The fallbacks match the defaults in src/env.ts.
  return url
    ? {
        host: url.hostname,
        port: Number(url.port || 5432),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
      }
    : {
        host: values.DATABASE_HOST || 'localhost',
        port: Number(values.DATABASE_PORT || 5431),
        user: values.DATABASE_USER || 'admin',
        password: values.DATABASE_PASSWORD || 'admin',
      }
}

const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export function isLocalDatabaseHost(host: string): boolean {
  return localHosts.has(host)
}

/**
 * Stops a preview script unless its settings name a disposable preview
 * database on a local server, so it can never write to the real library.
 */
export function assertPreviewDatabase(
  configuration: Pick<
    typeof env,
    'DATABASE_URL' | 'DATABASE_HOST' | 'DATABASE_NAME'
  >,
): void {
  if (configuration.DATABASE_URL)
    throw new Error('Refusing: the preview does not connect with DATABASE_URL')
  if (!isLocalDatabaseHost(configuration.DATABASE_HOST))
    throw new Error('Refusing: the preview database host is not local')
  if (!previewDatabasePattern.test(configuration.DATABASE_NAME))
    throw new Error('Refusing: not a preview database')
}
