import { eq, sql } from 'drizzle-orm'
import type { JsonValue } from '@repo/media-plugin-sdk'
import {
  MUSICBRAINZ_SERIES_SHADOWS_TASK,
  MusicBrainzSeriesShadowsWindowSchema,
} from '@repo/schemas/musicbrainz-series-shadows'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { scrapeJob } from '@/schemas/db'
import type { TaskJobContext, TaskJobResult } from '@/services/jobs'
import { localDatabaseUrl } from '@/services/musicbrainz-id-pass/task'
import { openMusicBrainzSeriesPassSession } from '@/services/musicbrainz-series-pass/task'
import { persistMusicBrainzSeriesShadowsPlan } from './persist'
import { planMusicBrainzSeriesShadowsWindow } from './plan'

export async function prepareMusicBrainzSeriesShadows(
  _userId: string | null,
  input: Record<string, unknown>,
): Promise<Record<string, JsonValue>> {
  localDatabaseUrl()
  const parsed = MusicBrainzSeriesShadowsWindowSchema.safeParse(input)
  if (!parsed.success)
    throw new ServerError({
      statusCode: 422,
      message: 'Invalid series shadows window.',
    })
  const window = parsed.data
  return {
    ...window,
    // Each window is its own job, not the same one queued again.
    groupKey: createStableId(
      MUSICBRAINZ_SERIES_SHADOWS_TASK,
      JSON.stringify([window.runId, window.after]),
    ),
  }
}

/**
 * One window of series shadows: plans it on the local MusicBrainz database
 * and writes it in the job's finishing transaction. Sends no provider request.
 */
export async function runMusicBrainzSeriesShadows(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const window = MusicBrainzSeriesShadowsWindowSchema.parse(input)
  const session = await openMusicBrainzSeriesPassSession(localDatabaseUrl())
  const plan = await (async () => {
    try {
      await context.assertActive()
      await context.activity(
        'Reading series members from the local MusicBrainz database',
      )
      return await planMusicBrainzSeriesShadowsWindow(db, session, window)
    } finally {
      await session.end()
    }
  })()
  if (!(await context.isActive())) return { outcome: 'stopped' }
  const counts = { groups: plan.groups, create: plan.create.length }
  return {
    outcome: 'complete',
    message: `${counts.groups} release groups: ${counts.create} albums to create.`,
    noProviderRequests: true,
    options: { counts, next: plan.next, exportName: plan.exportName },
    persist: async (tx) => {
      const written = await persistMusicBrainzSeriesShadowsPlan(tx, plan, {
        runId: window.runId,
        jobId: context.jobId,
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
