import { open } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  MUSICBRAINZ_SERIES_PASS_TASK,
  MusicBrainzSeriesPassWindowSchema,
  MusicBrainzSeriesPassWritesSchema,
} from '@repo/schemas/musicbrainz-series-pass'
import { env } from '@/env'
import { db } from '@/lib/db'
import { createTaskJob } from '@/services/jobs'
import {
  addMusicBrainzSeriesPassWrites,
  emptyMusicBrainzSeriesPassWrites,
  revertMusicBrainzSeriesPassRun,
} from '@/services/musicbrainz-series-pass/persist'
import {
  eachMusicBrainzSeriesPassWindow,
  planMusicBrainzSeriesPassWindow,
} from '@/services/musicbrainz-series-pass/plan'
import {
  applyMusicBrainzSeriesRelink,
  planMusicBrainzSeriesRelink,
  summarizeMusicBrainzSeriesRelink,
} from '@/services/musicbrainz-series-pass/relink'
import { createMusicBrainzSeriesPassReport } from '@/services/musicbrainz-series-pass/report'
import { refreshSeriesLinks } from '@/services/musicbrainz-series-pass/refresh'
import { openMusicBrainzSeriesPassSession } from '@/services/musicbrainz-series-pass/task'
import { verifyMusicBrainzSeriesPass } from '@/services/musicbrainz-series-pass/verify'

const usage = `Usage: pnpm --filter @repo/server musicbrainz-local:series-pass <command> [options]
  plan [--report <file>]          dry run: writes nothing, creates no jobs
  apply --run <id>                one job per window; stops at a failed job
  status --run <id>               the run's jobs, rows, links, history and change log
  revert --run <id> [--confirm]   restores the state before the run; without --confirm, counts what it would change
  verify                          compares every series, relationship and member with the local database
  refresh --run <id> --confirm    fill only missing track and artist links and refresh list weights
  relink plan                     dry run: links set before the pass that the item's own IDs contradict
  relink apply --run <id>         clears or moves those links under a new run; revert --run undoes it
Options:
  --window <n>                    series per window (default 1000, max 5000)
  --limit <n>                     stop after n series`

const ArgsSchema = z.object({
  command: z.enum([
    'plan',
    'apply',
    'status',
    'revert',
    'verify',
    'relink',
    'refresh',
  ]),
  mode: z.enum(['plan', 'apply']).optional(),
  run: MusicBrainzSeriesPassWindowSchema.shape.runId
    .regex(/^[A-Za-z0-9._-]+$/)
    .optional(),
  window: z.coerce.number().pipe(MusicBrainzSeriesPassWindowSchema.shape.limit),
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
      window: { type: 'string', default: '1000' },
      limit: { type: 'string' },
      report: { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
  })
  const args = ArgsSchema.parse({
    command: positionals[0],
    mode: positionals[0] === 'relink' ? positionals[1] : undefined,
    run: values.run,
    window: values.window,
    limit: values.limit,
    report: values.report,
    confirm: values.confirm,
  })
  if (args.command === 'relink' && !args.mode)
    throw new Error('relink needs plan or apply')
  if (
    args.command === 'refresh' &&
    (!args.confirm || args.limit || args.window !== 1000)
  )
    throw new Error('refresh needs --confirm and must cover all windows')
  const needsRun =
    args.command === 'relink'
      ? args.mode === 'apply'
      : args.command !== 'plan' && args.command !== 'verify'
  if (needsRun && !args.run) throw new Error(`${args.command} needs --run <id>`)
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
  const report = createMusicBrainzSeriesPassReport()
  const started = performance.now()
  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`set transaction isolation level repeatable read, read only`,
      )
      await eachMusicBrainzSeriesPassWindow(args, async (window) => {
        const planned = await planMusicBrainzSeriesPassWindow(
          tx,
          session,
          window,
        )
        report.add(planned)
        return { series: planned.windowIds.length, next: planned.next }
      })
    })
    const result = report.result(performance.now() - started)
    if (file) await file.writeFile(`${JSON.stringify(result, null, 2)}\n`)
    return {
      exportName: result.exportName,
      elapsedMs: result.elapsedMs,
      windows: result.windows,
      series: result.series.byMemberType,
      members: result.members.byType,
      writes: result.writes,
      collectionItemsWithoutMember: result.collectionItemsWithoutMember,
      report: args.report ?? null,
    }
  } finally {
    await file?.close()
    await session.end()
  }
}

const JobOptionsSchema = z.object({
  next: z.string().nullable(),
  counts: z.object({
    series: z.number(),
    members: z.number(),
    links: z.number(),
  }),
  written: MusicBrainzSeriesPassWritesSchema.optional(),
})

async function apply(args: Args, runId: string) {
  let windows = 0
  let series = 0
  let written = emptyMusicBrainzSeriesPassWrites()
  await eachMusicBrainzSeriesPassWindow(args, async ({ after, limit }) => {
    const job = await createTaskJob(MUSICBRAINZ_SERIES_PASS_TASK, null, {
      taskOptions: { runId, after, limit, batchId: runId },
    })
    if (job.status !== 'succeeded')
      throw new Error(
        `Job ${job.id} for series after ${after ?? 'the start'} ended ${job.status}: ${job.errorMessage ?? ''}`,
      )
    const options = JobOptionsSchema.parse(job.options)
    windows += 1
    series += options.counts.series
    if (options.written)
      written = addMusicBrainzSeriesPassWrites(written, options.written)
    process.stdout.write(
      `window ${windows}: ${options.counts.series} series, ${options.counts.members} members, ${options.written?.membersInserted ?? 0} members added\n`,
    )
    return { series: options.counts.series, next: options.next }
  })
  return { runId, windows, series, written }
}

const CountRowsSchema = z.array(
  z.object({ name: z.string(), count: z.coerce.number().int() }),
)

async function status(runId: string) {
  const rows = CountRowsSchema.parse(
    (
      await db.execute(sql`
        select concat('jobs ', status) as name, count(*) as count from scrape_job
        where options->>'task' = ${MUSICBRAINZ_SERIES_PASS_TASK} and options->>'batchId' = ${runId}
        group by status
        union all
        select 'members', count(*) from typed_series_member where run_id = ${runId}
        union all
        select concat('links ', entity_type, '/', link_basis), count(*) from typed_series_member
        where link_run_id = ${runId} group by entity_type, link_basis
        union all
        select concat('history ', change), count(*) from typed_series_member_history
        where changed_run_id = ${runId} group by change
        union all
        select concat('changes ', kind, ' ', change), count(*) from musicbrainz_series_pass_change
        where run_id = ${runId} group by kind, change
        union all
        select 'collections', count(*) from playlist where musicbrainz_series_run_id = ${runId}
        union all
        select 'collection items', count(*) from playlist_item where musicbrainz_series_run_id = ${runId}
        order by name`)
    ).rows,
  )
  return {
    runId,
    counts: Object.fromEntries(rows.map((row) => [row.name, row.count])),
  }
}

async function revert(runId: string, confirm: boolean) {
  const preview = new Error('Series pass revert preview')
  let counts:
    | Awaited<ReturnType<typeof revertMusicBrainzSeriesPassRun>>
    | undefined
  await db.transaction(async (tx) => {
    if (confirm) {
      counts = await revertMusicBrainzSeriesPassRun(tx, runId)
      return
    }
    try {
      await tx.transaction(async (savepoint) => {
        counts = await revertMusicBrainzSeriesPassRun(savepoint, runId)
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

async function verify() {
  const session = await openMusicBrainzSeriesPassSession(localDatabaseUrl())
  try {
    const result = await verifyMusicBrainzSeriesPass(db, session)
    if (!result.ok) process.exitCode = 1
    return result
  } finally {
    await session.end()
  }
}

/** Relink's dry run, in a read-only transaction. */
async function relinkPlan() {
  const session = await openMusicBrainzSeriesPassSession(localDatabaseUrl())
  const started = performance.now()
  try {
    const planned = await db.transaction(async (tx) => {
      await tx.execute(
        sql`set transaction isolation level repeatable read, read only`,
      )
      return planMusicBrainzSeriesRelink(tx, session)
    })
    return {
      ...summarizeMusicBrainzSeriesRelink(planned),
      elapsedMs: Math.round(performance.now() - started),
    }
  } finally {
    await session.end()
  }
}

/** Relink in one transaction under a new run. */
async function relinkApply(runId: string) {
  const session = await openMusicBrainzSeriesPassSession(localDatabaseUrl())
  try {
    const { plan: planned, written } = await db.transaction((tx) =>
      applyMusicBrainzSeriesRelink(tx, session, runId),
    )
    return { runId, ...summarizeMusicBrainzSeriesRelink(planned), written }
  } finally {
    await session.end()
  }
}

async function main() {
  const args = readArgs()
  try {
    if (args.command === 'refresh' && args.run) {
      const session = await openMusicBrainzSeriesPassSession(localDatabaseUrl())
      try {
        const result = await refreshSeriesLinks(db, session, args.run)
        if (
          result.linked &&
          !(await verifyMusicBrainzSeriesPass(db, session)).ok
        )
          throw new Error(
            'Series refresh committed but verification failed. Review this run.',
          )
        process.stdout.write(`${JSON.stringify(result)}\n`)
      } finally {
        await session.end()
      }
      return
    }
    const result =
      args.command === 'plan'
        ? await plan(args)
        : args.command === 'verify'
          ? await verify()
          : args.command === 'relink'
            ? args.mode === 'apply' && args.run
              ? await relinkApply(args.run)
              : await relinkPlan()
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
