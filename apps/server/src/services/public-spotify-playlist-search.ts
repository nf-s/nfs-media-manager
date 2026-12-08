import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import {
  OpenPublicSpotifyPlaylistInputSchema,
  PUBLIC_SPOTIFY_SEARCH_TASK,
  PublicSpotifyPlaylistSearchInputSchema,
  PublicSpotifyPlaylistSearchResultSchema,
  PublicSpotifyPlaylistSearchSchema,
} from '@repo/schemas/public-spotify-playlists'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import {
  createProviderResponseRecorder,
  providerResponseSecretValues,
} from '@/lib/provider-response-history'
import { scrapeJob } from '@/schemas/db'
import {
  searchPublicSpotifyPlaylists,
  publicSpotifySearchCapturePolicy,
} from '@/plugins/builtin/public-spotify-search'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { assertProviderConfigured, providerOperation } from './manual-add'
import { createProviderRequest } from './provider-requests'
import {
  continueTaskResponseCapture,
  saveProviderResponseCapture,
} from './provider-response-history'
import { ensurePublicSpotifyPlaylist } from './public-spotify-playlist-catalog'
import { latestCatalogResponseId } from './music-catalog-observations'
import {
  choosePlaylistProvider,
  publicPlaylistSource,
} from './public-playlist-source'

const Results = z.array(PublicSpotifyPlaylistSearchResultSchema).max(20)

export async function preparePublicSpotifySearch(
  userId: string | null,
  input: Record<string, unknown>,
) {
  if (!userId)
    throw new ServerError({
      statusCode: 401,
      message: 'Sign in to search playlists.',
    })
  const search = PublicSpotifyPlaylistSearchInputSchema.parse(input)
  await assertProviderConfigured(
    search.provider,
    'searching public Spotify playlists',
  )
  return {
    ...search,
    groupKey: createStableId(
      PUBLIC_SPOTIFY_SEARCH_TASK,
      JSON.stringify([userId, search.provider, search.query]),
    ),
  }
}

export async function runPublicSpotifySearch(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const { provider, query } =
    PublicSpotifyPlaylistSearchInputSchema.parse(input)
  try {
    const { jobId } = context
    const capture = await continueTaskResponseCapture(jobId)
    const playlists = await providerOperation(
      provider,
      async ({ secrets }, plugin) => {
        const recorder = createProviderResponseRecorder(
          (data) =>
            saveProviderResponseCapture({
              jobId,
              provider,
              attempt: 1,
              capture: data,
            }),
          providerResponseSecretValues(secrets),
          undefined,
          undefined,
          publicSpotifySearchCapturePolicy(provider),
          capture,
        )
        const request = createProviderRequest(plugin, context.assertActive, {
          maxSlotWaitMs: context.maxSlotWaitMs,
          beginResponseCapture: recorder('task'),
        })
        const result = await searchPublicSpotifyPlaylists(
          provider,
          request,
          secrets,
          query,
        )
        recorder.assertStored()
        return Results.parse(result)
      },
      context.assertActive,
      'searching public Spotify playlists',
    )
    return {
      outcome: 'complete',
      message: `Found ${playlists.length} playlists.`,
      options: { playlists },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return {
      outcome: 'failed',
      error: error instanceof ServerError && error.cause ? error.cause : error,
    }
  }
}

export async function submitPublicSpotifySearch(
  input: z.infer<typeof PublicSpotifyPlaylistSearchInputSchema>,
  userId: string,
) {
  const job = await createTaskJob(PUBLIC_SPOTIFY_SEARCH_TASK, userId, {
    taskOptions: input,
  })
  if (job.status === 'running' || job.status === 'queued')
    throw new ServerError({
      statusCode: 409,
      message: 'This playlist search is still running.',
    })
  if (job.status !== 'succeeded')
    throw new ServerError({
      statusCode: 502,
      message:
        job.errorMessage?.includes('HTTP 402') ||
        job.errorMessage?.includes(
          'credits or spending allowance are exhausted',
        )
          ? 'The selected provider has no credits available.'
          : 'Playlist search did not finish. Check Jobs before trying again.',
    })
  return PublicSpotifyPlaylistSearchSchema.parse({
    jobId: job.id,
    provider: input.provider,
    playlists: job.options.playlists,
  })
}

export async function openPublicSpotifySearchResult(
  input: z.infer<typeof OpenPublicSpotifyPlaylistInputSchema>,
  userId: string,
) {
  const [job] = await db
    .select({ options: scrapeJob.options })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.id, input.jobId),
        eq(scrapeJob.requestedByUserId, userId),
        eq(scrapeJob.status, 'succeeded'),
      ),
    )
  const result = PublicSpotifyPlaylistSearchSchema.safeParse({
    jobId: input.jobId,
    provider: job?.options.provider,
    playlists: job?.options.playlists,
  })
  const target =
    job?.options.task === PUBLIC_SPOTIFY_SEARCH_TASK && result.success
      ? result.data.playlists.find(
          (item) => item.spotifyPlaylistId === input.spotifyPlaylistId,
        )
      : undefined
  if (!target || !result.success)
    throw new ServerError({
      statusCode: 404,
      message: 'Public Spotify search result not found.',
    })
  const responseId = await latestCatalogResponseId(
    db,
    input.jobId,
    result.data.provider,
  )
  if (!responseId)
    throw new ServerError({
      statusCode: 404,
      message: 'Playlist search evidence not found.',
    })
  const playlistId = await ensurePublicSpotifyPlaylist(target, {
    provider: result.data.provider,
    jobId: input.jobId,
    responseId,
  })
  const identity = await publicPlaylistSource(db, playlistId, userId)
  await choosePlaylistProvider(identity, result.data.provider, false)
  return { playlistId }
}
