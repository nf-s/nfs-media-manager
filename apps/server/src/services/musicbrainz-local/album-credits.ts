import {
  MUSICBRAINZ_LOCAL_ALBUM_CREDIT_DURATION_TOLERANCE_MS,
  type MusicBrainzLocalAlbumCredit,
  type MusicBrainzLocalAlbumCreditAnswer,
  type MusicBrainzLocalAlbumCreditLookupRequest,
  type MusicBrainzLocalAlbumCreditLookupResult,
} from '@repo/schemas/musicbrainz-local'
import { plainKey } from '@/lib/lastfm-album-matching'
import {
  limitMusicBrainzLocalLookupStatements,
  musicBrainzLocalLookupUnavailable,
  withinMusicBrainzLocalLookupDeadline,
  type MusicBrainzLocalLookupSessions,
} from './lookup-session'
import {
  readMusicBrainzLocalExport,
  readMusicBrainzLocalSpotifyAlbumReleases,
  type MusicBrainzLocalSpotifyAlbumRelease,
} from './resolver'

type Release = MusicBrainzLocalSpotifyAlbumRelease
type Track = Release['tracks'][number]
type RequestedAlbum = MusicBrainzLocalAlbumCreditLookupRequest['albums'][number]
type Entry = RequestedAlbum['entries'][number]
type EntryAnswer = MusicBrainzLocalAlbumCreditAnswer['entries'][number]

/**
 * The order of the ID pass's `official` and `original` steps: an `Official`
 * release first, then one with a `Digital Media` format, then the earliest
 * first release date (undated last), then a worldwide release, then the
 * lowest release row ID.
 */
function releaseOrder(a: Release, b: Release) {
  const official = (release: Release) => (release.status === 'Official' ? 0 : 1)
  const digital = (release: Release) =>
    release.formats.includes('Digital Media') ? 0 : 1
  const worldwide = (release: Release) =>
    release.countries.includes('XW') ? 0 : 1
  const date = () => {
    if (a.firstDate === b.firstDate) return 0
    if (a.firstDate === null) return 1
    if (b.firstDate === null) return -1
    // Dates are ASCII `YYYY`, `YYYY-MM` or `YYYY-MM-DD`.
    return a.firstDate < b.firstDate ? -1 : 1
  }
  return (
    official(a) - official(b) ||
    digital(a) - digital(b) ||
    date() ||
    worldwide(a) - worldwide(b) ||
    a.rowId - b.rowId
  )
}

const artistsOf = (credit: MusicBrainzLocalAlbumCredit) =>
  credit.artists.map((artist) => artist.mbid).join(' ')

const place = (track: Track) =>
  `${String(track.mediumPosition)}.${String(track.position)}`

/** What makes two tracks of different releases the same track: the position, or the recording. */
const sameTrackKeys = (track: Track) => [
  `place ${place(track)}`,
  `recording ${track.recordingMbid}`,
]

/**
 * True when a track of `other` credits other artists than a track of `chosen`
 * at the same medium and track position, or than a track of `chosen` with the
 * same recording wherever it sits. Artists are compared as the credit's MBIDs
 * in order, so `A feat. B` and `A & B` agree. A track of one release with no
 * counterpart on the other is not compared.
 */
function disagrees(chosen: Release, other: Release) {
  const credited = new Map<string, Set<string>>()
  for (const track of chosen.tracks) {
    for (const key of sameTrackKeys(track)) {
      const artists = credited.get(key) ?? new Set<string>()
      artists.add(artistsOf(track.artistCredit))
      credited.set(key, artists)
    }
  }
  return other.tracks.some((track) =>
    sameTrackKeys(track).some((key) => {
      const artists = credited.get(key)
      return (
        artists !== undefined && !artists.has(artistsOf(track.artistCredit))
      )
    }),
  )
}

/**
 * Chooses the release that answers for a Spotify album among those that link
 * it: the first by `releaseOrder`. `conflict` when another linked release
 * disagrees with it on a track's artists.
 */
export function chooseMusicBrainzLocalAlbumCreditRelease(
  releases: readonly Release[],
): Release | 'conflict' | null {
  const [chosen, ...others] = [...releases].sort(releaseOrder)
  if (!chosen) return null
  return others.some((other) => disagrees(chosen, other)) ? 'conflict' : chosen
}

/**
 * Pairs one entry with a track of the release. By Spotify track ID when
 * exactly one track's recording links the entry's; when none does, by title:
 * exactly one track whose title has the entry's key (`plainKey`), and whose
 * length is within the tolerance of the entry's duration when both are known.
 * `ambiguous` when several tracks carry the ID or the title; `unpaired` when
 * none fits.
 */
export function pairMusicBrainzLocalAlbumCreditEntry(
  entry: Entry,
  release: Release,
): EntryAnswer {
  const answer = (
    outcome: EntryAnswer['outcome'],
    method: EntryAnswer['method'] = null,
    track: Track | null = null,
  ): EntryAnswer => ({
    key: entry.key,
    outcome,
    method,
    track: track && {
      mbid: track.mbid,
      recordingMbid: track.recordingMbid,
      mediumPosition: track.mediumPosition,
      position: track.position,
      title: track.title,
      lengthMs: track.lengthMs,
      artistCredit: track.artistCredit,
    },
  })
  const spotifyTrackId = entry.spotifyTrackId
  if (spotifyTrackId !== undefined) {
    const [byId, ...moreById] = release.tracks.filter((track) =>
      track.spotifyTrackIds.includes(spotifyTrackId),
    )
    if (byId) {
      return moreById.length > 0
        ? answer('ambiguous')
        : answer('paired', 'spotify-track', byId)
    }
  }
  const titleKey = plainKey(entry.title)
  const [byTitle, ...moreByTitle] = release.tracks.filter(
    (track) => plainKey(track.title) === titleKey,
  )
  if (!byTitle) return answer('unpaired')
  if (moreByTitle.length > 0) return answer('ambiguous')
  if (
    entry.durationMs !== undefined &&
    byTitle.lengthMs !== null &&
    Math.abs(entry.durationMs - byTitle.lengthMs) >
      MUSICBRAINZ_LOCAL_ALBUM_CREDIT_DURATION_TOLERANCE_MS
  ) {
    return answer('unpaired')
  }
  return answer('paired', 'title', byTitle)
}

function answerAlbum(
  album: RequestedAlbum,
  releases: readonly Release[],
): MusicBrainzLocalAlbumCreditAnswer {
  const chosen = chooseMusicBrainzLocalAlbumCreditRelease(releases)
  if (chosen === null || chosen === 'conflict') {
    return {
      spotifyAlbumId: album.spotifyAlbumId,
      outcome: chosen === null ? 'unmatched' : 'conflict',
      linkedReleases: releases.length,
      release: null,
      entries: album.entries.map((entry) => ({
        key: entry.key,
        outcome: 'unpaired',
        method: null,
        track: null,
      })),
    }
  }
  return {
    spotifyAlbumId: album.spotifyAlbumId,
    outcome: 'matched',
    linkedReleases: releases.length,
    release: {
      mbid: chosen.mbid,
      releaseGroupMbid: chosen.releaseGroupMbid,
      title: chosen.title,
      artistCredit: chosen.artistCredit,
    },
    entries: album.entries.map((entry) =>
      pairMusicBrainzLocalAlbumCreditEntry(entry, chosen),
    ),
  }
}

/**
 * Answers an album credit lookup from the local database within the
 * request's deadline. Every album is read in one statement and the artist
 * credits in a second, so the lookup answers all of its albums or, on a
 * failure or when the deadline comes first, none: the result is then
 * `unavailable`.
 */
export async function answerMusicBrainzLocalAlbumCreditLookup(
  sessions: MusicBrainzLocalLookupSessions,
  request: MusicBrainzLocalAlbumCreditLookupRequest,
): Promise<MusicBrainzLocalAlbumCreditLookupResult> {
  const read: {
    exportName: string | null
    releases: Release[] | null
  } = { exportName: null, releases: null }
  const { started, failure } = await withinMusicBrainzLocalLookupDeadline(
    sessions,
    request.timeoutMs,
    async (session, deadline) => {
      const source = await readMusicBrainzLocalExport(session)
      if (!source) {
        throw new Error('The local MusicBrainz database has no export record')
      }
      // Each statement gets what is left of the deadline when it starts, so
      // none holds its session long after the caller has its answer.
      const releases = await readMusicBrainzLocalSpotifyAlbumReleases(
        session,
        request.albums.map((album) => album.spotifyAlbumId),
        {
          beforeStatement: () =>
            limitMusicBrainzLocalLookupStatements(session, deadline),
        },
      )
      read.exportName = source.exportName
      read.releases = releases
    },
  )
  if (failure) return failure
  if (read.exportName === null || read.releases === null) {
    return musicBrainzLocalLookupUnavailable('timeout')
  }
  const linked = new Map<string, Release[]>()
  for (const release of read.releases) {
    const releases = linked.get(release.spotifyAlbumId) ?? []
    releases.push(release)
    linked.set(release.spotifyAlbumId, releases)
  }
  return {
    status: 'ok',
    exportName: read.exportName,
    elapsedMs: Math.round(performance.now() - started),
    albums: request.albums.map((album) =>
      answerAlbum(album, linked.get(album.spotifyAlbumId) ?? []),
    ),
  }
}
