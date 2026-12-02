import type {
  MusicBrainzIdPassDecision,
  MusicBrainzIdPassItem,
  MusicBrainzIdPassResolution,
  MusicBrainzIdPassWindow,
} from '@repo/schemas/musicbrainz-id-pass'
import type { db } from '@/lib/db'
import { readMusicBrainzLocalExport } from '@/services/musicbrainz-local/resolver'
import { readMusicBrainzIdPassItems } from './library'
import { resolveMusicBrainzIdPass } from './resolve'
import { decideMusicBrainzIdPass } from './selection'

type LocalSession = Parameters<typeof resolveMusicBrainzIdPass>[0]

/** Link type of a candidate that comes from a Core `spotify-album` row, not from the export. */
export const coreSpotifyAlbumLinkType = 'musicbrainz-core spotify-album'

export type MusicBrainzIdPassPlan = {
  items: MusicBrainzIdPassItem[]
  resolutions: MusicBrainzIdPassResolution[]
  decisions: MusicBrainzIdPassDecision[]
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

/**
 * Reads one window of library items, resolves them on the local MusicBrainz
 * database and decides each. Used by the dry run and by the job alike. Reads
 * the app database only and never reads the pass's evidence table, so it runs
 * in a read-only transaction and before the pass's migration is applied.
 */
export async function planMusicBrainzIdPassWindow(
  appDb: Pick<typeof db, 'execute'>,
  localSession: LocalSession,
  window: MusicBrainzIdPassWindow,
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
  const resolved = performance.now()
  if (resolutions.length !== library.items.length)
    throw new Error('The resolver returned a different number of items.')
  const decisions = library.items.map((item, index) => {
    const resolution = resolutions[index]
    if (!resolution || resolution.id !== item.id)
      throw new Error('The resolver returned items out of order.')
    const core = library.coreSpotifyAlbums.get(item.id)
    return decideMusicBrainzIdPass(
      item,
      core ? withCoreSpotifyCandidates(resolution, core) : resolution,
      options,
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
