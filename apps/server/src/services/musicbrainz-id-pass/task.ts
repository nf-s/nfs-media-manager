import { eq, sql } from 'drizzle-orm'
import pg from 'pg'
import { z } from 'zod'
import type { JsonValue } from '@repo/media-plugin-sdk'
import {
  MUSICBRAINZ_ID_PASS_TASK,
  MusicBrainzIdPassWindowSchema,
} from '@repo/schemas/musicbrainz-id-pass'
import { env } from '@/env'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { scrapeJob } from '@/schemas/db'
import type { TaskJobContext, TaskJobResult } from '@/services/jobs'
import { persistMusicBrainzIdPassDecisions, writesWorkingId } from './persist'
import { planMusicBrainzIdPassWindow } from './plan'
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

export async function prepareMusicBrainzIdPass(
  _userId: string | null,
  input: Record<string, unknown>,
): Promise<Record<string, JsonValue>> {
  localDatabaseUrl()
  const parsed = MusicBrainzIdPassJobWindowSchema.safeParse(input)
  if (!parsed.success)
    throw new ServerError({
      statusCode: 422,
      message: 'Invalid ID pass window.',
    })
  const window = parsed.data
  return {
    ...window,
    // Each window is its own job, not the same one queued again.
    groupKey: createStableId(
      MUSICBRAINZ_ID_PASS_TASK,
      JSON.stringify([window.runId, window.kind, window.after]),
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
 * One window of the ID pass: plans it on the local MusicBrainz database and
 * writes it in the job's finishing transaction. Sends no provider request.
 */
export async function runMusicBrainzIdPass(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const window = MusicBrainzIdPassJobWindowSchema.parse(input)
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
