import {
  MUSICBRAINZ_LOCAL_ALBUM_CREDIT_ENTRY_LIMIT,
  MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS,
  MusicBrainzLocalAlbumCreditAlbumSchema,
  MusicBrainzLocalAlbumCreditEntrySchema,
  MusicBrainzLocalAlbumCreditLookupRequestSchema,
  type MusicBrainzLocalAlbumCredit,
  type MusicBrainzLocalAlbumCreditAlbum,
  type MusicBrainzLocalAlbumCreditEntry,
  type MusicBrainzLocalAlbumCreditLookupResult,
  type MusicBrainzLocalAlbumCreditMethod,
  type MusicBrainzLocalLookupUnavailableReason,
} from '@repo/schemas/musicbrainz-local'
import { artistNameKey } from '@/lib/lastfm-album-matching'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import { lookupMusicBrainzLocalAlbumCredits } from './musicbrainz-local/lookup'

/**
 * How long a listing page may wait for MusicBrainz to credit its tracks. Cold
 * answers for a page of 100 entries took 4 ms to 2.8 s, median 0.35 s; a
 * slower answer leaves the page to name matching rather than hold up the
 * playlist.
 */
export const LISTING_ALBUM_CREDIT_TIMEOUT_MS = 2_000

export type ListingCreditedArtist =
  MusicBrainzLocalAlbumCredit['artists'][number]

/** The release track MusicBrainz paired a listed Spotify track with, and its credit. */
export type ListingTrackCredit = {
  exportName: string
  spotifyAlbumId: string
  releaseMbid: string
  trackMbid: string
  method: MusicBrainzLocalAlbumCreditMethod
  artists: ListingCreditedArtist[]
}

/** Paired tracks by Spotify track ID; empty when MusicBrainz did not answer. */
export type ListingAlbumCredits = ReadonlyMap<string, ListingTrackCredit>

export type ListingAlbumCreditLookup = (
  albums: readonly MusicBrainzLocalAlbumCreditAlbum[],
  options: { timeoutMs: number },
) => Promise<MusicBrainzLocalAlbumCreditLookupResult>

/**
 * The page's albums with the entries a shadow would be made from: the first
 * entry of each Spotify track with a title and no unavailable reason. Entries
 * and albums the lookup would refuse are left out.
 */
function listingAlbums(entries: readonly SpotifyListingEntry[]) {
  const albums = new Map<string, MusicBrainzLocalAlbumCreditEntry[]>()
  const seen = new Set<string>()
  for (const entry of entries) {
    const { spotifyId, spotifyAlbumId, title, durationSec } = entry
    if (!spotifyId || !title || entry.unavailableReason || seen.has(spotifyId))
      continue
    seen.add(spotifyId)
    if (!spotifyAlbumId) continue
    const parsed = MusicBrainzLocalAlbumCreditEntrySchema.safeParse({
      key: spotifyId,
      spotifyTrackId: spotifyId,
      title,
      durationMs:
        durationSec && durationSec > 0
          ? Math.round(durationSec * 1000)
          : undefined,
    })
    if (parsed.success)
      albums.set(spotifyAlbumId, [
        ...(albums.get(spotifyAlbumId) ?? []),
        parsed.data,
      ])
  }
  return [...albums].flatMap(([spotifyAlbumId, albumEntries]) => {
    const album = MusicBrainzLocalAlbumCreditAlbumSchema.safeParse({
      spotifyAlbumId,
      entries: albumEntries,
    })
    // A page holds at most 100 entries, so no album outgrows one lookup.
    return album.success &&
      album.data.entries.length <= MUSICBRAINZ_LOCAL_ALBUM_CREDIT_ENTRY_LIMIT
      ? [album.data]
      : []
  })
}

/** Lookups of at most the entry limit each, keeping every album in one. */
function lookupChunks(albums: MusicBrainzLocalAlbumCreditAlbum[]) {
  const chunks: MusicBrainzLocalAlbumCreditAlbum[][] = []
  let chunk: MusicBrainzLocalAlbumCreditAlbum[] = []
  let size = 0
  for (const album of albums) {
    if (
      chunk.length &&
      size + album.entries.length > MUSICBRAINZ_LOCAL_ALBUM_CREDIT_ENTRY_LIMIT
    ) {
      chunks.push(chunk)
      chunk = []
      size = 0
    }
    chunk.push(album)
    size += album.entries.length
  }
  if (chunk.length) chunks.push(chunk)
  return chunks
}

/** The answer, or undefined when it has not come within `timeoutMs`. */
async function withinDeadline<T>(answer: Promise<T>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs)
  })
  try {
    return await Promise.race([answer, expired])
  } finally {
    clearTimeout(timer)
  }
}

/** What the lookup said about one asked Spotify track. */
export type ListingEntryOutcome =
  | 'paired'
  | 'unpaired'
  | 'ambiguous'
  | 'album-unmatched'
  | 'album-conflict'

/** Every answer of a lookup, by Spotify track ID, and why the asking ended early, if it did. */
export type ListingAlbumAnswers = {
  credits: Map<string, ListingTrackCredit>
  outcomes: Map<string, ListingEntryOutcome>
  unavailable: MusicBrainzLocalLookupUnavailableReason | null
}

/**
 * Asks the local MusicBrainz copy who is credited on the listed tracks, by
 * their Spotify albums, waiting up to `timeoutMs` in all. An unavailable or
 * late answer ends the asking; tracks it would have answered get nothing.
 */
export async function lookUpListingAlbumAnswers(
  entries: readonly SpotifyListingEntry[],
  lookup: ListingAlbumCreditLookup = lookupMusicBrainzLocalAlbumCredits,
  { timeoutMs: allowedMs = LISTING_ALBUM_CREDIT_TIMEOUT_MS } = {},
): Promise<ListingAlbumAnswers> {
  const answers: ListingAlbumAnswers = {
    credits: new Map(),
    outcomes: new Map(),
    unavailable: null,
  }
  const deadline = performance.now() + allowedMs
  for (const albums of lookupChunks(listingAlbums(entries))) {
    const timeoutMs = Math.floor(deadline - performance.now())
    if (timeoutMs < MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS) {
      answers.unavailable = 'timeout'
      break
    }
    const request = MusicBrainzLocalAlbumCreditLookupRequestSchema.safeParse({
      albums,
      timeoutMs,
    })
    if (!request.success) continue
    const answer = await withinDeadline(
      lookup(request.data.albums, { timeoutMs }),
      timeoutMs,
    )
    if (answer?.status !== 'ok') {
      answers.unavailable = answer?.reason ?? 'timeout'
      break
    }
    for (const album of answer.albums) {
      const { release } = album
      if (album.outcome !== 'matched' || !release) {
        const asked = request.data.albums.find(
          ({ spotifyAlbumId }) => spotifyAlbumId === album.spotifyAlbumId,
        )
        for (const { key } of asked?.entries ?? [])
          answers.outcomes.set(
            key,
            album.outcome === 'conflict' ? 'album-conflict' : 'album-unmatched',
          )
        continue
      }
      for (const entry of album.entries)
        if (entry.outcome === 'paired' && entry.track && entry.method) {
          answers.credits.set(entry.key, {
            exportName: answer.exportName,
            spotifyAlbumId: album.spotifyAlbumId,
            releaseMbid: release.mbid,
            trackMbid: entry.track.mbid,
            method: entry.method,
            artists: entry.track.artistCredit.artists,
          })
          answers.outcomes.set(entry.key, 'paired')
        } else if (entry.outcome !== 'paired')
          answers.outcomes.set(entry.key, entry.outcome)
    }
  }
  return answers
}

/**
 * Asks the local MusicBrainz copy who is credited on the page's tracks, by
 * their Spotify albums. Call it before the page's transaction: it waits up to
 * `LISTING_ALBUM_CREDIT_TIMEOUT_MS` in all. An unavailable or late answer
 * ends the asking; tracks it would have answered get no credit from it.
 */
export async function lookUpListingAlbumCredits(
  entries: readonly SpotifyListingEntry[],
  lookup: ListingAlbumCreditLookup = lookupMusicBrainzLocalAlbumCredits,
): Promise<ListingAlbumCredits> {
  return (await lookUpListingAlbumAnswers(entries, lookup)).credits
}

/**
 * The MusicBrainz artist each listed name stands for, by position: first by
 * name key against the artist's name or the name it is credited under, in
 * any order; then a single name left over with the single artist left over.
 * A name without one is undefined, and no artist is used twice.
 */
export function alignListingArtists(
  names: readonly string[],
  artists: readonly ListingCreditedArtist[],
) {
  const aligned: (ListingCreditedArtist | undefined)[] = names.map(
    () => undefined,
  )
  const free = new Set(artists)
  names.forEach((name, position) => {
    const key = artistNameKey(name)
    if (!key) return
    for (const artist of free)
      if (
        artistNameKey(artist.name) === key ||
        artistNameKey(artist.creditedAs) === key
      ) {
        aligned[position] = artist
        free.delete(artist)
        return
      }
  })
  const unaligned = aligned.flatMap((artist, position) =>
    artist ? [] : [position],
  )
  const [position] = unaligned
  const [artist] = free
  if (unaligned.length === 1 && free.size === 1 && position !== undefined)
    aligned[position] = artist
  return aligned
}
