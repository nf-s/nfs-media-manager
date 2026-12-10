import {
  similarNameKey,
  tidalSuggestionTitle,
  type LastfmSuggestion,
  type TidalSuggestion,
  type TidalSuggestionState,
} from './tidal'

/** What makes two Explore suggestions the same recording (SIMILAR-21). */
export type ExploreIdentity = {
  library: string | null
  /** The library track's version group (`library_track.version_group_id`). */
  group: string | null
  isrc: string | null
  name: string | null
}

/** The version group of library tracks, by track ID. */
export type ExploreGroups = Readonly<Record<string, string>>

/** The library track a suggestion is, once mapped; absent before. */
type Mapped = { library?: { id: string } | null }

function libraryIdentity(id: string | null, groups: ExploreGroups) {
  return { library: id, group: id ? (groups[id] ?? null) : null }
}

export function tidalExploreIdentity(
  item: Pick<TidalSuggestion, 'code' | 'artists' | 'title' | 'version'> &
    Mapped,
  groups: ExploreGroups = {},
): ExploreIdentity {
  return {
    ...libraryIdentity(item.library?.id ?? null, groups),
    isrc: item.code?.trim().toUpperCase() || null,
    name: similarNameKey(item.artists[0], tidalSuggestionTitle(item)),
  }
}

export function lastfmExploreIdentity(
  item: Pick<LastfmSuggestion, 'musicbrainz' | 'artists' | 'title'> & Mapped,
  groups: ExploreGroups = {},
): ExploreIdentity {
  return {
    ...libraryIdentity(item.library?.id ?? null, groups),
    isrc:
      item.musicbrainz?.status === 'matched'
        ? item.musicbrainz.isrc?.trim().toUpperCase() || null
        : null,
    name: similarNameKey(item.artists[0], item.title),
  }
}

/**
 * The same recording: the same library track; else, when both library tracks
 * have a version group, the same group; else, when only one or neither is
 * mapped, the same ISRC when both have one; otherwise the same normalised
 * first artist and title. A stronger key both sides have decides alone.
 */
export function sameExploreTrack(
  a: Pick<ExploreIdentity, 'library' | 'isrc' | 'name'> &
    Partial<ExploreIdentity>,
  b: Pick<ExploreIdentity, 'library' | 'isrc' | 'name'> &
    Partial<ExploreIdentity>,
) {
  if (a.library && b.library && a.library === b.library) return true
  if (a.group && b.group) return a.group === b.group
  if (a.library && b.library) return false
  if (a.isrc && b.isrc) return a.isrc === b.isrc
  return a.name !== null && a.name === b.name
}

const identityKeys = ['library', 'group', 'isrc', 'name'] as const

/** Two library tracks that are not the same recording by their own keys. */
function differentLibraryTracks(a: ExploreIdentity, b: ExploreIdentity) {
  if (!a.library || !b.library || a.library === b.library) return false
  return !(a.group && b.group && a.group === b.group)
}

/**
 * Recordings found so far, looked up by each of their keys. A recording
 * found under several identities (a second TIDAL ID, a Last.fm row) is the
 * same as anything one of them is the same as.
 */
export class RecordingIndex<Value extends { identities: ExploreIdentity[] }> {
  private readonly keys = new Map<string, Value[]>()

  find(
    identity: ExploreIdentity,
    accept: (value: Value) => boolean = () => true,
  ) {
    for (const kind of identityKeys) {
      const key = identity[kind]
      if (!key) continue
      const found = this.keys
        .get(`${kind}\u0000${key}`)
        ?.find(
          (value) =>
            accept(value) &&
            value.identities.some((known) =>
              sameExploreTrack(known, identity),
            ) &&
            !value.identities.some((known) =>
              differentLibraryTracks(known, identity),
            ),
        )
      if (found) return found
    }
    return undefined
  }

  add(value: Value, identity: ExploreIdentity) {
    if (!value.identities.includes(identity)) value.identities.push(identity)
    for (const kind of identityKeys) {
      const key = identity[kind]
      if (!key) continue
      const slot = `${kind}\u0000${key}`
      const values = this.keys.get(slot)
      if (!values) this.keys.set(slot, [value])
      else if (!values.includes(value)) values.push(value)
    }
  }
}

/** How playable a suggestion is: in the library, then on Spotify. */
export const exploreStateRank: Readonly<Record<TidalSuggestionState, number>> =
  { library: 0, spotify: 1, none: 2, unsearched: 2 }

/**
 * The suggestion a merged row plays and opens: one in the library, then one
 * that plays on Spotify, then the first found (TIDAL's before Last.fm's).
 */
export function primaryExploreItem<
  Current extends { state: TidalSuggestionState },
  Other extends { state: TidalSuggestionState },
>(current: Current, other: Other): Current | Other {
  return exploreStateRank[other.state] < exploreStateRank[current.state]
    ? other
    : current
}
