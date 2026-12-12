import { randomUUID } from 'node:crypto'
import { and, desc, gt, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { SONOVAULT_SIMILAR_LOOKUP_TASK } from '@repo/schemas/sonovault'
import {
  LastfmSuggestionSchema,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
  SimilarLookupInputSchema,
  TidalSuggestionSchema,
  type LastfmSuggestion,
  type SimilarLookupPlan,
  type SimilarLookupResult,
  type SimilarLookupRow,
  type SimilarLookupState,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { validIsrc } from '@/lib/isrc'
import { scrapeJob } from '@/schemas/db'
import { createTaskJob } from './jobs'
import {
  SONOVAULT_BATCH,
  planLastfmLookups,
  type SearchEntry,
} from './lastfm-similar-lookup'
import { getProviderSafety } from './provider-requests'
import { hopSuggestions, requireSeed, seedList } from './similar-hops'
import { mapLastfmSuggestions, mapSuggestions } from './similar-library-matches'
import {
  similarTrackCheck,
  type SimilarTrackCheck,
} from './sonovault-similar-lookup'
import {
  eligibleSpotifyLookups,
  similarCoreOwners,
  similarJobColumns,
  summarizeSimilarJob,
  unfamiliarSuggestion,
} from './tidal-similar'

type Reader = Pick<typeof db, 'select' | 'execute'>

/** How far back, and how many, Match click jobs Explore shows on its rows. */
const STATE_WINDOW_MS = 24 * 60 * 60 * 1000
const STATE_JOB_LIMIT = 50

const itemId = z.string().trim().min(1).max(200)
const TidalListSchema = z.array(TidalSuggestionSchema)
const LastfmListSchema = z.array(LastfmSuggestionSchema)

/** The ISRCs and Last.fm paths a lookup job's options hold. */
const LookupJobKeysSchema = z.object({
  tracks: z.array(z.object({ code: z.string() })).default([]),
  codes: z.array(z.string()).default([]),
  searches: z
    .array(z.object({ lastfmPath: z.string(), isrc: z.string().optional() }))
    .default([]),
})

/** What a click queues: the plan and the lookups behind its counts. */
type LookupWork = {
  plan: SimilarLookupPlan
  /** ISRCs for Sonovault, each once. */
  sonovault: SimilarTrackCheck[]
  /** ISRCs searched on Spotify directly, Sonovault refusing work now. */
  codes: string[]
  /** Last.fm suggestions searched on Spotify by name. */
  searches: SearchEntry[]
  /**
   * The ISRC each row looked up by ISRC is sent as, one per row; the other
   * rows are the name searches.
   */
  rowIsrcs: string[]
}

/**
 * Every suggestion Explore can show for the seed, by TIDAL ID and Last.fm
 * path: its own stored lists at every position, then the tracks its stored
 * branch lists name (SIMILAR-23). The seed's own copy of a track wins.
 */
async function explorableSuggestions(database: Reader, id: string) {
  const [tidal, lastfm, hops] = await Promise.all([
    seedList(database, id, 'tidal'),
    seedList(database, id, 'lastfm'),
    hopSuggestions(database, id),
  ])
  const tidalByKey = new Map<string, TidalSuggestion>()
  for (const item of TidalListSchema.safeParse(tidal).data ?? [])
    if (!tidalByKey.has(item.tidalId)) tidalByKey.set(item.tidalId, item)
  for (const [key, item] of hops.tidal)
    if (!tidalByKey.has(key)) tidalByKey.set(key, item)
  const lastfmByKey = new Map<string, LastfmSuggestion>()
  for (const item of LastfmListSchema.safeParse(lastfm).data ?? [])
    if (!lastfmByKey.has(item.lastfmPath))
      lastfmByKey.set(item.lastfmPath, item)
  for (const [key, item] of hops.lastfm)
    if (!lastfmByKey.has(key)) lastfmByKey.set(key, item)
  return { tidal: tidalByKey, lastfm: lastfmByKey }
}

function notOnList(): never {
  throw new ServerError({
    statusCode: 404,
    message: 'Similar track not found in the stored lists.',
  })
}

/** The requested rows' suggestions; a row on no stored list is refused. */
function resolveRows(
  rows: readonly SimilarLookupRow[],
  lists: Awaited<ReturnType<typeof explorableSuggestions>>,
) {
  const tidal: TidalSuggestion[] = []
  const lastfm: LastfmSuggestion[] = []
  for (const { provider, key } of rows) {
    if (provider === 'tidal') {
      const item = lists.tidal.get(key)
      if (!item) notOnList()
      tidal.push(item)
      continue
    }
    const item = lists.lastfm.get(key)
    if (!item) notOnList()
    lastfm.push(item)
  }
  return { tidal, lastfm }
}

/**
 * What a Match click on these rows looks up now (SIMILAR-24), with no
 * provider request and no job. A TIDAL row goes to Sonovault by its ISRC,
 * Spotify's ISRC search as the fallback, under the rules a TIDAL read applies
 * to its first 20 positions: not in the library by ISRC or TIDAL ID, not
 * Core's, a valid ISRC whose Spotify lookup is due. A Last.fm row is planned
 * as a Last.fm read plans its first 100. Each ISRC is sent once across both
 * providers. While Sonovault is halted or cooling down, as `createTaskJob`
 * would refuse it, its ISRCs are counted as Spotify ISRC searches instead.
 * A row whose ISRC or Last.fm path a queued or running lookup of the seed
 * holds (`similarLookupState`), a read's or an earlier click's, is skipped:
 * a Sonovault job does not check what another stored, so nothing else
 * stops it being paid for twice.
 */
async function planLookups(input: {
  id: string
  rows: readonly SimilarLookupRow[]
}): Promise<LookupWork> {
  const id = itemId.parse(input.id)
  const { rows } = SimilarLookupInputSchema.parse({ rows: input.rows })
  await requireSeed(db, id)
  const now = new Date()
  const { tidal, lastfm } = resolveRows(
    rows,
    await explorableSuggestions(db, id),
  )
  const [tidalItems, coreOwners, eligible, lastfmItems, safety, state] =
    await Promise.all([
      mapSuggestions(db, 'track', tidal),
      similarCoreOwners('track', tidal),
      eligibleSpotifyLookups(db, 'track', tidal, now),
      mapLastfmSuggestions(db, lastfm),
      getProviderSafety('sonovault'),
      similarLookupState(db, id),
    ])
  const pendingIsrcs = new Set(state.pending.isrcs)
  const pendingPaths = new Set(state.pending.paths)
  const due = new Set(eligible.map(({ suggestion }) => suggestion.tidalId))
  const checks = new Map<string, SimilarTrackCheck>()
  const rowIsrcs: string[] = []
  for (const item of tidalItems) {
    if (!due.has(item.tidalId) || !unfamiliarSuggestion(item, coreOwners))
      continue
    const check = similarTrackCheck(item)
    if (!check || pendingIsrcs.has(check.code)) continue
    if (!checks.has(check.code)) checks.set(check.code, check)
    rowIsrcs.push(check.code)
  }
  const tidalRows = rowIsrcs.length
  // A suggestion MusicBrainz ran out of time for is searched by name here,
  // not asked again first (`retry`): the Spotify job writes a retried answer
  // only onto the seed's own stored Last.fm list, and a clicked row can be
  // on a branch list.
  const lastfmPlan = await planLastfmLookups(
    db,
    lastfmItems.filter(
      ({ lastfmPath, musicbrainz }) =>
        !pendingPaths.has(lastfmPath) &&
        !(
          musicbrainz?.status === 'matched' &&
          musicbrainz.isrc &&
          pendingIsrcs.has(musicbrainz.isrc)
        ),
    ),
    {
      now,
      retryOutOfTime: false,
      planned: new Set(checks.keys()),
    },
  )
  for (const check of lastfmPlan.sonovault) checks.set(check.code, check)
  for (const { lastfmPath, musicbrainz } of lastfmItems)
    if (
      lastfmPlan.paths.has(lastfmPath) &&
      musicbrainz?.status === 'matched' &&
      musicbrainz.isrc
    )
      rowIsrcs.push(musicbrainz.isrc)
  const sonovaultRefused = safety.halted || safety.cooldownUntil !== null
  const isrcs = [...checks.values()]
  const sonovault = sonovaultRefused ? [] : isrcs
  const codes = sonovaultRefused ? isrcs.map(({ code }) => code) : []
  // A searched ISRC is Sonovault's fallback, which its job queues itself.
  const searches = lastfmPlan.searches.filter(({ isrc }) => !isrc)
  const spotify = searches.length + codes.length
  const looked = tidalRows + lastfmPlan.paths.size
  return {
    plan: {
      rows: looked,
      skipped: rows.length - looked,
      sonovault: sonovault.length,
      spotify,
      spotifyMax: spotify + sonovault.length,
    },
    sonovault,
    codes,
    searches,
    rowIsrcs,
  }
}

/** What a Match click would spend now (SIMILAR-24): no request, no job. */
export async function planSimilarLookup(input: {
  id: string
  rows: readonly SimilarLookupRow[]
}): Promise<SimilarLookupPlan> {
  return (await planLookups(input)).plan
}

async function summarizeJobs(ids: readonly string[]) {
  if (!ids.length) return []
  const rows = await db
    .select(similarJobColumns)
    .from(scrapeJob)
    .where(inArray(scrapeJob.id, [...ids]))
  const byId = new Map(rows.map((row) => [row.jobId, row]))
  return ids.flatMap((id) => summarizeSimilarJob(byId.get(id)) ?? [])
}

/**
 * A Match click (SIMILAR-24): queues what `planSimilarLookup` counts, as a
 * Last.fm read queues its later positions, through the existing paid lookups
 * and their gates: the ISRCs in Sonovault jobs of 20, each queueing the
 * Spotify ISRC search of its misses, and one Spotify job with the name
 * searches and the ISRCs whose Sonovault job could not be queued. The jobs
 * are `explore` jobs of one fresh origin ID, so neither stored list follows
 * them and no other click's or read's job stands in for them. When Spotify
 * refuses its job after Sonovault jobs were queued, the result says why
 * (`refused`) and counts only the rows whose lookups were queued; the others
 * hold no job, so they can be matched again. With nothing queued, the
 * refusal answers the click.
 */
export async function lookUpSimilarRows(
  userId: string | null,
  input: { id: string; rows: readonly SimilarLookupRow[] },
): Promise<SimilarLookupResult> {
  const work = await planLookups(input)
  const id = itemId.parse(input.id)
  const originJobId = randomUUID()
  const jobIds: string[] = []
  const codes = [...work.codes]
  for (let start = 0; start < work.sonovault.length; start += SONOVAULT_BATCH) {
    const tracks = work.sonovault.slice(start, start + SONOVAULT_BATCH)
    try {
      const job = await createTaskJob(SONOVAULT_SIMILAR_LOOKUP_TASK, userId, {
        taskOptions: {
          similarProvider: 'explore',
          kind: 'track',
          itemId: id,
          originJobId,
          batch: start / SONOVAULT_BATCH,
          tracks,
        },
      })
      jobIds.push(job.id)
    } catch (error) {
      if (!(error instanceof ServerError)) throw error
      codes.push(...tracks.map(({ code }) => code))
    }
  }
  let refused: string | null = null
  if (codes.length + work.searches.length)
    try {
      const job = await createTaskJob(SPOTIFY_SIMILAR_LOOKUP_TASK, userId, {
        taskOptions: {
          similarProvider: 'explore',
          kind: 'track',
          itemId: id,
          originJobId,
          codes,
          searches: work.searches,
        },
      })
      jobIds.push(job.id)
    } catch (error) {
      // With nothing queued, Spotify's refusal answers the click.
      if (!(error instanceof ServerError) || !jobIds.length) throw error
      refused = error.message
    }
  // A refused Spotify job held the name searches and the ISRCs in `codes`.
  const lost = new Set(codes)
  const rows =
    refused === null
      ? work.plan.rows
      : work.rowIsrcs.filter((code) => !lost.has(code)).length
  return {
    ...work.plan,
    rows,
    jobs: await summarizeJobs(jobIds),
    refused,
  }
}

/** The ISRCs, in their stored form, and Last.fm paths a lookup job holds. */
export function lookupJobKeys(options: unknown) {
  const keys = LookupJobKeysSchema.safeParse(options).data
  if (!keys) return null
  return {
    isrcs: [
      ...keys.tracks.map(({ code }) => code),
      ...keys.codes,
      ...keys.searches.flatMap(({ isrc }) => isrc ?? []),
    ].flatMap((code) => validIsrc(code) ?? []),
    paths: keys.searches.map(({ lastfmPath }) => lastfmPath),
  }
}

export const lookupTasks = sql`${scrapeJob.options}->>'task' in (${SPOTIFY_SIMILAR_LOOKUP_TASK}, ${SONOVAULT_SIMILAR_LOOKUP_TASK})`
/** A Match click's job, as opposed to a TIDAL or Last.fm read's. */
const ExploreJobSchema = z.object({ similarProvider: z.literal('explore') })

/**
 * The seed's lookups as Explore shows them on its rows (SIMILAR-24).
 * `pending` is every ISRC and Last.fm path a queued or running Sonovault or
 * Spotify lookup of the seed holds, whoever queued it and whenever: a TIDAL
 * read, a Last.fm read or a Match click, so no click sends them again. The
 * rest comes from Match clicks' `explore` jobs of the last day, newest first:
 * the newest job holding a key that is not pending decides it, failed when
 * that job failed, with the error of the newest failed job that decides one.
 * `job` is the newest queued or running click job, else the newest.
 */
export async function similarLookupState(
  database: Pick<typeof db, 'select'>,
  id: string,
): Promise<SimilarLookupState> {
  const columns = { ...similarJobColumns, options: scrapeJob.options }
  const order = [desc(scrapeJob.createdAt), desc(scrapeJob.id)]
  const ofSeed = sql`${scrapeJob.options}->>'itemId' = ${id}`
  const explore = sql`${scrapeJob.options}->>'similarProvider' = 'explore'`
  const [active, jobs] = await Promise.all([
    database
      .select(columns)
      .from(scrapeJob)
      .where(
        and(
          lookupTasks,
          ofSeed,
          inArray(scrapeJob.status, ['queued', 'running']),
        ),
      )
      .orderBy(...order),
    database
      .select(columns)
      .from(scrapeJob)
      .where(
        and(
          lookupTasks,
          ofSeed,
          explore,
          gt(scrapeJob.createdAt, new Date(Date.now() - STATE_WINDOW_MS)),
        ),
      )
      .orderBy(...order)
      .limit(STATE_JOB_LIMIT),
  ])
  const pendingIsrcs = new Set<string>()
  const pendingPaths = new Set<string>()
  for (const job of active) {
    const keys = lookupJobKeys(job.options)
    for (const isrc of keys?.isrcs ?? []) pendingIsrcs.add(isrc)
    for (const path of keys?.paths ?? []) pendingPaths.add(path)
  }
  const decided = new Set<string>()
  const undecided = (
    kind: string,
    keys: readonly string[],
    pending: ReadonlySet<string>,
  ) =>
    keys.filter((key) => {
      const at = `${kind}:${key}`
      if (pending.has(key) || decided.has(at)) return false
      decided.add(at)
      return true
    })
  const failed: SimilarLookupState['pending'] = { isrcs: [], paths: [] }
  let error: string | null = null
  let errorSeen = false
  for (const job of jobs) {
    const keys = lookupJobKeys(job.options)
    if (!keys) continue
    const isrcs = undecided('isrc', keys.isrcs, pendingIsrcs)
    const paths = undecided('path', keys.paths, pendingPaths)
    if (job.status !== 'failed') continue
    failed.isrcs.push(...isrcs)
    failed.paths.push(...paths)
    if (!errorSeen && isrcs.length + paths.length) {
      errorSeen = true
      error = job.errorMessage
    }
  }
  const latest =
    active.find(({ options }) => ExploreJobSchema.safeParse(options).success) ??
    jobs[0]
  const job = summarizeSimilarJob(
    latest && {
      jobId: latest.jobId,
      status: latest.status,
      errorMessage: latest.errorMessage,
      createdAt: latest.createdAt,
      finishedAt: latest.finishedAt,
    },
  )
  return {
    job,
    pending: { isrcs: [...pendingIsrcs], paths: [...pendingPaths] },
    failed: { ...failed, error },
  }
}
