import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { checkBrowseSearchDrift } from '@/services/browse-search-index'

const CurrentDatabaseSchema = z.object({ name: z.string() })

/**
 * Compares the stored Browse search rows with their derivation, read only,
 * and returns only counts and the duration. With `expectedDatabase`, nothing
 * is read unless the connection is to that database.
 */
export async function checkBrowseSearch(
  database: typeof db,
  expectedDatabase?: string,
) {
  if (expectedDatabase !== undefined) {
    const result = await database.execute(
      sql`select current_database() as name`,
    )
    const { name } = CurrentDatabaseSchema.parse(result.rows[0])
    if (name !== expectedDatabase)
      throw new Error('Connected to a different database than expected.')
  }
  const started = performance.now()
  const drift = await checkBrowseSearchDrift(database)
  return { ...drift, durationMs: Math.round(performance.now() - started) }
}

const usage = 'Usage: check:browse-search [--expect-database <database name>]\n'

function parseArguments(args: readonly string[]) {
  if (args.length === 0) return { valid: true, expectedDatabase: undefined }
  const [flag, name] = args
  return flag === '--expect-database' && name && args.length === 2
    ? { valid: true, expectedDatabase: name }
    : { valid: false, expectedDatabase: undefined }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { valid, expectedDatabase } = parseArguments(process.argv.slice(2))
  if (!valid) {
    process.stderr.write(usage)
    process.exitCode = 1
    void db.$client.end()
  } else
    void checkBrowseSearch(db, expectedDatabase)
      .then((result) => {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n')
        // Unmarked drift is a write the triggers did not mark.
        if (result.unmarkedDrift !== 0) process.exitCode = 1
      })
      .catch((error: unknown) => {
        process.stderr.write(
          error instanceof Error &&
            error.message === 'Connected to a different database than expected.'
            ? `${error.message}\n`
            : 'Browse search check failed.\n',
        )
        process.exitCode = 1
      })
      .finally(() => db.$client.end())
}
