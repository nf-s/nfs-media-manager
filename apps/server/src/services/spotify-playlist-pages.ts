import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  notInArray,
  or,
  sql,
} from 'drizzle-orm'
import { z } from 'zod'
import { JsonValueSchema } from '@repo/media-plugin-sdk'
import {
  getJobProgress,
  getJobTask,
  LIBRARY_JOB_PROVIDER,
} from '@repo/schemas/job'
import { ProviderResponseBodySchema } from '@repo/schemas/provider-response'
import {
  SPOTIFY_PLAYLIST_IMPORT_TASK,
  SPOTIFY_PLAYLIST_ITEM_LIMIT,
  SPOTIFY_PLAYLIST_PAGE_SIZE,
  SpotifyPlaylistImportDestinationSchema,
} from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { providerGetResponseKey } from '@/lib/provider-response-history'
import {
  SpotifyIdSchema,
  SpotifyPlaylistSchema,
  SpotifyTrackEntriesPageSchema,
  SpotifyTrackMentionSchema,
  normalizeSpotifyTrackEntry,
  spotifyArtworkUrl,
  spotifyJson,
  spotifyTrackMention,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import {
  playlist,
  playlistPendingAddition,
  providerResponse,
  scrapeJob,
  spotifyPlaylistCapture,
  spotifyPlaylistCapturePage,
  spotifyPlaylistImportWrite,
} from '@/schemas/db'
import { noteRetryReuse, withoutJobRetryResponses } from './job-retry-responses'
import type { TaskJobContext } from './jobs'
import { spotifyOperation, spotifyPlaylistToken } from './spotify-oauth'
import {
  LIKED_SONGS_KEY,
  NOT_IMPORTABLE,
  playlistGroupKey,
  publicSpotifyImportSnapshotKey,
  refused,
} from './spotify-playlist-state'
import {
  PublicSpotifyImportSnapshotSchema,
  publicSpotifyImportIncomplete,
  readPublicSpotifyImportMarker,
  readPublicSpotifyImportPage,
} from './spotify-public-playlist-import'

export const PlaylistTargetSchema = z.object({
  source: z.literal('spotify'),
  spotifyId: SpotifyIdSchema,
  name: z.string().min(1).max(500),
  ownerName: z.string().nullable(),
  description: z.string().nullable(),
  artworkUrl: z.string().url().nullable(),
  snapshotId: z.string().nullable(),
  observeOnly: z.boolean().optional(),
  publicSnapshot: PublicSpotifyImportSnapshotSchema.optional(),
  publicSourceRevision: z.string().nullable().optional(),
})
export const LikedTargetSchema = z.object({
  source: z.literal('spotify-liked'),
})
export const TargetSchema = z.discriminatedUnion('source', [
  PlaylistTargetSchema,
  LikedTargetSchema,
])
const Queued = {
  userId: z.string().min(1),
  groupKey: z.string().min(1),
  destination: SpotifyPlaylistImportDestinationSchema.optional(),
}
export const PlaylistImportOptionsSchema = z.discriminatedUnion('source', [
  PlaylistTargetSchema.extend({
    ...Queued,
    savedPagesOnly: z.literal(true).optional(),
  }),
  LikedTargetSchema.extend(Queued),
])
export type PlaylistTarget = z.infer<typeof TargetSchema>
type Options = z.infer<typeof PlaylistImportOptionsSchema>
type NamedOptions = Extract<Options, { source: 'spotify' }>
type TrackPage = z.infer<typeof SpotifyTrackEntriesPageSchema>
type Capture = typeof spotifyPlaylistCapture.$inferSelect
type Job = typeof scrapeJob.$inferSelect

const CreditSchema = z.object({ id: SpotifyIdSchema, name: z.string() })
const BillingSchema = CreditSchema.extend({ id: SpotifyIdSchema.optional() })
export const NormalizedSpotifyPlaylistTrackSchema = z.object({
  spotifyTrackId: SpotifyIdSchema,
  title: z.string(),
  artists: z.array(z.string()),
  artistCredits: z.array(CreditSchema),
  artistBilling: z.array(BillingSchema).optional(),
  albumArtistCredits: z.array(BillingSchema).optional(),
  durationSec: z.number().int().nonnegative().nullable(),
  albumName: z.string().nullable(),
  spotifyAlbumId: SpotifyIdSchema.nullable(),
  artworkUrl: z.string().url().nullable(),
  releaseDate: z.string().nullable(),
  isrc: z.string().nullable(),
  addedAt: z.string().datetime({ offset: true }).nullable(),
})
const PositionSchema = z.number().int().positive()
const OccurrenceSchema = z.union([
  z.object({
    position: PositionSchema,
    responseId: z.string().optional(),
    track: NormalizedSpotifyPlaylistTrackSchema,
    mention: z.never().optional(),
  }),
  z.object({
    position: PositionSchema,
    track: z.never().optional(),
    mention: SpotifyTrackMentionSchema,
  }),
])
const NormalizedPageSchema = z.object({
  page: PositionSchema,
  total: z.number().int().nonnegative().max(SPOTIFY_PLAYLIST_ITEM_LIMIT),
  responseId: z.string().optional(),
  entries: z.array(OccurrenceSchema).max(SPOTIFY_PLAYLIST_PAGE_SIZE),
  invalid: z.number().int().nonnegative().max(SPOTIFY_PLAYLIST_PAGE_SIZE),
  skipped: z.number().int().nonnegative().max(SPOTIFY_PLAYLIST_PAGE_SIZE),
})
export type NormalizedSpotifyPlaylistPage = z.infer<typeof NormalizedPageSchema>
type PlaylistOccurrence = z.infer<typeof OccurrenceSchema>
export type PlaylistPage = Omit<
  NormalizedSpotifyPlaylistPage,
  'invalid' | 'skipped'
>

type Ready = {
  kind: 'ready'
  captureJobId: string
  startedAt: Date
  target: PlaylistTarget
  total: number
  pageCount: number
  downloaded: boolean
  readPage(page: number): Promise<NormalizedSpotifyPlaylistPage>
}
type Preparation =
  | Ready
  | { kind: 'waiting' }
  | { kind: 'checking-saved-pages' }
  | { kind: 'stopped' }
  | {
      kind: 'unchanged'
      total?: number
      spotifyId: string
      snapshotId: string
      admitTracks: boolean
      editable?: boolean
      publicSourceRevision?: string | null
    }
type Completion = {
  jobId: string
  target: PlaylistTarget
  startedAt: Date
  total: number
  pagesRead: number
  legacyResponseIds: string[] | null
}

// With Spotify's request spacing, four pages and one header fit in a short
// queue delivery and retain the normal single delivery for short playlists.
const SPOTIFY_PLAYLIST_DOWNLOAD_PAGES = 4
export const pagesFor = (total: number) =>
  Math.max(1, Math.ceil(total / SPOTIFY_PLAYLIST_PAGE_SIZE))
const itemPath = (spotifyId: string) => `playlists/${spotifyId}/items`
const detailsPath = (spotifyId: string) => `playlists/${spotifyId}`
const paramsFor = (offset: number) => ({
  limit: String(SPOTIFY_PLAYLIST_PAGE_SIZE),
  offset: String(offset),
})
const spotifyUrl = (path: string, offset?: number) => {
  const url = new URL(`https://api.spotify.com/v1/${path}`)
  if (offset !== undefined)
    url.search = new URLSearchParams(paramsFor(offset)).toString()
  return url
}
const json = (value: unknown) =>
  JsonValueSchema.parse(JSON.parse(JSON.stringify(value)))

export const spotifyPlaylistOverLimit = (action: string) =>
  refused(
    `The playlist has more than ${SPOTIFY_PLAYLIST_ITEM_LIMIT.toLocaleString('en')} tracks, which is more than one import reads. ${action}`,
  )
const incomplete = () =>
  refused(
    'Spotify returned an incomplete playlist. Nothing was imported; try again.',
  )
const changed = () =>
  refused(
    'The playlist changed while it was read. Nothing was imported; try again.',
  )
const missing = () =>
  refused(
    'No complete saved Spotify playlist is available. Start a fresh playlist import.',
  )

function parseDetails(data: z.infer<typeof SpotifyPlaylistSchema>) {
  return {
    name: data.name.trim().slice(0, 500) || 'Untitled playlist',
    ownerName: data.owner?.display_name?.trim() || null,
    description: data.description?.trim() || null,
    artworkUrl: spotifyArtworkUrl(data.images),
    snapshotId: data.snapshot_id || null,
    readable: data.items !== undefined,
    total: data.items?.total ?? 0,
  }
}

/** A missing items field means Spotify does not grant access to the contents. */
export async function readSpotifyPlaylist(
  request: SpotifyRequest,
  token: string,
  spotifyId: string,
) {
  const data = SpotifyPlaylistSchema.parse(
    await spotifyJson(request, token, detailsPath(spotifyId)),
  )
  if (data.id !== spotifyId) throw refused('Spotify returned another playlist.')
  return parseDetails(data)
}

export async function markPlaylistNotEditable(
  spotifyId: string,
  database: Pick<typeof db, 'update'> = db,
) {
  await database
    .update(playlist)
    .set({ spotifyEditable: false })
    .where(eq(playlist.spotifyId, spotifyId))
  await database
    .update(playlistPendingAddition)
    .set({
      state: 'not-sent',
      error: 'The account can no longer edit this playlist.',
    })
    .where(
      and(
        sql`${playlistPendingAddition.playlistId} in (select id from playlist where spotify_id = ${spotifyId})`,
        eq(playlistPendingAddition.state, 'pending'),
      ),
    )
}

function normalizePageItems(items: TrackPage['items'], offset: number) {
  const entries: PlaylistOccurrence[] = []
  let invalid = 0
  let skipped = 0
  for (const [index, entry] of items.entries()) {
    const position = offset + index + 1
    const result = normalizeSpotifyTrackEntry(entry)
    if (result.track) {
      entries.push({ position, track: result.track })
      continue
    }
    if (result.reason === 'invalid') invalid++
    else skipped++
    const mention = spotifyTrackMention(entry)
    if (mention) entries.push({ position, mention })
  }
  return { entries, invalid, skipped }
}

export function spotifyPlaylistOccurrences(
  items: TrackPage['items'],
  offset: number,
) {
  return normalizePageItems(items, offset).entries
}

function normalizedPage(page: TrackPage, ordinal: number, responseId?: string) {
  return {
    page: ordinal,
    total: page.total,
    responseId,
    ...normalizePageItems(page.items, page.offset),
  }
}

function nextOffset(page: TrackPage, offset: number, total: number | null) {
  if (page.offset !== offset || page.items.length > SPOTIFY_PLAYLIST_PAGE_SIZE)
    throw refused('Invalid Spotify track pagination')
  if (page.total > SPOTIFY_PLAYLIST_ITEM_LIMIT)
    throw spotifyPlaylistOverLimit('Nothing was imported.')
  if (total !== null && page.total !== total) throw changed()
  const next = offset + page.items.length
  if (
    next > page.total ||
    (page.next === null) !== (next === page.total) ||
    (page.next !== null && next === offset)
  )
    throw incomplete()
  return next
}

function scopeMatches(target: PlaylistTarget, options: PlaylistTarget) {
  return target.source === 'spotify'
    ? options.source === 'spotify' &&
        target.spotifyId === options.spotifyId &&
        target.publicSnapshot?.provider === options.publicSnapshot?.provider &&
        target.publicSnapshot?.version === options.publicSnapshot?.version &&
        target.publicSnapshot?.playlistId ===
          options.publicSnapshot?.playlistId &&
        (target.observeOnly === true) === (options.observeOnly === true)
    : options.source === 'spotify-liked'
}

function matchesJob(job: Job | undefined, options: Options): job is Job {
  const provider =
    options.source === 'spotify' && options.publicSnapshot
      ? LIBRARY_JOB_PROVIDER
      : 'spotify'
  if (
    !job ||
    job.provider !== provider ||
    job.requestedByUserId !== options.userId ||
    getJobTask(job.options) !== SPOTIFY_PLAYLIST_IMPORT_TASK
  )
    return false
  const stored = PlaylistImportOptionsSchema.safeParse(job.options)
  return (
    stored.success &&
    stored.data.userId === options.userId &&
    stored.data.groupKey === options.groupKey &&
    options.groupKey ===
      playlistGroupKey(
        options.source === 'spotify' ? options.spotifyId : null,
      ) &&
    scopeMatches(stored.data, options)
  )
}

async function readJob(jobId: string) {
  const [job] = await db.select().from(scrapeJob).where(eq(scrapeJob.id, jobId))
  return job
}

async function readCapture(jobId: string) {
  const [capture] = await db
    .select()
    .from(spotifyPlaylistCapture)
    .where(eq(spotifyPlaylistCapture.jobId, jobId))
  return capture
}

async function readStoredPlaylist(options: Options) {
  const [stored] = await db
    .select({
      snapshotId: playlist.snapshotId,
      importedAt: playlist.importedAt,
      pending: sql<boolean>`exists (select 1 from playlist_pending_addition pending
        where pending.playlist_id = ${playlist.id} and pending.state = 'pending')`,
    })
    .from(playlist)
    .where(
      options.source === 'spotify'
        ? eq(playlist.spotifyId, options.spotifyId)
        : eq(playlist.source, LIKED_SONGS_KEY),
    )
    .orderBy(playlist.id)
    .limit(1)
  return stored
}

type StoredPlaylist = Awaited<ReturnType<typeof readStoredPlaylist>>

function retainedTaskResponses(jobId: string) {
  return and(
    eq(providerResponse.jobId, jobId),
    eq(providerResponse.provider, 'spotify'),
    eq(providerResponse.phase, 'task'),
    eq(providerResponse.attempt, 1),
    isNull(providerResponse.jobItemId),
    isNull(providerResponse.artistId),
  )
}

function readPayload(body: unknown): unknown {
  const parsed = ProviderResponseBodySchema.safeParse(body)
  if (
    !parsed.success ||
    parsed.data.state !== 'captured' ||
    parsed.data.retainedRepresentation
  )
    return undefined
  try {
    return JSON.parse(parsed.data.text)
  } catch {
    return undefined
  }
}

async function readSpotifyPlaylistCapturePage(
  capture: Completion,
  page: number,
): Promise<NormalizedSpotifyPlaylistPage> {
  if (!Number.isSafeInteger(page) || page < 1 || page > capture.pagesRead)
    throw missing()
  if (capture.legacyResponseIds) {
    const id = capture.legacyResponseIds[page - 1]
    if (!id) throw missing()
    const [row] = await db
      .select({ body: providerResponse.body })
      .from(providerResponse)
      .where(
        and(retainedTaskResponses(capture.jobId), eq(providerResponse.id, id)),
      )
    const parsed = SpotifyTrackEntriesPageSchema.safeParse(
      readPayload(row?.body),
    )
    if (!parsed.success || parsed.data.total !== capture.total) throw missing()
    return normalizedPage(parsed.data, page, id)
  }
  const [row] = await db
    .select({ data: spotifyPlaylistCapturePage.data })
    .from(spotifyPlaylistCapturePage)
    .where(
      and(
        eq(spotifyPlaylistCapturePage.jobId, capture.jobId),
        eq(spotifyPlaylistCapturePage.page, page),
      ),
    )
  const parsed = NormalizedPageSchema.safeParse(row?.data)
  if (
    !parsed.success ||
    parsed.data.page !== page ||
    parsed.data.total !== capture.total
  )
    throw missing()
  return parsed.data
}

function completion(
  capture: Capture | undefined,
  options: Options,
): Completion | undefined {
  if (
    !capture?.complete ||
    capture.total === null ||
    capture.nextOffset !== capture.total ||
    capture.pagesRead < 1
  )
    return undefined
  const target = TargetSchema.safeParse(capture.target)
  if (!target.success || !scopeMatches(target.data, options)) return undefined
  return { ...capture, target: target.data, total: capture.total }
}

function ready(capture: Completion, downloaded: boolean): Ready {
  return {
    kind: 'ready',
    captureJobId: capture.jobId,
    startedAt: capture.startedAt,
    target: capture.target,
    total: capture.total,
    pageCount: capture.pagesRead,
    downloaded,
    readPage: (page) => readSpotifyPlaylistCapturePage(capture, page),
  }
}

function checkedNextLink(next: string, expected: URL) {
  try {
    const url = new URL(next)
    return (
      url.origin === expected.origin &&
      url.pathname === expected.pathname &&
      url.username === '' &&
      url.password === '' &&
      url.hash === '' &&
      url.searchParams.getAll('limit').length === 1 &&
      url.searchParams.getAll('offset').length === 1 &&
      url.searchParams.get('limit') === expected.searchParams.get('limit') &&
      url.searchParams.get('offset') === expected.searchParams.get('offset')
    )
  } catch {
    return false
  }
}

function matchesGet(
  row: { requestUrl: string | null; requestKey: string | null; method: string },
  url: URL,
) {
  const key = providerGetResponseKey(url)
  return (
    row.method === 'GET' &&
    row.requestUrl === url.origin + url.pathname &&
    key != null &&
    row.requestKey === key
  )
}

/** Inventory receipt IDs without loading any item bodies. */
async function startLegacyCapture(job: Job, options: NamedOptions) {
  const receipts = await db
    .select({
      id: providerResponse.id,
      requestUrl: providerResponse.requestUrl,
      requestKey: providerResponse.requestKey,
      method: providerResponse.method,
      contentType: providerResponse.contentType,
      receivedAt: providerResponse.receivedAt,
      bodyState: providerResponse.bodyState,
      notFound: providerResponse.notFound,
    })
    .from(providerResponse)
    .where(and(retainedTaskResponses(job.id), eq(providerResponse.status, 200)))
    .orderBy(providerResponse.ordinal)
    .limit(SPOTIFY_PLAYLIST_ITEM_LIMIT + 2)
  const [header, ...pages] = receipts
  if (
    !header?.receivedAt ||
    !pages.length ||
    !matchesGet(header, spotifyUrl(detailsPath(options.spotifyId))) ||
    job.finishedAt === null
  )
    return undefined
  let receivedAt = job.startedAt ?? job.createdAt
  for (const receipt of receipts) {
    if (
      receipt.notFound ||
      receipt.bodyState !== 'captured' ||
      receipt.contentType !== 'application/json' ||
      !receipt.receivedAt ||
      receipt.receivedAt < receivedAt ||
      receipt.receivedAt > job.finishedAt
    )
      return undefined
    receivedAt = receipt.receivedAt
  }

  const [row] = await db
    .select({ body: providerResponse.body })
    .from(providerResponse)
    .where(eq(providerResponse.id, header.id))
  const details = SpotifyPlaylistSchema.safeParse(readPayload(row?.body))
  if (!details.success || details.data.id !== options.spotifyId)
    return undefined
  const current = parseDetails(details.data)
  if (
    !current.readable ||
    !current.snapshotId?.trim() ||
    current.snapshotId.includes('[REDACTED]') ||
    current.total > SPOTIFY_PLAYLIST_ITEM_LIMIT ||
    pages.length < pagesFor(current.total) ||
    pages.length > Math.max(current.total, 1)
  )
    return undefined
  const target: PlaylistTarget = {
    source: 'spotify',
    spotifyId: options.spotifyId,
    name: current.name,
    // Account fields are stripped in retained catalogue responses.
    ownerName:
      current.ownerName ??
      (options.snapshotId === current.snapshotId ? options.ownerName : null),
    description: current.description,
    artworkUrl: current.artworkUrl,
    snapshotId: current.snapshotId,
    observeOnly: options.observeOnly,
  }
  return {
    jobId: job.id,
    startedAt: header.receivedAt,
    target,
    total: current.total,
    legacyResponseIds: pages.map(({ id }) => id),
  }
}

function validateLegacyPage(
  row:
    | {
        requestUrl: string | null
        requestKey: string | null
        method: string
        body: unknown
      }
    | undefined,
  path: string,
  offset: number,
  total: number,
  last: boolean,
) {
  if (!row || !matchesGet(row, spotifyUrl(path, offset))) return undefined
  const page = SpotifyTrackEntriesPageSchema.safeParse(readPayload(row.body))
  if (!page.success || (page.data.next === null) !== last) return undefined
  try {
    const next = nextOffset(page.data, offset, total)
    return page.data.next === null ||
      checkedNextLink(page.data.next, spotifyUrl(path, next))
      ? next
      : undefined
  } catch {
    return undefined
  }
}

async function validateLegacyPages(
  context: TaskJobContext,
  capture: Capture,
  options: NamedOptions,
): Promise<Capture | undefined> {
  const { legacyResponseIds: ids, pagesRead, total } = capture
  if (!ids?.length || total === null || pagesRead >= ids.length)
    return undefined
  await context.assertActive()
  const batch = ids.slice(
    pagesRead,
    pagesRead + SPOTIFY_PLAYLIST_DOWNLOAD_PAGES,
  )
  const rows = await db
    .select({
      id: providerResponse.id,
      requestUrl: providerResponse.requestUrl,
      requestKey: providerResponse.requestKey,
      method: providerResponse.method,
      body: providerResponse.body,
    })
    .from(providerResponse)
    .where(
      and(
        retainedTaskResponses(capture.jobId),
        eq(providerResponse.status, 200),
        eq(providerResponse.notFound, false),
        inArray(providerResponse.id, batch),
      ),
    )
  const byId = new Map(rows.map((row) => [row.id, row]))
  const path = itemPath(options.spotifyId)
  let offset: number | undefined = capture.nextOffset
  for (const [index, id] of batch.entries()) {
    offset = validateLegacyPage(
      byId.get(id),
      path,
      offset,
      total,
      pagesRead + index === ids.length - 1,
    )
    if (offset === undefined) break
  }
  const nextPages = pagesRead + batch.length
  const updated = await context.checkpoint(async (tx) => {
    const [saved] = await tx
      .update(spotifyPlaylistCapture)
      .set(
        offset === undefined
          ? // An empty ID list records a rejected archive and leaves newer
            // retries free to consider another candidate in the lineage.
            { legacyResponseIds: [] }
          : {
              pagesRead: nextPages,
              nextOffset: offset,
              complete: nextPages === ids.length,
            },
      )
      .where(
        and(
          eq(spotifyPlaylistCapture.jobId, capture.jobId),
          eq(spotifyPlaylistCapture.pagesRead, pagesRead),
          eq(spotifyPlaylistCapture.complete, false),
        ),
      )
      .returning()
    return saved
  })
  return offset === undefined ? undefined : updated
}

async function hasNewerImport(job: Job, options: Options, lineage: string[]) {
  const [newer] = await db
    .select({ id: scrapeJob.id })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.provider, 'spotify'),
        or(
          eq(scrapeJob.status, 'succeeded'),
          sql`exists (
            select 1 from ${spotifyPlaylistImportWrite} published
            where published.job_id = ${scrapeJob.id} and published.phase = 'published'
          )`,
        ),
        sql`${scrapeJob.options}->>'task' = ${SPOTIFY_PLAYLIST_IMPORT_TASK}`,
        sql`${scrapeJob.options}->>'groupKey' = ${options.groupKey}`,
        sql`(${scrapeJob.createdAt}, ${scrapeJob.id}) >
      (select earlier.created_at, earlier.id from scrape_job earlier where earlier.id = ${job.id})`,
        notInArray(scrapeJob.id, lineage),
      ),
    )
    .limit(1)
  return newer !== undefined
}

async function hasNewerMembership(
  capture: Pick<Completion, 'jobId' | 'startedAt' | 'target'>,
  stored: StoredPlaylist,
) {
  if (!stored?.importedAt || stored.importedAt <= capture.startedAt)
    return false
  if (
    capture.target.source === 'spotify' &&
    capture.target.snapshotId !== stored.snapshotId
  )
    return true
  const [write] = await db
    .select({ phase: spotifyPlaylistImportWrite.phase })
    .from(spotifyPlaylistImportWrite)
    .where(eq(spotifyPlaylistImportWrite.jobId, capture.jobId))
  return write?.phase !== 'published'
}

async function findRetryCapture(
  context: TaskJobContext,
  retry: Job,
  options: Options,
  stored: StoredPlaylist,
): Promise<
  | { kind: 'complete'; capture: Completion }
  | { kind: 'prefix'; capture: Capture }
  | { kind: 'waiting' }
  | undefined
> {
  const lineage = [retry.id]
  let child = retry
  while (
    typeof child.options.retryOf === 'string' &&
    !lineage.includes(child.options.retryOf)
  ) {
    const source = await readJob(child.options.retryOf)
    if (
      !matchesJob(source, options) ||
      source.options.retryJobId !== child.id ||
      (source.status !== 'failed' && source.status !== 'cancelled')
    )
      return undefined
    lineage.push(source.id)
    if (await hasNewerImport(source, options, lineage)) return undefined
    let capture = await readCapture(source.id)
    const sourceOptions = PlaylistImportOptionsSchema.parse(source.options)
    if (!capture && sourceOptions.source === 'spotify') {
      const legacy = await startLegacyCapture(source, sourceOptions)
      if (legacy && !(await hasNewerMembership(legacy, stored))) {
        capture = await context.checkpoint(async (tx) => {
          const [saved] = await tx
            .insert(spotifyPlaylistCapture)
            .values({
              ...legacy,
              target: json(legacy.target),
            })
            .onConflictDoNothing()
            .returning()
          return saved
        })
      }
    }
    if (capture) {
      const target = TargetSchema.safeParse(capture.target)
      if (
        !target.success ||
        !scopeMatches(target.data, options) ||
        (await hasNewerMembership({ ...capture, target: target.data }, stored))
      )
        return undefined
      const complete = completion(capture, options)
      if (complete) return { kind: 'complete', capture: complete }
      if (
        capture.legacyResponseIds === null &&
        options.source === 'spotify' &&
        options.savedPagesOnly
      )
        return undefined
      if (
        capture.legacyResponseIds?.length &&
        sourceOptions.source === 'spotify'
      ) {
        const validated = await validateLegacyPages(
          context,
          capture,
          sourceOptions,
        )
        const complete = completion(validated, options)
        if (complete) return { kind: 'complete', capture: complete }
        if (validated) {
          await context.activity('Checking saved Spotify playlist pages', {
            done: validated.pagesRead,
            total: capture.legacyResponseIds.length,
            unit: 'pages',
          })
          return { kind: 'waiting' }
        }
      } else if (
        capture.legacyResponseIds === null &&
        target.data.source === 'spotify' &&
        target.data.snapshotId &&
        options.source === 'spotify' &&
        !options.savedPagesOnly &&
        capture.nextOffset > 0 &&
        capture.pagesRead > 0
      ) {
        return { kind: 'prefix', capture }
      }
    }
    child = source
  }
  return undefined
}

async function mostRecentPageResponse(
  jobId: string,
  path: string,
  offset: number,
) {
  const url = spotifyUrl(path, offset)
  const key = providerGetResponseKey(url)
  if (!key) return undefined
  const [row] = await db
    .select({ id: providerResponse.id })
    .from(providerResponse)
    .where(
      and(
        retainedTaskResponses(jobId),
        eq(providerResponse.method, 'GET'),
        eq(providerResponse.requestUrl, url.origin + url.pathname),
        eq(providerResponse.requestKey, key),
        eq(providerResponse.status, 200),
      ),
    )
    .orderBy(desc(providerResponse.ordinal))
    .limit(1)
  return row?.id
}

async function checkedDetails(
  context: TaskJobContext,
  request: SpotifyRequest,
  token: string,
  spotifyId: string,
) {
  const current = await readSpotifyPlaylist(request, token, spotifyId)
  if (!current.readable) {
    await context.checkpoint((tx) => markPlaylistNotEditable(spotifyId, tx))
    throw refused(NOT_IMPORTABLE)
  }
  return current
}

async function finishReading(
  context: TaskJobContext,
  options: Options,
  capture: Capture | undefined,
  stored: StoredPlaylist,
): Promise<Preparation> {
  return withoutJobRetryResponses(() =>
    spotifyOperation<Preparation>(
      async (request) => {
        await context.assertActive()
        const { jobId } = context
        const token = await spotifyPlaylistToken(options.userId, request)
        let current = capture?.jobId === jobId ? capture : undefined
        let resumedTarget = capture
          ? TargetSchema.parse(capture.target)
          : undefined
        if (resumedTarget && !scopeMatches(resumedTarget, options))
          throw missing()
        let target: PlaylistTarget = { source: 'spotify-liked' }
        let total: number | null = null
        if (options.source === 'spotify') {
          const startedAt = new Date()
          const details = await checkedDetails(
            context,
            request,
            token,
            options.spotifyId,
          )
          if (
            resumedTarget?.source === 'spotify' &&
            (!resumedTarget.snapshotId ||
              details.snapshotId !== resumedTarget.snapshotId ||
              capture?.total !== details.total)
          ) {
            if (current) throw changed()
            // A deliberate retry can restart a failed read if the version
            // changed since its saved prefix.
            resumedTarget = undefined
          }
          if (
            !resumedTarget &&
            stored?.snapshotId &&
            stored.snapshotId === details.snapshotId
          ) {
            return {
              kind: 'unchanged',
              spotifyId: options.spotifyId,
              total: details.total,
              snapshotId: stored.snapshotId,
              admitTracks: !options.observeOnly,
            }
          }
          if (details.total > SPOTIFY_PLAYLIST_ITEM_LIMIT)
            throw spotifyPlaylistOverLimit('Nothing was imported.')
          target = {
            source: 'spotify',
            spotifyId: options.spotifyId,
            name: details.name,
            ownerName: details.ownerName,
            description: details.description,
            artworkUrl: details.artworkUrl,
            snapshotId: details.snapshotId,
            observeOnly: options.observeOnly,
          }
          total = details.total
          if (!current) {
            current =
              resumedTarget && capture
                ? await copyPrefix(context, capture)
                : await startCapture(context, target, startedAt, total)
          }
        } else if (!current) {
          current = await startCapture(context, target, new Date(), total)
        }
        await reportReadActivity(context, current)
        const path =
          options.source === 'spotify'
            ? itemPath(options.spotifyId)
            : 'me/tracks'
        for (let read = 0; read < SPOTIFY_PLAYLIST_DOWNLOAD_PAGES; read++) {
          if (!(await context.isActive())) return { kind: 'stopped' }
          const { nextOffset: offset, total, pagesRead } = current
          const page = SpotifyTrackEntriesPageSchema.parse(
            await spotifyJson(request, token, path, paramsFor(offset)),
          )
          const next = nextOffset(page, offset, total)
          const responseId =
            options.source === 'spotify'
              ? await mostRecentPageResponse(jobId, path, offset)
              : undefined
          if (next === page.total && resumedTarget?.source === 'spotify') {
            const details = await checkedDetails(
              context,
              request,
              token,
              resumedTarget.spotifyId,
            )
            if (
              details.snapshotId !== resumedTarget.snapshotId ||
              details.total !== page.total
            )
              throw changed()
          }
          await context.assertActive()
          current = await stagePage(
            context,
            current,
            normalizedPage(page, pagesRead + 1, responseId),
            next,
          )
          await reportReadActivity(context, current)
          const complete = completion(current, options)
          if (complete) return ready(complete, true)
        }
        return { kind: 'waiting' }
      },
      context.jobId,
      context.assertActive,
      { continueCapture: true },
    ),
  )
}

async function startCapture(
  context: TaskJobContext,
  target: PlaylistTarget,
  startedAt: Date,
  total: number | null,
) {
  return context.checkpoint(
    async (tx) => {
      const [saved] = await tx
        .insert(spotifyPlaylistCapture)
        .values({
          jobId: context.jobId,
          target: json(target),
          startedAt,
          total,
        })
        .returning()
      if (!saved) throw missing()
      return saved
    },
    { pagesRead: 0, totalPages: total === null ? null : pagesFor(total) },
  )
}

async function copyPrefix(context: TaskJobContext, source: Capture) {
  if (source.total === null) throw missing()
  return context.checkpoint(
    async (tx) => {
      const [saved] = await tx
        .insert(spotifyPlaylistCapture)
        .values({
          jobId: context.jobId,
          target: source.target,
          startedAt: source.startedAt,
          nextOffset: source.nextOffset,
          total: source.total,
          pagesRead: source.pagesRead,
        })
        .returning()
      const copied = await tx.execute(sql`
      insert into ${spotifyPlaylistCapturePage} (job_id, page, data)
      select ${context.jobId}, page, data from ${spotifyPlaylistCapturePage}
      where job_id = ${source.jobId} and page <= ${source.pagesRead}
    `)
      if (!saved || copied.rowCount !== source.pagesRead) throw missing()
      return saved
    },
    {
      pagesRead: source.pagesRead,
      totalPages: Math.max(source.pagesRead, pagesFor(source.total)),
    },
  )
}

async function stagePage(
  context: TaskJobContext,
  capture: Capture,
  page: NormalizedSpotifyPlaylistPage,
  offset: number,
) {
  const complete = offset === page.total
  const progress = {
    pagesRead: page.page,
    totalPages: complete
      ? page.page
      : Math.max(page.page, pagesFor(page.total)),
  }
  return context.checkpoint(async (tx) => {
    await tx
      .insert(spotifyPlaylistCapturePage)
      .values({ jobId: capture.jobId, page: page.page, data: json(page) })
    const [saved] = await tx
      .update(spotifyPlaylistCapture)
      .set({
        pagesRead: page.page,
        nextOffset: offset,
        total: page.total,
        complete,
      })
      .where(eq(spotifyPlaylistCapture.jobId, capture.jobId))
      .returning()
    if (!saved) throw missing()
    return saved
  }, progress)
}

async function reportReadActivity(context: TaskJobContext, capture: Capture) {
  await context.activity('Reading playlist tracks', {
    done: capture.nextOffset,
    ...(capture.total === null ? {} : { total: capture.total }),
    unit: 'tracks',
  })
}

async function preparePublicSpotifyPlaylistPages(
  context: TaskJobContext,
  options: NamedOptions,
  capture: Capture | undefined,
  stored: StoredPlaylist,
): Promise<Preparation> {
  const snapshot = options.publicSnapshot
  if (!snapshot) throw publicSpotifyImportIncomplete()
  const marker = await readPublicSpotifyImportMarker(
    snapshot.playlistId,
    snapshot.provider,
    snapshot.version,
  )
  if (!marker) throw publicSpotifyImportIncomplete()
  if (marker.total > SPOTIFY_PLAYLIST_ITEM_LIMIT)
    throw spotifyPlaylistOverLimit('Nothing was imported.')
  const snapshotId = publicSpotifyImportSnapshotKey(snapshot)
  if (!capture && stored?.snapshotId === snapshotId)
    return {
      kind: 'unchanged',
      spotifyId: options.spotifyId,
      snapshotId,
      admitTracks: true,
      editable: false,
      publicSourceRevision: marker.revision ?? null,
    }
  const target = PlaylistTargetSchema.parse({
    ...options,
    name: marker.linkedPlaylistTitle ?? options.name,
    snapshotId,
    publicSourceRevision: marker.revision ?? null,
  })
  let current =
    capture ?? (await startCapture(context, target, new Date(), marker.total))
  await context.activity('Reading saved public playlist tracks', {
    done: current.nextOffset,
    total: marker.total,
    unit: 'tracks',
  })
  for (let read = 0; read < SPOTIFY_PLAYLIST_DOWNLOAD_PAGES; read++) {
    if (!(await context.isActive())) return { kind: 'stopped' }
    const page = await readPublicSpotifyImportPage(
      snapshot,
      marker.total,
      current.pagesRead + 1,
    )
    const offset = Math.min(
      marker.total,
      page.page * SPOTIFY_PLAYLIST_PAGE_SIZE,
    )
    current = await stagePage(context, current, page, offset)
    const complete = completion(current, options)
    if (complete) return ready(complete, true)
  }
  return { kind: 'checking-saved-pages' }
}

export async function prepareSpotifyPlaylistPages(
  context: TaskJobContext,
  options: Options,
): Promise<Preparation> {
  const job = await readJob(context.jobId)
  if (!matchesJob(job, options) || context.requestedByUserId !== options.userId)
    throw missing()
  if (job.status !== 'running') return { kind: 'stopped' }
  const [capture, stored] = await Promise.all([
    readCapture(job.id),
    readStoredPlaylist(options),
  ])
  if (capture) {
    const target = TargetSchema.safeParse(capture.target)
    if (!target.success || !scopeMatches(target.data, options)) throw missing()
    if (await hasNewerMembership({ ...capture, target: target.data }, stored))
      throw refused('A newer import has already updated this playlist.')
    const complete = completion(capture, options)
    if (complete) return ready(complete, false)
  }
  if (options.source === 'spotify' && options.publicSnapshot)
    return preparePublicSpotifyPlaylistPages(context, options, capture, stored)
  // A retry with additions needs the current Spotify version to reconcile
  // an uncertain POST. A prior job's complete capture can predate that POST.
  if (
    !capture &&
    (!stored?.pending ||
      (options.source === 'spotify' && options.savedPagesOnly))
  ) {
    const reused = await findRetryCapture(context, job, options, stored)
    if (reused?.kind === 'waiting') return { kind: 'checking-saved-pages' }
    if (reused?.kind === 'complete') {
      noteRetryReuse('spotify')
      const pages = reused.capture.pagesRead
      const progress = getJobProgress(job.options)
      if (progress?.pagesRead !== pages || progress.totalPages !== pages)
        await context.progress({ pagesRead: pages, totalPages: pages })
      return ready(reused.capture, false)
    }
    if (reused?.kind === 'prefix')
      return finishReading(context, options, reused.capture, stored)
  }
  if (options.source === 'spotify' && options.savedPagesOnly) throw missing()
  return finishReading(context, options, capture, stored)
}
