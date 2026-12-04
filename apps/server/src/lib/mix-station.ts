import type { MediaPluginTestContext } from '@repo/media-plugin-sdk'
import type { MixStation } from '@repo/schemas/subscriptions'

/** A request through the station's provider gate: its spacing, cooldowns and cancellation. */
export type StationRequest = MediaPluginTestContext['request']

/** A show as a station lists it, already in the stored shape. */
export type StationShow = {
  /** `<station>.<the station's own identifier>`; see `MixShowIdSchema`. */
  id: string
  title: string
  /** The show's slug or alias on the station's site. */
  handle: string
  description: string | null
  thumbnailUrl: string | null
  /** The show's page on the station's site. */
  url: string
  /** The station's episode count, when the listing states one. */
  itemTotal: number | null
}

/** One archived mix or show episode. */
export type StationEpisode = {
  /** `<station>.<the station's own identifier>`; see `MixIdSchema`. */
  id: string
  title: string
  description: string
  /** The Lot Radio's prose, when supplied separately from its tracklist. */
  sessionDescription?: string
  /** The Lot Radio's episode and show lists, before metadata fallback. */
  lotRadioEpisodeFields?: {
    tags: string[]
    artists: string[]
    showTags: string[]
    showArtists: string[]
    tagsOmitted?: true
    artistsOmitted?: true
  }
  /** Names from The Lot Radio's episode prose or detail page. */
  lotRadioDetailFields?: { tags: string[]; artists?: string[] }
  /** The episode's page on the station's site. */
  url: string
  /** The recording: a file, a stream, or its SoundCloud or Mixcloud page. */
  audioUrl: string | null
  artworkUrl: string | null
  /** UTC. */
  publishedAt: Date
  durationSec: number | null
  /** Billed performers as the station names them, in billing order, without duplicates. */
  artists: string[]
  /** The station's genre names, without duplicates. */
  tags: string[]
  /** Ordered credits from a structured track list, when the station supplied one. */
  tracklist?: { position: number; artist: string | null; title: string }[]
}

export type StationPage<T> = {
  entries: T[]
  /** The token of the next page; null after the last. */
  next: string | null
  /** The size of the whole listing, when the station states it. */
  total: number | null
}

/** One page of a station's show catalogue. */
export type StationShowPage = StationPage<StationShow> & {
  /**
   * The listing names its shows without their details. The sync stores a new
   * show as named and leaves a stored one as it is; the show's first page of
   * mixes carries the details.
   */
  partial?: boolean
}

/** One page of a show's mixes. */
export type StationEpisodePage = StationPage<StationEpisode> & {
  /** The show's full details, when the page carries them. The sync stores them. */
  show?: StationShow
}

/** Which of the given mix IDs the library holds. */
export type StoredMixes = (ids: string[]) => Promise<ReadonlySet<string>>

/** An episode of the station-wide feed with the show it belongs to. */
export type StationFeedEntry = {
  show: StationShow
  /**
   * The feed names the show without its details. The sync stores the show from
   * `getShow` when it is new, and leaves a stored show as it is.
   */
  showPartial: boolean
  episode: StationEpisode
}

export type StationFeedPage = StationPage<StationFeedEntry> & {
  /**
   * The feed ended before reaching the requested start, so additions older than
   * its last entry may be missing. The next run reads the catalogue again.
   */
  truncated: boolean
}

/**
 * How one station's archive is read. Every method makes its requests through
 * `request`, validates the response and returns stored shapes; none touches
 * the database. A page token is opaque to the caller and survives a restart.
 *
 * A station with a catalogue is read in full once, show by show, and from its
 * feed afterwards. A station without one is read from its feed both times.
 */
export interface MixStationAdapter {
  station: MixStation
  /** Already discovered public archive action for the current adapter instance. */
  archiveAction?: () => string | null
  /** The show catalogue and each show's episodes; null for a feed-only station. */
  catalogue: {
    listShows: (
      request: StationRequest,
      page: string | null,
    ) => Promise<StationShowPage>
    /**
     * Newest first, so a later run can stop at the first stored episode. A
     * listing that requests each mix on its own asks `stored` which it can skip.
     */
    listShowEpisodes: (
      request: StationRequest,
      show: Pick<StationShow, 'id' | 'handle'>,
      page: string | null,
      stored: StoredMixes,
    ) => Promise<StationEpisodePage>
  } | null
  /**
   * One page of the station-wide feed. `archive` reads everything the feed
   * holds; `recent` reads newest first back to `since`, the start of the last
   * completed run, re-reading a margin before it for late changes.
   */
  listFeed: (
    request: StationRequest,
    mode: 'archive' | 'recent',
    page: string | null,
    since: Date | null,
    asOf?: Date,
  ) => Promise<StationFeedPage>
  /** The full details of a show the feed named only partially. */
  getShow:
    | ((request: StationRequest, handle: string) => Promise<StationShow | null>)
    | null
}

const BILLING_SEPARATOR =
  /\s+(?:b2b|b3b|w\/|with|and|&|x|vs\.?)\s+|\s*,\s+|\s+\/\s+/i

/**
 * Splits a billing line such as "Lamsi B2B Yung Singh" into its names. Only
 * the separators stations use between performers split; a title after
 * "presents" or "invites" is not a performer, so the line ends there.
 */
export function splitBilledArtists(billing: string): string[] {
  const performers =
    billing.split(/\s+(?:presents|invites|pres\.)\s+/i)[0] ?? ''
  const seen = new Set<string>()
  const names: string[] = []
  for (const part of performers.split(BILLING_SEPARATOR)) {
    const name = part.replace(/\s+/g, ' ').trim()
    const key = name.toLowerCase()
    if (!name || seen.has(key)) continue
    seen.add(key)
    names.push(name)
  }
  return names
}

/** The values in their first-seen order, trimmed, without blanks or case-insensitive repeats. */
export function distinctNames(values: readonly (string | null | undefined)[]) {
  const seen = new Set<string>()
  const names: string[] = []
  for (const value of values) {
    const name = (value ?? '').replace(/\s+/g, ' ').trim()
    const key = name.toLowerCase()
    if (!name || seen.has(key)) continue
    seen.add(key)
    names.push(name)
  }
  return names
}

/** The text of a short HTML fragment: tags dropped, common entities decoded, whitespace collapsed. */
export function htmlText(html: string | null | undefined): string {
  if (!html) return ''
  return html
    .replace(/<\s*br\s*\/?>|<\/p\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
}
