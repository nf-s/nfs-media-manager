import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { isProviderItemNotFoundError } from '@repo/media-plugin-sdk'
import {
  LASTFM_HOP_LIMIT,
  LASTFM_SIMILAR_HOPS_TASK,
  LastfmSimilarItemSchema,
  LastfmSuggestionSchema,
  SIMILAR_HOP_BRANCHES,
  SimilarBranchQuerySchema,
  TIDAL_HOP_LIMIT,
  TIDAL_SIMILAR_HOPS_TASK,
  TidalSimilarItemSchema,
  TidalSuggestionSchema,
  similarNameKey,
  type LastfmSimilarItem,
  type LastfmSuggestion,
  type SimilarBranchQuery,
  type SimilarBranchResult,
  type SimilarHopBranch,
  type SimilarHops,
  type SimilarHopsResponse,
  type SimilarHopsSource,
  type SimilarProvider,
  type TidalSimilarItem,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import {
  createProviderResponseRecorder,
  providerResponseSecretValues,
} from '@/lib/provider-response-history'
import { tidalCountry, tidalToken } from '@/lib/tidal-api'
import { lastfmPlugin, requestLastFm } from '@/plugins/builtin/lastfm'
import {
  libraryTrack,
  mediaItem,
  providerReference,
  scrapeJob,
  similarBranchList,
  tidalSimilar,
} from '@/schemas/db'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { parseLastfmSimilarTracks } from './lastfm-similar'
import {
  LASTFM_MUSICBRAINZ_READ_TIMEOUT_MS,
  lookupLastfmRecordings,
  mapLastfmSpotify,
} from './lastfm-similar-lookup'
import { readLastfmTrackTargets } from './lastfm-track-facts'
import { providerOperation } from './manual-add'
import { createProviderRequest } from './provider-requests'
import { saveProviderResponseCapture } from './provider-response-history'
import { similarLookupState } from './similar-lookup'
import {
  mapLastfmSuggestions,
  mapSuggestions,
  presentSimilarTrack,
  similarTrackDetails,
} from './similar-library-matches'
import { similarJobColumns, summarizeSimilarJob } from './tidal-similar'
import { lookupTidalSimilar } from './tidal-similar-lookup'

type Reader = Pick<typeof db, 'select' | 'execute'>

const TASKS = {
  tidal: TIDAL_SIMILAR_HOPS_TASK,
  lastfm: LASTFM_SIMILAR_HOPS_TASK,
} as const satisfies Record<SimilarProvider, string>

const itemId = z.string().trim().min(1).max(200)
const HopsParamsSchema = z.object({
  itemId,
  branch: SimilarBranchQuerySchema.optional(),
})
const HopsOptionsSchema = HopsParamsSchema.extend({
  kind: z.literal('track'),
  groupKey: z.string().min(1),
  itemTitle: z.string().min(1).max(500),
})
export const TidalListSchema = z.array(TidalSuggestionSchema)
export const LastfmListSchema = z.array(LastfmSuggestionSchema)

/** A first-hop track: its provider key, place in the seed's list and row. */
type Branch<Item> = {
  key: string
  position: number
  item: Item
}

/**
 * A track whose list is looked for: its provider key and either its row in
 * another list or the library tracks it is, whose own full list stands for
 * it when no branch list is stored.
 */
export type ListBranch<Item> = {
  key: string
  item?: Item
  trackIds?: readonly string[]
}

/** A branch track's stored list, from either table, cut to the hop limit. */
type StoredList<Item> = {
  items: Item[]
  readAt: Date
  trackId?: string
}

type SimilarBranchInput = SimilarBranchQuery & {
  id: string
  provider: SimilarProvider
}

export const tidalPosition = (item: TidalSuggestion, index: number) =>
  item.catalogPosition ?? index + 1

export async function requireSeed(database: Reader, id: string) {
  const [track] = await database
    .select({ id: mediaItem.id, title: mediaItem.title })
    .from(mediaItem)
    .innerJoin(libraryTrack, eq(libraryTrack.mediaItemId, mediaItem.id))
    .where(
      and(
        eq(mediaItem.id, id),
        eq(mediaItem.mediaType, 'track'),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
  if (!track)
    throw new ServerError({
      statusCode: 404,
      message: 'Library track not found.',
    })
  return track
}

/** The seed's own stored list from one provider, as stored. */
export async function seedList(database: Reader, id: string, provider: string) {
  const [row] = await database
    .select({ items: tidalSimilar.items })
    .from(tidalSimilar)
    .where(
      and(
        eq(tidalSimilar.mediaItemId, id),
        eq(tidalSimilar.provider, provider),
      ),
    )
  return row?.items ?? null
}

/**
 * The seed's first TIDAL results by position, each TIDAL ID once: the
 * tracks whose own lists Two hops reads (SIMILAR-23).
 */
export function tidalBranches(
  items: readonly TidalSuggestion[],
): Branch<TidalSuggestion>[] {
  const seen = new Set<string>()
  return items
    .map((item, index) => ({
      key: item.tidalId,
      position: tidalPosition(item, index),
      item,
    }))
    .sort((a, b) => a.position - b.position)
    .filter(({ key }) => !seen.has(key) && Boolean(seen.add(key)))
    .slice(0, SIMILAR_HOP_BRANCHES)
}

/** The seed's strongest Last.fm results, in Last.fm's order. */
export function lastfmBranches(
  items: readonly LastfmSuggestion[],
): Branch<LastfmSuggestion>[] {
  const seen = new Set<string>()
  return items
    .map((item, index) => ({ key: item.lastfmPath, position: index + 1, item }))
    .filter(({ key }) => !seen.has(key) && Boolean(seen.add(key)))
    .slice(0, SIMILAR_HOP_BRANCHES)
}

async function readSeedBranches(database: Reader, id: string) {
  const [tidal, lastfm] = await Promise.all([
    seedList(database, id, 'tidal'),
    seedList(database, id, 'lastfm'),
  ])
  return {
    tidal: tidalBranches(TidalListSchema.safeParse(tidal).data ?? []),
    lastfm: lastfmBranches(LastfmListSchema.safeParse(lastfm).data ?? []),
  }
}

async function branchRows(
  database: Reader,
  provider: SimilarProvider,
  keys: readonly string[],
) {
  if (!keys.length) return []
  return database
    .select({
      key: similarBranchList.branchKey,
      items: similarBranchList.items,
      readAt: similarBranchList.readAt,
    })
    .from(similarBranchList)
    .where(
      and(
        eq(similarBranchList.provider, provider),
        inArray(similarBranchList.branchKey, keys),
      ),
    )
}

async function fullLists(
  database: Reader,
  provider: SimilarProvider,
  ids: readonly string[],
) {
  if (!ids.length) return []
  return database
    .select({
      id: tidalSimilar.mediaItemId,
      items: tidalSimilar.items,
      readAt: tidalSimilar.readAt,
    })
    .from(tidalSimilar)
    .where(
      and(
        eq(tidalSimilar.provider, provider),
        eq(tidalSimilar.kind, 'track'),
        inArray(tidalSimilar.mediaItemId, [...ids]),
      ),
    )
}

/**
 * The stored TIDAL list of each branch: one Two hops read, else the branch
 * track's own full list (its first page), so neither is asked for again.
 */
export async function storedTidalLists(
  database: Reader,
  branches: readonly ListBranch<TidalSuggestion>[],
) {
  const lists = new Map<string, StoredList<TidalSuggestion>>()
  for (const row of await branchRows(
    database,
    'tidal',
    branches.map(({ key }) => key),
  ))
    lists.set(row.key, {
      items: TidalListSchema.safeParse(row.items).data ?? [],
      readAt: row.readAt,
    })
  const open = branches.filter(({ key }) => !lists.has(key))
  if (!open.length) return lists
  const unmapped = open.flatMap(({ item, trackIds }) =>
    trackIds || !item ? [] : [item],
  )
  const mapped = unmapped.length
    ? await mapSuggestions(database, 'track', unmapped)
    : []
  let next = 0
  const ids = open.map(({ item, trackIds }) => {
    if (trackIds) return [...trackIds]
    if (!item) return []
    const library = mapped[next++]?.library?.id
    return [
      ...new Set(
        [library, item.catalogMediaItemId].filter((value): value is string =>
          Boolean(value),
        ),
      ),
    ]
  })
  const full = new Map(
    (await fullLists(database, 'tidal', ids.flat())).map((row) => [
      row.id,
      row,
    ]),
  )
  open.forEach(({ key }, index) => {
    const row = ids[index]?.flatMap((id) => full.get(id) ?? [])[0]
    if (!row) return
    const items = TidalListSchema.safeParse(row.items).data ?? []
    lists.set(key, {
      items: items.filter(
        (item, at) => tidalPosition(item, at) <= TIDAL_HOP_LIMIT,
      ),
      readAt: row.readAt,
      trackId: row.id,
    })
  })
  return lists
}

/**
 * The stored Last.fm list of each branch: one Two hops read, else the
 * branch's library track's own Last.fm list (its first 100).
 */
export async function storedLastfmLists(
  database: Reader,
  branches: readonly ListBranch<LastfmSuggestion>[],
) {
  const lists = new Map<string, StoredList<LastfmSuggestion>>()
  for (const row of await branchRows(
    database,
    'lastfm',
    branches.map(({ key }) => key),
  ))
    lists.set(row.key, {
      items: LastfmListSchema.safeParse(row.items).data ?? [],
      readAt: row.readAt,
    })
  const open = branches.filter(({ key }) => !lists.has(key))
  if (!open.length) return lists
  const unmapped = open.flatMap(({ item, trackIds }) =>
    trackIds || !item ? [] : [item],
  )
  const mapped = unmapped.length
    ? await mapLastfmSuggestions(database, unmapped)
    : []
  let next = 0
  const ids = open.map(({ item, trackIds }) => {
    if (trackIds) return [...trackIds]
    if (!item) return []
    const trackId = mapped[next++]?.trackId
    return trackId ? [trackId] : []
  })
  const full = new Map(
    (await fullLists(database, 'lastfm', ids.flat())).map((row) => [
      row.id,
      row,
    ]),
  )
  open.forEach(({ key }, index) => {
    const row = ids[index]?.flatMap((id) => full.get(id) ?? [])[0]
    if (!row) return
    lists.set(key, {
      items: (LastfmListSchema.safeParse(row.items).data ?? []).slice(
        0,
        LASTFM_HOP_LIMIT,
      ),
      readAt: row.readAt,
      trackId: row.id,
    })
  })
  return lists
}

/** Each track the branch lists name, once, by TIDAL ID or Last.fm path. */
function uniqueHopSuggestions(
  tidalLists: ReadonlyMap<string, StoredList<TidalSuggestion>>,
  lastfmLists: ReadonlyMap<string, StoredList<LastfmSuggestion>>,
) {
  const tidal = new Map<string, TidalSuggestion>()
  for (const list of tidalLists.values())
    for (const item of list.items)
      if (!tidal.has(item.tidalId)) tidal.set(item.tidalId, item)
  const lastfm = new Map<string, LastfmSuggestion>()
  for (const list of lastfmLists.values())
    for (const item of list.items)
      if (!lastfm.has(item.lastfmPath)) lastfm.set(item.lastfmPath, item)
  return { tidal, lastfm }
}

/**
 * The tracks the seed's stored branch lists name (SIMILAR-23), each once, as
 * the second hop reads them: no provider request.
 */
export async function hopSuggestions(database: Reader, id: string) {
  const branches = await readSeedBranches(database, id)
  const [tidalLists, lastfmLists] = await Promise.all([
    storedTidalLists(database, branches.tidal),
    storedLastfmLists(database, branches.lastfm),
  ])
  return uniqueHopSuggestions(tidalLists, lastfmLists)
}

/** Locate a recommendation before using its provider key to load or read a list. */
async function resolveBranch<Item>(
  { id, provider, key, from, fromTrack }: SimilarBranchInput,
  schema: z.ZodType<Item[]>,
  keyOf: (item: Item) => string,
  firstBranches: (items: readonly Item[]) => ListBranch<Item>[],
  storedLists: (
    database: Reader,
    branches: readonly ListBranch<Item>[],
  ) => Promise<Map<string, StoredList<Item>>>,
) {
  async function findFromSeed(target: string) {
    const items = schema.safeParse(await seedList(db, id, provider)).data ?? []
    const matches = (item: Item) => keyOf(item) === target
    const direct = items.find(matches)
    if (direct) return direct
    const lists = await storedLists(db, firstBranches(items))
    for (const list of lists.values()) {
      const item = list.items.find(matches)
      if (item) return item
    }
  }

  async function parentItems(parent: string) {
    if (fromTrack) {
      const lists = await storedLists(db, [
        { key: parent, trackIds: [fromTrack] },
      ])
      return lists.get(parent)?.items ?? []
    }
    const [cached] = await branchRows(db, provider, [parent])
    if (cached) return schema.safeParse(cached.items).data ?? []
    // An existing track's first page can supply a parent without a branch row.
    const item = await findFromSeed(parent)
    if (!item) return []
    return (
      (await storedLists(db, [{ key: parent, item }])).get(parent)?.items ?? []
    )
  }

  const item = from
    ? (await parentItems(from)).find((item) => keyOf(item) === key)
    : await findFromSeed(key)
  if (!item)
    throw new ServerError({
      statusCode: 404,
      message: 'Recommendation not found in the stored lists.',
    })
  const cached = await storedLists(db, [{ key, item }])
  return { key, item, list: cached.get(key) }
}

function tidalBranch(id: string, branch: SimilarBranchQuery) {
  return resolveBranch(
    { id, provider: 'tidal', ...branch },
    TidalListSchema,
    (item) => item.tidalId,
    tidalBranches,
    storedTidalLists,
  )
}

function lastfmBranch(id: string, branch: SimilarBranchQuery) {
  return resolveBranch(
    { id, provider: 'lastfm', ...branch },
    LastfmListSchema,
    (item) => item.lastfmPath,
    lastfmBranches,
    storedLastfmLists,
  )
}

async function storeBranchList(input: {
  provider: SimilarProvider
  key: string
  items: readonly (TidalSuggestion | LastfmSuggestion)[]
  known: boolean
  jobId: string
}) {
  const readAt = new Date()
  const values = {
    items: [...input.items],
    known: input.known,
    scrapeJobId: input.jobId,
    readAt,
  }
  await db
    .insert(similarBranchList)
    .values({ provider: input.provider, branchKey: input.key, ...values })
    .onConflictDoUpdate({
      target: [similarBranchList.provider, similarBranchList.branchKey],
      set: { ...values, updatedAt: readAt },
    })
}

/** The branches of one provider that have no stored list yet. */
async function missingBranches(
  database: Reader,
  provider: SimilarProvider,
  id: string,
) {
  const branches = await readSeedBranches(database, id)
  if (provider === 'tidal') {
    const lists = await storedTidalLists(database, branches.tidal)
    return {
      tidal: branches.tidal.filter(({ key }) => !lists.has(key)),
      lastfm: [],
    }
  }
  const lists = await storedLastfmLists(database, branches.lastfm)
  return {
    tidal: [],
    lastfm: branches.lastfm.filter(({ key }) => !lists.has(key)),
  }
}

async function prepareHops(
  provider: SimilarProvider,
  userId: string | null,
  input: Record<string, unknown>,
) {
  const { itemId: id, branch } = HopsParamsSchema.parse(input)
  const seed = await requireSeed(db, id)
  return HopsOptionsSchema.parse({
    kind: 'track',
    itemId: id,
    ...(branch ? { branch } : {}),
    groupKey: createStableId(
      TASKS[provider],
      JSON.stringify(branch ? ['branch', branch.key] : [userId, id]),
    ),
    itemTitle: seed.title.trim().slice(0, 500) || id,
  })
}

// Declarations, not consts: jobs.ts imports these back while this module loads.
export async function prepareTidalSimilarHops(
  userId: string | null,
  input: Record<string, unknown>,
) {
  return prepareHops('tidal', userId, input)
}

export async function prepareLastfmSimilarHops(
  userId: string | null,
  input: Record<string, unknown>,
) {
  return prepareHops('lastfm', userId, input)
}

const listsRead = (count: number, total: number, noun: string) =>
  `Read ${count} of ${total} ${noun} lists.`

/** How many lists a reader stored, and what stopped it when it stopped. */
export type BranchListRead = { read: number } & (
  | { ok: true }
  | { ok: false; error: unknown }
)

/** Lists read so far by this job, of the lists it set out to read. */
export type BranchListProgress = { done: number; total: number }

/**
 * Reads the first page of TIDAL's similar tracks of each TIDAL ID, one
 * request each through TIDAL's gate and spacing (SIMILAR-23, SIMILAR-26).
 * Each list is stored as soon as it is read, with what TIDAL returned and
 * nothing else: no Sonovault or Spotify lookup. A failure or rate limit
 * stops the read and keeps the lists before it.
 */
export async function readTidalBranchLists(
  context: TaskJobContext,
  keys: readonly string[],
  progress: BranchListProgress,
): Promise<BranchListRead> {
  let read = 0
  try {
    await providerOperation(
      'tidal',
      async ({ secrets, request }, plugin) => {
        const token = await tidalToken(secrets, request)
        const recorder = createProviderResponseRecorder(
          (capture) =>
            saveProviderResponseCapture({
              jobId: context.jobId,
              provider: 'tidal',
              attempt: 1,
              capture,
            }),
          providerResponseSecretValues(secrets),
        )
        const similarRequest = createProviderRequest(
          plugin,
          context.assertActive,
          {
            ...(context.maxSlotWaitMs === undefined
              ? {}
              : { maxSlotWaitMs: context.maxSlotWaitMs }),
            beginResponseCapture: recorder('task'),
          },
        )
        for (const key of keys) {
          await context.assertActive()
          await context.activity('Reading TIDAL lists', {
            done: progress.done + read,
            total: progress.total,
            unit: 'lists',
          })
          let suggestions: TidalSuggestion[] = []
          let known = true
          try {
            const found = await lookupTidalSimilar(
              similarRequest,
              token,
              {
                countryCode: tidalCountry(secrets),
                kind: 'track',
                tidalId: key,
                pages: 1,
              },
              { notFoundOn404: true },
            )
            suggestions = found.suggestions
          } catch (error) {
            if (!isProviderItemNotFoundError(error)) throw error
            known = false
          }
          recorder.assertStored()
          await storeBranchList({
            provider: 'tidal',
            key,
            items: suggestions
              .filter(({ tidalId }) => tidalId !== key)
              .slice(0, TIDAL_HOP_LIMIT),
            known,
            jobId: context.jobId,
          })
          read += 1
        }
        await context.activity('Reading TIDAL lists', {
          done: progress.done + read,
          total: progress.total,
          unit: 'lists',
        })
      },
      context.assertActive,
      'reading similar tracks',
      context.maxSlotWaitMs,
    )
  } catch (error) {
    return { read, ok: false, error }
  }
  return { read, ok: true }
}

/** A Last.fm list to ask for: its path and the names Last.fm is asked by. */
export type LastfmBranchRequest = { key: string; artist: string; track: string }

/**
 * Reads `track.getSimilar` (up to 100) for each track, through Last.fm's
 * gate, spacing and budget (SIMILAR-23, SIMILAR-26). Rows are looked up only
 * in the local MusicBrainz database, which is free; no Sonovault or Spotify
 * lookup. A failure or rate limit stops the read and keeps the lists before
 * it.
 */
export async function readLastfmBranchLists(
  context: TaskJobContext,
  branches: readonly LastfmBranchRequest[],
  progress: BranchListProgress,
): Promise<BranchListRead> {
  let read = 0
  try {
    await providerOperation(
      'lastfm',
      async ({ secrets }) => {
        const recorder = createProviderResponseRecorder(
          (capture) =>
            saveProviderResponseCapture({
              jobId: context.jobId,
              provider: 'lastfm',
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
          {
            ...(context.maxSlotWaitMs === undefined
              ? {}
              : { maxSlotWaitMs: context.maxSlotWaitMs }),
            beginResponseCapture: recorder('task'),
          },
        )
        for (const branch of branches) {
          await context.assertActive()
          await context.activity('Reading Last.fm lists', {
            done: progress.done + read,
            total: progress.total,
            unit: 'lists',
          })
          let suggestions: LastfmSuggestion[] = []
          let known = true
          try {
            const body = await requestLastFm(
              { secrets, request, recordDiagnostic: () => undefined },
              'track.getSimilar',
              {
                artist: branch.artist,
                track: branch.track,
                autocorrect: '1',
                limit: String(LASTFM_HOP_LIMIT),
              },
            )
            suggestions = parseLastfmSimilarTracks(body)
              .filter(({ lastfmPath }) => lastfmPath !== branch.key)
              .slice(0, LASTFM_HOP_LIMIT)
          } catch (error) {
            if (!isProviderItemNotFoundError(error)) throw error
            known = false
          }
          recorder.assertStored()
          const outcomes = await lookupLastfmRecordings(
            suggestions,
            LASTFM_MUSICBRAINZ_READ_TIMEOUT_MS,
          )
          await storeBranchList({
            provider: 'lastfm',
            key: branch.key,
            items: suggestions.map((item, index) => {
              const musicbrainz = outcomes.get(index)
              return musicbrainz ? { ...item, musicbrainz } : item
            }),
            known,
            jobId: context.jobId,
          })
          read += 1
        }
        await context.activity('Reading Last.fm lists', {
          done: progress.done + read,
          total: progress.total,
          unit: 'lists',
        })
      },
      context.assertActive,
      'reading similar tracks',
      context.maxSlotWaitMs,
    )
  } catch (error) {
    return { read, ok: false, error }
  }
  return { read, ok: true }
}

/**
 * A list read's job outcome: complete with the lists read, else stopped
 * when the job was stopped, else failed with the lists read before it.
 */
export async function branchListOutcome(
  context: TaskJobContext,
  noun: 'TIDAL' | 'Last.fm',
  result: BranchListRead,
  progress: BranchListProgress,
): Promise<TaskJobResult> {
  const read = progress.done + result.read
  const message = listsRead(read, progress.total, noun)
  if (!result.ok) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return {
      outcome: 'failed',
      error: new Error(
        `${message} ${result.error instanceof Error ? result.error.message : `${noun} failed.`}`,
        { cause: result.error },
      ),
    }
  }
  return { outcome: 'complete', message, options: { count: read } }
}

/**
 * Two hops on TIDAL (SIMILAR-23): the first page of similar tracks of each of
 * the seed's first 20 TIDAL results not stored yet.
 */
export async function runTidalSimilarHops(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const options = HopsOptionsSchema.parse(input)
  const { itemId: id, branch } = options
  const missing = branch
    ? await singleMissingBranch(id, branch, tidalBranch)
    : (await missingBranches(db, 'tidal', id)).tidal
  if (!missing.length)
    return {
      outcome: 'complete',
      message: 'Every TIDAL list was already stored.',
      noProviderRequests: true,
    }
  const progress = { done: 0, total: missing.length }
  return branchListOutcome(
    context,
    'TIDAL',
    await readTidalBranchLists(
      context,
      missing.map(({ key }) => key),
      progress,
    ),
    progress,
  )
}

/**
 * Two hops on Last.fm (SIMILAR-23): `track.getSimilar` for each of the
 * seed's 20 strongest Last.fm results not stored yet.
 */
export async function runLastfmSimilarHops(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const options = HopsOptionsSchema.parse(input)
  const { itemId: id, branch } = options
  const missing = branch
    ? await singleMissingBranch(id, branch, lastfmBranch)
    : (await missingBranches(db, 'lastfm', id)).lastfm
  if (!missing.length)
    return {
      outcome: 'complete',
      message: 'Every Last.fm list was already stored.',
      noProviderRequests: true,
    }
  const progress = { done: 0, total: missing.length }
  return branchListOutcome(
    context,
    'Last.fm',
    await readLastfmBranchLists(
      context,
      missing.map(({ key, item }) => ({
        key,
        artist: item.artists[0] ?? '',
        track: item.title,
      })),
      progress,
    ),
    progress,
  )
}

/** Recheck under the in-request job before asking a provider for the list. */
async function singleMissingBranch<Item>(
  id: string,
  branch: SimilarBranchQuery,
  select: (
    id: string,
    branch: SimilarBranchQuery,
  ) => Promise<{ key: string; item: Item; list?: StoredList<Item> }>,
) {
  await requireSeed(db, id)
  const selected = await select(id, branch)
  return selected.list ? [] : [selected]
}

async function latestHopJob(
  database: Reader,
  provider: SimilarProvider,
  id: string,
) {
  const [job] = await database
    .select(similarJobColumns)
    .from(scrapeJob)
    .where(
      and(
        sql`${scrapeJob.options}->>'task' = ${TASKS[provider]}`,
        sql`${scrapeJob.options}->>'itemId' = ${id}`,
        sql`${scrapeJob.options}->>'branch' is null`,
      ),
    )
    .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
    .limit(1)
  return summarizeSimilarJob(job)
}

/**
 * What identifies the seed, or every track of a playlist, in a list, so it
 * is left out: their TIDAL IDs, ISRCs, Last.fm and library names, and every
 * library track in their version groups.
 */
export async function trackIdentity(database: Reader, ids: readonly string[]) {
  const [references, targets, versions] = await Promise.all([
    ids.length
      ? database
          .select({
            provider: providerReference.provider,
            type: providerReference.referenceType,
            id: providerReference.externalId,
          })
          .from(providerReference)
          .where(
            and(
              inArray(providerReference.mediaItemId, [...ids]),
              inArray(providerReference.referenceType, ['isrc', 'track']),
            ),
          )
      : [],
    readLastfmTrackTargets(database, [...ids]),
    trackVersions(database, ids),
  ])
  const names = new Set(
    targets
      .flatMap((target) => [
        similarNameKey(target.artistName, target.trackName),
        similarNameKey(target.artistName, target.title),
      ])
      .filter((key): key is string => Boolean(key)),
  )
  return {
    versions,
    isrcs: new Set(
      references.flatMap(({ type, id: value }) =>
        type === 'isrc' ? [value.toUpperCase()] : [],
      ),
    ),
    tidalIds: new Set(
      references.flatMap(({ provider, type, id: value }) =>
        provider === 'tidal' && type === 'track' ? [value] : [],
      ),
    ),
    names,
  }
}

/** The tracks and every library track in their version groups. */
export async function trackVersions(database: Reader, ids: readonly string[]) {
  if (!ids.length) return new Set<string>()
  const group = database
    .select({ group: libraryTrack.versionGroupId })
    .from(libraryTrack)
    .where(inArray(libraryTrack.mediaItemId, [...ids]))
  const rows = await database
    .select({ id: libraryTrack.mediaItemId })
    .from(libraryTrack)
    .where(inArray(libraryTrack.versionGroupId, group))
  return new Set([...ids, ...rows.map((row) => row.id)])
}

export type TrackIdentity = Awaited<ReturnType<typeof trackIdentity>>

/** A TIDAL row that is one of the tracks, by TIDAL ID, ISRC or name. */
export function isTidalItemOf(seed: TrackIdentity, item: TidalSuggestion) {
  return (
    seed.tidalIds.has(item.tidalId) ||
    Boolean(item.code && seed.isrcs.has(item.code.trim().toUpperCase())) ||
    seed.names.has(similarNameKey(item.artists[0], item.title) ?? '')
  )
}

/** A Last.fm row that is one of the tracks, by its MusicBrainz ISRC or name. */
export function isLastfmItemOf(seed: TrackIdentity, item: LastfmSuggestion) {
  const isrc =
    item.musicbrainz?.status === 'matched'
      ? item.musicbrainz.isrc?.toUpperCase()
      : undefined
  return (
    Boolean(isrc && seed.isrcs.has(isrc)) ||
    seed.names.has(similarNameKey(item.artists[0], item.title) ?? '')
  )
}

export async function presentTidalItems(
  database: Reader,
  seed: TrackIdentity,
  suggestions: readonly TidalSuggestion[],
  browse: boolean,
) {
  const candidates = suggestions.filter((item) => !isTidalItemOf(seed, item))
  const mapped = await mapSuggestions(database, 'track', candidates)
  const ids = [...new Set(mapped.flatMap((item) => item.library?.id ?? []))]
  const tracks = await similarTrackDetails(database, ids, browse)
  return mapped
    .filter((item) => !(item.library && seed.versions.has(item.library.id)))
    .map((item) => {
      const id = item.library?.id
      return TidalSimilarItemSchema.parse({
        ...item,
        ...presentSimilarTrack(id ? tracks.get(id) : undefined, undefined),
      })
    })
}

/**
 * The Last.fm hop rows presented, and the tracks the seed's own Last.fm list
 * maps to, from one indexed name lookup for both lists.
 */
export async function presentLastfmItems(
  database: Reader,
  seed: TrackIdentity,
  suggestions: readonly LastfmSuggestion[],
  own: readonly LastfmSuggestion[],
  browse: boolean,
) {
  const candidates = suggestions.filter((item) => !isLastfmItemOf(seed, item))
  const mappedAll = await mapLastfmSuggestions(database, [
    ...candidates,
    ...own,
  ])
  const ownTrackIds = mappedAll
    .slice(candidates.length)
    .flatMap(({ trackId }) => trackId ?? [])
  const mapped = mappedAll
    .slice(0, candidates.length)
    .filter(({ trackId }) => !(trackId && seed.versions.has(trackId)))
  const [tracks, spotify] = await Promise.all([
    similarTrackDetails(
      database,
      [...new Set(mapped.flatMap(({ trackId }) => trackId ?? []))],
      browse,
    ),
    mapLastfmSpotify(database, mapped),
  ])
  const items = mapped.map(({ trackId, ...item }, index) =>
    LastfmSimilarItemSchema.parse({
      ...item,
      ...spotify[index],
      ...presentSimilarTrack(
        trackId ? tracks.get(trackId) : undefined,
        undefined,
      ),
    }),
  )
  return { items, ownTrackIds }
}

function branchOf<Item>(
  branch: Branch<Item>,
  title: (item: Item) => { title: string; artists: string[] },
  list: StoredList<Item> | undefined,
  rows: { key: string; position: number }[],
): SimilarHopBranch {
  return {
    key: branch.key,
    ...title(branch.item),
    position: branch.position,
    readAt: list?.readAt.toISOString() ?? null,
    rows,
  }
}

/** The version group of each library track among `ids`, by track ID. */
export async function versionGroups(database: Reader, ids: readonly string[]) {
  if (!ids.length) return {}
  const rows = await database
    .select({
      id: libraryTrack.mediaItemId,
      group: libraryTrack.versionGroupId,
    })
    .from(libraryTrack)
    .where(
      and(
        inArray(libraryTrack.mediaItemId, [...ids]),
        isNotNull(libraryTrack.versionGroupId),
      ),
    )
  return Object.fromEntries(
    rows.flatMap(({ id, group }) => (group ? [[id, group]] : [])),
  )
}

/**
 * A track's second hop (SIMILAR-23), from stored lists only: no provider
 * request. Each track the branch lists name is presented once, matched by
 * what is free (library identifiers, ISRC, stored lookups), the seed left
 * out by its TIDAL IDs, ISRCs, library track and name.
 */
export async function getSimilarHops(input: {
  id: string
  browse?: boolean
}): Promise<SimilarHops> {
  const browse = input.browse ?? false
  const id = itemId.parse(input.id)
  await requireSeed(db, id)
  const [branches, identity, tidalJob, lastfmJob, seedTidal, seedLastfm] =
    await Promise.all([
      readSeedBranches(db, id),
      trackIdentity(db, [id]),
      latestHopJob(db, 'tidal', id),
      latestHopJob(db, 'lastfm', id),
      seedList(db, id, 'tidal'),
      seedList(db, id, 'lastfm'),
    ])
  const [tidalLists, lastfmLists] = await Promise.all([
    storedTidalLists(db, branches.tidal),
    storedLastfmLists(db, branches.lastfm),
  ])
  const unique = uniqueHopSuggestions(tidalLists, lastfmLists)
  const [
    tidalItems,
    { items: lastfmItems, ownTrackIds },
    directTidal,
    lookups,
  ] = await Promise.all([
    presentTidalItems(db, identity, [...unique.tidal.values()], browse),
    presentLastfmItems(
      db,
      identity,
      [...unique.lastfm.values()],
      LastfmListSchema.safeParse(seedLastfm).data ?? [],
      browse,
    ),
    mapSuggestions(
      db,
      'track',
      TidalListSchema.safeParse(seedTidal).data ?? [],
    ),
    similarLookupState(db, id),
  ])
  const tidalKeys = new Set(tidalItems.map(({ tidalId }) => tidalId))
  const lastfmKeys = new Set(lastfmItems.map(({ lastfmPath }) => lastfmPath))
  const tidal: SimilarHopsSource = {
    job: tidalJob,
    branches: branches.tidal.map((branch) => {
      const list = tidalLists.get(branch.key)
      return branchOf(
        branch,
        ({ title, version, artists }) => ({
          title: version ? `${title} (${version})` : title,
          artists,
        }),
        list,
        (list?.items ?? []).flatMap((item, index) =>
          tidalKeys.has(item.tidalId)
            ? [{ key: item.tidalId, position: tidalPosition(item, index) }]
            : [],
        ),
      )
    }),
  }
  const lastfm: SimilarHopsSource = {
    job: lastfmJob,
    branches: branches.lastfm.map((branch) => {
      const list = lastfmLists.get(branch.key)
      return branchOf(
        branch,
        ({ title, artists }) => ({ title, artists }),
        list,
        (list?.items ?? []).flatMap((item, index) =>
          lastfmKeys.has(item.lastfmPath)
            ? [{ key: item.lastfmPath, position: index + 1 }]
            : [],
        ),
      )
    }),
  }
  const libraryIds = [
    id,
    ...tidalItems.flatMap((item) => item.library?.id ?? []),
    ...lastfmItems.flatMap((item) => item.library?.id ?? []),
    ...directTidal.flatMap((item) => item.library?.id ?? []),
    ...ownTrackIds,
  ]
  return {
    itemId: id,
    tidal,
    lastfm,
    tidalItems,
    lastfmItems,
    versionGroups: await versionGroups(db, [...new Set(libraryIds)]),
    lookups,
  }
}

/**
 * A TIDAL hop item without the keys whose schema default gives the same
 * value back on parse.
 */
function compactTidalItem({
  genres,
  genreSource,
  genreArtist,
  genreEvidence,
  libraryMatch,
  ...item
}: TidalSimilarItem): SimilarHopsResponse['tidalItems'][number] {
  return {
    ...item,
    ...(genres.length ? { genres } : {}),
    ...(genreSource ? { genreSource } : {}),
    ...(genreArtist ? { genreArtist } : {}),
    ...(genreEvidence ? { genreEvidence } : {}),
    ...(libraryMatch ? { libraryMatch } : {}),
  }
}

/**
 * A Last.fm hop item without the keys whose schema default gives the same
 * value back on parse, and without Last.fm's `playcount` and `mbid`, which
 * the web does not read.
 */
function compactLastfmItem({
  libraryMatch,
  spotify,
  spotifySource,
  ...item
}: LastfmSimilarItem): SimilarHopsResponse['lastfmItems'][number] {
  const sent: SimilarHopsResponse['lastfmItems'][number] = {
    ...item,
    ...(libraryMatch ? { libraryMatch } : {}),
    ...(spotify ? { spotify } : {}),
    ...(spotifySource ? { spotifySource } : {}),
  }
  delete sent.playcount
  delete sent.mbid
  return sent
}

/**
 * The second hop as the routes send it: about a thousand items, so each
 * leaves out what parsing restores and what the web does not read.
 */
export function compactSimilarHops(hops: SimilarHops): SimilarHopsResponse {
  return {
    ...hops,
    tidalItems: hops.tidalItems.map(compactTidalItem),
    lastfmItems: hops.lastfmItems.map(compactLastfmItem),
  }
}

/**
 * Reads one provider's missing branch lists in this request (SIMILAR-23),
 * then answers the second hop. Nothing missing reads nothing.
 */
export async function refreshSimilarHops(
  input: { id: string; provider: SimilarProvider },
  userId: string | null,
): Promise<SimilarHops> {
  const id = itemId.parse(input.id)
  await requireSeed(db, id)
  const missing = await missingBranches(db, input.provider, id)
  if (missing[input.provider].length)
    await createTaskJob(TASKS[input.provider], userId, {
      taskOptions: { itemId: id },
    })
  return getSimilarHops({ id })
}

function branchIdentity(
  item: TidalSuggestion | LastfmSuggestion,
): TrackIdentity {
  const name = similarNameKey(item.artists[0], item.title)
  const isrc =
    'tidalId' in item
      ? item.code
      : item.musicbrainz?.status === 'matched'
        ? item.musicbrainz.isrc
        : null
  return {
    versions: new Set<string>(),
    isrcs: new Set(isrc ? [isrc.trim().toUpperCase()] : []),
    tidalIds: new Set('tidalId' in item ? [item.tidalId] : []),
    names: new Set(name ? [name] : []),
  }
}

/** Open a provider branch from stored evidence, without a provider request. */
export async function getSimilarBranch({
  id,
  provider,
  ...branch
}: SimilarBranchInput): Promise<SimilarBranchResult> {
  await requireSeed(db, id)
  if (provider === 'tidal') {
    const { item, list } = await tidalBranch(id, branch)
    return {
      readAt: list?.readAt.toISOString() ?? null,
      ...(list?.trackId ? { trackId: list.trackId } : {}),
      tidalItems: list
        ? await presentTidalItems(
            db,
            branchIdentity(item),
            list.items.slice(0, TIDAL_HOP_LIMIT),
            true,
          )
        : [],
      lastfmItems: [],
    }
  }
  const { item, list } = await lastfmBranch(id, branch)
  return {
    readAt: list?.readAt.toISOString() ?? null,
    ...(list?.trackId ? { trackId: list.trackId } : {}),
    tidalItems: [],
    lastfmItems: list
      ? (
          await presentLastfmItems(
            db,
            branchIdentity(item),
            list.items
              .slice(0, LASTFM_HOP_LIMIT)
              .filter(({ lastfmPath }) => lastfmPath !== branch.key),
            [],
            true,
          )
        ).items
      : [],
  }
}

/** Read just this provider's missing list using the same jobs as Two hops. */
export async function refreshSimilarBranch(
  input: SimilarBranchInput,
  userId: string | null,
): Promise<SimilarBranchResult> {
  const before = await getSimilarBranch(input)
  if (before.readAt !== null) return before
  const { id, provider, ...branch } = input
  const job = await createTaskJob(TASKS[provider], userId, {
    taskOptions: { itemId: id, branch },
  })
  const after = await getSimilarBranch(input)
  if (after.readAt !== null) return after
  const active = job.status === 'queued' || job.status === 'running'
  throw new ServerError({
    statusCode: job.status === 'failed' ? 422 : 409,
    message:
      job.errorMessage ??
      (active
        ? 'This recommendation is already being read. Try again when the read finishes.'
        : 'Could not read this recommendation. Try again.'),
  })
}
