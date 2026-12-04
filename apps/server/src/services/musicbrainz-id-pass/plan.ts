import type {
  MusicBrainzIdPassItem,
  MusicBrainzIdPassResolution,
  MusicBrainzIdPassWindow,
} from '@repo/schemas/musicbrainz-id-pass'
import type { db } from '@/lib/db'
import { readMusicBrainzLocalExport } from '@/services/musicbrainz-local/resolver'
import type { MusicBrainzIdPassRecordingFacts } from './held-mbid'
import {
  readMusicBrainzIdPassHeldMbids,
  readMusicBrainzIdPassItems,
  type MusicBrainzIdPassHeldMbids,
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
 * The facts of every recording that a track whose rule may run reaches: a
 * track the library holds a rule-source MBID for, whose IDs reach several
 * recordings.
 */
async function readRecordingFacts(
  localSession: LocalSession,
  resolutions: readonly MusicBrainzIdPassResolution[],
  held: MusicBrainzIdPassHeldMbids,
) {
  const mbids = resolutions.flatMap((resolution) => {
    const targets = new Set(
      resolution.matches
        .filter((match) => match.input !== null)
        .map((match) => match.target.mbid),
    )
    return resolution.kind === 'track' &&
      targets.size > 1 &&
      (held.get(resolution.id)?.held.size ?? 0) > 0
      ? [...targets]
      : []
  })
  return readMusicBrainzIdPassRecordingFacts(localSession, mbids)
}

/**
 * Reads one window of library items, resolves them on the local MusicBrainz
 * database and decides each. Used by the dry run and by the job alike. Reads
 * the app database only and never reads the pass's evidence table, so it runs
 * in a read-only transaction and before the pass's migration is applied.
 */
export async function planMusicBrainzIdPassWindow(
  appDb: Pick<typeof db, 'execute'>,
  localSession: LocalSession,
  window: MusicBrainzIdPassPlanWindow,
): Promise<MusicBrainzIdPassPlan> {
  const exported = await readMusicBrainzLocalExport(localSession)
  if (!exported)
    throw new Error('The local MusicBrainz database has no export record.')
  const started = performance.now()
  const library = await readMusicBrainzIdPassItems(appDb, window)
  const read = performance.now()
  const options = { nameFallback: window.nameFallback }
  const resolutions = await resolveMusicBrainzIdPass(
    localSession,
    library.items,
  )
  if (resolutions.length !== library.items.length)
    throw new Error('The resolver returned a different number of items.')
  const held: MusicBrainzIdPassHeldMbids =
    window.heldMbid && window.kind !== 'album'
      ? await readMusicBrainzIdPassHeldMbids(
          appDb,
          window.kind,
          library.items.map((item) => item.id),
        )
      : new Map()
  const recordings: Map<string, MusicBrainzIdPassRecordingFacts> =
    window.kind === 'track' && held.size
      ? await readRecordingFacts(localSession, resolutions, held)
      : new Map()
  const resolved = performance.now()
  const decisions = library.items.map((item, index) => {
    const resolution = resolutions[index]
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
  const decided = performance.now()
  return {
    items: library.items,
    resolutions,
    decisions,
    next: library.next,
    exportName: exported.exportName,
    coreSpotifyAlbums: library.coreSpotifyAlbums,
    timings: {
      readMs: read - started,
      resolveMs: resolved - read,
      decideMs: decided - resolved,
    },
  }
}
