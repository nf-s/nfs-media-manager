import { describe, expect, it } from 'vitest'
import {
  MUSICBRAINZ_LOCAL_ALBUM_CREDIT_DURATION_TOLERANCE_MS,
  type MusicBrainzLocalAlbumCredit,
  type MusicBrainzLocalAlbumCreditLookupRequest,
} from '@repo/schemas/musicbrainz-local'
import {
  chooseMusicBrainzLocalAlbumCreditRelease,
  pairMusicBrainzLocalAlbumCreditEntry,
} from './album-credits'
import { type MusicBrainzLocalSpotifyAlbumRelease } from './resolver'

type Release = MusicBrainzLocalSpotifyAlbumRelease
type Track = Release['tracks'][number]
type Entry =
  MusicBrainzLocalAlbumCreditLookupRequest['albums'][number]['entries'][number]

/** Invented MBIDs: `mb('a', 1)` for artists, `'r'` releases, `'t'` tracks. */
const mb = (kind: string, n: number) =>
  `00000000-0000-4000-8000-${kind.padEnd(2, '0')}${String(n).padStart(10, '0')}`

function credit(
  ...artists: { n: number; name: string; joinPhrase?: string }[]
): MusicBrainzLocalAlbumCredit {
  return {
    name: artists
      .map((artist) => `${artist.name}${artist.joinPhrase ?? ''}`)
      .join(''),
    artists: artists.map((artist) => ({
      mbid: mb('a', artist.n),
      name: artist.name,
      creditedAs: artist.name,
      joinPhrase: artist.joinPhrase ?? '',
      spotifyArtistIds: [],
    })),
  }
}

const solo = credit({ n: 1, name: 'Ondine Vale' })
const other = credit({ n: 2, name: 'Corwin Ash' })

function track(n: number, overrides: Partial<Track> = {}): Track {
  return {
    mbid: mb('t', n),
    recordingMbid: mb('c', n),
    mediumPosition: 1,
    position: n,
    title: `Song ${String(n)}`,
    lengthMs: 200_000 + n,
    artistCredit: solo,
    spotifyTrackIds: [],
    ...overrides,
  }
}

function release(rowId: number, overrides: Partial<Release> = {}): Release {
  return {
    spotifyAlbumId: 'AlbumAAAAAAAAAAAAAAAAA',
    mbid: mb('r', rowId),
    rowId,
    status: 'Official',
    formats: ['CD'],
    firstDate: '2020-01-01',
    countries: ['XA'],
    title: 'Invented Album',
    releaseGroupMbid: mb('g', 1),
    artistCredit: solo,
    tracks: [track(1), track(2)],
    ...overrides,
  }
}

const chosen = (releases: Release[]) => {
  const answer = chooseMusicBrainzLocalAlbumCreditRelease(releases)
  return answer === null || answer === 'conflict' ? answer : answer.rowId
}

describe('chooseMusicBrainzLocalAlbumCreditRelease', () => {
  it('answers null when no release links the album', () => {
    expect(chooseMusicBrainzLocalAlbumCreditRelease([])).toBeNull()
  })

  it('prefers an Official release over any other status', () => {
    expect(
      chosen([
        release(1, {
          status: 'Bootleg',
          formats: ['Digital Media'],
          firstDate: '1990',
          countries: ['XW'],
        }),
        release(2, { status: null }),
        release(3),
      ]),
    ).toBe(3)
  })

  it('then a release with a Digital Media format', () => {
    expect(
      chosen([
        release(1, { firstDate: '1990', countries: ['XW'] }),
        release(2, { formats: ['CD', 'Digital Media'] }),
      ]),
    ).toBe(2)
  })

  it('then the earliest first date, undated last', () => {
    expect(
      chosen([
        release(1, { firstDate: null, countries: ['XW'] }),
        release(2, { firstDate: '2021-03' }),
        release(3, { firstDate: '2021' }),
      ]),
    ).toBe(3)
    expect(
      chosen([
        release(1, { firstDate: null }),
        release(2, { firstDate: null }),
      ]),
    ).toBe(1)
    expect(
      chosen([
        release(1, { firstDate: null }),
        release(2, { firstDate: '2030' }),
      ]),
    ).toBe(2)
  })

  it('then a worldwide release', () => {
    expect(chosen([release(1), release(2, { countries: ['GB', 'XW'] })])).toBe(
      2,
    )
  })

  it('then the lowest release row ID', () => {
    expect(chosen([release(9), release(4), release(7)])).toBe(4)
  })

  it('is a conflict when another linked release credits other artists on the same recording at another position', () => {
    expect(
      chosen([
        release(1),
        release(2, {
          status: 'Promotion',
          tracks: [
            track(9, { position: 1 }),
            track(1, { position: 2 }),
            track(2, { position: 3, artistCredit: other }),
          ],
        }),
      ]),
    ).toBe('conflict')
    // The same recordings in another order, credited alike, agree.
    expect(
      chosen([
        release(1),
        release(2, {
          status: 'Promotion',
          tracks: [
            track(9, { position: 1 }),
            track(1, { position: 2 }),
            track(2, { position: 3 }),
          ],
        }),
      ]),
    ).toBe(1)
  })

  it('is a conflict when another linked release credits other artists at the same position', () => {
    expect(
      chosen([
        release(1),
        release(2, { tracks: [track(1), track(2, { artistCredit: other })] }),
      ]),
    ).toBe('conflict')
    // A track on another medium at the same track number is another position.
    expect(
      chosen([
        release(1),
        release(2, {
          tracks: [
            track(1),
            track(2),
            track(3, { mediumPosition: 2, position: 2, artistCredit: other }),
          ],
        }),
      ]),
    ).toBe(1)
  })

  it('agrees when credits differ only in wording', () => {
    const featuring = credit(
      { n: 1, name: 'Ondine Vale', joinPhrase: ' feat. ' },
      { n: 2, name: 'Corwin Ash' },
    )
    const and = credit(
      { n: 1, name: 'O. Vale', joinPhrase: ' & ' },
      { n: 2, name: 'C. Ash' },
    )
    expect(
      chosen([
        release(1, { tracks: [track(1, { artistCredit: featuring })] }),
        release(2, { tracks: [track(1, { artistCredit: and })] }),
      ]),
    ).toBe(1)
    // The same artists in another order are other credits.
    const reversed = credit(
      { n: 2, name: 'Corwin Ash', joinPhrase: ' & ' },
      { n: 1, name: 'Ondine Vale' },
    )
    expect(
      chosen([
        release(1, { tracks: [track(1, { artistCredit: featuring })] }),
        release(2, { tracks: [track(1, { artistCredit: reversed })] }),
      ]),
    ).toBe('conflict')
  })

  it('does not compare a position only one release has', () => {
    expect(
      chosen([
        release(1),
        release(2, {
          tracks: [track(1), track(2), track(3, { artistCredit: other })],
        }),
      ]),
    ).toBe(1)
    expect(
      chosen([
        release(1, {
          tracks: [track(1), track(2), track(3, { artistCredit: other })],
        }),
        release(2, { tracks: [track(1)] }),
      ]),
    ).toBe(1)
  })
})

describe('pairMusicBrainzLocalAlbumCreditEntry', () => {
  const spotifyTrack = 'TrackAAAAAAAAAAAAAAAAA'
  const answerFor = (entry: Entry, tracks: Track[]) =>
    pairMusicBrainzLocalAlbumCreditEntry(entry, release(1, { tracks }))
  const paired = (method: 'spotify-track' | 'title', t: Track) => ({
    key: 'k',
    outcome: 'paired',
    method,
    track: {
      mbid: t.mbid,
      recordingMbid: t.recordingMbid,
      mediumPosition: t.mediumPosition,
      position: t.position,
      title: t.title,
      lengthMs: t.lengthMs,
      artistCredit: t.artistCredit,
    },
  })
  const unpaired = { key: 'k', outcome: 'unpaired', method: null, track: null }
  const ambiguous = {
    key: 'k',
    outcome: 'ambiguous',
    method: null,
    track: null,
  }

  it('pairs by Spotify track ID before the title', () => {
    const byId = track(2, {
      title: 'Something Else',
      spotifyTrackIds: [spotifyTrack],
    })
    expect(
      answerFor({ key: 'k', spotifyTrackId: spotifyTrack, title: 'Song 1' }, [
        track(1),
        byId,
      ]),
    ).toEqual(paired('spotify-track', byId))
  })

  it('pairs by Spotify track ID whatever the duration', () => {
    const byId = track(1, { spotifyTrackIds: [spotifyTrack] })
    expect(
      answerFor(
        {
          key: 'k',
          spotifyTrackId: spotifyTrack,
          title: 'Song 1',
          durationMs: 1_000,
        },
        [byId],
      ),
    ).toEqual(paired('spotify-track', byId))
  })

  it('is ambiguous when two tracks carry the Spotify track ID', () => {
    expect(
      answerFor({ key: 'k', spotifyTrackId: spotifyTrack, title: 'Song 1' }, [
        track(1, { spotifyTrackIds: [spotifyTrack] }),
        track(2, { spotifyTrackIds: [spotifyTrack] }),
      ]),
    ).toEqual(ambiguous)
  })

  it('falls back to the title when no track carries the Spotify track ID', () => {
    const second = track(2)
    expect(
      answerFor({ key: 'k', spotifyTrackId: spotifyTrack, title: 'Song 2' }, [
        track(1),
        second,
      ]),
    ).toEqual(paired('title', second))
  })

  it('pairs by title whatever its case and punctuation', () => {
    const titled = track(1, { title: 'Ünder the Pier (Pt. 2)' })
    expect(
      answerFor({ key: 'k', title: 'under the pier - pt 2' }, [
        titled,
        track(2),
      ]),
    ).toEqual(paired('title', titled))
  })

  it('pairs by title within the duration tolerance, not beyond it', () => {
    const titled = track(1, { lengthMs: 200_000 })
    const within = MUSICBRAINZ_LOCAL_ALBUM_CREDIT_DURATION_TOLERANCE_MS
    for (const durationMs of [200_000 - within, 200_000 + within]) {
      expect(
        answerFor({ key: 'k', title: 'Song 1', durationMs }, [titled]),
      ).toEqual(paired('title', titled))
    }
    for (const durationMs of [200_000 - within - 1, 200_000 + within + 1]) {
      expect(
        answerFor({ key: 'k', title: 'Song 1', durationMs }, [titled]),
      ).toEqual(unpaired)
    }
  })

  it('pairs by title when the track length or the entry duration is unknown', () => {
    const unknownLength = track(1, { lengthMs: null })
    expect(
      answerFor({ key: 'k', title: 'Song 1', durationMs: 9_000 }, [
        unknownLength,
      ]),
    ).toEqual(paired('title', unknownLength))
    const known = track(1, { lengthMs: 200_000 })
    expect(answerFor({ key: 'k', title: 'Song 1' }, [known])).toEqual(
      paired('title', known),
    )
  })

  it('is ambiguous when two tracks have the title', () => {
    expect(
      answerFor({ key: 'k', title: 'Song 1' }, [
        track(1),
        track(2, { title: 'SONG 1!' }),
      ]),
    ).toEqual(ambiguous)
  })

  it('is unpaired when no track fits', () => {
    expect(answerFor({ key: 'k', title: 'Song 9' }, [track(1)])).toEqual(
      unpaired,
    )
    expect(answerFor({ key: 'k', title: 'Song 1' }, [])).toEqual(unpaired)
  })
})
