import { open } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  MUSICBRAINZ_SERIES_SHADOWS_TASK,
  MusicBrainzSeriesShadowsWindowSchema,
  MusicBrainzSeriesShadowsWritesSchema,
} from '@repo/schemas/musicbrainz-series-shadows'
import { env } from '@/env'
import { db } from '@/lib/db'
import { createTaskJob } from '@/services/jobs'
import { eachMusicBrainzSeriesPassWindow } from '@/services/musicbrainz-series-pass/plan'
import { openMusicBrainzSeriesPassSession } from '@/services/musicbrainz-series-pass/task'
import {
  addMusicBrainzSeriesShadowsWrites,
  emptyMusicBrainzSeriesShadowsWrites,
  musicBrainzSeriesShadowsRunSql,
  revertMusicBrainzSeriesShadowsRun,
} from '@/services/musicbrainz-series-shadows/persist'
import { planMusicBrainzSeriesShadowsWindow } from '@/services/musicbrainz-series-shadows/plan'
import { createMusicBrainzSeriesShadowsReport } from '@/services/musicbrainz-series-shadows/report'

const usage = `Usage: pnpm --filter @repo/server musicbrainz-local:series-shadows <command> [options]
  plan [--report <file>]          dry run: writes nothing, creates no jobs
  apply --run <id>                one job per window; stops at a failed job
  status --run <id>               the run's jobs and albums, and how many are linked, identified, collected or in the library
  revert --run <id> [--confirm]   removes the run's albums nothing else uses; without --confirm, counts what it would remove
Options:
  --window <n>                    release groups per window (default 5000, max 5000)
  --limit <n>                     stop after n release groups`

const ArgsSchema = z.object({
  command: z.enum(['plan', 'apply', 'status', 'revert']),
  run: MusicBrainzSeriesShadowsWindowSchema.shape.runId
    .regex(/^[A-Za-z0-9._-]+$/)
    .optional(),
  window: z.coerce
    .number()
    .pipe(MusicBrainzSeriesShadowsWindowSchema.shape.limit),
  limit: z.coerce.number().int().positive().optional(),
  report: z.string().min(1).optional(),
  confirm: z.boolean(),
})
type Args = z.infer<typeof ArgsSchema>

function readArgs() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      run: { type: 'string' },
      window: { type: 'string', default: '5000' },
      limit: { type: 'string' },
      report: { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
  })
  const args = ArgsSchema.parse({
    command: positionals[0],
    run: values.run,
    window: values.window,
    limit: values.limit,
    report: values.report,
    confirm: values.confirm,
  })
  if (args.command !== 'plan' && !args.run)
    throw new Error(`${args.command} needs --run <id>`)
  if (args.command !== 'plan' && args.report)
    throw new Error('--report is only for plan')
  return args
}

function localDatabaseUrl() {
  if (!env.MUSICBRAINZ_LOCAL_DATABASE_URL)
    throw new Error('Set MUSICBRAINZ_LOCAL_DATABASE_URL to the local database')
  return env.MUSICBRAINZ_LOCAL_DATABASE_URL
}

/** The dry run: the same plan as apply, in a read-only transaction, without jobs. */
async function plan(args: Args) {
  const file = args.report
    ? await open(resolve(args.report), 'wx', 0o600)
    : undefined
  const session = await openMusicBrainzSeriesPassSession(localDatabaseUrl())
  const report = createMusicBrainzSeriesShadowsReport()
  const started = performance.now()
  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`set transaction isolation level repeatable read, read only`,
      )
      await eachMusicBrainzSeriesPassWindow(args, async (window) => {
        const planned = await planMusicBrainzSeriesShadowsWindow(
          tx,
          session,
          window,
        )
        report.add(planned)
        return { series: planned.groups, next: planned.next }
      })
    })
    const result = report.result(performance.now() - started)
    if (file) await file.writeFile(`${JSON.stringify(result, null, 2)}\n`)
    return {
      exportName: result.exportName,
      elapsedMs: result.elapsedMs,
      windows: result.windows,
      groups: result.groups,
      members: result.members,
      decisions: result.decisions,
      create: result.create,
      writes: result.writes,
      taken: result.taken.count,
      report: args.report ?? null,
    }
  } finally {
    await file?.close()
    await session.end()
  }
}

const JobOptionsSchema = z.object({
  next: z.string().nullable(),
  counts: z.object({ groups: z.number(), create: z.number() }),
  written: MusicBrainzSeriesShadowsWritesSchema.optional(),
})

async function apply(args: Args, runId: string) {
  let windows = 0
  let groups = 0
  let written = emptyMusicBrainzSeriesShadowsWrites()
  await eachMusicBrainzSeriesPassWindow(args, async ({ after, limit }) => {
    const job = await createTaskJob(MUSICBRAINZ_SERIES_SHADOWS_TASK, null, {
      taskOptions: { runId, after, limit, batchId: runId },
    })
    if (job.status !== 'succeeded')
      throw new Error(
        `Job ${job.id} for release groups after ${after ?? 'the start'} ended ${job.status}: ${job.errorMessage ?? ''}`,
      )
    const options = JobOptionsSchema.parse(job.options)
    windows += 1
    groups += options.counts.groups
    if (options.written)
      written = addMusicBrainzSeriesShadowsWrites(written, options.written)
    process.stdout.write(
      `window ${windows}: ${options.counts.groups} release groups, ${options.written?.albums ?? 0} albums created\n`,
    )
    return { series: options.counts.groups, next: options.next }
  })
  return { runId, windows, groups, written }
}

const CountRowsSchema = z.array(
  z.object({ name: z.string(), count: z.coerce.number().int() }),
)

async function status(runId: string) {
  const rows = CountRowsSchema.parse(
    (
      await db.execute(sql`
        with ${musicBrainzSeriesShadowsRunSql(runId)}
        select concat('jobs ', status) as name, count(*) as count from scrape_job
        where options->>'task' = ${MUSICBRAINZ_SERIES_SHADOWS_TASK} and options->>'batchId' = ${runId}
        group by status
        union all
        select 'albums', count(distinct r.id) from run r
        union all
        select 'albums linked by a series member', count(distinct r.id)
        from run r join typed_series_member m on m.album_id = r.id
        union all
        select 'albums identified by the ID pass', count(distinct r.id)
        from run r join musicbrainz_local_identity i on i.media_item_id = r.id
        union all
        select 'albums in a collection', count(distinct r.id)
        from run r join playlist_item i on i.media_item_id = r.id
        join playlist p on p.id = i.playlist_id and p.kind = 'collection'
        union all
        select 'albums in the library', count(distinct r.id)
        from run r join media_item m on m.id = r.id where m.in_library
        order by name`)
    ).rows,
  )
  return {
    runId,
    counts: Object.fromEntries(rows.map((row) => [row.name, row.count])),
  }
}

async function revert(runId: string, confirm: boolean) {
  const preview = new Error('Series shadows revert preview')
  let counts:
    | Awaited<ReturnType<typeof revertMusicBrainzSeriesShadowsRun>>
    | undefined
  await db.transaction(async (tx) => {
    if (confirm) {
      counts = await revertMusicBrainzSeriesShadowsRun(tx, runId)
      return
    }
    try {
      await tx.transaction(async (savepoint) => {
        counts = await revertMusicBrainzSeriesShadowsRun(savepoint, runId)
        throw preview
      })
    } catch (error) {
      if (error !== preview) throw error
    }
  })
  return confirm
    ? { runId, reverted: counts }
    : { runId, wouldRevert: counts, confirm: 'Run again with --confirm' }
}

async function main() {
  const args = readArgs()
  try {
    const result =
      args.command === 'plan'
        ? await plan(args)
        : args.command === 'apply' && args.run
          ? await apply(args, args.run)
          : args.command === 'status' && args.run
            ? await status(args.run)
            : args.run
              ? await revert(args.run, args.confirm)
              : null
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } finally {
    await db.$client.end()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n${usage}\n`,
  )
  process.exitCode = 1
})
