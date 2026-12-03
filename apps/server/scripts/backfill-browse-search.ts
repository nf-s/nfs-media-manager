import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import {
  BrowseSearchWritersInFlightError,
  rebuildBrowseSearchRows,
} from '@/services/browse-search-index'

const CurrentDatabaseSchema = z.object({ name: z.string() })

/**
 * Renders the stored Browse search rows of every library item and returns
 * only counts and the duration. Rows that are already right are left as they
 * are, so it is safe to run again. With `expectedDatabase`, nothing is
 * written unless the connection is to that database.
 */
export async function backfillBrowseSearch(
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
  const { swept, written, marksRendered } =
    await rebuildBrowseSearchRows(database)
  return {
    itemsSwept: swept,
    markedItemsRendered: marksRendered,
    rowsWritten: written,
    durationMs: Math.round(performance.now() - started),
  }
}

const usage =
  'Usage: backfill:browse-search [--expect-database <database name>]\n'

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
    void backfillBrowseSearch(db, expectedDatabase)
      .then((result) => {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      })
      .catch((error: unknown) => {
        process.stderr.write(
          error instanceof BrowseSearchWritersInFlightError ||
            (error instanceof Error &&
              error.message ===
                'Connected to a different database than expected.')
            ? `${error.message}\n`
            : 'Browse search backfill failed.\n',
        )
        process.exitCode = 1
      })
      .finally(() => db.$client.end())
}
