import { parseArgs } from 'node:util'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  COLLECTION_SIMILARITY_LISTS_TASK,
  CollectionSimilarityPassCountsSchema,
} from '@repo/schemas/collection-similar'
import { db } from '@/lib/db'
import { planCollectionSimilarityLists } from '@/services/collection-similarity-lists'
import { createTaskJob } from '@/services/jobs'

const usage = `Usage: pnpm --filter @repo/server collection-similarity:lists <command>
  plan    dry run: measures every album collection and prints what apply would write
  apply   one job that writes the new and changed rows; running it again changes nothing`

const CommandSchema = z.enum(['plan', 'apply'])

/** The dry run: the same plan as apply, in a read-only transaction, without a job. */
async function plan() {
  const started = performance.now()
  const counts = await db.transaction(async (tx) => {
    await tx.execute(
      sql`set transaction isolation level repeatable read, read only`,
    )
    return (await planCollectionSimilarityLists(tx)).counts
  })
  return { elapsedMs: Math.round(performance.now() - started), ...counts }
}

const JobOptionsSchema = z.object({
  counts: CollectionSimilarityPassCountsSchema,
})

async function apply() {
  const job = await createTaskJob(COLLECTION_SIMILARITY_LISTS_TASK, null)
  if (job.status !== 'succeeded')
    throw new Error(
      `Job ${job.id} ended ${job.status}: ${job.errorMessage ?? ''}`,
    )
  return { jobId: job.id, ...JobOptionsSchema.parse(job.options).counts }
}

async function main() {
  const { positionals } = parseArgs({ allowPositionals: true })
  const command = CommandSchema.safeParse(positionals[0])
  if (!command.success) {
    process.stderr.write(`${usage}\n`)
    process.exitCode = 1
    return
  }
  const result = command.data === 'plan' ? await plan() : await apply()
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

main()
  .catch((error: unknown) => {
    const cause =
      error instanceof Error && error.cause instanceof Error
        ? `\n${error.cause.message}`
        : ''
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}${cause}\n`,
    )
    process.exitCode = 1
  })
  .finally(() => db.$client.end())
