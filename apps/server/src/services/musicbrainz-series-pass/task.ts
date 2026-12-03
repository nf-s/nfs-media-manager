import { eq, sql } from 'drizzle-orm'
import pg from 'pg'
import type { JsonValue } from '@repo/media-plugin-sdk'
import {
  MUSICBRAINZ_SERIES_PASS_TASK,
  MusicBrainzSeriesPassWindowSchema,
} from '@repo/schemas/musicbrainz-series-pass'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { scrapeJob } from '@/schemas/db'
import type { TaskJobContext, TaskJobResult } from '@/services/jobs'
import { localDatabaseUrl } from '@/services/musicbrainz-id-pass/task'
import { persistMusicBrainzSeriesPassPlan } from './persist'
import { planMusicBrainzSeriesPassWindow } from './plan'

/** A session on the local MusicBrainz database for the series pass. */
export async function openMusicBrainzSeriesPassSession(
  connectionString: string,
) {
  const client = new pg.Client({
    connectionString,
    application_name: 'media-manager-musicbrainz-series-pass',
    options: '-c timezone=UTC',
  })
  await client.connect()
  return client
}

export async function prepareMusicBrainzSeriesPass(
  _userId: string | null,
  input: Record<string, unknown>,
): Promise<Record<string, JsonValue>> {
  localDatabaseUrl()
  const parsed = MusicBrainzSeriesPassWindowSchema.safeParse(input)
  if (!parsed.success)
    throw new ServerError({
      statusCode: 422,
      message: 'Invalid series pass window.',
    })
  const window = parsed.data
  return {
    ...window,
    // Each window is its own job, not the same one queued again.
    groupKey: createStableId(
      MUSICBRAINZ_SERIES_PASS_TASK,
      JSON.stringify([window.runId, window.after]),
    ),
  }
}

/**
 * One window of the series pass: plans it on the local MusicBrainz database
 * and writes it in the job's finishing transaction. Sends no provider request.
 */
export async function runMusicBrainzSeriesPass(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const window = MusicBrainzSeriesPassWindowSchema.parse(input)
  const session = await openMusicBrainzSeriesPassSession(localDatabaseUrl())
  const plan = await (async () => {
    try {
      await context.assertActive()
      await context.activity(
        'Reading series from the local MusicBrainz database',
      )
      return await planMusicBrainzSeriesPassWindow(db, session, window)
    } finally {
      await session.end()
    }
  })()
  if (!(await context.isActive())) return { outcome: 'stopped' }
  const counts = {
    series: plan.windowIds.length,
    members: plan.members.source.length,
    links: plan.links.writes.length,
  }
  return {
    outcome: 'complete',
    message: `${counts.series} series: ${counts.members} members, ${counts.links} links to set.`,
    noProviderRequests: true,
    options: { counts, next: plan.next, exportName: plan.exportName },
    persist: async (tx) => {
      const written = await persistMusicBrainzSeriesPassPlan(tx, plan, {
        runId: window.runId,
        jobId: context.jobId,
        exportName: plan.exportName,
      })
      await tx
        .update(scrapeJob)
        .set({
          options: sql`${scrapeJob.options} || ${JSON.stringify({ written })}::jsonb`,
        })
        .where(eq(scrapeJob.id, context.jobId))
    },
  }
}
