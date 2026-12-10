import { parseArgs } from 'node:util'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { LASTFM_SIMILAR_MATCHES_TASK } from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { createTaskJob } from '@/services/jobs'

const usage = `Usage: backfill:lastfm-similar-matches (--seed <track ID> | --all) [--apply] [--expect-database <database name>]
  --seed   one track's stored Last.fm Similar list
  --all    every stored Last.fm Similar list, one list at a time
  --apply  write the records; without it the job only counts them
  Rows already recorded as they are add nothing, so it is safe to run again.`

const CurrentDatabaseSchema = z.object({ name: z.string() })
const JobCountsSchema = z.object({
  apply: z.boolean(),
  lists: z.number(),
  rows: z.number(),
  recorded: z.number(),
  released: z.number(),
  skipped: z.number(),
})
const differentDatabase = 'Connected to a different database than expected.'

async function main() {
  const { values } = parseArgs({
    options: {
      seed: { type: 'string' },
      all: { type: 'boolean' },
      apply: { type: 'boolean' },
      'expect-database': { type: 'string' },
    },
  })
  if (Boolean(values.seed) === Boolean(values.all)) {
    process.stderr.write(`${usage}\n`)
    process.exitCode = 1
    return
  }
  const expected = values['expect-database']
  if (expected !== undefined) {
    const result = await db.execute(sql`select current_database() as name`)
    if (CurrentDatabaseSchema.parse(result.rows[0]).name !== expected)
      throw new Error(differentDatabase)
  }
  const apply = values.apply ?? false
  const job = await createTaskJob(LASTFM_SIMILAR_MATCHES_TASK, null, {
    taskOptions: values.seed ? { itemId: values.seed, apply } : { apply },
  })
  if (job.status !== 'succeeded')
    throw new Error(`Job ${job.id} ended ${job.status}.`)
  process.stdout.write(
    `${JSON.stringify({ jobId: job.id, ...JobCountsSchema.parse(job.options) }, null, 2)}\n`,
  )
}

main()
  .catch((error: unknown) => {
    process.stderr.write(
      error instanceof Error &&
        (error.message === differentDatabase ||
          error.message.startsWith('Job '))
        ? `${error.message}\n`
        : 'Last.fm Similar matches backfill failed.\n',
    )
    process.exitCode = 1
  })
  .finally(() => db.$client.end())
