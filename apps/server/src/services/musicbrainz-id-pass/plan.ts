import { sql } from 'drizzle-orm'
import type {
  MusicBrainzIdPassItem,
  MusicBrainzIdPassItemKind,
  MusicBrainzIdPassResolution,
  MusicBrainzIdPassWindow,
} from '@repo/schemas/musicbrainz-id-pass'
import type { MusicBrainzLocalIdPassRecording } from '@repo/schemas/musicbrainz-local-id-pass'
import type { db } from '@/lib/db'
import { readMusicBrainzLocalExport } from '@/services/musicbrainz-local/resolver'
import type { MusicBrainzIdPassRecordingFacts } from './held-mbid'
import {
  readMusicBrainzIdPassHeldMbids,
  readMusicBrainzIdPassItems,
  type MusicBrainzIdPassHeldMbids,
  type MusicBrainzIdPassLibraryWindow,
} from './library'
import {
  readMusicBrainzIdPassRecordingFacts,
  resolveMusicBrainzIdPass,
} from './resolve'
import {
  decideMusicBrainzIdPass,
  type MusicBrainzIdPassDecided,
} from './selection'

type LocalSession = Parameters<typeof resolveMusicBrainzIdPass>[0]

/** Link type of a candidate that comes from a Core `spotify-album` row, not from the export. */
export const coreSpotifyAlbumLinkType = 'musicbrainz-core spotify-album'

export type MusicBrainzIdPassPlan = {
  items: MusicBrainzIdPassItem[]
  resolutions: MusicBrainzIdPassResolution[]
  decisions: MusicBrainzIdPassDecided[]
  next: string | null
  exportName: string
  /** Core Spotify album rows per album in the window. */
  coreSpotifyAlbums: Map<string, string[]>
  timings: { readMs: number; resolveMs: number; decideMs: number }
}

/**
 * Adds an album's Core `spotify-album` values as candidates of each release
 * group its own IDs identified, unless the export already links that value.
 * Normal Spotify lookups do not read Core rows, so the selection order decides
 * whether one becomes the album's working ID.
 */
function withCoreSpotifyCandidates(
  resolution: MusicBrainzIdPassResolution,
  values: readonly string[],
): MusicBrainzIdPassResolution {
  const targets = new Set(
    resolution.matches
      .filter(
        (match) =>
          match.input !== null && match.target.entityType === 'release-group',
      )
      .map((match) => match.target.mbid),
  )
  const added = [...targets].flatMap((target) =>
    values
      .filter(
        (value) =>
          !resolution.candidates.some(
            (candidate) =>
              candidate.target === target &&
              candidate.service === 'spotify' &&
              candidate.kind === 'album' &&
              candidate.value === value,
          ),
      )
      .map((value) => ({
        service: 'spotify',
        kind: 'album',
        value,
        source: { entityType: 'release-group' as const, mbid: target },
        linkType: coreSpotifyAlbumLinkType,
        ended: false,
        release: null,
        target,
      })),
  )
  return added.length
    ? { ...resolution, candidates: [...resolution.candidates, ...added] }
    : resolution
}

/** A window of the pass, and whether the held-MBID rule is on (`--held-mbid`). */
export type MusicBrainzIdPassPlanWindow = MusicBrainzIdPassWindow & {
  heldMbid?: boolean
}

/**
 * The facts of every recording that a track whose IDs reach several
 * recordings reaches, for the tracks `wanted` accepts by item ID.
 */
async function readRecordingFacts(
  localSession: LocalSession,
  resolutions: readonly MusicBrainzIdPassResolution[],
  wanted: (itemId: string) => boolean,
): Promise<MusicBrainzLocalIdPassRecording[]> {
  const mbids = resolutions.flatMap((resolution) => {
    const targets = new Set(
      resolution.matches
        .filter((match) => match.input !== null)
        .map((match) => match.target.mbid),
    )
    return resolution.kind === 'track' &&
      targets.size > 1 &&
      wanted(resolution.id)
      ? [...targets]
      : []
  })
  const facts = await readMusicBrainzIdPassRecordingFacts(localSession, mbids)
  return [...facts].map(([mbid, recording]) => ({ mbid, ...recording }))
}

/**
 * What the local database knows of one window's items: its export, the
 * resolution of each item in item order and the facts of the recordings the
 * held-MBID rule may compare. Plain JSON, so the lookup service can send it
 * and the hosted app decide from it as the pass does.
 */
export type MusicBrainzIdPassResolved = {
  exportName: string
  resolutions: MusicBrainzIdPassResolution[]
  recordings: MusicBrainzLocalIdPassRecording[]
}

/**
 * Reads the export and resolves `items` on the local MusicBrainz database.
 * `recordingFacts` says, by item ID, which tracks whose IDs reach several
 * recordings get the facts of those recordings: the pass asks for the tracks
 * it holds a rule-source MBID for, the lookup service, which does not know
 * them, for every such track. Touches only the local database.
 */
export async function resolveMusicBrainzIdPassItems(
  localSession: LocalSession,
  items: readonly MusicBrainzIdPassItem[],
  options: { recordingFacts: (itemId: string) => boolean },
): Promise<MusicBrainzIdPassResolved> {
  const exported = await readMusicBrainzLocalExport(localSession)
  if (!exported)
    throw new Error('The local MusicBrainz database has no export record.')
  const resolutions = await resolveMusicBrainzIdPass(localSession, items)
  if (resolutions.length !== items.length)
    throw new Error('The resolver returned a different number of items.')
  if (
    resolutions.some((resolution, index) => resolution.id !== items[index]?.id)
  )
    throw new Error('The resolver returned items out of order.')
  return {
    exportName: exported.exportName,
    resolutions,
    recordings: await readRecordingFacts(
      localSession,
      resolutions,
      options.recordingFacts,
    ),
  }
}

/**
 * Decides each item of a window from what the local database knows of it, as
 * `resolveMusicBrainzIdPassItems` read it here or the lookup service sent it.
 * No I/O.
 */
export function decideMusicBrainzIdPassResolved(
  window: Pick<MusicBrainzIdPassPlanWindow, 'nameFallback'>,
  {
    library,
    held,
  }: {
    library: Pick<MusicBrainzIdPassLibraryWindow, 'items' | 'coreSpotifyAlbums'>
    held: MusicBrainzIdPassHeldMbids
  },
  resolved: MusicBrainzIdPassResolved,
): MusicBrainzIdPassDecided[] {
  const options = { nameFallback: window.nameFallback }
  if (resolved.resolutions.length !== library.items.length)
    throw new Error('The resolver returned a different number of items.')
  const recordings = new Map<string, MusicBrainzIdPassRecordingFacts>(
    resolved.recordings.map(({ mbid, ...facts }) => [mbid, facts]),
  )
  return library.items.map((item, index) => {
    const resolution = resolved.resolutions[index]
    if (!resolution || resolution.id !== item.id)
      throw new Error('The resolver returned items out of order.')
    const core = library.coreSpotifyAlbums.get(item.id)
    const context = held.get(item.id)
    return decideMusicBrainzIdPass(
      item,
      core ? withCoreSpotifyCandidates(resolution, core) : resolution,
      context ? { ...options, heldMbid: { ...context, recordings } } : options,
    )
  })
}

/** What one window reads from the app database, and how long that took. */
export type MusicBrainzIdPassWindowLibrary = {
  library: MusicBrainzIdPassLibraryWindow
  held: MusicBrainzIdPassHeldMbids
  readMs: number
}

/**
 * Everything one window needs from the app database: its items with the
 * identities they hold and, with the held-MBID rule, their held MBIDs. Reads
 * only, and never the pass's evidence table, so it runs in a read-only
 * transaction and before the pass's migration is applied.
 */
export async function readMusicBrainzIdPassWindowLibrary(
  appDb: Pick<typeof db, 'execute'>,
  window: MusicBrainzIdPassPlanWindow,
): Promise<MusicBrainzIdPassWindowLibrary> {
  const started = performance.now()
  const library = await readMusicBrainzIdPassItems(appDb, window)
  const held: MusicBrainzIdPassHeldMbids =
    window.heldMbid && window.kind !== 'album'
      ? await readMusicBrainzIdPassHeldMbids(
          appDb,
          window.kind,
          library.items.map((item) => item.id),
        )
      : new Map()
  return { library, held, readMs: performance.now() - started }
}

/**
 * Resolves one window's items on the local MusicBrainz database and decides
 * each. Touches only the local database.
 */
export async function decideMusicBrainzIdPassWindow(
  localSession: LocalSession,
  window: MusicBrainzIdPassPlanWindow,
  { library, held, readMs }: MusicBrainzIdPassWindowLibrary,
): Promise<MusicBrainzIdPassPlan> {
  const started = performance.now()
  const resolved = await resolveMusicBrainzIdPassItems(
    localSession,
    library.items,
    {
      // Only a track the library holds a rule-source MBID for can need them.
      recordingFacts: (itemId) => (held.get(itemId)?.held.size ?? 0) > 0,
    },
  )
  const resolvedAt = performance.now()
  const decisions = decideMusicBrainzIdPassResolved(
    window,
    { library, held },
    resolved,
  )
  const decided = performance.now()
  return {
    items: library.items,
    resolutions: resolved.resolutions,
    decisions,
    next: library.next,
    exportName: resolved.exportName,
    coreSpotifyAlbums: library.coreSpotifyAlbums,
    timings: {
      readMs,
      resolveMs: resolvedAt - started,
      decideMs: decided - resolvedAt,
    },
  }
}

/**
 * Reads one window of library items, resolves them on the local MusicBrainz
 * database and decides each: the job's plan. All app reads come first, so a
 * caller's transaction is never left open while the local database works.
 */
export async function planMusicBrainzIdPassWindow(
  appDb: Pick<typeof db, 'execute'>,
  localSession: LocalSession,
  window: MusicBrainzIdPassPlanWindow,
): Promise<MusicBrainzIdPassPlan> {
  return decideMusicBrainzIdPassWindow(
    localSession,
    window,
    await readMusicBrainzIdPassWindowLibrary(appDb, window),
  )
}

/** Windows of one kind in item order, until the kind or `limit` is exhausted. */
export async function eachMusicBrainzIdPassWindow(
  options: { window: number; limit?: number },
  step: (window: { after: string | null; limit: number }) => Promise<{
    items: number
    next: string | null
  }>,
) {
  let after: string | null = null
  let seen = 0
  for (;;) {
    const limit = Math.min(options.window, (options.limit ?? Infinity) - seen)
    if (limit < 1) return
    const done = await step({ after, limit })
    seen += done.items
    if (!done.next) return
    after = done.next
  }
}

/**
 * The dry run over every window of each kind. Each window reads the app
 * database in its own short read-only transaction, which is closed before the
 * local database resolves the window: the app database ends transactions left
 * idle, and resolving a window can take minutes. Writes nothing.
 */
export async function planMusicBrainzIdPassDryRun(
  appDb: Pick<typeof db, 'transaction'>,
  localSession: LocalSession,
  options: {
    kinds: readonly MusicBrainzIdPassItemKind[]
    window: number
    limit?: number
    nameFallback: boolean
    heldMbid: boolean
  },
  onWindow: (plan: MusicBrainzIdPassPlan) => void,
) {
  for (const kind of options.kinds)
    await eachMusicBrainzIdPassWindow(options, async ({ after, limit }) => {
      const window: MusicBrainzIdPassPlanWindow = {
        runId: 'plan',
        kind,
        after,
        limit,
        nameFallback: options.nameFallback,
        heldMbid: options.heldMbid,
      }
      const read = await appDb.transaction(async (tx) => {
        await tx.execute(
          sql`set transaction isolation level repeatable read, read only`,
        )
        return readMusicBrainzIdPassWindowLibrary(tx, window)
      })
      const planned = await decideMusicBrainzIdPassWindow(
        localSession,
        window,
        read,
      )
      onWindow(planned)
      return { items: planned.items.length, next: planned.next }
    })
}
