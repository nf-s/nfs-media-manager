import type {
  MusicBrainzIdPassItem,
  MusicBrainzIdPassMatch,
  MusicBrainzIdPassUnresolved,
} from '@repo/schemas/musicbrainz-id-pass'
import { trackBaseKey } from '@/lib/track-matching'

/** The match method stored for an item the held-MBID rule identified. */
export const musicBrainzIdPassHeldMbidMethod = 'held-mbid'

/**
 * Where an item holds a MusicBrainz ID the ID pass otherwise reads only as
 * one ID among others: a Sonovault recording reference whose lookup was keyed
 * by the item's own Spotify track ID, the one recording MBID all of a track's
 * Last.fm scrobbles carry, a Last.fm `recording-mbid` reference, or the
 * MusicBrainz ID of an artist's Last.fm catalog identity or profile.
 */
export const musicBrainzIdPassHeldMbidSources = [
  'sonovault',
  'lastfm-scrobble',
  'lastfm-reference',
  'lastfm-artist',
] as const
export type MusicBrainzIdPassHeldMbidSource =
  (typeof musicBrainzIdPassHeldMbidSources)[number]

/**
 * Why the rule leaves an item unresolved:
 * - `held-mbids-disagree`: the item holds MBIDs of that kind that lead to
 *   different entities;
 * - `held-mbid-contradicted`: the held MBID is not among the entities the
 *   item's other IDs reach;
 * - `held-mbid-version-unclear`: the MBID comes only from Last.fm, and another
 *   recording the item's IDs reach fits the item and is marked differently in
 *   title or disambiguation.
 */
export type MusicBrainzIdPassHeldMbidRefusal =
  | 'held-mbids-disagree'
  | 'held-mbid-contradicted'
  | 'held-mbid-version-unclear'

export type MusicBrainzIdPassHeldMbidOutcome =
  | {
      outcome: 'identified'
      source: MusicBrainzIdPassHeldMbidSource
      /** The held MBID's match, which becomes the item's identity. */
      identity: MusicBrainzIdPassMatch
    }
  | {
      outcome: 'refused'
      source: MusicBrainzIdPassHeldMbidSource
      reason: MusicBrainzIdPassHeldMbidRefusal
    }

/** A recording's name, disambiguation and length (ms) on the local database. */
export type MusicBrainzIdPassRecordingFacts = {
  name: string
  comment: string
  length: number | null
}

/** What the rule needs beyond the item and its matches. */
export type MusicBrainzIdPassHeldMbidContext = {
  /** Sources of each MusicBrainz ID the item holds, by MBID. */
  held: ReadonlyMap<string, ReadonlySet<MusicBrainzIdPassHeldMbidSource>>
  /** The track's length in seconds; null when unknown or for an artist. */
  durationSec: number | null
  /** Facts of the recordings the item's IDs reach, by MBID. */
  recordings: ReadonlyMap<string, MusicBrainzIdPassRecordingFacts>
}

/** Largest difference in seconds at which a recording still fits a track. */
const durationToleranceSec = 5

/** Strongest first: the source an outcome is counted under. */
const strength: readonly MusicBrainzIdPassHeldMbidSource[] = [
  'sonovault',
  'lastfm-artist',
  'lastfm-reference',
  'lastfm-scrobble',
]

const heldKind = { track: 'recording', artist: 'artist' } as const

/**
 * Whether a recording fits the track: the same title without qualifiers, and
 * a length within five seconds when both are known.
 */
function fits(
  item: MusicBrainzIdPassItem,
  durationSec: number | null,
  recording: MusicBrainzIdPassRecordingFacts,
) {
  if (item.title === null) return false
  if (trackBaseKey(recording.name) !== trackBaseKey(item.title)) return false
  return (
    durationSec === null ||
    recording.length === null ||
    Math.abs(recording.length / 1000 - durationSec) <= durationToleranceSec
  )
}

/**
 * The held-MBID rule, for a track or artist left `ambiguous-id` or
 * `ids-disagree`. When the item holds a MusicBrainz ID of its kind from one of
 * the sources above, and every MBID of that kind it holds leads to that one
 * entity, and that entity is among those its other IDs reach, the item is
 * identified with it: always for a Sonovault or Last.fm artist ID; for a
 * Last.fm recording MBID only when no other recording its IDs reach fits the
 * track while differing in name or disambiguation. Null when the item holds
 * no such MBID that matched.
 */
export function decideMusicBrainzIdPassHeldMbid(
  item: MusicBrainzIdPassItem,
  matches: readonly MusicBrainzIdPassMatch[],
  unresolved: MusicBrainzIdPassUnresolved,
  context: MusicBrainzIdPassHeldMbidContext,
): MusicBrainzIdPassHeldMbidOutcome | null {
  if (item.kind === 'album') return null
  if (unresolved !== 'ambiguous-id' && unresolved !== 'ids-disagree')
    return null
  const kind = heldKind[item.kind]
  const byMbid = matches.filter(
    (match) =>
      match.input?.service === 'musicbrainz' && match.input.kind === kind,
  )
  const held = byMbid.filter(
    (match) => match.input !== null && context.held.has(match.input.value),
  )
  const sources = new Set(
    held.flatMap((match) =>
      match.input ? [...(context.held.get(match.input.value) ?? [])] : [],
    ),
  )
  const source = strength.find((candidate) => sources.has(candidate))
  const [identity] = held
  if (!source || !identity) return null
  const refused = (
    reason: MusicBrainzIdPassHeldMbidRefusal,
  ): MusicBrainzIdPassHeldMbidOutcome => ({
    outcome: 'refused',
    source,
    reason,
  })
  const target = identity.target.mbid
  if (byMbid.some((match) => match.target.mbid !== target))
    return refused('held-mbids-disagree')
  const others = new Set(
    matches
      .filter((match) => match.input !== null && !byMbid.includes(match))
      .map((match) => match.target.mbid),
  )
  if (!others.has(target)) return refused('held-mbid-contradicted')
  if (source === 'lastfm-reference' || source === 'lastfm-scrobble') {
    const own = context.recordings.get(target)
    const marked = [...others].some((mbid) => {
      const other = context.recordings.get(mbid)
      return (
        mbid !== target &&
        other !== undefined &&
        fits(item, context.durationSec, other) &&
        (own === undefined ||
          other.name !== own.name ||
          other.comment !== own.comment)
      )
    })
    if (marked) return refused('held-mbid-version-unclear')
  }
  return { outcome: 'identified', source, identity }
}
