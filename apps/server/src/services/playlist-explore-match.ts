import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { and, gte, inArray, or, sql } from 'drizzle-orm'
import {
  PlaylistMatchQuoteSchema,
  type PlaylistExploreParams,
  type PlaylistMatchQuote,
} from '@repo/schemas/playlist-explore'
import { spotifyTrackUri } from '@repo/schemas/playback-items'
import { SONOVAULT_SIMILAR_LOOKUP_TASK } from '@repo/schemas/sonovault'
import { spotifyTrackSearchQuery } from '@repo/schemas/spotify-track-search'
import {
  SIMILAR_LOOKUP_ROW_LIMIT,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
} from '@repo/schemas/tidal'
import { env } from '@/env'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { scrapeJob } from '@/schemas/db'
import { resumeJobProvider } from './job-dispatch-context'
import { insertPreparedTaskJob } from './jobs'
import {
  planLastfmLookups,
  prepareLastfmSonovaultLookup,
  prepareLastfmSpotifyLookup,
  SONOVAULT_BATCH,
  type SearchEntry,
} from './lastfm-similar-lookup'
import { playlistMatchPage } from './playlist-explore'
import { playlistMatchJobs } from './playlist-match-jobs'
import { getProviderSafety } from './provider-requests'
import { mapLastfmSuggestions, mapSuggestions } from './similar-library-matches'
import { lookupJobKeys, lookupTasks } from './similar-lookup'
import { similarRowPlayback } from './similar-playback-match'
import {
  similarTrackCheck,
  type SimilarTrackCheck,
} from './sonovault-similar-lookup'
import {
  eligibleSpotifyLookups,
  similarCoreOwners,
  unfamiliarSuggestion,
} from './tidal-similar'

const QUOTE_MS = 5 * 60_000
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

function stale(): never {
  throw new ServerError({
    statusCode: 409,
    message:
      'This quote has changed or expired. Check the cost again before matching.',
  })
}

/** Pending work is global: two playlists or providers can name the same recording. */
async function reserved(
  database: Pick<typeof db, 'select'>,
  confirmation?: Pick<PlaylistMatchQuote, 'issuedAt' | 'signature'>,
) {
  const since = confirmation?.issuedAt
  const jobs = await database
    .select({ options: scrapeJob.options })
    .from(scrapeJob)
    .where(
      and(
        lookupTasks,
        or(
          inArray(scrapeJob.status, ['queued', 'running']),
          // A spent receipt stays spent independent of worker clock skew.
          confirmation
            ? sql`${scrapeJob.options}->'playlistMatch'->>'receipt' = ${digest(confirmation.signature)}`
            : undefined,
          since === undefined
            ? undefined
            : gte(scrapeJob.createdAt, new Date(since)),
          since === undefined
            ? undefined
            : gte(scrapeJob.finishedAt, new Date(since)),
        ),
      ),
    )
  const keys = new Set<string>()
  for (const { options } of jobs) {
    const held = lookupJobKeys(options)
    for (const code of held?.isrcs ?? []) keys.add('isrc:' + code)
    for (const path of held?.paths ?? []) keys.add('path:' + path)
  }
  return keys
}

async function plan(
  params: PlaylistExploreParams,
  userId: string,
  issuedAt: number,
) {
  const page = await playlistMatchPage(params, userId)
  const now = new Date()
  const tidal = page.rows.flatMap((row) => row.tidal ?? [])
  const lastfm = page.rows.flatMap((row) => row.lastfm ?? [])
  const [mapped, owners, eligible, lastfmItems, pending, safety] =
    await Promise.all([
      mapSuggestions(db, 'track', tidal),
      similarCoreOwners('track', tidal),
      eligibleSpotifyLookups(db, 'track', tidal, now),
      mapLastfmSuggestions(db, lastfm),
      reserved(db),
      getProviderSafety('sonovault'),
    ])
  const core = new Set(
    mapped
      .filter((item) => !unfamiliarSuggestion(item, owners))
      .map((item) => item.tidalId),
  )
  const due = new Set(eligible.map(({ suggestion }) => suggestion.tidalId))
  const lastfmPlan = await planLastfmLookups(db, lastfmItems, {
    now,
    retryOutOfTime: false,
  })
  const byPath = new Map(
    lastfmPlan.searches.map((item) => [item.lastfmPath, item]),
  )
  const byCode = new Map(lastfmPlan.sonovault.map((item) => [item.code, item]))
  const checks: SimilarTrackCheck[] = []
  const searches: SearchEntry[] = []
  const keys = new Set<string>()
  const skips = {
    matched: page.ranks.length - page.rows.length,
    pending: 0,
    core: 0,
    ambiguous: 0,
    recent: 0,
    unavailable: 0,
    duplicate: 0,
  }
  for (const row of page.rows) {
    const { tidal: item, lastfm: other } = row
    if (
      [item, other].some(
        (entry) =>
          entry &&
          similarRowPlayback(entry).recordings.some((id) =>
            spotifyTrackUri(id),
          ),
      )
    ) {
      skips.matched++
      continue
    }
    if (item && core.has(item.tidalId)) {
      skips.core++
      continue
    }
    const fromTidal = item && similarTrackCheck(item)
    const isrc =
      other?.musicbrainz?.status === 'matched' ? other.musicbrainz.isrc : null
    const code = fromTidal?.code ?? isrc
    const path = other?.lastfmPath
    const key = code ? 'isrc:' + code : path ? 'path:' + path : null
    if (
      !key ||
      (!code &&
        (!other ||
          !spotifyTrackSearchQuery(other.title, other.artists[0] ?? '')))
    ) {
      skips.unavailable++
      continue
    }
    if (
      pending.has(key) ||
      (path && pending.has('path:' + path)) ||
      (isrc && pending.has('isrc:' + isrc))
    ) {
      skips.pending++
      continue
    }
    if (keys.has(key)) {
      skips.duplicate++
      continue
    }
    const check = fromTidal ?? (isrc ? byCode.get(isrc) : undefined)
    const search = path ? byPath.get(path) : undefined
    if (fromTidal && item && !due.has(item.tidalId)) {
      if (item.state === 'none') skips.recent++
      else if (item.state === 'unsearched') skips.ambiguous++
      else skips.matched++
      continue
    }
    if (check) checks.push(check)
    else if (!code && search && !search.isrc) searches.push(search)
    else {
      skips.recent++
      continue
    }
    keys.add(key)
  }
  const bypass = safety.halted || safety.cooldownUntil !== null
  const tracks = bypass ? [] : checks
  const codes = bypass ? checks.map(({ code }) => code) : []
  const rows = checks.length + searches.length
  if (rows > SIMILAR_LOOKUP_ROW_LIMIT) stale()
  const amounts = {
    rows,
    skips,
    skipped: page.ranks.length - rows,
    sonovault: tracks.length,
    spotify: codes.length + searches.length,
    spotifyMax: rows,
    catalogueMax: Math.ceil(tracks.length / SONOVAULT_BATCH) + rows,
    issuedAt,
  }
  // A client-supplied total alone could be increased or reused for different
  // recordings at the same price. Authenticate only a local digest, never a
  // provider payload. No job, stored quote or provider request on this path.
  const intent = digest([
    userId,
    params.kind,
    params.id,
    page.id,
    page.version,
    page.entries,
    page.seeds,
    page.ranks,
    amounts,
    tracks,
    codes,
    searches,
  ])
  const signature = createHmac('sha256', env.MEDIA_ENCRYPTION_KEY)
    .update('playlist-match-v1:' + intent)
    .digest('hex')
  const quote = PlaylistMatchQuoteSchema.parse({ ...amounts, signature })
  return {
    quote,
    keys,
    tracks,
    codes,
    searches,
    scope: {
      id: page.id,
      kind: page.kind,
      title: page.title.slice(0, 500),
      receipt: digest(signature),
    },
  }
}

export async function quotePlaylistExplore(
  params: PlaylistExploreParams,
  userId: string,
): Promise<PlaylistMatchQuote> {
  return (await plan(params, userId, Date.now())).quote
}

export async function matchPlaylistExplore(
  params: PlaylistExploreParams,
  userId: string,
  input: PlaylistMatchQuote,
) {
  const { signature, ...offered } = PlaylistMatchQuoteSchema.parse(input)
  const { issuedAt } = offered
  if (issuedAt > Date.now() || Date.now() - issuedAt > QUOTE_MS) stale()
  const admitted = await db.transaction(async (tx) => {
    // Do not queue behind a writer with an already-read plan. Check all
    // mutable inputs only after admission, or require a fresh confirmation.
    const lock = await tx.execute(
      sql`select 1 where pg_try_advisory_xact_lock(614104)`,
    )
    if (!lock.rows.length) stale()
    const { quote, keys, tracks, codes, searches, scope } = await plan(
      params,
      userId,
      issuedAt,
    )
    const { signature: expected, ...amounts } = quote
    if (
      !quote.rows ||
      JSON.stringify(offered) !== JSON.stringify(amounts) ||
      !timingSafeEqual(
        Buffer.from(signature, 'hex'),
        Buffer.from(expected, 'hex'),
      )
    )
      stale()

    // A playlist is not a seed track. Keep these jobs out of the lookup
    // history of any track with a coincidentally identical ID.
    const common = {
      itemId: scope.receipt,
      kind: 'track',
      similarProvider: 'explore',
      playlistMatch: scope,
      originJobId: scope.receipt,
    }
    const batches: Awaited<ReturnType<typeof prepareLastfmSonovaultLookup>>[] =
      []
    for (let start = 0; start < tracks.length; start += SONOVAULT_BATCH) {
      batches.push(
        await prepareLastfmSonovaultLookup(userId, {
          ...common,
          batch: batches.length,
          tracks: tracks.slice(start, start + SONOVAULT_BATCH),
        }),
      )
    }
    const spotify =
      codes.length + searches.length
        ? await prepareLastfmSpotifyLookup(userId, {
            ...common,
            codes,
            searches,
          })
        : null
    if (spotify) {
      const safety = await getProviderSafety('spotify')
      if (safety.halted || safety.cooldownUntil)
        throw new ServerError({
          statusCode: 429,
          message: 'Spotify requests are paused. Check the cost again later.',
        })
    }
    // Use the same admission lock as createTaskJob and commit the whole click
    // together. Include work that finished since the quote, even cancelled
    // jobs or a failed batch with no stored match.
    const taken = await reserved(tx, quote)
    if (
      Date.now() - issuedAt > QUOTE_MS ||
      [...keys].some((key) => taken.has(key))
    )
      stale()
    for (const batch of batches)
      await insertPreparedTaskJob(
        tx,
        SONOVAULT_SIMILAR_LOOKUP_TASK,
        userId,
        batch,
      )
    if (spotify)
      await insertPreparedTaskJob(
        tx,
        SPOTIFY_SIMILAR_LOOKUP_TASK,
        userId,
        spotify,
      )
    return { scope, sonovault: batches.length > 0, spotify: Boolean(spotify) }
  })
  if (admitted.sonovault) await resumeJobProvider('sonovault')
  if (admitted.spotify) await resumeJobProvider('spotify')
  return playlistMatchJobs(admitted.scope, userId, admitted.scope.receipt)
}
