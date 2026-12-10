import {
  LASTFM_HOP_MIN_LISTS,
  similarItemKey,
  similarNameKey,
  tidalSuggestionTitle,
  isLastfmSimilarItem,
  type LastfmSimilarItem,
  type SimilarHopBranch,
  type SimilarHops,
  type SimilarLookupPlan,
  type SimilarLookupRow,
  type SimilarLookupState,
  type TidalSimilarItem,
} from '@repo/schemas/tidal'
import type { BrowseFilter } from '@repo/schemas/browse'
import { validIsrc } from '@repo/schemas/isrc'
import { spotifyTrackSearchQuery } from '@repo/schemas/spotify-track-search'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { z } from 'zod'

/** A track's Similar sources, chosen in the URL (`similarSource`). */
export const TrackSimilarSourceSchema = z.enum(['tidal', 'lastfm', 'explore'])
export type TrackSimilarSource = z.infer<typeof TrackSimilarSourceSchema>

/**
 * How far Explore reaches (SIMILAR-23): the seed's own lists, or those and
 * the lists of their first results. Two hops unless the URL says
 * `similarDepth=direct`.
 */
export const ExploreDepthSchema = z.enum(['direct', 'two'])
export type ExploreDepth = z.infer<typeof ExploreDepthSchema>
export const EXPLORE_DEPTHS = [
  { value: 'direct', label: 'Direct' },
  { value: 'two', label: 'Two hops' },
] as const satisfies readonly { value: ExploreDepth; label: string }[]

/** The depth chosen in the URL. */
export function readExploreDepth(params: URLSearchParams): ExploreDepth {
  return params.get('similarDepth') === 'direct' ? 'direct' : 'two'
}

/** The lists Explore merges (SIMILAR-21). */
export const EXPLORE_PROVIDERS = [
  { value: 'tidal', label: 'TIDAL' },
  { value: 'lastfm', label: 'Last.fm' },
] as const
export type ExploreProvider = (typeof EXPLORE_PROVIDERS)[number]['value']

/** A first result's list that names a track, and where. */
export type ExploreHopLink = { from: string; position: number }

/** The branch lists of one provider that name a track, of those read. */
export type ExploreHopLinks = { links: readonly ExploreHopLink[]; of: number }

/** Where each stored list placed one Explore track. */
export type ExploreEvidence = {
  /** TIDAL's position across its pages, of the stored list's length. */
  tidal: { position: number; of: number } | null
  /** Last.fm's position and match score (0 to 1), of the list's length. */
  lastfm: { position: number; of: number; match: number } | null
  /** The TIDAL lists of the seed's first results that name it (SIMILAR-23). */
  tidalLists?: ExploreHopLinks
  /** The Last.fm lists of the seed's strongest results that name it. */
  lastfmLists?: ExploreHopLinks
  /** How many sources name the track. */
  sources: number
  /** How many lists name the track: the seed's own, then branch lists. */
  links: number
}

export type ExploreEntry = {
  /** The suggestion the row plays and opens: see `primaryItem`. */
  item: TidalSimilarItem | LastfmSimilarItem
  tidal: TidalSimilarItem | null
  lastfm: LastfmSimilarItem | null
  evidence: ExploreEvidence
}

/** Whether one of the seed's own lists names the track (Direct). */
export function isDirectEntry(entry: Pick<ExploreEntry, 'tidal' | 'lastfm'>) {
  return entry.tidal !== null || entry.lastfm !== null
}

type Identity = {
  library: string | null
  /** The library track's version group (`library_track.version_group_id`). */
  group: string | null
  isrc: string | null
  name: string | null
}

type Groups = Readonly<Record<string, string>>

function libraryIdentity(id: string | null, groups: Groups) {
  return { library: id, group: id ? (groups[id] ?? null) : null }
}

function tidalIdentity(item: TidalSimilarItem, groups: Groups): Identity {
  return {
    ...libraryIdentity(item.library?.id ?? null, groups),
    isrc: item.code?.trim().toUpperCase() || null,
    name: similarNameKey(item.artists[0], tidalSuggestionTitle(item)),
  }
}

function lastfmIdentity(item: LastfmSimilarItem, groups: Groups): Identity {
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
  a: Pick<Identity, 'library' | 'isrc' | 'name'> & Partial<Identity>,
  b: Pick<Identity, 'library' | 'isrc' | 'name'> & Partial<Identity>,
) {
  if (a.library && b.library && a.library === b.library) return true
  if (a.group && b.group) return a.group === b.group
  if (a.library && b.library) return false
  if (a.isrc && b.isrc) return a.isrc === b.isrc
  return a.name !== null && a.name === b.name
}

const identityKeys = ['library', 'group', 'isrc', 'name'] as const

/** Two library tracks that are not the same recording by their own keys. */
function differentLibraryTracks(a: Identity, b: Identity) {
  if (!a.library || !b.library || a.library === b.library) return false
  return !(a.group && b.group && a.group === b.group)
}

/**
 * Recordings found so far, looked up by each of their keys. A recording
 * found under several identities (a second TIDAL ID, a Last.fm row) is the
 * same as anything one of them is the same as.
 */
class RecordingIndex<Value extends { identities: Identity[] }> {
  private readonly keys = new Map<string, Value[]>()

  find(identity: Identity, accept: (value: Value) => boolean = () => true) {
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

  add(value: Value, identity: Identity) {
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

const stateRank = { library: 0, spotify: 1, none: 2, unsearched: 2 }

/**
 * The suggestion a merged row plays and opens: one in the library, then one
 * that plays on Spotify, then the first found (TIDAL's before Last.fm's).
 */
function primaryItem<Item extends TidalSimilarItem | LastfmSimilarItem>(
  current: Item,
  other: TidalSimilarItem | LastfmSimilarItem,
) {
  return stateRank[other.state] < stateRank[current.state] ? other : current
}

function compareEntries(a: ExploreEntry, b: ExploreEntry) {
  const first = Number.POSITIVE_INFINITY
  return (
    b.evidence.sources - a.evidence.sources ||
    b.evidence.links - a.evidence.links ||
    (a.evidence.tidal?.position ?? first) -
      (b.evidence.tidal?.position ?? first) ||
    (a.evidence.lastfm?.position ?? first) -
      (b.evidence.lastfm?.position ?? first)
  )
}

type Candidate = {
  identities: Identity[]
  item: TidalSimilarItem | LastfmSimilarItem
  tidal: { item: TidalSimilarItem; position: number } | null
  lastfm: { item: LastfmSimilarItem; position: number } | null
  tidalLinks: Map<string, ExploreHopLink>
  lastfmLinks: Map<string, ExploreHopLink>
}

const branchName = (branch: SimilarHopBranch) =>
  `${branch.artists.join(', ')} – ${branch.title}`

/**
 * Explore's list (SIMILAR-21, SIMILAR-23): the seed's stored TIDAL and
 * Last.fm lists and, once read, the lists of their first results, with the
 * same recording as one row, within and across lists. Every track a TIDAL
 * branch list names is a row; a track only Last.fm branch lists name is a
 * row when at least three of them do. Ordered by how many sources name it,
 * then how many lists, then TIDAL's position, then Last.fm's. Provider
 * scores are shown, never added or used in the order. The seed is left out.
 */
export function exploreSimilarEntries(
  tidal: readonly TidalSimilarItem[],
  lastfm: readonly LastfmSimilarItem[],
  hops?: SimilarHops | null,
): ExploreEntry[] {
  const groups = hops?.versionGroups ?? {}
  const seedId = hops?.itemId
  const seedGroup = seedId === undefined ? undefined : groups[seedId]
  // The seed, or another version of it in the library (SIMILAR-23).
  const isSeed = (item: TidalSimilarItem | LastfmSimilarItem) => {
    const id = item.library?.id
    if (id === undefined || seedId === undefined) return false
    return (
      id === seedId || (seedGroup !== undefined && groups[id] === seedGroup)
    )
  }
  const index = new RecordingIndex<Candidate>()
  const candidates: Candidate[] = []
  const create = (
    identity: Identity,
    fields: Pick<Candidate, 'item' | 'tidal' | 'lastfm'>,
  ) => {
    const candidate: Candidate = {
      identities: [],
      ...fields,
      tidalLinks: new Map(),
      lastfmLinks: new Map(),
    }
    candidates.push(candidate)
    index.add(candidate, identity)
    return candidate
  }
  tidal.forEach((item, at) => {
    if (isSeed(item)) return
    const identity = tidalIdentity(item, groups)
    const position = item.catalogPosition ?? at + 1
    // A second TIDAL ID of a recording already listed keeps the first place.
    const found = index.find(identity)
    if (found) index.add(found, identity)
    else create(identity, { item, tidal: { item, position }, lastfm: null })
  })
  // TIDAL counts positions over every entry it listed, the skipped seed and
  // duplicates included, so the last position is the length of its list.
  const tidalOf = Math.max(
    tidal.length,
    ...tidal.map((item, at) => item.catalogPosition ?? at + 1),
  )
  lastfm.forEach((item, at) => {
    if (isSeed(item)) return
    const identity = lastfmIdentity(item, groups)
    const position = at + 1
    const found = index.find(identity)
    if (found?.lastfm) return
    if (found) {
      found.lastfm = { item, position }
      found.item = primaryItem(found.item, item)
      index.add(found, identity)
    } else create(identity, { item, tidal: null, lastfm: { item, position } })
  })
  const tidalItems = new Map(
    (hops?.tidalItems ?? []).map((item) => [item.tidalId, item]),
  )
  const tidalRead = (hops?.tidal.branches ?? []).filter(
    (branch) => branch.readAt !== null,
  )
  for (const branch of tidalRead) {
    const from = branchName(branch)
    for (const row of branch.rows) {
      const item = tidalItems.get(row.key)
      if (!item || isSeed(item)) continue
      const identity = tidalIdentity(item, groups)
      const candidate =
        index.find(identity) ??
        create(identity, { item, tidal: null, lastfm: null })
      if (candidate.tidal === null && candidate.lastfm === null)
        candidate.item = primaryItem(candidate.item, item)
      index.add(candidate, identity)
      if (!candidate.tidalLinks.has(branch.key))
        candidate.tidalLinks.set(branch.key, { from, position: row.position })
    }
  }
  const lastfmItems = new Map(
    (hops?.lastfmItems ?? []).map((item) => [item.lastfmPath, item]),
  )
  const lastfmRead = (hops?.lastfm.branches ?? []).filter(
    (branch) => branch.readAt !== null,
  )
  // A track only Last.fm branch lists name waits until enough of them do.
  type Waiting = {
    identities: Identity[]
    item: LastfmSimilarItem
    links: Map<string, ExploreHopLink>
  }
  const waiting = new RecordingIndex<Waiting>()
  const waitingList: Waiting[] = []
  for (const branch of lastfmRead) {
    const from = branchName(branch)
    for (const row of branch.rows) {
      const item = lastfmItems.get(row.key)
      if (!item || isSeed(item)) continue
      const identity = lastfmIdentity(item, groups)
      const link = { from, position: row.position }
      const candidate = index.find(identity)
      if (candidate) {
        index.add(candidate, identity)
        if (!candidate.lastfmLinks.has(branch.key))
          candidate.lastfmLinks.set(branch.key, link)
        continue
      }
      let held = waiting.find(identity)
      if (!held) {
        held = { identities: [], item, links: new Map() }
        waitingList.push(held)
      }
      waiting.add(held, identity)
      if (stateRank[item.state] < stateRank[held.item.state]) held.item = item
      if (!held.links.has(branch.key)) held.links.set(branch.key, link)
    }
  }
  for (const held of waitingList)
    if (held.links.size >= LASTFM_HOP_MIN_LISTS) {
      const [first, ...others] = held.identities
      if (!first) continue
      const candidate = create(first, {
        item: held.item,
        tidal: null,
        lastfm: null,
      })
      for (const identity of others) index.add(candidate, identity)
      candidate.lastfmLinks = held.links
    }
  const hopLinks = (links: Map<string, ExploreHopLink>, of: number) =>
    links.size ? { links: [...links.values()], of } : undefined
  return candidates
    .map((candidate): ExploreEntry => {
      const tidalLists = hopLinks(candidate.tidalLinks, tidalRead.length)
      const lastfmLists = hopLinks(candidate.lastfmLinks, lastfmRead.length)
      const tidalLinks = (candidate.tidal ? 1 : 0) + candidate.tidalLinks.size
      const lastfmLinks =
        (candidate.lastfm ? 1 : 0) + candidate.lastfmLinks.size
      return {
        item: candidate.item,
        tidal: candidate.tidal?.item ?? null,
        lastfm: candidate.lastfm?.item ?? null,
        evidence: {
          tidal: candidate.tidal
            ? { position: candidate.tidal.position, of: tidalOf }
            : null,
          lastfm: candidate.lastfm
            ? {
                position: candidate.lastfm.position,
                of: lastfm.length,
                match: candidate.lastfm.item.match,
              }
            : null,
          ...(tidalLists ? { tidalLists } : {}),
          ...(lastfmLists ? { lastfmLists } : {}),
          sources: (tidalLinks ? 1 : 0) + (lastfmLinks ? 1 : 0),
          links: tidalLinks + lastfmLinks,
        },
      }
    })
    .sort(compareEntries)
}

/**
 * Requests Two hops would make now (SIMILAR-23): one per branch whose list
 * is not stored, per provider.
 */
export function exploreHopRequests(hops: SimilarHops) {
  const missing = (branches: readonly SimilarHopBranch[]) =>
    branches.filter((branch) => branch.readAt === null).length
  return {
    tidal: missing(hops.tidal.branches),
    lastfm: missing(hops.lastfm.branches),
  }
}

/**
 * Both reads' times, so Explore's Browse values are taken from the same
 * reads as its rows; null while neither list was read.
 */
export function exploreReadAt(tidal: string | null, lastfm: string | null) {
  return tidal || lastfm ? `${tidal ?? ''}|${lastfm ?? ''}` : null
}

/** Each merged row's evidence by the key of the suggestion it shows. */
export function exploreEvidenceByKey(entries: readonly ExploreEntry[]) {
  return new Map(
    entries.map((entry) => [similarItemKey(entry.item), entry.evidence]),
  )
}

/** The Explore providers chosen in the URL (`similarSources`). */
export function readExploreProviders(params: URLSearchParams) {
  const chosen = new Set(params.get('similarSources')?.split(',') ?? [])
  return EXPLORE_PROVIDERS.map(({ value }) => value).filter((value) =>
    chosen.has(value),
  )
}

/** The rows a source filter and "At least 2 sources" keep. */
export function exploreEvidenceMatches(
  evidence: ExploreEvidence,
  params: URLSearchParams,
) {
  const providers = readExploreProviders(params)
  const names = {
    tidal: Boolean(evidence.tidal ?? evidence.tidalLists),
    lastfm: Boolean(evidence.lastfm ?? evidence.lastfmLists),
  }
  if (providers.length && !providers.some((provider) => names[provider]))
    return false
  return params.get('multipleSources') !== 'true' || evidence.sources >= 2
}

function excludes(filter: BrowseFilter, artist: string) {
  return (
    filter.field === 'artist' &&
    filter.mode === 'exclude' &&
    filter.value.toLowerCase() === artist.toLowerCase()
  )
}

/** Every one of the seed's artists is an Exclude filter. */
export function hidesArtists(
  filters: readonly BrowseFilter[],
  artists: readonly string[],
) {
  return (
    artists.length > 0 &&
    artists.every((artist) =>
      filters.some((filter) => excludes(filter, artist)),
    )
  )
}

/**
 * "Hide the seed's artists" as the Browse filters it stands for: an Exclude
 * filter on Artist for each, replacing other filters on the same artist.
 */
export function withArtistsHidden(
  filters: readonly BrowseFilter[],
  artists: readonly string[],
  hidden: boolean,
): BrowseFilter[] {
  const names = new Set(artists.map((artist) => artist.toLowerCase()))
  const others = filters.filter(
    (filter) =>
      filter.field !== 'artist' || !names.has(filter.value.toLowerCase()),
  )
  return hidden
    ? [
        ...others,
        ...artists.map(
          (value): BrowseFilter => ({
            field: 'artist',
            value,
            mode: 'exclude',
          }),
        ),
      ]
    : filters.filter(
        (filter) => !artists.some((artist) => excludes(filter, artist)),
      )
}

/** What a Match click sends for an Explore row's item (SIMILAR-24). */
export function exploreLookupRow(
  item: TidalSimilarItem | LastfmSimilarItem,
): SimilarLookupRow {
  return isLastfmSimilarItem(item)
    ? { provider: 'lastfm', key: item.lastfmPath }
    : { provider: 'tidal', key: item.tidalId }
}

/** The ISRC a lookup of the item would send, in its stored form. */
function lookupIsrc(item: TidalSimilarItem | LastfmSimilarItem) {
  return validIsrc(
    isLastfmSimilarItem(item)
      ? item.musicbrainz?.status === 'matched'
        ? item.musicbrainz.isrc
        : null
      : item.code,
  )
}

/**
 * Where an Explore row stands for a Match click (SIMILAR-24): `ready` when
 * it cannot play and has never been looked up, `pending` while a queued or
 * running lookup of the seed, a read's or a click's, holds it, `failed` when
 * its newest Match lookup failed; null when there is nothing to match. As
 * the server's plan does, a TIDAL suggestion needs a valid ISRC and no Core
 * match, and a Last.fm one with no ISRC a title Spotify can be searched by.
 * The plan also leaves out what the row does not carry (a Core owner, an
 * ambiguous library match), so it decides what a click spends.
 */
export function exploreLookupState(
  item: TidalSimilarItem | LastfmSimilarItem,
  lookups: SimilarLookupState | undefined,
): 'ready' | 'pending' | 'failed' | null {
  const isrc = lookupIsrc(item)
  const path = isLastfmSimilarItem(item) ? item.lastfmPath : null
  const holds = (keys: {
    isrcs: readonly string[]
    paths: readonly string[]
  }) =>
    Boolean(
      (isrc && keys.isrcs.includes(isrc)) ||
      (path && keys.paths.includes(path)),
    )
  if (item.state === 'library' || item.state === 'spotify') return null
  if (lookups && holds(lookups.pending)) return 'pending'
  if (item.state !== 'unsearched') return null
  if (
    isLastfmSimilarItem(item)
      ? !isrc && !spotifyTrackSearchQuery(item.title, item.artists[0] ?? '')
      : !isrc || item.catalogCoreMatched
  )
    return null
  return lookups && holds(lookups.failed) ? 'failed' : 'ready'
}

const CREDITS = { one: 'credit', other: 'credits' }
const SEARCHES = { one: 'search', other: 'searches' }

/**
 * What a Match click would spend now, as its plan counts it: "Sonovault 8
 * credits · Spotify 4 to 12 searches".
 */
export function exploreLookupCost(plan: SimilarLookupPlan) {
  if (!plan.rows) return 'Nothing to look up'
  const spotify =
    plan.spotifyMax > plan.spotify
      ? `${formatCount(plan.spotify)} to ${formatItemCount(plan.spotifyMax, SEARCHES)}`
      : formatItemCount(plan.spotify, SEARCHES)
  return [
    plan.sonovault
      ? `Sonovault ${formatItemCount(plan.sonovault, CREDITS)}`
      : null,
    plan.spotifyMax ? `Spotify ${spotify}` : null,
  ]
    .filter(Boolean)
    .join(' · ')
}
