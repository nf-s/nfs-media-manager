import type {
  MusicBrainzSeriesLinkStep,
  MusicBrainzSeriesLinkTarget,
  MusicBrainzSeriesMemberType,
  MusicBrainzSeriesPassCandidate,
  MusicBrainzSeriesPassLink,
  MusicBrainzSeriesPassMember,
} from '@repo/schemas/musicbrainz-series-pass'

/** The kind of library item each member type links to. Works and events have none. */
export const musicBrainzSeriesLinkTargets: Record<
  MusicBrainzSeriesMemberType,
  MusicBrainzSeriesLinkTarget | null
> = {
  artist: 'artist',
  event: null,
  recording: 'track',
  release: 'album',
  release_group: 'album',
  series: 'series',
  work: null,
}

export type MusicBrainzSeriesLinkInput = {
  member: Pick<MusicBrainzSeriesPassMember, 'entityType' | 'entityId'>
  /** The link the row already holds for its member type. */
  existing: string | null
  /** Library items the app identifies with the member's own MBID or, for a release, its release group. */
  candidates: readonly MusicBrainzSeriesPassCandidate[]
  /** Albums already in the series' collection. */
  collection: ReadonlySet<string>
  /** Albums an Undo vetoed for this relationship. */
  vetoed: ReadonlySet<string>
}

type Step = {
  step: Exclude<MusicBrainzSeriesLinkStep, 'only' | 'lowest-id'>
  keep: (candidate: MusicBrainzSeriesPassCandidate) => boolean
}

/** Narrows to one item: each step keeps the items that pass it when any does; the lowest ID settles the rest. */
function choose(
  candidates: readonly MusicBrainzSeriesPassCandidate[],
  steps: readonly Step[],
) {
  let left = [...candidates].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )
  let decidedBy: MusicBrainzSeriesLinkStep = 'only'
  for (const { step, keep } of steps) {
    if (left.length < 2) break
    const kept = left.filter(keep)
    if (kept.length === 0 || kept.length === left.length) continue
    left = kept
    decidedBy = step
  }
  if (left.length > 1) decidedBy = 'lowest-id'
  const chosen = left[0]
  return chosen ? { chosen, decidedBy } : null
}

const none = (
  target: MusicBrainzSeriesLinkTarget | null,
  vetoed = 0,
): MusicBrainzSeriesPassLink => ({
  state: 'none',
  target,
  id: null,
  basis: null,
  decidedBy: null,
  conflict: false,
  candidates: 0,
  vetoed,
})

/**
 * Decides the link of one member by MBID alone. A link the row already holds
 * is kept, and reported when the MBID identifies other items only. A release
 * links to the album that holds that release, else as its release group.
 * Among several albums: one in the library before a shadow, then the album
 * already in the series' collection, then one identified by an ID before one
 * identified by name, then the lowest ID. A vetoed album is never linked.
 */
export function decideMusicBrainzSeriesLink(
  input: MusicBrainzSeriesLinkInput,
): MusicBrainzSeriesPassLink {
  const target = musicBrainzSeriesLinkTargets[input.member.entityType]
  if (target === null) return none(null)
  if (target === 'series')
    return {
      state: input.existing === null ? 'set' : 'kept',
      target,
      id: input.existing ?? input.member.entityId,
      basis: 'series',
      decidedBy: 'only',
      conflict:
        input.existing !== null && input.existing !== input.member.entityId,
      candidates: 1,
      vetoed: 0,
    }
  const allowed =
    target === 'album'
      ? input.candidates.filter((candidate) => !input.vetoed.has(candidate.id))
      : input.candidates
  const vetoed = input.candidates.length - allowed.length
  if (input.existing !== null)
    return {
      state: 'kept',
      target,
      id: input.existing,
      basis: null,
      decidedBy: null,
      conflict:
        input.candidates.length > 0 &&
        !input.candidates.some((candidate) => candidate.id === input.existing),
      candidates: allowed.length,
      vetoed,
    }
  // The album that holds the release itself comes before the group's albums.
  const exact = allowed.filter((candidate) => candidate.basis === 'release')
  const pool =
    target === 'album' && exact.length
      ? exact
      : allowed.filter((candidate) => candidate.basis !== 'release')
  const steps: Step[] =
    target === 'album'
      ? [
          { step: 'owned', keep: (candidate) => candidate.inLibrary },
          {
            step: 'collection',
            keep: (candidate) => input.collection.has(candidate.id),
          },
          { step: 'id', keep: (candidate) => candidate.byId },
        ]
      : target === 'track'
        ? [{ step: 'owned', keep: (candidate) => candidate.inLibrary }]
        : []
  const choice = choose(pool, steps)
  if (!choice) return none(target, vetoed)
  return {
    state: 'set',
    target,
    id: choice.chosen.id,
    basis: choice.chosen.basis,
    decidedBy: choice.decidedBy,
    conflict: false,
    candidates: pool.length,
    vetoed,
  }
}
