import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  PlaylistExploreParamsSchema,
  type PlaylistExploreParams,
} from '@repo/schemas/playlist-explore'
import {
  PLAYLIST_OVERLAP_TASK,
  PlaylistOverlapPageSchema,
  type PlaylistOverlapPage,
  type PlaylistOverlapQuery,
} from '@repo/schemas/playlist-overlap'
import {
  defaultSoundchartsPlacementSort,
  soundchartsPlacementSortKey,
  SOUNDCHARTS_CACHE_MS,
} from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { validIsrc } from '@/lib/isrc'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { soundchartsProviderId } from './soundcharts-playlists'
import { createStableId } from '@/lib/media-utils'
import { scrapeJob } from '@/schemas/db'
import { soundchartsPlugin } from '@/plugins/builtin/soundcharts'
import { getProviderBudgetStatus } from './provider-requests'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { explorePlaylistEntries } from './playlist-explore'
import {
  getSoundchartsSeeds,
  type getSoundchartsSeed,
} from './soundcharts-recordings'
import {
  readExplorePlacementPage,
  soundchartsFetchConfigured,
  soundchartsTaskFailure,
} from './soundcharts-worker'
import { similarJobColumns, summarizeSimilarJob } from './tidal-similar'

type Track = PlaylistOverlapPage['tracks'][number]
const MarkerSchema = z.object({
  id: z.string(),
  recording: z.string().nullable(),
  version: z.string(),
  offset: z.number().int().nonnegative(),
  next: z.number().int().nonnegative().nullable(),
  checked: z.coerce.date(),
  legacy: z.boolean(),
})
type Marker = z.infer<typeof MarkerSchema>
type Seed = Awaited<ReturnType<typeof getSoundchartsSeed>>
type Page = { subject: string; version: string; track: number }

const placementOrder = soundchartsPlacementSortKey(
  defaultSoundchartsPlacementSort,
)

/** The newest page at each offset, including saved empty pages. Like Appears in,
 * prefer a recording's identity to a particular release of that recording. */
async function savedPages(seeds: Seed[]) {
  const pages = new Map<string, Map<number, Marker>>()
  if (!seeds.length) return pages
  const result = await db.execute(sql`
    select subject_id as id, details->>'recordingId' as recording,
      details->>'version' as version, page as "offset",
      (details->>'nextOffset')::int as next, observed_at as checked,
      details->>'placementSort' is null as legacy
    from catalog_observation
    where subject_kind in ('track','playlist-entry') and provider = 'soundcharts'
      and operation = 'soundcharts-placement-page' and details->>'platform' = 'spotify'
      and (details->>'placementSort' = ${placementOrder} or details->>'placementSort' is null)
      and (subject_id = any(${sql.param(seeds.map((seed) => seed.itemId))}::text[])
        or details->>'recordingId' = any(${sql.param(seeds.flatMap((seed) => seed.recordingId ?? []))}::text[]))
    order by legacy, observed_at desc, job_id desc, catalog_observation.id desc`)
  for (const marker of MarkerSchema.array().parse(result.rows)) {
    const keys = ['track:' + marker.id]
    if (marker.recording) keys.push('recording:' + marker.recording)
    for (const key of keys) {
      const saved = pages.get(key) ?? new Map<number, Marker>()
      if (!saved.has(marker.offset)) saved.set(marker.offset, marker)
      pages.set(key, saved)
    }
  }
  return pages
}

/** Stop at the first gap. After a first-page refresh, older trailing pages
 * cannot fill the gap or contribute evidence to the new list. */
function coverage(
  saved: Map<number, Marker> | undefined,
  track: number,
  pages: Page[],
) {
  const first = saved?.get(0)
  if (!first) return { state: 'missing', offset: 0 } as const
  let page: Marker | undefined = first
  let offset: number | null = 0
  while (
    page &&
    page.checked >= first.checked &&
    page.legacy === first.legacy
  ) {
    pages.push({ subject: page.id, version: page.version, track })
    offset = page.next
    if (offset === null) break
    if (offset <= page.offset) return { state: 'stale', offset: 0 } as const
    page = saved?.get(offset)
  }
  if (
    first.legacy ||
    first.checked.getTime() <= Date.now() - SOUNDCHARTS_CACHE_MS
  )
    return { state: 'stale', offset: 0 } as const
  return offset === null
    ? ({ state: 'read', offset } as const)
    : ({ state: 'partial', offset } as const)
}

async function planOverlap(
  { kind, id }: PlaylistExploreParams,
  userId: string | null,
) {
  const playlist = await explorePlaylistEntries(kind, id, userId)
  const ids = [
    ...new Set(playlist.entries.flatMap((entry) => entry.trackId ?? [])),
  ]
  const seeds = await getSoundchartsSeeds(ids)
  // An entry without a catalog track can still have a recording identity.
  // Attach its pages to the immutable public occurrence. Do not import it.
  for (const entry of playlist.entries) {
    const external = entry.publicEntry
    if (entry.trackId || !external) continue
    seeds.set(external.id, {
      itemId: external.id,
      title: entry.title ?? '',
      artists: entry.artist ? [entry.artist] : [],
      durationSec: external.durationSec,
      recordingId:
        soundchartsProviderId.safeParse(external.recordingId).data ?? null,
      spotifyId: SpotifyIdSchema.safeParse(external.spotifyId).data ?? null,
      isrc: entry.title && entry.artist ? validIsrc(entry.isrc) : null,
    })
  }
  const stored = await savedPages([...seeds.values()])
  const seen = new Set<string>()
  const tracks: Track[] = []
  const pages: Page[] = []
  const pending: {
    itemId: string
    offset: number
    publicEntry?: Seed
    track: number
  }[] = []
  let lookups = 0
  for (const entry of playlist.entries) {
    const id = entry.trackId ?? entry.publicEntry?.id
    const seed = id && seeds.get(id)
    const title = (seed && seed.title) || entry.title || ''
    const artists = seed ? seed.artists : entry.artist ? [entry.artist] : []
    const track = {
      id: entry.trackId,
      title,
      artists,
      position: entry.position,
    }
    if (!seed) {
      const unknown = JSON.stringify([
        entry.trackId,
        entry.isrc,
        title,
        artists,
        title ? undefined : entry.position,
      ])
      if (seen.has(unknown)) continue
      seen.add(unknown)
      tracks.push({ ...track, state: 'unavailable' })
      continue
    }
    if (!entry.trackId && !seed.recordingId)
      seed.recordingId =
        stored.get('track:' + seed.itemId)?.get(0)?.recording ?? null
    const key = seed.recordingId
      ? 'recording:' + seed.recordingId
      : 'track:' + seed.itemId
    const keys = [
      key,
      seed.spotifyId && 'spotify:' + seed.spotifyId,
      !seed.recordingId && !seed.spotifyId && seed.isrc && 'isrc:' + seed.isrc,
    ]
    if (keys.some((identity) => identity && seen.has(identity))) continue
    for (const identity of keys) if (identity) seen.add(identity)
    const { state, offset } = coverage(stored.get(key), tracks.length, pages)
    const eligible = seed.recordingId || seed.spotifyId || seed.isrc
    tracks.push({
      ...track,
      state: eligible || state === 'read' ? state : 'unavailable',
    })
    if (eligible && offset !== null) {
      pending.push({
        itemId: seed.itemId,
        offset,
        track: tracks.length - 1,
        ...(!entry.trackId && { publicEntry: seed }),
      })
      if (!seed.recordingId) lookups++
    }
  }
  const confirmation = createStableId(
    'placements',
    JSON.stringify([
      kind,
      playlist.id,
      pending.map(({ itemId, offset }) => {
        const seed = seeds.get(itemId)
        return [itemId, offset, seed?.recordingId, seed?.spotifyId, seed?.isrc]
      }),
    ]),
  )
  return {
    id: playlist.id,
    title: playlist.title,
    tracks,
    pages,
    pending,
    lookups,
    confirmation,
  }
}

type Plan = Awaited<ReturnType<typeof planOverlap>>
const RankedSchema = z.object({
  id: z.string().nullable(),
  name: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  spotifyUrl: z.string().nullable(),
  total: z.number().int(),
  evidence: z.array(
    z.object({
      track: z.number().int(),
      position: z.number().int().nullable(),
      observedAt: z.coerce.date(),
    }),
  ),
})

/** One vote per recording and canonical playlist, even when two provider pages overlap. */
async function rankedPlaylists(
  plan: Plan,
  query: PlaylistOverlapQuery,
  excludeSelf: boolean,
) {
  const { sortBy, direction, page, size, q } = query
  if (!plan.pages.length) return { items: [], totalCount: 0 }
  const sort = sortBy === 'name' ? sql`sort_name` : sql`link_count`
  const order = direction === 'asc' ? sql`asc` : sql`desc`
  const result = await db.execute(sql`
    with pages as (
      select * from jsonb_to_recordset(${JSON.stringify(plan.pages)}::jsonb)
        as chosen(subject text,version text,track int)
    ), links as (
      select distinct on (o.target_id, pages.track)
        o.target_id, pages.track, o.position, o.observed_at
      from pages join catalog_observation o on o.subject_kind in ('track','playlist-entry') and o.subject_id=pages.subject
        and o.details->>'version'=pages.version
      where o.provider='soundcharts' and o.operation='soundcharts-placement'
        and o.target_kind='playlist' and o.relationship_role='playlist_placement'
        and o.details->>'platform'='spotify' and o.details->>'exitedAt' is null
        ${excludeSelf ? sql`and o.target_id <> ${plan.id}` : sql``}
      order by o.target_id,pages.track,o.observed_at desc,o.position,o.id
    ), ranked as (
      select p.id, p.name, p.artwork_url, p.spotify_url, lower(p.name) as sort_name, count(*) as link_count
      from links join playlist p on p.id=links.target_id
      where p.kind='playlist' ${q ? sql`and strpos(lower(p.name),lower(${q}))>0` : sql``}
      group by p.id
    ), visible as (
      select * from ranked order by ${sort} ${order}, sort_name, id
      limit ${size} offset ${(page - 1) * size}
    )
    select visible.id, visible.name, visible.artwork_url as "artworkUrl", visible.spotify_url as "spotifyUrl", totals.total,
      coalesce(jsonb_agg(jsonb_build_object('track',track,'position',position,'observedAt',observed_at)
        order by track) filter (where track is not null),'[]'::jsonb) as evidence
    from (select count(*)::int as total from ranked) totals
      left join visible on true left join links on links.target_id=visible.id
    group by visible.id, visible.name, visible.artwork_url, visible.spotify_url, visible.sort_name, visible.link_count, totals.total
    order by ${sort} ${order}, sort_name, visible.id`)
  const ranked = RankedSchema.array().parse(result.rows)
  return {
    totalCount: ranked[0]?.total ?? 0,
    items: ranked.flatMap((row) => {
      if (!row.id || row.name === null) return []
      return [
        {
          id: row.id,
          name: row.name,
          spotifyUrl: row.spotifyUrl,
          artworkUrl: row.artworkUrl,
          links: row.evidence.length,
          evidence: row.evidence.map((link) => ({
            ...link,
            observedAt: link.observedAt.toISOString(),
          })),
        },
      ]
    }),
  }
}

const UnmatchedSchema = z.array(z.string()).default([])
const OptionsSchema = z.object({
  playlistKind: PlaylistExploreParamsSchema.shape.kind,
  playlistId: PlaylistExploreParamsSchema.shape.id,
  trackIds: z.array(z.string()),
  unmatched: UnmatchedSchema,
})

export async function getPlaylistOverlap(
  params: PlaylistExploreParams,
  query: PlaylistOverlapQuery,
  userId: string,
) {
  const plan = await planOverlap(params, userId)
  const [ranked, configured, budget, [latest]] = await Promise.all([
    rankedPlaylists(plan, query, params.kind === 'playlist'),
    soundchartsFetchConfigured(),
    getProviderBudgetStatus(
      'soundcharts',
      soundchartsPlugin.manifest.rateLimit,
    ),
    db
      .select({ ...similarJobColumns, options: scrapeJob.options })
      .from(scrapeJob)
      .where(
        and(
          eq(scrapeJob.provider, 'soundcharts'),
          eq(scrapeJob.requestedByUserId, userId),
          sql`${scrapeJob.options}->>'task' = ${PLAYLIST_OVERLAP_TASK}`,
          sql`${scrapeJob.options}->>'playlistId' = ${plan.id}`,
          sql`${scrapeJob.options}->>'playlistKind' = ${params.kind}`,
        ),
      )
      .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
      .limit(1),
  ])
  const unmatched = new Set(UnmatchedSchema.parse(latest?.options.unmatched))
  for (const item of plan.pending) {
    const track = plan.tracks[item.track]
    if (track && unmatched.has(item.itemId)) track.state = 'unmatched'
  }
  return PlaylistOverlapPageSchema.parse({
    ...ranked,
    page: query.page,
    size: query.size,
    pageCount: Math.ceil(ranked.totalCount / query.size),
    tracks: plan.tracks,
    confirmation: plan.confirmation,
    configured,
    job: latest ? summarizeSimilarJob(latest) : null,
    budget: budget
      ? { ...budget, remaining: Math.max(0, budget.budget.limit - budget.used) }
      : null,
    pending: plan.pending.length,
    lookups: plan.lookups,
  })
}

export async function readPlaylistOverlap(
  params: PlaylistExploreParams,
  userId: string,
  confirmation: string,
) {
  const job = await createTaskJob(PLAYLIST_OVERLAP_TASK, userId, {
    taskOptions: {
      playlistKind: params.kind,
      playlistId: params.id,
      confirmation,
    },
  })
  return { jobId: job.id }
}

export async function preparePlaylistOverlap(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const params = PlaylistExploreParamsSchema.parse({
    kind: input.playlistKind,
    id: input.playlistId,
  })
  if (!(await soundchartsFetchConfigured()))
    throw new ServerError({
      statusCode: 422,
      message: 'Enable scraping and configure Soundcharts in Providers.',
    })
  const plan = await planOverlap(params, userId)
  if (!plan.pending.length)
    throw new ServerError({
      statusCode: 409,
      message: 'No Spotify playlist lookups are needed.',
    })
  if (input.confirmation !== plan.confirmation)
    throw new ServerError({
      statusCode: 409,
      message:
        'The tracks to check have changed. Review the updated request count and confirm again.',
    })
  return {
    playlistKind: params.kind,
    playlistId: plan.id,
    playlistTitle: plan.title.slice(0, 500),
    groupKey: createStableId(
      PLAYLIST_OVERLAP_TASK,
      JSON.stringify([userId, params.kind, plan.id]),
    ),
    trackIds: plan.pending.map((item) => item.itemId),
  }
}

/** Keep each successful page, even if the next request hits a provider limit.
 * Re-check membership at each continuation without expanding the confirmed set. */
export async function runPlaylistOverlap(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const options = OptionsSchema.parse(input)
  const plan = await planOverlap(
    { kind: options.playlistKind, id: options.playlistId },
    context.requestedByUserId,
  )
  const allowed = new Set(options.trackIds)
  const unmatched = new Set(options.unmatched)
  const work = plan.pending.filter(
    (item) => allowed.has(item.itemId) && !unmatched.has(item.itemId),
  )
  let pages = 0
  for (const item of work) {
    let offset: number | null = item.offset
    while (offset !== null) {
      if (pages >= 20) return { outcome: 'continue', noProviderRequests: false }
      pages++
      try {
        const page = await readExplorePlacementPage(
          context,
          item.itemId,
          offset,
          item.publicEntry,
        )
        await context.checkpoint(page.persist)
        if (item.publicEntry) item.publicEntry.recordingId = page.recordingId
        offset = page.nextOffset
      } catch (error) {
        const failure = await soundchartsTaskFailure(context, error)
        if (
          failure.failureClassification !== 'not-found' &&
          failure.failureClassification !== 'ambiguous'
        )
          return failure
        unmatched.add(item.itemId)
        await context.checkpoint(async (tx) => {
          await tx
            .update(scrapeJob)
            .set({
              options: sql`${scrapeJob.options} || ${JSON.stringify({ unmatched: [...unmatched] })}::jsonb`,
            })
            .where(eq(scrapeJob.id, context.jobId))
        })
        break
      }
    }
  }
  return {
    outcome: 'complete',
    message: unmatched.size
      ? `Spotify playlist read finished. No unique match for ${unmatched.size} tracks.`
      : 'Spotify playlist read finished.',
    noProviderRequests: pages === 0,
  }
}
