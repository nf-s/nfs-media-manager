import { open } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  MUSICBRAINZ_ID_PASS_TASK,
  MusicBrainzIdPassItemKindSchema,
  MusicBrainzIdPassWindowSchema,
  type MusicBrainzIdPassItemKind,
} from '@repo/schemas/musicbrainz-id-pass'
import { env } from '@/env'
import { db } from '@/lib/db'
import { createTaskJob } from '@/services/jobs'
import { revertMusicBrainzIdPassRun } from '@/services/musicbrainz-id-pass/persist'
import { planMusicBrainzIdPassWindow } from '@/services/musicbrainz-id-pass/plan'
import { createMusicBrainzIdPassReport } from '@/services/musicbrainz-id-pass/report'
import { openMusicBrainzIdPassSession } from '@/services/musicbrainz-id-pass/task'

const usage = `Usage: pnpm --filter @repo/server musicbrainz-local:id-pass <command> [options]
  plan [--report <file>]          dry run: reads the library, writes nothing, creates no jobs
  apply --run <id>                one job per window until each kind is done; stops at a failed job
  status --run <id>               the run's jobs, evidence rows and working IDs
  revert --run <id> [--confirm]   removes the run; without --confirm, counts what it would remove
Options:
  --kinds album,artist,track      kinds to pass over, in this order (default: all)
  --window <n>                    items per window (default 5000)
  --name-fallback                 accept a unique exact name when MusicBrainz knows none of an item's IDs
  --held-mbid                     identify an ambiguous track or artist by a MusicBrainz ID it holds from Sonovault or Last.fm
  --limit <n>                     stop after n items of each kind`

const ArgsSchema = z.object({
  command: z.enum(['plan', 'apply', 'status', 'revert']),
  run: MusicBrainzIdPassWindowSchema.shape.runId
    .regex(/^[A-Za-z0-9._-]+$/)
    .optional(),
  kinds: z
    .string()
    .transform((value) => value.split(',').map((kind) => kind.trim()))
    .pipe(z.array(MusicBrainzIdPassItemKindSchema).min(1)),
  window: z.coerce.number().pipe(MusicBrainzIdPassWindowSchema.shape.limit),
  nameFallback: z.boolean(),
  heldMbid: z.boolean(),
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
      kinds: { type: 'string', default: 'album,artist,track' },
      window: { type: 'string', default: '5000' },
      'name-fallback': { type: 'boolean', default: false },
      'held-mbid': { type: 'boolean', default: false },
      limit: { type: 'string' },
      report: { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
  })
  const args = ArgsSchema.parse({
    command: positionals[0],
    run: values.run,
    kinds: values.kinds,
    window: values.window,
    nameFallback: values['name-fallback'],
    heldMbid: values['held-mbid'],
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

/** Windows of one kind in item order, until the kind or `--limit` is exhausted. */
async function eachWindow(
  args: Args,
  kind: MusicBrainzIdPassItemKind,
  step: (window: { after: string | null; limit: number }) => Promise<{
    items: number
    next: string | null
  }>,
) {
  let after: string | null = null
  let seen = 0
  for (;;) {
    const limit = Math.min(args.window, (args.limit ?? Infinity) - seen)
    if (limit < 1) return
    const done = await step({ after, limit })
    seen += done.items
    if (!done.next) return
    after = done.next
  }
}

/** The dry run: the same plan as apply, in a read-only transaction, without jobs. */
async function plan(args: Args) {
  const file = args.report
    ? await open(resolve(args.report), 'wx', 0o600)
    : undefined
  const session = await openMusicBrainzIdPassSession(localDatabaseUrl())
  const report = createMusicBrainzIdPassReport({ heldMbid: args.heldMbid })
  const started = performance.now()
  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`set transaction isolation level repeatable read, read only`,
      )
      for (const kind of args.kinds)
        await eachWindow(args, kind, async ({ after, limit }) => {
          const planned = await planMusicBrainzIdPassWindow(tx, session, {
            runId: 'plan',
            kind,
            after,
            limit,
            nameFallback: args.nameFallback,
            heldMbid: args.heldMbid,
          })
          report.add(planned)
          return { items: planned.items.length, next: planned.next }
        })
    })
    const result = report.result(performance.now() - started)
    if (file) await file.writeFile(`${JSON.stringify(result, null, 2)}\n`)
    return {
      exportName: result.exportName,
      elapsedMs: result.elapsedMs,
      kinds: Object.fromEntries(
        Object.entries(result.kinds).map(([kind, totals]) => [
          kind,
          {
            items: totals.items,
            resolved: totals.resolved,
            unresolved: totals.unresolved,
            heldIdentities: totals.heldIdentities,
            itemsGainingWorkingIds: totals.itemsGainingWorkingIds,
          },
        ]),
      ),
      writes: result.writes,
      ...(result.heldMbid ? { heldMbid: result.heldMbid } : {}),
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
    items: z.number(),
    identified: z.number(),
    workingIds: z.number(),
  }),
  written: z.record(z.string(), z.number()).optional(),
})

type KindTotal = {
  windows: number
  items: number
  identified: number
  written: Record<string, number>
}

async function apply(args: Args, runId: string) {
  const totals: Record<string, KindTotal> = {}
  for (const kind of args.kinds) {
    const total: KindTotal = {
      windows: 0,
      items: 0,
      identified: 0,
      written: {},
    }
    totals[kind] = total
    await eachWindow(args, kind, async ({ after, limit }) => {
      const job = await createTaskJob(MUSICBRAINZ_ID_PASS_TASK, null, {
        taskOptions: {
          runId,
          kind,
          after,
          limit,
          nameFallback: args.nameFallback,
          ...(args.heldMbid ? { heldMbid: true } : {}),
          batchId: runId,
        },
      })
      if (job.status !== 'succeeded')
        throw new Error(
          `Job ${job.id} for ${kind} after ${after ?? 'the start'} ended ${job.status}: ${job.errorMessage ?? ''}`,
        )
      const options = JobOptionsSchema.parse(job.options)
      total.windows += 1
      total.items += options.counts.items
      total.identified += options.counts.identified
      for (const [key, value] of Object.entries(options.written ?? {}))
        total.written[key] = (total.written[key] ?? 0) + value
      process.stdout.write(
        `${kind} window ${total.windows}: ${options.counts.items} items, ${options.counts.identified} identified, ${options.written?.references ?? 0} IDs written\n`,
      )
      return { items: options.counts.items, next: options.next }
    })
  }
  return { runId, kinds: totals }
}

const CountRowsSchema = z.array(
  z.object({ name: z.string(), count: z.coerce.number().int() }),
)

async function status(runId: string) {
  const rows = CountRowsSchema.parse(
    (
      await db.execute(sql`
        select concat('jobs ', status) as name, count(*) as count from scrape_job
        where options->>'task' = ${MUSICBRAINZ_ID_PASS_TASK} and options->>'batchId' = ${runId}
        group by status
        union all
        select 'evidence rows', count(*) from musicbrainz_local_identity where run_id = ${runId}
        union all
        select concat('working IDs ', provider, '/', reference_type), count(*) from provider_reference
        where metadata->'musicBrainzLocal'->>'runId' = ${runId}
        group by provider, reference_type
        union all
        -- Earlier runs' IDs this run replaced; a revert of this run puts them back.
        select 'replaced earlier IDs', coalesce(sum(jsonb_array_length(metadata->'musicBrainzLocal'->'supersedes')), 0)
        from provider_reference
        where metadata->'musicBrainzLocal'->>'runId' = ${runId}
          and jsonb_typeof(metadata->'musicBrainzLocal'->'supersedes') = 'array'
        union all
        -- This run's rows another run replaced; a revert of this run drops them there.
        select 'replaced by later runs', count(*) from provider_reference
        where metadata->'musicBrainzLocal'->>'runId' <> ${runId}
          and jsonb_path_exists(metadata->'musicBrainzLocal', '$.supersedes.**.runId ? (@ == $run)',
            jsonb_build_object('run', ${runId}::text))
        order by name`)
    ).rows,
  )
  return {
    runId,
    counts: Object.fromEntries(rows.map((row) => [row.name, row.count])),
  }
}

async function revert(runId: string, confirm: boolean) {
  const preview = new Error('ID pass revert preview')
  let counts: Awaited<ReturnType<typeof revertMusicBrainzIdPassRun>> | undefined
  await db.transaction(async (tx) => {
    if (confirm) {
      counts = await revertMusicBrainzIdPassRun(tx, runId)
      return
    }
    try {
      await tx.transaction(async (savepoint) => {
        counts = await revertMusicBrainzIdPassRun(savepoint, runId)
        throw preview
      })
    } catch (error) {
      if (error !== preview) throw error
    }
  })
  return confirm
    ? { runId, removed: counts }
    : { runId, wouldRemove: counts, confirm: 'Run again with --confirm' }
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
