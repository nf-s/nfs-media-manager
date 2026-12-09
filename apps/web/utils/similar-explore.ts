import {
  similarItemKey,
  tidalSuggestionTitle,
  type LastfmSimilarItem,
  type TidalSimilarItem,
} from '@repo/schemas/tidal'
import type { BrowseFilter } from '@repo/schemas/browse'
import { z } from 'zod'

/** A track's Similar sources, chosen in the URL (`similarSource`). */
export const TrackSimilarSourceSchema = z.enum(['tidal', 'lastfm', 'explore'])
export type TrackSimilarSource = z.infer<typeof TrackSimilarSourceSchema>

/** The lists Explore merges (SIMILAR-21). */
export const EXPLORE_PROVIDERS = [
  { value: 'tidal', label: 'TIDAL' },
  { value: 'lastfm', label: 'Last.fm' },
] as const
export type ExploreProvider = (typeof EXPLORE_PROVIDERS)[number]['value']

/** Where each stored list placed one Explore track. */
export type ExploreEvidence = {
  /** TIDAL's position across its pages, of the stored list's length. */
  tidal: { position: number; of: number } | null
  /** Last.fm's position and match score (0 to 1), of the list's length. */
  lastfm: { position: number; of: number; match: number } | null
  /** How many sources name the track. */
  sources: number
  /** How many lists name the track; one per source until lists of lists. */
  links: number
}

export type ExploreEntry = {
  /** The suggestion the row plays and opens: see `primaryItem`. */
  item: TidalSimilarItem | LastfmSimilarItem
  tidal: TidalSimilarItem | null
  lastfm: LastfmSimilarItem | null
  evidence: ExploreEvidence
}

/** Lower case, accents and punctuation removed, spaces collapsed. */
function normalizeName(value: string) {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

type Identity = {
  library: string | null
  isrc: string | null
  name: string | null
}

function nameKey(artist: string | undefined, title: string) {
  const artistKey = normalizeName(artist ?? '')
  const titleKey = normalizeName(title)
  return artistKey && titleKey ? `${artistKey}\u0000${titleKey}` : null
}

function tidalIdentity(item: TidalSimilarItem): Identity {
  return {
    library: item.library?.id ?? null,
    isrc: item.code?.trim().toUpperCase() || null,
    name: nameKey(item.artists[0], tidalSuggestionTitle(item)),
  }
}

function lastfmIdentity(item: LastfmSimilarItem): Identity {
  return {
    library: item.library?.id ?? null,
    isrc:
      item.musicbrainz?.status === 'matched'
        ? item.musicbrainz.isrc?.trim().toUpperCase() || null
        : null,
    name: nameKey(item.artists[0], item.title),
  }
}

/**
 * The same track in both lists: compared by the library track when both are
 * mapped to one, else by ISRC when both have one, else by the normalised
 * first artist and title. A stronger key both sides have decides alone.
 */
export function sameExploreTrack(a: Identity, b: Identity) {
  if (a.library && b.library) return a.library === b.library
  if (a.isrc && b.isrc) return a.isrc === b.isrc
  return a.name !== null && a.name === b.name
}

const stateRank = { library: 0, spotify: 1, none: 2, unsearched: 2 }

/**
 * The suggestion a merged row plays and opens: one in the library, then one
 * that plays on Spotify, then TIDAL's.
 */
function primaryItem(tidal: TidalSimilarItem, lastfm: LastfmSimilarItem) {
  return stateRank[lastfm.state] < stateRank[tidal.state] ? lastfm : tidal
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

/**
 * Explore's list from the stored TIDAL and Last.fm lists (SIMILAR-21): a
 * track both name is one row. Ordered by how many sources name it, then how
 * many lists, then TIDAL's position, then Last.fm's. Provider scores are
 * shown, never added or used in the order.
 */
export function exploreSimilarEntries(
  tidal: readonly TidalSimilarItem[],
  lastfm: readonly LastfmSimilarItem[],
): ExploreEntry[] {
  type Placed = { item: LastfmSimilarItem; position: number }
  const tidalEntries = tidal.map(
    (
      item,
      index,
    ): {
      item: TidalSimilarItem
      identity: Identity
      position: number
      lastfm: Placed | null
    } => ({
      item,
      identity: tidalIdentity(item),
      position: item.catalogPosition ?? index + 1,
      lastfm: null,
    }),
  )
  // TIDAL counts positions over every entry it listed, the skipped seed and
  // duplicates included, so the last position is the length of its list.
  const tidalOf = Math.max(
    tidal.length,
    ...tidalEntries.map(({ position }) => position),
  )
  const lastfmOnly: Placed[] = []
  lastfm.forEach((item, index) => {
    const identity = lastfmIdentity(item)
    const entry = tidalEntries.find(
      (candidate) =>
        candidate.lastfm === null &&
        sameExploreTrack(candidate.identity, identity),
    )
    const placed = { item, position: index + 1 }
    if (entry) entry.lastfm = placed
    else lastfmOnly.push(placed)
  })
  const lastfmEvidence = (placed: Placed) => ({
    position: placed.position,
    of: lastfm.length,
    match: placed.item.match,
  })
  const entries: ExploreEntry[] = [
    ...tidalEntries.map((entry) => {
      const sources = entry.lastfm ? 2 : 1
      return {
        item: entry.lastfm
          ? primaryItem(entry.item, entry.lastfm.item)
          : entry.item,
        tidal: entry.item,
        lastfm: entry.lastfm?.item ?? null,
        evidence: {
          tidal: { position: entry.position, of: tidalOf },
          lastfm: entry.lastfm ? lastfmEvidence(entry.lastfm) : null,
          sources,
          links: sources,
        },
      }
    }),
    ...lastfmOnly.map((placed) => ({
      item: placed.item,
      tidal: null,
      lastfm: placed.item,
      evidence: {
        tidal: null,
        lastfm: lastfmEvidence(placed),
        sources: 1,
        links: 1,
      },
    })),
  ]
  return entries.sort(compareEntries)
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
  if (providers.length && !providers.some((provider) => evidence[provider]))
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
