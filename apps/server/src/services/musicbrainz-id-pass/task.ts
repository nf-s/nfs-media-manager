import { eq, inArray, sql } from 'drizzle-orm'
import pg from 'pg'
import { z } from 'zod'
import type { JsonValue } from '@repo/media-plugin-sdk'
import {
  MUSICBRAINZ_ID_PASS_TASK,
  MusicBrainzIdPassPageSchema,
  MusicBrainzIdPassWindowSchema,
  type MusicBrainzIdPassPage,
} from '@repo/schemas/musicbrainz-id-pass'
import { MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS } from '@repo/schemas/musicbrainz-local'
import { env } from '@/env'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { musicBrainzIdPassDirty, scrapeJob } from '@/schemas/db'
import type { TaskJobContext, TaskJobResult } from '@/services/jobs'
import { lookupMusicBrainzLocalIdPass } from '@/services/musicbrainz-local/lookup'
import {
  readMusicBrainzIdPassHeldMbids,
  readMusicBrainzIdPassItemsById,
  type MusicBrainzIdPassHeldMbids,
} from './library'
import { persistMusicBrainzIdPassDecisions, writesWorkingId } from './persist'
import {
  decideMusicBrainzIdPassResolved,
  planMusicBrainzIdPassWindow,
} from './plan'
import {
  persistsMusicBrainzIdPassDecision,
  type MusicBrainzIdPassDecided,
} from './selection'

/**
 * A job's window: the contract's window and, only when `--held-mbid` is
 * given, `heldMbid: true`, so jobs without the flag keep their options.
 */
const MusicBrainzIdPassJobWindowSchema = MusicBrainzIdPassWindowSchema.extend({
  heldMbid: z.literal(true).optional(),
})

/** A job's options: a window of the bulk pass or a page of marked items. */
const MusicBrainzIdPassJobOptionsSchema = z.union([
  MusicBrainzIdPassPageSchema,
  MusicBrainzIdPassJobWindowSchema,
])

/** The read-write session on the local MusicBrainz database the resolver's temporary tables need. */
export async function openMusicBrainzIdPassSession(connectionString: string) {
  const client = new pg.Client({
    connectionString,
    application_name: 'media-manager-musicbrainz-id-pass',
    options: '-c timezone=UTC',
  })
  // A lost connection also rejects the query in flight and every later one,
  // which the caller handles; without a listener the event ends the process.
  client.on('error', () => undefined)
  await client.connect()
  return client
}

/** The local MusicBrainz database URL a task job reads, or a 422 when there is none. */
export function localDatabaseUrl() {
  if (env.RUNTIME_KIND !== 'node' || !env.MUSICBRAINZ_LOCAL_DATABASE_URL)
    throw new ServerError({
      statusCode: 422,
      message: 'The local MusicBrainz database is not configured.',
    })
  return env.MUSICBRAINZ_LOCAL_DATABASE_URL
}

/**
 * A window needs the local database in this runtime. A page asks the lookup,
 * which any runtime can reach, so it is accepted everywhere.
 */
export async function prepareMusicBrainzIdPass(
  _userId: string | null,
  input: Record<string, unknown>,
): Promise<Record<string, JsonValue>> {
  const parsed = MusicBrainzIdPassJobOptionsSchema.safeParse(input)
  if (!parsed.success || !('ids' in parsed.data)) localDatabaseUrl()
  if (!parsed.success)
    throw new ServerError({
      statusCode: 422,
      message: 'Invalid ID pass window.',
    })
  const options = parsed.data
  return {
    ...options,
    // Each window or page is its own job, not the same one queued again. A
    // page is named by its first mark, so two runs reading the same marks
    // share one job.
    groupKey: createStableId(
      MUSICBRAINZ_ID_PASS_TASK,
      JSON.stringify(
        'ids' in options
          ? [options.runId, options.kind, 'page', options.marks[0]]
          : [options.runId, options.kind, options.after],
      ),
    ),
  }
}

/**
 * Counts of one window's decisions, stored on its job: every item, and the
 * identified items and working IDs the run writes.
 */
export function summarizeMusicBrainzIdPassDecisions(
  decisions: readonly MusicBrainzIdPassDecided[],
  heldMbid = false,
) {
  const counts = { items: decisions.length, identified: 0, workingIds: 0 }
  for (const decision of decisions) {
    if (!persistsMusicBrainzIdPassDecision(decision, heldMbid)) continue
    if (decision.identity) counts.identified += 1
    counts.workingIds += decision.selections.filter((selection) =>
      writesWorkingId(decision.kind, selection),
    ).length
  }
  return counts
}

/**
 * One page of marked items: reads them from the app database, asks the
 * lookup what the local MusicBrainz database knows of them and decides as
 * the pass does, with the held-MBID rule. A page writes every decision: an
 * item the rule identifies was unresolved without it and wrote nothing, and
 * every other item is decided as without the rule, so this is what a normal
 * run and a held-MBID run write together. The job's finishing transaction
 * writes the decisions and removes the marks the page read; a mark made
 * since stays. When the lookup does not answer, the job fails, writes
 * nothing and the marks stay for the next maintenance run.
 */
async function runMusicBrainzIdPassPage(
  context: TaskJobContext,
  page: MusicBrainzIdPassPage,
): Promise<TaskJobResult> {
  await context.assertActive()
  await context.activity('Reading the marked items')
  const library = await readMusicBrainzIdPassItemsById(db, page)
  const ids = library.items.map((item) => item.id)
  const held: MusicBrainzIdPassHeldMbids =
    page.kind === 'album'
      ? new Map()
      : await readMusicBrainzIdPassHeldMbids(db, page.kind, ids)
  // Marks of items that are gone need no lookup; the page only removes them.
  const answer = library.items.length
    ? await (async () => {
        await context.activity(
          'Looking the items up on the local MusicBrainz database',
        )
        return lookupMusicBrainzLocalIdPass(page.kind, library.items, {
          timeoutMs: MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS,
        })
      })()
    : null
  // Thrown, as a window's failure is, so it does not count against the
  // MusicBrainz API's failures: no request went to it.
  if (answer?.status === 'unavailable')
    throw new ServerError({
      statusCode: 503,
      message: `The MusicBrainz lookup did not answer (${answer.reason}). The items stay marked.`,
    })
  const decisions = answer
    ? decideMusicBrainzIdPassResolved(page, { library, held }, answer)
    : []
  if (!(await context.isActive())) return { outcome: 'stopped' }
  const counts = summarizeMusicBrainzIdPassDecisions(decisions)
  return {
    outcome: 'complete',
    message: `${counts.items} marked ${page.kind}s: ${counts.identified} identified, ${counts.workingIds} IDs to add.`,
    noProviderRequests: true,
    options: { counts, ...(answer ? { exportName: answer.exportName } : {}) },
    persist: async (tx) => {
      const written = answer
        ? await persistMusicBrainzIdPassDecisions(tx, decisions, {
            runId: page.runId,
            jobId: context.jobId,
            exportName: answer.exportName,
          })
        : null
      await tx
        .delete(musicBrainzIdPassDirty)
        .where(inArray(musicBrainzIdPassDirty.key, page.marks))
      if (written)
        await tx
          .update(scrapeJob)
          .set({
            options: sql`${scrapeJob.options} || ${JSON.stringify({ written })}::jsonb`,
          })
          .where(eq(scrapeJob.id, context.jobId))
    },
  }
}

/**
 * One window of the ID pass: plans it on the local MusicBrainz database and
 * writes it in the job's finishing transaction, or one page of marked items
 * (`runMusicBrainzIdPassPage`). Sends no provider request.
 */
export async function runMusicBrainzIdPass(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const options = MusicBrainzIdPassJobOptionsSchema.parse(input)
  if ('ids' in options) return runMusicBrainzIdPassPage(context, options)
  const window = options
  const session = await openMusicBrainzIdPassSession(localDatabaseUrl())
  const plan = await (async () => {
    try {
      await context.assertActive()
      await context.activity(
        'Resolving items on the local MusicBrainz database',
      )
      return await planMusicBrainzIdPassWindow(db, session, window)
    } finally {
      await session.end()
    }
  })()
  if (!(await context.isActive())) return { outcome: 'stopped' }
  const heldMbid = window.heldMbid === true
  const counts = summarizeMusicBrainzIdPassDecisions(plan.decisions, heldMbid)
  return {
    outcome: 'complete',
    message: `${counts.items} ${window.kind}s: ${counts.identified} identified, ${counts.workingIds} IDs to add.`,
    noProviderRequests: true,
    options: { counts, next: plan.next, exportName: plan.exportName },
    persist: async (tx) => {
      const written = await persistMusicBrainzIdPassDecisions(
        tx,
        plan.decisions.filter((decision) =>
          persistsMusicBrainzIdPassDecision(decision, heldMbid),
        ),
        {
          runId: window.runId,
          jobId: context.jobId,
          exportName: plan.exportName,
        },
      )
      await tx
        .update(scrapeJob)
        .set({
          options: sql`${scrapeJob.options} || ${JSON.stringify({ written })}::jsonb`,
        })
        .where(eq(scrapeJob.id, context.jobId))
    },
  }
}
