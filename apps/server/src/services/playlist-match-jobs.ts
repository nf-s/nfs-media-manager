import { and, desc, eq, sql } from 'drizzle-orm'
import { getJobActivityStage } from '@repo/schemas/job'
import {
  PlaylistMatchScopeSchema,
  type PlaylistMatchScope,
  type PlaylistExploreParams,
  type PlaylistMatchJob,
} from '@repo/schemas/playlist-explore'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { scrapeJob } from '@/schemas/db'
import { similarJobColumns, summarizeSimilarJob } from './tidal-similar'

/**
 * Consume the job before dispatch. A crash after a request and before its
 * result is saved must never send the same paid batch on worker recovery.
 */
export async function claimPlaylistMatch(
  jobId: string,
  scope: PlaylistMatchScope,
) {
  const [claimed] = await db
    .update(scrapeJob)
    .set({
      options: sql`${scrapeJob.options} || '{"playlistMatchStarted":true}'::jsonb`,
    })
    .where(
      and(
        eq(scrapeJob.id, jobId),
        eq(scrapeJob.status, 'running'),
        sql`${scrapeJob.options}->'playlistMatch'->>'receipt' = ${scope.receipt}`,
        sql`${scrapeJob.options}->>'playlistMatchStarted' is null`,
      ),
    )
    .returning({ id: scrapeJob.id })
  if (!claimed)
    throw new ServerError({
      statusCode: 409,
      message:
        'This match already started. Check the cost again in Playlist Explore.',
    })
}

/** The newest confirmation, including Spotify jobs queued by its Sonovault batches. */
export async function playlistMatchJobs(
  { kind, id }: PlaylistExploreParams,
  userId: string,
  receipt?: string,
): Promise<PlaylistMatchJob[]> {
  const scope = sql`${scrapeJob.options}->'playlistMatch'`
  const mine = and(
    eq(scrapeJob.requestedByUserId, userId),
    sql`${scope}->>'kind' = ${kind}`,
    sql`${scope}->>'id' = ${id}`,
  )
  // Primary jobs use the confirmation receipt as their origin. A fallback
  // uses its Sonovault job ID and may start after a later confirmation.
  const latest =
    receipt ??
    (
      await db
        .select({ receipt: sql<string>`${scope}->>'receipt'` })
        .from(scrapeJob)
        .where(
          and(
            mine,
            sql`${scrapeJob.options}->>'originJobId' = ${scope}->>'receipt'`,
          ),
        )
        .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
        .limit(1)
    )[0]?.receipt
  if (!latest) return []
  const rows = await db
    .select({
      ...similarJobColumns,
      provider: scrapeJob.provider,
      options: scrapeJob.options,
    })
    .from(scrapeJob)
    .where(and(mine, sql`${scope}->>'receipt' = ${latest}`))
    .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
    // Five batches, up to five fallbacks and the direct name searches.
    .limit(11)
  return rows.flatMap(({ options, provider, ...row }): PlaylistMatchJob[] => {
    if (
      PlaylistMatchScopeSchema.safeParse(options.playlistMatch).data
        ?.receipt !== latest ||
      (provider !== 'spotify' && provider !== 'sonovault')
    )
      return []
    const job = summarizeSimilarJob(row)
    if (!job) return []
    const activity = getJobActivityStage(options)
    return [
      {
        ...job,
        provider,
        progress:
          activity?.done !== undefined && activity.total !== undefined
            ? { done: activity.done, total: activity.total }
            : null,
      },
    ]
  })
}
