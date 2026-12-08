import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import {
  OpenPublicSpotifyPlaylistInputSchema,
  OpenPublicSpotifyPlaylistUrlInputSchema,
  PUBLIC_SPOTIFY_SEARCH_TASK,
  PUBLIC_SPOTIFY_URL_LOOKUP_TASK,
  PublicSpotifyPlaylistSearchPageSchema,
  PublicSpotifyPlaylistSearchProviderSchema,
  PublicSpotifyPlaylistSearchInputSchema,
  PublicSpotifyPlaylistSearchResultSchema,
  PublicSpotifyPlaylistSearchSchema,
  PublicSpotifyPlaylistUrlLookupSchema,
  parsePublicSpotifyPlaylistInput,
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
import {
  lookupSoundchartsSpotifyPlaylist,
  searchSoundchartsSpotifyPlaylists,
  soundchartsSpotifyPlaylistSearchCapturePolicy,
  soundchartsSpotifyPlaylistLookupCapturePolicy,
  soundchartsToken,
} from '@/plugins/builtin/soundcharts'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { assertProviderConfigured, providerOperation } from './manual-add'
import { createProviderRequest } from './provider-requests'
import {
  continueTaskResponseCapture,
  saveProviderResponseCapture,
} from './provider-response-history'
import {
  assertPublicSpotifyReadAllowed,
  ensurePublicSpotifyPlaylist,
  ensurePublicSpotifyPlaylistLink,
  readPublicPlaylistOrigin,
  spotifyPlaylistAddress,
} from './public-spotify-playlist-catalog'
import {
  observeSoundchartsPlaylists,
  readSoundchartsSource,
} from './soundcharts-playlists'
import { lockLibraryTrackWrites } from './album-library-tracks'
import { latestCatalogResponseId } from './music-catalog-observations'
import {
  choosePlaylistProvider,
  publicPlaylistSource,
} from './public-playlist-source'

const searchAction = 'searching public Spotify playlists'
const lookupAction = 'looking up a public Spotify playlist'
type SearchProvider = z.infer<typeof PublicSpotifyPlaylistSearchProviderSchema>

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
  await assertProviderConfigured(search.provider, searchAction)
  return {
    ...search,
    groupKey: createStableId(
      PUBLIC_SPOTIFY_SEARCH_TASK,
      JSON.stringify([
        userId,
        search.provider,
        search.query,
        search.offset ?? 0,
      ]),
    ),
  }
}

export async function preparePublicSpotifyUrlLookup(
  userId: string | null,
  input: Record<string, unknown>,
) {
  if (!userId)
    throw new ServerError({
      statusCode: 401,
      message: 'Sign in to open playlists.',
    })
  const lookup = PublicSpotifyPlaylistUrlLookupSchema.parse(input)
  const { spotifyPlaylistId } = lookup
  await assertPublicSpotifyReadAllowed(
    await spotifyPlaylistAddress(spotifyPlaylistId),
    {
      spotifyPlaylistId,
      userId,
    },
  )
  await assertProviderConfigured('soundcharts', lookupAction)
  return {
    ...lookup,
    groupKey: createStableId(
      PUBLIC_SPOTIFY_URL_LOOKUP_TASK,
      JSON.stringify([userId, spotifyPlaylistId]),
    ),
  }
}

async function runPublicSpotifyRead(
  context: TaskJobContext,
  provider: SearchProvider,
  input: { query: string; offset: number } | { spotifyPlaylistId: string },
): Promise<TaskJobResult> {
  const lookup = 'spotifyPlaylistId' in input
  try {
    const { jobId } = context
    const capture = await continueTaskResponseCapture(jobId)
    const page = await providerOperation(
      provider,
      async ({ secrets }, plugin) => {
        await context.assertActive()
        const token =
          provider === 'soundcharts'
            ? await soundchartsToken(secrets)
            : undefined
        const recorder = createProviderResponseRecorder(
          (data) =>
            saveProviderResponseCapture({
              jobId,
              provider,
              attempt: 1,
              capture: data,
            }),
          [...providerResponseSecretValues(secrets), ...(token ? [token] : [])],
          undefined,
          undefined,
          provider === 'soundcharts'
            ? lookup
              ? soundchartsSpotifyPlaylistLookupCapturePolicy
              : soundchartsSpotifyPlaylistSearchCapturePolicy
            : publicSpotifySearchCapturePolicy(provider),
          capture,
        )
        const request = createProviderRequest(plugin, context.assertActive, {
          maxSlotWaitMs: context.maxSlotWaitMs,
          beginResponseCapture: recorder('task'),
        })
        let result: z.infer<typeof PublicSpotifyPlaylistSearchPageSchema>
        if (provider === 'soundcharts' && token) {
          if (lookup) {
            const playlist = await lookupSoundchartsSpotifyPlaylist(
              input.spotifyPlaylistId,
              { request, token },
            )
            result = { playlists: playlist ? [playlist] : [] }
          } else {
            result = await searchSoundchartsSpotifyPlaylists(
              input.query,
              input.offset,
              { request, token },
            )
          }
        } else if (provider !== 'soundcharts' && !lookup) {
          result = {
            playlists: await searchPublicSpotifyPlaylists(
              provider,
              request,
              secrets,
              input.query,
            ),
          }
        } else {
          throw new Error(
            'Playlist request is missing its provider connection.',
          )
        }
        recorder.assertStored()
        return PublicSpotifyPlaylistSearchPageSchema.parse(result)
      },
      context.assertActive,
      lookup ? lookupAction : searchAction,
    )
    return {
      outcome: 'complete',
      message: `Found ${page.playlists.length} playlists.`,
      options: {
        playlists: page.playlists,
        nextOffset: page.nextOffset ?? null,
      },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return {
      outcome: 'failed',
      error: error instanceof ServerError && error.cause ? error.cause : error,
    }
  }
}

export function runPublicSpotifySearch(
  context: TaskJobContext,
  input: Record<string, unknown>,
) {
  const {
    provider,
    query,
    offset = 0,
  } = PublicSpotifyPlaylistSearchInputSchema.parse(input)
  return runPublicSpotifyRead(context, provider, { query, offset })
}

export function runPublicSpotifyUrlLookup(
  context: TaskJobContext,
  input: Record<string, unknown>,
) {
  return runPublicSpotifyRead(
    context,
    'soundcharts',
    PublicSpotifyPlaylistUrlLookupSchema.parse(input),
  )
}

function requirePublicSpotifyJob(
  job: Awaited<ReturnType<typeof createTaskJob>>,
  operation: 'search' | 'lookup',
) {
  if (job.status === 'running' || job.status === 'queued')
    throw new ServerError({
      statusCode: 409,
      message: `This playlist ${operation} is still running.`,
    })
  if (job.status === 'succeeded') return
  const error = job.errorMessage ?? ''
  throw new ServerError({
    statusCode: 502,
    message:
      error.includes('HTTP 402') ||
      error.includes('credits or spending allowance are exhausted')
        ? 'The selected provider has no credits available.'
        : error.includes('HTTP 403')
          ? 'The selected provider denied access. Check the provider plan and credentials.'
          : `Playlist ${operation} did not finish. Check Jobs before trying again.`,
  })
}

export async function submitPublicSpotifySearch(
  input: z.infer<typeof PublicSpotifyPlaylistSearchInputSchema>,
  userId: string,
) {
  const job = await createTaskJob(PUBLIC_SPOTIFY_SEARCH_TASK, userId, {
    taskOptions: input,
  })
  requirePublicSpotifyJob(job, 'search')
  return PublicSpotifyPlaylistSearchSchema.parse({
    jobId: job.id,
    provider: input.provider,
    playlists: job.options.playlists,
    nextOffset: job.options.nextOffset,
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
  const provider = result.data.provider
  const { spotifyPlaylistId } = target
  const address = await spotifyPlaylistAddress(spotifyPlaylistId)
  await assertPublicSpotifyReadAllowed(address, { spotifyPlaylistId, userId })
  const responseId = await requirePlaylistReceipt(input.jobId, provider)
  if (provider === 'soundcharts')
    return {
      playlistId: await retainSoundchartsResult(
        target,
        input.jobId,
        responseId,
      ),
    }
  const playlistId = await ensurePublicSpotifyPlaylist(target, {
    provider,
    jobId: input.jobId,
    responseId,
  })
  const identity = await publicPlaylistSource(db, playlistId, userId)
  await choosePlaylistProvider(identity, provider, false)
  return { playlistId }
}

async function requirePlaylistReceipt(jobId: string, provider: SearchProvider) {
  const responseId = await latestCatalogResponseId(db, jobId, provider)
  if (!responseId)
    throw new ServerError({
      statusCode: 404,
      message: 'Playlist evidence not found.',
    })
  return responseId
}

async function retainSoundchartsResult(
  target: z.infer<typeof PublicSpotifyPlaylistSearchResultSchema>,
  jobId: string,
  responseId: string,
) {
  const { spotifyPlaylistId, soundchartsPlaylistId } = target
  if (!soundchartsPlaylistId)
    throw new ServerError({
      statusCode: 404,
      message: 'Soundcharts playlist identity not found.',
    })
  return db.transaction(async (tx) => {
    await lockLibraryTrackWrites(tx)
    const address = await spotifyPlaylistAddress(spotifyPlaylistId, tx)
    const existing = address ? await readSoundchartsSource(tx, address) : null
    if (
      address &&
      existing?.providerPlaylistId === soundchartsPlaylistId &&
      existing.platformPlaylistId === spotifyPlaylistId
    )
      return address
    const [retained] = await observeSoundchartsPlaylists(
      tx,
      [
        {
          platform: 'spotify',
          platformPlaylistId: spotifyPlaylistId,
          providerPlaylistId: soundchartsPlaylistId,
          storefront: null,
          name: target.name,
          curator: null,
          subscriberCount: target.subscriberCount,
          artworkUrl: target.artworkUrl,
          sourceUrl: target.url,
        },
      ],
      {
        provider: 'soundcharts',
        operation: 'soundcharts-playlist-source',
        occurrenceKey: soundchartsPlaylistId,
        jobId,
        responseId,
      },
    )
    if (!retained || retained.source.platformPlaylistId !== spotifyPlaylistId)
      throw new ServerError({
        statusCode: 409,
        message: 'Soundcharts reports a conflicting Spotify playlist ID.',
      })
    return retained.playlistId
  })
}

export async function openPublicSpotifyPlaylistUrl(
  input: z.infer<typeof OpenPublicSpotifyPlaylistUrlInputSchema>,
  userId: string,
) {
  const link = parsePublicSpotifyPlaylistInput(input.url)
  if (link.kind !== 'url')
    throw new ServerError({
      statusCode: 422,
      message: 'Enter an open.spotify.com playlist URL.',
    })
  const { spotifyPlaylistId } = link
  const existing = await spotifyPlaylistAddress(spotifyPlaylistId)
  await assertPublicSpotifyReadAllowed(existing, { spotifyPlaylistId, userId })

  let playlistId: string
  if (input.provider === 'soundcharts') {
    const known = existing ? await readSoundchartsSource(db, existing) : null
    if (existing && known?.platformPlaylistId === spotifyPlaylistId) {
      playlistId = existing
    } else {
      const job = await createTaskJob(PUBLIC_SPOTIFY_URL_LOOKUP_TASK, userId, {
        taskOptions: { spotifyPlaylistId },
      })
      requirePublicSpotifyJob(job, 'lookup')
      const { playlists } = PublicSpotifyPlaylistSearchPageSchema.parse(
        job.options,
      )
      const target = playlists.find(
        (playlist) => playlist.spotifyPlaylistId === spotifyPlaylistId,
      )
      if (!target)
        throw new ServerError({
          statusCode: 404,
          message: 'Soundcharts could not find this Spotify playlist.',
        })
      playlistId = await retainSoundchartsResult(
        target,
        job.id,
        await requirePlaylistReceipt(job.id, 'soundcharts'),
      )
    }
  } else {
    const origin = existing
      ? await readPublicPlaylistOrigin(db, existing)
      : null
    playlistId =
      existing && origin
        ? existing
        : await ensurePublicSpotifyPlaylistLink(spotifyPlaylistId)
  }
  await choosePlaylistProvider(
    await publicPlaylistSource(db, playlistId, userId),
    input.provider,
    false,
  )
  return { playlistId }
}
