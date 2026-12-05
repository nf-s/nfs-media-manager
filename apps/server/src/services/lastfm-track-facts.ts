import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { isProviderItemNotFoundError } from '@repo/media-plugin-sdk'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import {
  LASTFM_TRACK_STATS_FRESH_DAYS,
  LASTFM_TRACK_STATS_JOB_SIZE,
  LASTFM_TRACK_STATS_TASK,
  LastfmTrackStatsInputSchema,
  LastfmTrackStatsParamsSchema,
  type LastfmTrackStatsInput,
} from '@repo/schemas/lastfm'
import { albumNameKey } from '@/lib/album-import-candidates'
import { parseTrackNumberPrefix } from '@/lib/album-track-aliases'
import { db } from '@/lib/db'
import { createStableId } from '@/lib/media-utils'
import {
  createProviderResponseRecorder,
  providerResponseSecretValues,
} from '@/lib/provider-response-history'
import {
  createScrobbleTrackMatcher,
  type MatchLibraryTrack,
} from '@/lib/track-matching'
import { lastfmPlugin, requestLastFm } from '@/plugins/builtin/lastfm'
import {
  artistProviderSnapshot,
  providerResponse,
  trackFact,
} from '@/schemas/db'
import { requireTrackSelectionScope } from './catalog-scope'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { providerOperation } from './manual-add'
import { createProviderRequest } from './provider-requests'
import { saveProviderResponseCapture } from './provider-response-history'
import { lastfmTrackFactProvider } from './track-facts'
import { libraryTracks } from './track-links'

type Database = Pick<typeof db, 'execute' | 'insert' | 'select'>

const LASTFM_TRACK_FACT_PROVIDER = lastfmTrackFactProvider

const DAY_MS = 24 * 60 * 60 * 1000
const WRITE_BATCH = 500
const RESPONSE_BATCH = 50
/** Last.fm asks for no more than about one request a second. */
const REQUEST_SPACING_MS = 1000

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

// Last.fm writes counts as strings in some responses and numbers in others.
const CountSchema = z.union([
  z.number().int().nonnegative(),
  z
    .string()
    .regex(/^\d{1,15}$/)
    .transform(Number),
])
const CountedTrackSchema = z.object({
  name: z.string().trim().min(1),
  artist: z.object({ name: z.string().trim().min(1) }),
  listeners: CountSchema.optional(),
  playcount: CountSchema.optional(),
})
const TopTracksBodySchema = z.object({
  toptracks: z.object({ track: z.union([z.array(z.unknown()), z.unknown()]) }),
})
const TrackInfoBodySchema = z.object({ track: CountedTrackSchema })

/** A Last.fm track and its counts as one response reported them. */
export type LastfmTrackCounts = {
  trackName: string
  artistName: string
  listeners: number | null
  playcount: number | null
}

function counts(track: z.infer<typeof CountedTrackSchema>): LastfmTrackCounts {
  return {
    trackName: track.name,
    artistName: track.artist.name,
    listeners: track.listeners ?? null,
    playcount: track.playcount ?? null,
  }
}

/**
 * The counted tracks in a stored Last.fm body: the list of an artist's top
 * tracks, or the one track of `track.getInfo`. Album and search bodies have
 * no track counts.
 */
export function storedLastfmTrackCounts(text: string): LastfmTrackCounts[] {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return []
  }
  const info = TrackInfoBodySchema.safeParse(body)
  if (info.success) return [counts(info.data.track)]
  const top = TopTracksBodySchema.safeParse(body)
  if (!top.success) return []
  const { track } = top.data.toptracks
  // A single top track is an object rather than a list.
  return (Array.isArray(track) ? track : [track]).flatMap((entry) => {
    // One malformed entry does not hide the others.
    const parsed = CountedTrackSchema.safeParse(entry)
    return parsed.success ? [counts(parsed.data)] : []
  })
}

/** Strategies that name the same recording; an album-only match is too loose. */
const verifiedStrategies = new Set(['exact', 'normalized', 'version'])
const strategyRank = { exact: 0, normalized: 1, version: 2 } as const

function verifiedStrategy(strategy: string) {
  return strategy === 'exact' ||
    strategy === 'normalized' ||
    strategy === 'version'
    ? strategy
    : null
}

export type LastfmTrackFactEntry = {
  mediaItemId: string
  listeners: number | null
  playcount: number | null
  /** Whether the Last.fm track is the library track. */
  verified: boolean
  responseId: string | null
  fetchedAt: Date
}

/**
 * Stores Last.fm counts on library tracks. A newer reading replaces an older
 * one, but an unverified reading or a miss never replaces a verified one.
 */
export async function recordLastfmTrackFacts(
  database: Pick<typeof db, 'insert'>,
  entries: LastfmTrackFactEntry[],
) {
  const rows = new Map<string, typeof trackFact.$inferInsert>()
  for (const entry of entries) {
    const existing = rows.get(entry.mediaItemId)
    if (
      existing &&
      (existing.verified > entry.verified ||
        (existing.verified === entry.verified &&
          existing.fetchedAt > entry.fetchedAt))
    )
      continue
    rows.set(entry.mediaItemId, {
      mediaItemId: entry.mediaItemId,
      provider: LASTFM_TRACK_FACT_PROVIDER,
      listeners: entry.listeners,
      playcount: entry.playcount,
      verified: entry.verified,
      responseId: entry.responseId,
      fetchedAt: entry.fetchedAt,
    })
  }
  const values = [...rows.values()]
  for (let start = 0; start < values.length; start += WRITE_BATCH)
    await database
      .insert(trackFact)
      .values(values.slice(start, start + WRITE_BATCH))
      .onConflictDoUpdate({
        target: [trackFact.mediaItemId, trackFact.provider],
        set: {
          listeners: sql`excluded.listeners`,
          playcount: sql`excluded.playcount`,
          verified: sql`excluded.verified`,
          responseId: sql`excluded.response_id`,
          fetchedAt: sql`excluded.fetched_at`,
          updatedAt: sql`now()`,
        },
        setWhere: sql`excluded.fetched_at >= ${trackFact.fetchedAt}
          and (excluded.verified or not ${trackFact.verified})
          and (excluded.listeners, excluded.playcount, excluded.verified,
            excluded.response_id, excluded.fetched_at)
          is distinct from (${trackFact.listeners}, ${trackFact.playcount},
            ${trackFact.verified}, ${trackFact.responseId}, ${trackFact.fetchedAt})`,
      })
  return values.length
}

const StoredSourceRowsSchema = z.array(
  z.object({
    kind: z.enum(['response', 'snapshot']),
    id: z.string(),
    received_at: z.string().datetime(),
  }),
)
type StoredSource = z.infer<typeof StoredSourceRowsSchema>[number]

/** The body text of each source: a response's body, or a snapshot's top tracks. */
async function readSourceBodies(database: Database, sources: StoredSource[]) {
  const ids = (kind: StoredSource['kind']) =>
    sources.filter((source) => source.kind === kind).map(({ id }) => id)
  const responseIds = ids('response')
  const snapshotIds = ids('snapshot')
  const bodies = [
    ...(responseIds.length
      ? await database
          .select({
            id: providerResponse.id,
            text: sql<string | null>`${providerResponse.body}->>'text'`,
          })
          .from(providerResponse)
          .where(inArray(providerResponse.id, responseIds))
      : []),
    ...(snapshotIds.length
      ? await database
          .select({
            id: artistProviderSnapshot.id,
            text: sql<
              string | null
            >`(${artistProviderSnapshot.payload}->'topTracks')::text`,
          })
          .from(artistProviderSnapshot)
          .where(inArray(artistProviderSnapshot.id, snapshotIds))
      : []),
  ]
  return new Map(bodies.map((body) => [body.id, body.text]))
}

/**
 * Applies the counts in every stored Last.fm response (artists' top tracks
 * and track lookups) and every artist profile's saved top tracks to the
 * library tracks whose credited artist and title match them, as scrobbles
 * are matched. A later source replaces an earlier one. Makes no requests; a
 * second run changes nothing.
 */
export async function applyStoredLastfmTrackFacts(
  database: Database,
  { apply = false }: { apply?: boolean } = {},
) {
  const tracks = (await libraryTracks(database)).map(
    (track): MatchLibraryTrack => ({
      id: track.id,
      title: track.title,
      artists: track.artists,
      albumId: null,
    }),
  )
  const match = createScrobbleTrackMatcher(tracks)
  // Artist profiles keep their top tracks too, some without a saved response.
  const sources = StoredSourceRowsSchema.parse(
    (
      await database.execute(sql`
        select kind, id, received_at from (
          select 'response' as kind, r.id,
            to_char(coalesce(r.received_at, j.created_at),
              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as received_at,
            r.attempt, r.ordinal
          from provider_response r join scrape_job j on j.id = r.job_id
          where r.provider = ${LASTFM_TRACK_FACT_PROVIDER}
            and r.body_state = 'captured'
            and (r.body->>'text' like '{"toptracks"%' or r.body->>'text' like '{"track"%')
          union all
          select 'snapshot', s.id,
            to_char(s.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 0, 0
          from artist_provider_snapshot s
          where s.provider = ${LASTFM_TRACK_FACT_PROVIDER}
            and jsonb_typeof(s.payload->'topTracks') = 'object'
        ) sources
        order by received_at, kind, attempt, ordinal, id`)
    ).rows,
  )
  const best = new Map<
    string,
    LastfmTrackFactEntry & { rank: number; strategy: string; sourceId: string }
  >()
  let entriesRead = 0
  let entriesMatched = 0
  for (let start = 0; start < sources.length; start += RESPONSE_BATCH) {
    const batch = sources.slice(start, start + RESPONSE_BATCH)
    const textById = await readSourceBodies(database, batch)
    for (const source of batch) {
      const text = textById.get(source.id)
      if (!text) continue
      const fetchedAt = new Date(source.received_at)
      for (const counted of storedLastfmTrackCounts(text)) {
        entriesRead += 1
        const result = match({
          artistName: counted.artistName,
          trackName: counted.trackName,
          albumIds: [],
        })
        const strategy = result ? verifiedStrategy(result.strategy) : null
        if (!result || !strategy) continue
        entriesMatched += 1
        const rank = strategyRank[strategy]
        for (const mediaItemId of result.trackIds) {
          const existing = best.get(mediaItemId)
          // A closer name wins; between equals, the later source, and within
          // one source the entry with more listeners. A profile repeating a
          // saved response's counts keeps the link to that response.
          if (
            existing &&
            (existing.rank < rank ||
              (existing.rank === rank &&
                existing.sourceId === source.id &&
                (existing.listeners ?? -1) >= (counted.listeners ?? -1)) ||
              (existing.rank === rank &&
                existing.responseId !== null &&
                source.kind === 'snapshot' &&
                existing.listeners === counted.listeners &&
                existing.playcount === counted.playcount))
          )
            continue
          best.set(mediaItemId, {
            mediaItemId,
            listeners: counted.listeners,
            playcount: counted.playcount,
            verified: true,
            responseId: source.kind === 'response' ? source.id : null,
            fetchedAt,
            rank,
            strategy,
            sourceId: source.id,
          })
        }
      }
    }
  }
  const values = [...best.values()]
  const result = {
    apply,
    responses: sources.filter((source) => source.kind === 'response').length,
    snapshots: sources.filter((source) => source.kind === 'snapshot').length,
    entriesRead,
    entriesMatched,
    tracks: values.length,
    byStrategy: Object.fromEntries(
      [...verifiedStrategies].map((strategy) => [
        strategy,
        values.filter((entry) => entry.strategy === strategy).length,
      ]),
    ),
    written: 0,
  }
  if (!apply) return result
  result.written = await recordLastfmTrackFacts(database, values)
  return result
}

const TargetRowsSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    source_label: z.string().nullable(),
    artists: z.array(z.string()),
    scrobbled_artist: z.string().nullable(),
    scrobbled_track: z.string().nullable(),
    checked_at: z.string().datetime().nullable(),
    active: z.boolean(),
  }),
)

type LastfmTrackTarget = {
  id: string
  title: string
  artists: string[]
  /** The names Last.fm is asked for. */
  artistName: string
  trackName: string
  /** Asked by the track's own most-scrobbled name. */
  scrobbledName: boolean
  /** When counts were last read, or last asked for, whatever the answer. */
  checkedAt: Date | null
  active: boolean
}

export const activeStatsTrackIds = sql`select jsonb_array_elements_text(j.options->'trackIds')
  from scrape_job j
  where j.provider = ${LASTFM_TRACK_FACT_PROVIDER}
    and j.options->>'task' = ${LASTFM_TRACK_STATS_TASK}
    and j.status in ('queued', 'running')`

export function lastfmTrackCreditNames(id: SQL) {
  return sql`coalesce((select array_agg(a.name order by c.billing_order, a.name)
    from media_credit c join artist a on a.id = c.artist_id
    where c.media_item_id = ${id} and c.role = 'artist'), '{}')`
}

export function lastfmMostScrobbledName(id: SQL) {
  return sql`select s.artist_name, s.track_name
    from (
      select l.username, l.artist_key, l.track_key from lastfm_track_link l
      where l.track_media_item_id = ${id}
      union
      select l.username, l.artist_key, l.track_key from lastfm_track_source l
      where l.track_media_item_id = ${id}
    ) names
    join lastfm_scrobble s on s.username = names.username
      and s.artist_key = names.artist_key and s.track_key = names.track_key
    group by s.artist_name, s.track_name
    order by count(*) desc, s.artist_name, s.track_name
    limit 1`
}

/**
 * What to ask Last.fm for each track: the name its scrobbles were recorded
 * under when it has some, otherwise its title and first credited artist.
 */
export async function readLastfmTrackTargets(
  database: Pick<typeof db, 'execute'>,
  trackIds: string[],
): Promise<LastfmTrackTarget[]> {
  if (!trackIds.length) return []
  const rows = TargetRowsSchema.parse(
    (
      await database.execute(sql`
        select lt.media_item_id as id, mi.title, mi.source_label,
          ${lastfmTrackCreditNames(sql`lt.media_item_id`)} as artists,
          named.artist_name as scrobbled_artist, named.track_name as scrobbled_track,
          to_char(greatest(
            (select f.fetched_at from track_fact f
              where f.media_item_id = lt.media_item_id
                and f.provider = ${LASTFM_TRACK_FACT_PROVIDER}),
            -- A miss keeps verified counts, so the job records the attempt.
            (select max(j.finished_at) from scrape_job j
              where j.provider = ${LASTFM_TRACK_FACT_PROVIDER}
                and j.options->>'task' = ${LASTFM_TRACK_STATS_TASK}
                and j.status = 'succeeded'
                and j.options->'trackIds' ? lt.media_item_id)),
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as checked_at,
          lt.media_item_id in (${activeStatsTrackIds}) as active
        from library_track lt
        join media_item mi on mi.id = lt.media_item_id
        left join lateral (${lastfmMostScrobbledName(sql`lt.media_item_id`)}) named on true
        where lt.media_item_id in (${sql.join(
          trackIds.map((id) => sql`${id}`),
          sql`, `,
        )})
          and mi.metadata->>'legacyHidden' is distinct from 'true'`)
    ).rows,
  )
  return rows.flatMap((row) => {
    const scrobbledName =
      row.scrobbled_artist !== null && row.scrobbled_track !== null
    const numbered =
      row.source_label === 'lastfm'
        ? parseTrackNumberPrefix(row.title.trim())
        : undefined
    const artistName = row.scrobbled_artist ?? row.artists[0]
    const trackName =
      row.scrobbled_track ?? (numbered?.title ?? row.title).trim()
    if (!artistName?.trim() || !trackName) return []
    return [
      {
        id: row.id,
        title: row.title,
        artists: row.artists,
        artistName: artistName.trim(),
        trackName,
        scrobbledName,
        checkedAt: row.checked_at ? new Date(row.checked_at) : null,
        active: row.active,
      },
    ]
  })
}

function dueForStats(target: LastfmTrackTarget, refresh: boolean, now: Date) {
  return (
    refresh ||
    !target.checkedAt ||
    target.checkedAt.getTime() <
      now.getTime() - LASTFM_TRACK_STATS_FRESH_DAYS * DAY_MS
  )
}

/** Whether a Last.fm answer names the library track it was asked for. */
export function lastfmAnswerMatches(
  target: Pick<
    LastfmTrackTarget,
    'id' | 'title' | 'artists' | 'artistName' | 'trackName' | 'scrobbledName'
  >,
  answer: Pick<LastfmTrackCounts, 'artistName' | 'trackName'>,
) {
  // The track's own scrobbles were recorded under the name asked for.
  if (
    target.scrobbledName &&
    albumNameKey(answer.artistName) === albumNameKey(target.artistName) &&
    albumNameKey(answer.trackName) === albumNameKey(target.trackName)
  )
    return true
  const result = createScrobbleTrackMatcher([
    {
      id: target.id,
      title: target.title,
      artists: target.artists,
      albumId: null,
    },
  ])({
    artistName: answer.artistName,
    trackName: answer.trackName,
    albumIds: [],
  })
  return result !== null && verifiedStrategy(result.strategy) !== null
}

const JobOptionsSchema = LastfmTrackStatsParamsSchema.extend({
  groupKey: z.string().min(1).optional(),
  trackTitle: z.string().max(500).optional(),
})

export async function prepareLastfmTrackStats(
  _userId: string | null,
  input: Record<string, unknown>,
) {
  const options = LastfmTrackStatsParamsSchema.parse(input)
  const trackIds = [...new Set(options.trackIds)]
  const [first] = await readLastfmTrackTargets(db, trackIds.slice(0, 1))
  return {
    trackIds,
    refresh: options.refresh,
    // Jobs for other tracks are separate jobs, not the same one queued again.
    groupKey: createStableId(
      LASTFM_TRACK_STATS_TASK,
      JSON.stringify([...trackIds].sort()),
    ),
    ...(first ? { trackTitle: first.title.slice(0, 500) } : {}),
  }
}

type Reading = {
  target: LastfmTrackTarget
  answer: LastfmTrackCounts | null
  receivedAt: Date
}

/** The stored response of each answered track, by the names it reported. */
async function jobResponseIds(database: Database, jobId: string) {
  const rows = await database
    .select({
      id: providerResponse.id,
      text: sql<string | null>`${providerResponse.body}->>'text'`,
    })
    .from(providerResponse)
    .where(
      and(
        eq(providerResponse.jobId, jobId),
        eq(providerResponse.bodyState, 'captured'),
      ),
    )
    .orderBy(providerResponse.attempt, providerResponse.ordinal)
  const ids = new Map<string, string>()
  for (const row of rows)
    for (const answer of storedLastfmTrackCounts(row.text ?? ''))
      ids.set(answerKey(answer), row.id)
  return ids
}

const answerKey = (
  answer: Pick<LastfmTrackCounts, 'artistName' | 'trackName'>,
) =>
  JSON.stringify([
    albumNameKey(answer.artistName),
    albumNameKey(answer.trackName),
  ])

/**
 * One job: asks Last.fm for each due track's counts, one `track.getInfo`
 * request a second, and stores them with the saved response. A track Last.fm
 * does not know is stored as a miss, so it is not asked again for 30 days.
 */
export async function runLastfmTrackStats(
  context: TaskJobContext,
  input: Record<string, unknown>,
  { spacingMs = REQUEST_SPACING_MS }: { spacingMs?: number } = {},
): Promise<TaskJobResult> {
  try {
    const options = JobOptionsSchema.parse(input)
    await context.assertActive()
    const now = new Date()
    await context.activity('Checking tracks due for Last.fm counts')
    const targets = (await readLastfmTrackTargets(db, options.trackIds)).filter(
      (target) => dueForStats(target, options.refresh, now),
    )
    if (!targets.length)
      return {
        outcome: 'complete',
        message: 'Nothing to read: the tracks changed or were read recently.',
        noProviderRequests: true,
        options: { read: 0 },
      }
    const readings = await providerOperation(
      LASTFM_TRACK_FACT_PROVIDER,
      async ({ secrets }) => {
        const recorder = createProviderResponseRecorder(
          (capture) =>
            saveProviderResponseCapture({
              jobId: context.jobId,
              provider: LASTFM_TRACK_FACT_PROVIDER,
              attempt: 1,
              capture,
            }),
          providerResponseSecretValues(secrets),
          lastfmPlugin.sanitizeResponseCapture,
          lastfmPlugin.sanitizeNativeJsonResponseCapture,
        )
        const request = createProviderRequest(
          lastfmPlugin,
          context.assertActive,
          { beginResponseCapture: recorder('task') },
        )
        const results: Reading[] = []
        for (const [index, target] of targets.entries()) {
          if (index > 0) await delay(spacingMs)
          await context.activity('Reading Last.fm counts', {
            done: index,
            total: targets.length,
            unit: 'tracks',
          })
          let answer: LastfmTrackCounts | null = null
          try {
            const body = await requestLastFm(
              { secrets, request, recordDiagnostic: () => undefined },
              'track.getInfo',
              {
                artist: target.artistName,
                track: target.trackName,
                autocorrect: '1',
              },
            )
            const parsed = TrackInfoBodySchema.safeParse(body)
            if (!parsed.success)
              throw new Error('Last.fm returned an invalid track.')
            answer = counts(parsed.data.track)
          } catch (error) {
            if (!isProviderItemNotFoundError(error)) throw error
          }
          results.push({ target, answer, receivedAt: new Date() })
        }
        recorder.assertStored()
        await context.activity('Reading Last.fm counts', {
          done: targets.length,
          total: targets.length,
          unit: 'tracks',
        })
        return results
      },
      context.assertActive,
      'reading track counts',
      context.maxSlotWaitMs,
    )
    if (!(await context.isActive())) return { outcome: 'stopped' }
    const matched = readings.filter(
      ({ target, answer }) => answer && lastfmAnswerMatches(target, answer),
    ).length
    const found = readings.filter(({ answer }) => answer !== null).length
    return {
      outcome: 'complete',
      message: `Read ${readings.length} tracks: ${matched} matched, ${found - matched} named another track, ${readings.length - found} not found.`,
      options: {
        read: readings.length,
        matched,
        notFound: readings.length - found,
      },
      persist: async (tx) => {
        const responses = await jobResponseIds(tx, context.jobId)
        await recordLastfmTrackFacts(
          tx,
          readings.map(({ target, answer, receivedAt }) => ({
            mediaItemId: target.id,
            listeners: answer?.listeners ?? null,
            playcount: answer?.playcount ?? null,
            verified: answer !== null && lastfmAnswerMatches(target, answer),
            responseId: answer
              ? (responses.get(answerKey(answer)) ?? null)
              : null,
            fetchedAt: receivedAt,
          })),
        )
      },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}

/**
 * Queues Last.fm counts for the selected tracks that are due them: tracks
 * without a reading in the last 30 days, or all of them with `refresh`, in
 * jobs of at most 100 tracks. Queued and running tracks are skipped.
 */
export async function queueLastfmTrackStats(
  input: LastfmTrackStatsInput,
  userId: string | null,
) {
  const {
    trackIds,
    refresh,
    batchId = nanoid(),
    catalogScope,
  } = LastfmTrackStatsInputSchema.parse(input)
  await requireTrackSelectionScope(trackIds, catalogScope)
  const now = new Date()
  const due = (await readLastfmTrackTargets(db, [...new Set(trackIds)]))
    .filter((target) => !target.active && dueForStats(target, refresh, now))
    .map((target) => target.id)
  for (let start = 0; start < due.length; start += LASTFM_TRACK_STATS_JOB_SIZE)
    await createTaskJob(LASTFM_TRACK_STATS_TASK, userId, {
      taskOptions: {
        trackIds: due.slice(start, start + LASTFM_TRACK_STATS_JOB_SIZE),
        refresh,
        batchId,
      },
    })
  const skipped = trackIds.length - due.length
  return EnrichmentResultSchema.parse({
    batchId,
    queued: due.length,
    skipped,
    warnings: skipped
      ? [
          'Tracks read in the last 30 days, queued tracks and tracks without an artist were skipped.',
        ]
      : [],
  })
}
