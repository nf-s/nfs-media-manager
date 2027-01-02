import { and, desc, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { getJobActivityStage } from '@repo/schemas/job'
import {
  LASTFM_PLAYLIST_EXPLORE_TASK,
  PLAYLIST_EXPLORE_CHUNK,
  PLAYLIST_EXPLORE_TRACK_LIMIT,
  PlaylistExploreKindSchema,
  PlaylistExploreParamsSchema,
  PlaylistExploreQuerySchema,
  PlaylistExploreSchema,
  TIDAL_PLAYLIST_EXPLORE_TASK,
  type PlaylistExplore,
  type PlaylistExploreBudget,
  type PlaylistExploreKind,
  type PlaylistExploreLink,
  type PlaylistExploreQuery,
  type PlaylistExploreRow,
  type PlaylistExploreSource,
  type PlaylistExploreTrack,
} from '@repo/schemas/playlist-explore'
import {
  RecordingIndex,
  lastfmExploreIdentity,
  primaryExploreItem,
  tidalExploreIdentity,
  type ExploreIdentity,
} from '@repo/schemas/similar-explore'
import {
  LASTFM_HOP_MIN_LISTS,
  SIMILAR_LOOKUP_ROW_LIMIT,
  SimilarProviderSchema,
  similarNameKey,
  type LastfmSuggestion,
  type SimilarProvider,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { scrapeJob } from '@/schemas/db'
import { musicPlaylistMembers } from './library-playlist-members'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { lastfmTrackPath } from './lastfm-similar'
import { playlistMatchJobs } from './playlist-match-jobs'
import { readLastfmTrackTargets } from './lastfm-track-facts'
import { getPlaylistMembership } from './playlist-directory'
import { publicPlaylistEntries } from './playlist-members'
import { getProviderBudgetStatus } from './provider-requests'
import {
  branchListOutcome,
  isLastfmItemOf,
  isTidalItemOf,
  presentLastfmItems,
  presentTidalItems,
  readLastfmBranchLists,
  readTidalBranchLists,
  storedLastfmLists,
  storedTidalLists,
  tidalPosition,
  trackIdentity,
  trackVersions,
  type LastfmBranchRequest,
  type TrackIdentity,
} from './similar-hops'
import {
  similarJobColumns,
  summarizeSimilarJob,
  trackTidalIds,
} from './tidal-similar'
import { importedPlaylistBrowseMembers } from './tracks'

const TASKS = {
  tidal: TIDAL_PLAYLIST_EXPLORE_TASK,
  lastfm: LASTFM_PLAYLIST_EXPLORE_TASK,
} as const satisfies Record<SimilarProvider, string>

const NOUNS = { tidal: 'TIDAL', lastfm: 'Last.fm' } as const

const ExploreOptionsSchema = z.object({
  playlistKind: PlaylistExploreKindSchema,
  playlistId: z.string().min(1),
  playlistTitle: z.string().min(1).max(500),
  groupKey: z.string().min(1),
  /** Lists missing when the read was asked for; fixed for its progress. */
  total: z.number().int().nonnegative(),
  // Older jobs have no saved keys. New reads stay within the chosen lists
  // even when a smart playlist or album tracklist changes between chunks.
  keys: z.array(z.string().min(1)).max(PLAYLIST_EXPLORE_TRACK_LIMIT).optional(),
})

const ImportedRowsSchema = z.array(
  z.object({ id: z.string(), position: z.coerce.number().int() }),
)

const PublicRowsSchema = z.array(
  z.object({
    position: z.coerce.number().int(),
    media_item_id: z.string().nullable(),
    entry_id: z.string(),
    details: z.object({
      title: z.string().nullish(),
      artist: z.string().nullish(),
      artists: z.array(z.string()).optional(),
      isrc: z.string().nullish(),
      recordingId: z.string().nullish(),
      spotifyId: z.string().nullish(),
      durationSec: z.number().nullish(),
    }),
  }),
)

const NameRowsSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    artists: z.array(z.string()),
  }),
)

/** One place in the playlist: a library track, or a public entry by name. */
type Entry = {
  publicEntry?: {
    id: string
    recordingId: string | null
    spotifyId: string | null
    durationSec: number | null
  }
  trackId: string | null
  position: number
  title: string | null
  artist: string | null
  isrc: string | null
}

function checkTrackLimit(count: number) {
  if (count > PLAYLIST_EXPLORE_TRACK_LIMIT)
    throw new ServerError({
      statusCode: 422,
      message: `This playlist has ${count} distinct tracks. Choose a smaller playlist or limit the saved view to explore up to ${PLAYLIST_EXPLORE_TRACK_LIMIT} tracks.`,
    })
}

/** Keep the first appearance of each recording, in album and tracklist order.
 * An album with no stored tracklist can still have individually linked tracks. */
function albumTracks(members: SQL) {
  const order = sql`album_position, album_id, track_position, id`
  return sql`with albums as materialized (${members}), tracks as (
    select m.id as album_id, m.position as album_position, t.position as track_position,
      t.track_media_item_id as id
    from albums m join track t on t.album_media_item_id = m.id
    union all
    select m.id, m.position, null::int, lt.media_item_id
    from albums m join library_track lt on lt.album_media_item_id = m.id
    where not exists (select 1 from track t where t.album_media_item_id = m.id)
  ), recordings as (
    select distinct on (lt.version_group_id, case when lt.version_group_id is null then tracks.id end)
      tracks.*
    from tracks join library_track lt on lt.media_item_id = tracks.id
    order by lt.version_group_id, case when lt.version_group_id is null then tracks.id end, ${order}
  )
  select id, row_number() over (order by ${order}) as position from recordings`
}

async function readEntries(tracks: SQL) {
  const { rows } = await db.execute(
    sql`select id, position from (${tracks}) entries order by position`,
  )
  return ImportedRowsSchema.parse(rows).map(
    ({ id: trackId, position }): Entry => ({
      trackId,
      position,
      title: null,
      artist: null,
      isrc: null,
    }),
  )
}

async function libraryPlaylistEntries(id: string) {
  const playlist = await musicPlaylistMembers(id, true)
  const tracks =
    playlist.library === 'albums'
      ? albumTracks(playlist.members)
      : sql`select m.id, m.position
        from (${playlist.members}) m join library_track lt on lt.media_item_id = m.id`
  return {
    id: playlist.id,
    title: playlist.name,
    entries: await readEntries(tracks),
  }
}

/**
 * The entries of the public snapshot the playlist shows (`version`): its
 * library tracks, and the others by the names the snapshot gave.
 */
async function publicEntries(id: string, version: string): Promise<Entry[]> {
  const { rows } = await db.execute(sql`
    with entries as materialized (
      ${publicPlaylistEntries(id, sql`${version}`)}
    )
    select entries.position, entries.media_item_id, entry.target_id as entry_id, entry.details
    from entries
    join catalog_observation entry on entry.subject_kind = 'playlist'
      and entry.subject_id = ${id}
      and entry.provider in ('soundcharts','social-fetch','groundsocial')
      and entry.operation = 'playlist-contents'
      and entry.target_kind = 'playlist-entry'
      and entry.relationship_role = 'playlist_entry'
      and entry.details->>'version' = ${version}
      and entry.position = entries.position
    order by entries.position`)
  return PublicRowsSchema.parse(rows).map((row) => ({
    trackId: row.media_item_id,
    publicEntry: {
      id: row.entry_id,
      recordingId: row.details.recordingId ?? null,
      spotifyId: row.details.spotifyId ?? null,
      durationSec: row.details.durationSec ?? null,
    },
    position: row.position,
    title: row.details.title?.trim() || null,
    artist:
      row.details.artist?.trim() || row.details.artists?.[0]?.trim() || null,
    isrc: row.details.isrc?.trim().toUpperCase() || null,
  }))
}

/**
 * An imported or public playlist's tracks, as its detail view lists them to
 * the owner, from the public snapshot of the provider the owner chose.
 */
async function playlistEntries(id: string, userId: string | null) {
  const {
    summary,
    publicEntries: publicSnapshot,
    publicVersion,
  } = await getPlaylistMembership(id, userId ?? undefined)
  if (publicSnapshot)
    return {
      id: summary.id,
      title: summary.name,
      version: publicVersion,
      entries: publicVersion
        ? await publicEntries(summary.id, publicVersion)
        : [],
    }
  const tracks = importedPlaylistBrowseMembers(sql`${summary.id}`, 'tracks')
  const entries = await readEntries(tracks)
  // Legacy imports can list albums directly. A playlist with track entries
  // keeps its own positions and never gains the rest of those tracks' albums.
  const albums = sql`select pi.media_item_id as id, pi.position
    from playlist_item pi join album a on a.media_item_id = pi.media_item_id
    where pi.playlist_id = ${summary.id}`
  return {
    id: summary.id,
    title: summary.name,
    entries: entries.length ? entries : await readEntries(albumTracks(albums)),
  }
}

export async function explorePlaylistEntries(
  kind: PlaylistExploreKind,
  id: string,
  userId: string | null,
) {
  return kind === 'library-playlist'
    ? libraryPlaylistEntries(id)
    : playlistEntries(id, userId)
}

/** Each library track's title and credited artists, by track ID. */
async function trackNames(ids: readonly string[]) {
  if (!ids.length)
    return new Map<string, { title: string; artists: string[] }>()
  const { rows } = await db.execute(sql`
    select mi.id, mi.title, coalesce((
      select array_agg(a.name order by c.billing_order, a.name)
      from media_credit c join artist a on a.id = c.artist_id
      where c.media_item_id = mi.id and c.role = 'artist'), '{}') as artists
    from media_item mi where mi.id = any(${sql.param([...ids])}::text[])`)
  return new Map(
    NameRowsSchema.parse(rows).map(({ id, ...names }) => [id, names]),
  )
}

/**
 * The key Last.fm's list of a track is stored under: the path of Last.fm's
 * URL for its artist and track name, as two hops keys its branches.
 */
const lastfmPath = (artist: string | null, track: string | null) =>
  artist?.trim() && track?.trim()
    ? lastfmTrackPath(
        `https://www.last.fm/music/${encodeURIComponent(artist)}/_/${encodeURIComponent(track)}`,
      )
    : null

/** A playlist track and the keys its lists are stored under. */
type PlanTrack = PlaylistExploreTrack & {
  tidalKey: string | null
  lastfmRequest: LastfmBranchRequest | null
  isrc: string | null
}

/**
 * What Explore reads for a playlist (SIMILAR-26): each of its tracks once,
 * the TIDAL ID and Last.fm names it is asked by, the lists already stored
 * for each, and the requests a read would make. No provider request.
 */
async function explorePlan(
  kind: PlaylistExploreKind,
  id: string,
  userId: string | null,
) {
  const playlist = await explorePlaylistEntries(kind, id, userId)
  const libraryIds = [
    ...new Set(playlist.entries.flatMap(({ trackId }) => trackId ?? [])),
  ]
  checkTrackLimit(libraryIds.length)
  const [tidalIds, targets, names] = await Promise.all([
    trackTidalIds(db, libraryIds),
    readLastfmTrackTargets(db, libraryIds),
    trackNames(libraryIds),
  ])
  const lastfmNames = new Map(targets.map((target) => [target.id, target]))
  const seen = new Set<string>()
  const tracks: PlanTrack[] = []
  for (const entry of playlist.entries) {
    const library = entry.trackId ? names.get(entry.trackId) : undefined
    const target = entry.trackId ? lastfmNames.get(entry.trackId) : undefined
    const artist = target?.artistName ?? entry.artist
    const track = target?.trackName ?? entry.title
    const key = lastfmPath(artist, track)
    const identity =
      entry.trackId && library ? `track:${entry.trackId}` : `name:${key}`
    if (!library && !key) continue
    if (seen.has(identity)) continue
    seen.add(identity)
    tracks.push({
      trackId: library && entry.trackId ? entry.trackId : null,
      title: library?.title ?? entry.title ?? track ?? '',
      artists: library?.artists ?? (artist ? [artist] : []),
      position: entry.position,
      tidalKey: (entry.trackId && tidalIds.get(entry.trackId)) || null,
      lastfmRequest: key && artist && track ? { key, artist, track } : null,
      isrc: entry.isrc,
      tidal: 'skipped',
      lastfm: 'skipped',
    })
  }
  checkTrackLimit(tracks.length)
  const grouped = <Value>(
    key: (track: PlanTrack) => string | null,
    value: (track: PlanTrack, key: string) => Value,
  ) => {
    const groups = new Map<string, { value: Value; trackIds: string[] }>()
    for (const track of tracks) {
      const found = key(track)
      if (!found) continue
      const group = groups.get(found) ?? {
        value: value(track, found),
        trackIds: [],
      }
      if (track.trackId) group.trackIds.push(track.trackId)
      groups.set(found, group)
    }
    return groups
  }
  const tidalGroups = grouped(
    (track) => track.tidalKey,
    (_, key) => key,
  )
  const lastfmGroups = grouped(
    (track) => track.lastfmRequest?.key ?? null,
    (track, key): LastfmBranchRequest => ({
      key,
      artist: track.lastfmRequest?.artist ?? '',
      track: track.lastfmRequest?.track ?? '',
    }),
  )
  const [tidalLists, lastfmLists] = await Promise.all([
    storedTidalLists(
      db,
      [...tidalGroups].map(([key, { trackIds }]) => ({ key, trackIds })),
    ),
    storedLastfmLists(
      db,
      [...lastfmGroups].map(([key, { trackIds }]) => ({ key, trackIds })),
    ),
  ])
  for (const track of tracks) {
    if (track.tidalKey)
      track.tidal = tidalLists.has(track.tidalKey) ? 'read' : 'missing'
    if (track.lastfmRequest)
      track.lastfm = lastfmLists.has(track.lastfmRequest.key)
        ? 'read'
        : 'missing'
  }
  return {
    id: playlist.id,
    title: playlist.title,
    version: 'version' in playlist ? playlist.version : null,
    entries: playlist.entries,
    tracks,
    tidalLists,
    lastfmLists,
    missing: {
      tidal: [...tidalGroups.keys()].filter((key) => !tidalLists.has(key)),
      lastfm: [...lastfmGroups.values()].flatMap(({ value }) =>
        lastfmLists.has(value.key) ? [] : [value],
      ),
    },
  }
}

type Plan = Awaited<ReturnType<typeof explorePlan>>

/** Last.fm's request budget now, and what is left of it. */
async function lastfmBudget(): Promise<PlaylistExploreBudget | null> {
  const status = await getProviderBudgetStatus(
    'lastfm',
    lastfmPlugin.manifest.rateLimit,
  )
  if (!status) return null
  return {
    budget: status.budget,
    used: status.used,
    remaining: Math.max(0, status.budget.limit - status.used),
    resetsAt: status.resetsAt,
  }
}

/** Refuses a Last.fm read that needs more requests than the budget has left. */
async function requireLastfmBudget(needed: number) {
  const budget = await lastfmBudget()
  if (budget && needed > budget.remaining)
    throw new ServerError({
      statusCode: 409,
      message: `Last.fm has ${budget.remaining} requests left this ${budget.budget.period}; these lists need ${needed}.`,
    })
}

async function prepareExplore(
  provider: SimilarProvider,
  userId: string | null,
  input: Record<string, unknown>,
) {
  const { kind, id } = PlaylistExploreParamsSchema.parse({
    kind: input.playlistKind,
    id: input.playlistId,
  })
  const plan = await explorePlan(kind, id, userId)
  const total = plan.missing[provider].length
  if (provider === 'lastfm') await requireLastfmBudget(total)
  return ExploreOptionsSchema.parse({
    playlistKind: kind,
    playlistId: plan.id,
    playlistTitle: plan.title.trim().slice(0, 500) || plan.id,
    groupKey: createStableId(
      TASKS[provider],
      JSON.stringify([userId, kind, plan.id]),
    ),
    total,
    ...(kind === 'library-playlist' && {
      keys:
        provider === 'tidal'
          ? plan.missing.tidal
          : plan.missing.lastfm.map(({ key }) => key),
    }),
  })
}

// Declarations, not consts: jobs.ts imports these back while this module loads.
export async function prepareTidalPlaylistExplore(
  userId: string | null,
  input: Record<string, unknown>,
) {
  return prepareExplore('tidal', userId, input)
}

export async function prepareLastfmPlaylistExplore(
  userId: string | null,
  input: Record<string, unknown>,
) {
  return prepareExplore('lastfm', userId, input)
}

/**
 * Reads one provider's missing lists of a playlist's tracks (SIMILAR-26), as
 * the track Explore reads its branches: one request per list, each stored
 * as soon as it is read. A chunk at a time: the job returns to the queue
 * under the same ID until none is missing. A failure or rate limit ends it
 * and keeps every list read; the next read asks only for the rest.
 */
async function runExplore(
  provider: SimilarProvider,
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const options = ExploreOptionsSchema.parse(input)
  const plan = await explorePlan(
    options.playlistKind,
    options.playlistId,
    context.requestedByUserId,
  )
  const noun = NOUNS[provider]
  const keys = options.keys && new Set(options.keys)
  const tidal = plan.missing.tidal.filter((key) => !keys || keys.has(key))
  const lastfm = plan.missing.lastfm.filter(({ key }) => !keys || keys.has(key))
  const missing = provider === 'tidal' ? tidal : lastfm
  if (!missing.length)
    return {
      outcome: 'complete',
      message: keys
        ? `No selected ${noun} lists remain to read for this playlist.`
        : `Every ${noun} list was already stored.`,
      noProviderRequests: true,
    }
  const total = Math.max(options.total, missing.length)
  const progress = { done: total - missing.length, total }
  const size = PLAYLIST_EXPLORE_CHUNK[provider]
  const result =
    provider === 'tidal'
      ? await readTidalBranchLists(context, tidal.slice(0, size), progress)
      : await readLastfmBranchLists(context, lastfm.slice(0, size), progress)
  if (!result.ok || missing.length <= size)
    return branchListOutcome(context, noun, result, progress)
  return { outcome: 'continue', noProviderRequests: false }
}

export async function runTidalPlaylistExplore(
  context: TaskJobContext,
  input: Record<string, unknown>,
) {
  return runExplore('tidal', context, input)
}

export async function runLastfmPlaylistExplore(
  context: TaskJobContext,
  input: Record<string, unknown>,
) {
  return runExplore('lastfm', context, input)
}

async function latestExploreJob(
  provider: SimilarProvider,
  kind: PlaylistExploreKind,
  id: string,
) {
  const [job] = await db
    .select({ ...similarJobColumns, options: scrapeJob.options })
    .from(scrapeJob)
    .where(
      and(
        sql`${scrapeJob.options}->>'task' = ${TASKS[provider]}`,
        sql`${scrapeJob.options}->>'playlistKind' = ${kind}`,
        sql`${scrapeJob.options}->>'playlistId' = ${id}`,
      ),
    )
    .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
    .limit(1)
  if (!job) return { job: null, progress: null }
  const { options, ...row } = job
  const activity =
    row.status === 'queued' || row.status === 'running'
      ? getJobActivityStage(options)
      : null
  return {
    job: summarizeSimilarJob(row),
    progress:
      activity?.done !== undefined && activity.total !== undefined
        ? { done: activity.done, total: activity.total }
        : null,
  }
}

function exploreSource(
  plan: Plan,
  provider: SimilarProvider,
  latest: Awaited<ReturnType<typeof latestExploreJob>>,
): PlaylistExploreSource {
  const count = (state: PlaylistExploreTrack['tidal']) =>
    plan.tracks.filter((track) => track[provider] === state).length
  return {
    read: count('read'),
    missing: plan.missing[provider].length,
    skipped: count('skipped'),
    ...latest,
  }
}

/**
 * What leaves the playlist's own tracks out of its suggestions: each track's
 * and each library version's TIDAL IDs, ISRCs and names, and the names and
 * ISRCs public entries known by name only were listed with.
 */
async function playlistIdentity(plan: Plan): Promise<TrackIdentity> {
  const ids = plan.tracks.flatMap(({ trackId }) => trackId ?? [])
  const identity = await trackIdentity(db, [...(await trackVersions(db, ids))])
  for (const track of plan.tracks) {
    if (track.trackId) continue
    const name = similarNameKey(track.artists[0], track.title)
    if (name) identity.names.add(name)
    if (track.isrc) identity.isrcs.add(track.isrc)
  }
  return identity
}

/** One merged suggestion: a row from each provider and the lists naming it. */
type Candidate = {
  identities: ExploreIdentity[]
  tidal: TidalSuggestion | null
  lastfm: LastfmSuggestion | null
  /** The best position each playlist track's list gave, by track index. */
  tidalLinks: Map<number, number>
  lastfmLinks: Map<number, number>
}

const link = (links: Map<number, number>, track: number, position: number) => {
  const known = links.get(track)
  if (known === undefined || position < known) links.set(track, position)
}

const best = (links: Map<number, number>) =>
  links.size ? Math.min(...links.values()) : Number.POSITIVE_INFINITY

const ascending = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1)

/** How many playlist tracks' lists name a suggestion. */
const pointing = (candidate: Candidate) =>
  new Set([...candidate.tidalLinks.keys(), ...candidate.lastfmLinks.keys()])
    .size

const sourcesOf = (candidate: Candidate) =>
  (candidate.tidalLinks.size ? 1 : 0) + (candidate.lastfmLinks.size ? 1 : 0)

/**
 * The playlist's suggestions in order (SIMILAR-26): every track its tracks'
 * stored lists name, the same recording once by the rule the track Explore
 * merges by (SIMILAR-21), the playlist's own tracks left out. A track only
 * Last.fm lists name needs at least three playlist tracks naming it. Ordered
 * by how many playlist tracks name it, then sources, then lists, then the
 * best TIDAL position, then the best Last.fm position.
 */
function rankSuggestions(plan: Plan, identity: TrackIdentity) {
  const index = new RecordingIndex<Candidate>()
  const candidates: Candidate[] = []
  const create = (
    found: ExploreIdentity,
    fields: Pick<Candidate, 'tidal' | 'lastfm'>,
  ) => {
    const candidate: Candidate = {
      identities: [],
      ...fields,
      tidalLinks: new Map(),
      lastfmLinks: new Map(),
    }
    candidates.push(candidate)
    index.add(candidate, found)
    return candidate
  }
  plan.tracks.forEach((track, at) => {
    const list = track.tidalKey ? plan.tidalLists.get(track.tidalKey) : null
    list?.items.forEach((item, position) => {
      if (isTidalItemOf(identity, item)) return
      const found = tidalExploreIdentity(item)
      const candidate =
        index.find(found) ?? create(found, { tidal: item, lastfm: null })
      index.add(candidate, found)
      candidate.tidal ??= item
      link(candidate.tidalLinks, at, tidalPosition(item, position))
    })
  })
  // A track only Last.fm lists name waits until enough tracks' lists do.
  type Waiting = {
    identities: ExploreIdentity[]
    item: LastfmSuggestion
    links: Map<number, number>
  }
  const waiting = new RecordingIndex<Waiting>()
  const held: Waiting[] = []
  plan.tracks.forEach((track, at) => {
    const list = track.lastfmRequest
      ? plan.lastfmLists.get(track.lastfmRequest.key)
      : null
    list?.items.forEach((item, position) => {
      if (isLastfmItemOf(identity, item)) return
      const found = lastfmExploreIdentity(item)
      const candidate = index.find(found)
      if (candidate) {
        index.add(candidate, found)
        candidate.lastfm ??= item
        link(candidate.lastfmLinks, at, position + 1)
        return
      }
      let waits = waiting.find(found)
      if (!waits) {
        waits = { identities: [], item, links: new Map() }
        held.push(waits)
      }
      waiting.add(waits, found)
      link(waits.links, at, position + 1)
    })
  })
  for (const waits of held) {
    if (waits.links.size < LASTFM_HOP_MIN_LISTS) continue
    const [first, ...others] = waits.identities
    if (!first) continue
    const candidate = create(first, { tidal: null, lastfm: waits.item })
    for (const other of others) index.add(candidate, other)
    candidate.lastfmLinks = waits.links
  }
  return candidates
    .map((candidate) => ({
      candidate,
      tracks: pointing(candidate),
      sources: sourcesOf(candidate),
      links: candidate.tidalLinks.size + candidate.lastfmLinks.size,
      tidal: best(candidate.tidalLinks),
      lastfm: best(candidate.lastfmLinks),
    }))
    .sort(
      (a, b) =>
        b.tracks - a.tracks ||
        b.sources - a.sources ||
        b.links - a.links ||
        ascending(a.tidal, b.tidal) ||
        ascending(a.lastfm, b.lastfm),
    )
    .map(({ candidate }) => candidate)
}

const links = (found: Map<number, number>): PlaylistExploreLink[] =>
  [...found]
    .map(([track, position]) => ({ track, position }))
    .sort((a, b) => a.track - b.track)

/**
 * One page of suggestions as rows, each looked up only in what is free (the
 * library, stored lookups). A row the lookup shows is a library version of
 * a playlist track is left out.
 */
async function presentRows(
  page: readonly Candidate[],
  identity: TrackIdentity,
  browse: boolean,
): Promise<PlaylistExploreRow[]> {
  const [tidalItems, { items: lastfmItems }] = await Promise.all([
    presentTidalItems(
      db,
      identity,
      page.flatMap(({ tidal }) => tidal ?? []),
      browse,
    ),
    presentLastfmItems(
      db,
      identity,
      page.flatMap(({ lastfm }) => lastfm ?? []),
      [],
      browse,
    ),
  ])
  const tidalById = new Map(tidalItems.map((item) => [item.tidalId, item]))
  const lastfmByPath = new Map(
    lastfmItems.map((item) => [item.lastfmPath, item]),
  )
  return page.flatMap((candidate): PlaylistExploreRow[] => {
    const tidal = candidate.tidal
      ? (tidalById.get(candidate.tidal.tidalId) ?? null)
      : null
    const lastfm = candidate.lastfm
      ? (lastfmByPath.get(candidate.lastfm.lastfmPath) ?? null)
      : null
    if ((candidate.tidal && !tidal) || (candidate.lastfm && !lastfm)) return []
    const primary =
      tidal && lastfm
        ? primaryExploreItem(tidal, lastfm) === lastfm
          ? 'lastfm'
          : 'tidal'
        : tidal
          ? 'tidal'
          : 'lastfm'
    return [
      {
        primary,
        tidal,
        lastfm,
        evidence: {
          tracks: pointing(candidate),
          sources: sourcesOf(candidate),
          links: candidate.tidalLinks.size + candidate.lastfmLinks.size,
          tidal: links(candidate.tidalLinks),
          lastfm: links(candidate.lastfmLinks),
        },
      },
    ]
  })
}

/** Rank and slice before mapping. Removing a mapped playlist member cannot admit rank 101. */
export async function playlistMatchPage(
  params: z.input<typeof PlaylistExploreParamsSchema>,
  userId: string,
) {
  const { kind, id } = PlaylistExploreParamsSchema.parse(params)
  const plan = await explorePlan(kind, id, userId)
  const [identity, tidal, lastfm] = await Promise.all([
    playlistIdentity(plan),
    latestExploreJob('tidal', kind, plan.id),
    latestExploreJob('lastfm', kind, plan.id),
  ])
  if (
    [tidal, lastfm].some(
      ({ job }) => job?.status === 'queued' || job?.status === 'running',
    )
  )
    throw new ServerError({
      statusCode: 409,
      message:
        'Wait for the playlist lists to finish reading, then check the cost again.',
    })
  const page = rankSuggestions(plan, identity).slice(
    0,
    SIMILAR_LOOKUP_ROW_LIMIT,
  )
  return {
    kind,
    id: plan.id,
    title: plan.title,
    version: plan.version,
    // Reading deduplicates tracks. Confirmation must also bind repeated
    // positions in the actual playlist, even when the ranks are unchanged.
    entries: plan.entries.map(({ position, trackId }) => [position, trackId]),
    seeds: plan.tracks.map((track) => [
      track.position,
      track.trackId,
      track.tidalKey,
      track.lastfmRequest?.key,
      track.isrc,
    ]),
    ranks: page.map(({ tidal, lastfm }) => [
      tidal?.tidalId,
      lastfm?.lastfmPath,
    ]),
    rows: await presentRows(page, identity, false),
  }
}

async function answer(
  kind: PlaylistExploreKind,
  plan: Plan,
  query: Partial<PlaylistExploreQuery>,
  userId: string | null,
): Promise<PlaylistExplore> {
  const { page, size, browse } = {
    ...PlaylistExploreQuerySchema.parse({}),
    ...query,
  }
  const [tidalJob, lastfmJob, budget, identity, matchJobs] = await Promise.all([
    latestExploreJob('tidal', kind, plan.id),
    latestExploreJob('lastfm', kind, plan.id),
    lastfmBudget(),
    playlistIdentity(plan),
    userId ? playlistMatchJobs({ kind, id: plan.id }, userId) : [],
  ])
  const ranked = rankSuggestions(plan, identity)
  const rows = await presentRows(
    ranked.slice((page - 1) * size, page * size),
    identity,
    browse ?? false,
  )
  return PlaylistExploreSchema.parse({
    kind,
    playlistId: plan.id,
    ...(matchJobs.length ? { matchJobs } : {}),
    tracks: plan.tracks.map(
      ({ trackId, title, artists, position, tidal, lastfm }) => ({
        trackId,
        title,
        artists,
        position,
        tidal,
        lastfm,
      }),
    ),
    tidal: exploreSource(plan, 'tidal', tidalJob),
    lastfm: { ...exploreSource(plan, 'lastfm', lastfmJob), budget },
    rows,
    total: ranked.length,
    page,
    size,
  })
}

/**
 * A playlist's Explore (SIMILAR-26) from stored lists only: opening it makes
 * no provider request.
 */
export async function getPlaylistExplore(
  params: z.input<typeof PlaylistExploreParamsSchema>,
  query: Partial<PlaylistExploreQuery> = {},
  userId: string | null = null,
): Promise<PlaylistExplore> {
  const { kind, id } = PlaylistExploreParamsSchema.parse(params)
  return answer(kind, await explorePlan(kind, id, userId), query, userId)
}

/**
 * Queues the selected provider's missing lists, or both by default
 * (SIMILAR-26). Check the budget for any Last.fm lists to read before starting
 * a job. Each provider's cooldown and active jobs apply to its own read.
 */
export async function readPlaylistExplore(
  params: z.input<typeof PlaylistExploreParamsSchema>,
  userId: string | null,
  selectedProvider?: SimilarProvider,
): Promise<PlaylistExplore> {
  const { kind, id } = PlaylistExploreParamsSchema.parse(params)
  const plan = await explorePlan(kind, id, userId)
  const providers = SimilarProviderSchema.options.filter(
    (provider) =>
      (selectedProvider === undefined || provider === selectedProvider) &&
      plan.missing[provider].length,
  )
  if (providers.includes('lastfm'))
    await requireLastfmBudget(plan.missing.lastfm.length)
  const refused: unknown[] = []
  for (const provider of providers)
    await createTaskJob(TASKS[provider], userId, {
      taskOptions: { playlistKind: kind, playlistId: plan.id },
    }).catch((error: unknown) => refused.push(error))
  if (refused.length) throw refused[0]
  return answer(kind, plan, {}, userId)
}
