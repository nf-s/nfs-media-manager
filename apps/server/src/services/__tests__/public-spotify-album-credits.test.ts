import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MusicBrainzLocalAlbumCreditLookupRequestSchema,
  MusicBrainzLocalLookupUnavailableReasonSchema,
  type MusicBrainzLocalAlbumCreditAlbum,
  type MusicBrainzLocalAlbumCreditAnswer,
  type MusicBrainzLocalAlbumCreditLookupResult,
} from '@repo/schemas/musicbrainz-local'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'

vi.mock('../musicbrainz-local/lookup', () => ({
  lookupMusicBrainzLocalAlbumCredits: () => {
    throw new Error('The page must be given its lookup')
  },
}))

import {
  alignListingArtists,
  LISTING_ALBUM_CREDIT_TIMEOUT_MS,
  lookUpListingAlbumCredits,
  type ListingAlbumCreditLookup,
  type ListingCreditedArtist,
} from '../public-spotify-album-credits'

/** Invented Spotify IDs: a label padded to 22 characters. */
const sp = (label: string) => label.padEnd(22, '0')
const track = (position: number) => sp(`Track${position}x`)
const mb = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function entry(
  position: number,
  options: Partial<SpotifyListingEntry> = {},
): SpotifyListingEntry {
  return {
    position,
    spotifyId: track(position),
    title: `Invented song ${position}`,
    artists: ['Invented Band'],
    album: 'Invented album',
    spotifyAlbumId: sp('AlbumOne'),
    artworkUrl: null,
    durationSec: 200,
    isrc: null,
    unavailableReason: null,
    ...options,
  }
}

const person = (
  n: number,
  name: string,
  spotifyArtistIds: string[] = [],
): ListingCreditedArtist => ({
  mbid: mb(n),
  name,
  creditedAs: name,
  joinPhrase: '',
  spotifyArtistIds,
})

/** Answers each album as the request asks, pairing every entry by Spotify track ID. */
function pairedAnswer(
  albums: readonly MusicBrainzLocalAlbumCreditAlbum[],
): MusicBrainzLocalAlbumCreditLookupResult {
  return {
    status: 'ok',
    exportName: 'invented-export',
    elapsedMs: 1,
    albums: albums.map(
      (album, index): MusicBrainzLocalAlbumCreditAnswer => ({
        spotifyAlbumId: album.spotifyAlbumId,
        outcome: 'matched',
        linkedReleases: 1,
        release: {
          mbid: mb(100 + index),
          releaseGroupMbid: mb(200 + index),
          title: 'Invented release',
          artistCredit: {
            name: 'Invented Band',
            artists: [person(1, 'Invented Band')],
          },
        },
        entries: album.entries.map((item, position) => ({
          key: item.key,
          outcome: 'paired',
          method: 'spotify-track',
          track: {
            mbid: mb(300 + position),
            recordingMbid: mb(400 + position),
            mediumPosition: 1,
            position: position + 1,
            title: item.title,
            lengthMs: null,
            artistCredit: {
              name: 'Invented Band',
              artists: [person(1, 'Invented Band', [sp('ArtistInvented')])],
            },
          },
        })),
      }),
    ),
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('lookUpListingAlbumCredits', () => {
  it('asks once per album for the entries a shadow is made from, leaving out what the lookup refuses', async () => {
    const requests: MusicBrainzLocalAlbumCreditAlbum[][] = []
    const timeouts: number[] = []
    // Validates as the real lookup does, so a malformed ID would throw here.
    const lookup: ListingAlbumCreditLookup = async (albums, { timeoutMs }) => {
      MusicBrainzLocalAlbumCreditLookupRequestSchema.parse({
        albums,
        timeoutMs,
      })
      requests.push([...albums])
      timeouts.push(timeoutMs)
      return pairedAnswer(albums)
    }
    const credits = await lookUpListingAlbumCredits(
      [
        entry(1),
        // A repeat of a track asks once.
        entry(2, { spotifyId: track(1), title: 'Other title' }),
        entry(3, { spotifyAlbumId: sp('AlbumTwo'), durationSec: null }),
        entry(4, { spotifyAlbumId: 'not-a-spotify-album' }),
        entry(5, { spotifyId: 'short' }),
        entry(6, { title: '   ' }),
        entry(7, { title: null }),
        entry(8, { unavailableReason: 'Unavailable' }),
        entry(9, { spotifyAlbumId: null }),
        entry(10, { spotifyId: null }),
      ],
      lookup,
    )
    expect(requests).toEqual([
      [
        {
          spotifyAlbumId: sp('AlbumOne'),
          entries: [
            {
              key: track(1),
              spotifyTrackId: track(1),
              title: 'Invented song 1',
              durationMs: 200_000,
            },
          ],
        },
        {
          spotifyAlbumId: sp('AlbumTwo'),
          entries: [
            {
              key: track(3),
              spotifyTrackId: track(3),
              title: 'Invented song 3',
            },
          ],
        },
      ],
    ])
    expect(timeouts[0]).toBeLessThanOrEqual(LISTING_ALBUM_CREDIT_TIMEOUT_MS)
    expect([...credits.keys()]).toEqual([track(1), track(3)])
    expect(credits.get(track(3))).toEqual({
      exportName: 'invented-export',
      spotifyAlbumId: sp('AlbumTwo'),
      releaseMbid: mb(101),
      trackMbid: mb(300),
      method: 'spotify-track',
      artists: [person(1, 'Invented Band', [sp('ArtistInvented')])],
    })
  })

  it('looks up more than 200 entries in chunks without splitting an album', async () => {
    const sizes: number[][] = []
    const lookup: ListingAlbumCreditLookup = async (albums) => {
      sizes.push(albums.map((album) => album.entries.length))
      return pairedAnswer(albums)
    }
    const entries = ['AlbumA', 'AlbumB', 'AlbumC'].flatMap((album, index) =>
      Array.from({ length: 90 }, (_, position) =>
        entry(index * 90 + position + 1, { spotifyAlbumId: sp(album) }),
      ),
    )
    const credits = await lookUpListingAlbumCredits(entries, lookup)
    expect(sizes).toEqual([[90, 90], [90]])
    expect(credits.size).toBe(270)
  })

  it.each(MusicBrainzLocalLookupUnavailableReasonSchema.options)(
    'answers nothing and stops asking when the lookup is %s',
    async (reason) => {
      const lookup = vi.fn<ListingAlbumCreditLookup>(async () => ({
        status: 'unavailable',
        reason,
        retryAfterMs: null,
      }))
      const entries = ['AlbumA', 'AlbumB', 'AlbumC'].flatMap((album, index) =>
        Array.from({ length: 90 }, (_, position) =>
          entry(index * 90 + position + 1, { spotifyAlbumId: sp(album) }),
        ),
      )
      expect((await lookUpListingAlbumCredits(entries, lookup)).size).toBe(0)
      expect(lookup).toHaveBeenCalledTimes(1)
    },
  )

  it('takes only matched albums and paired entries', async () => {
    const lookup: ListingAlbumCreditLookup = async (albums) => {
      const answer = pairedAnswer(albums)
      if (answer.status !== 'ok') return answer
      const [matched, conflict, unmatched] = answer.albums
      if (!matched || !conflict || !unmatched) throw new Error('Missing album')
      return {
        ...answer,
        albums: [
          {
            ...matched,
            entries: matched.entries.map((item, index) =>
              index === 0
                ? item
                : {
                    ...item,
                    outcome: index === 1 ? 'unpaired' : 'ambiguous',
                    method: null,
                    track: null,
                  },
            ),
          },
          { ...conflict, outcome: 'conflict', release: null },
          { ...unmatched, outcome: 'unmatched', release: null },
        ],
      }
    }
    const credits = await lookUpListingAlbumCredits(
      [
        entry(1),
        entry(2),
        entry(3),
        entry(4, { spotifyAlbumId: sp('AlbumConflict') }),
        entry(5, { spotifyAlbumId: sp('AlbumUnmatched') }),
      ],
      lookup,
    )
    expect([...credits.keys()]).toEqual([track(1)])
  })

  it('stops waiting after two seconds and asks no later chunk', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const lookup = vi.fn<ListingAlbumCreditLookup>(() => new Promise(() => {}))
    const entries = ['AlbumA', 'AlbumB', 'AlbumC'].flatMap((album, index) =>
      Array.from({ length: 90 }, (_, position) =>
        entry(index * 90 + position + 1, { spotifyAlbumId: sp(album) }),
      ),
    )
    const answer = lookUpListingAlbumCredits(entries, lookup)
    await vi.advanceTimersByTimeAsync(LISTING_ALBUM_CREDIT_TIMEOUT_MS - 1)
    let settled = false
    void answer.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect((await answer).size).toBe(0)
    expect(lookup).toHaveBeenCalledTimes(1)
  })
})

describe('alignListingArtists', () => {
  const ondine = person(1, 'Ondine Vale')
  const corwin = person(2, 'Corwin Ash')

  it('aligns names by key in any order, against the credited name too', () => {
    const credited = { ...person(3, 'Pell Marrow'), creditedAs: 'P. Marrow' }
    expect(
      alignListingArtists(
        ['corwin ash', 'The Ondine Vale', 'P. Marrow'],
        [ondine, credited, corwin],
      ),
    ).toEqual([corwin, ondine, credited])
  })

  it('pairs the one name and the one artist left over', () => {
    expect(
      alignListingArtists(['Ondine Vale', 'C. A.'], [ondine, corwin]),
    ).toEqual([ondine, corwin])
    expect(alignListingArtists(['Someone Else'], [ondine])).toEqual([ondine])
  })

  it('leaves names unaligned rather than guess or add an artist', () => {
    // Two names left with one artist: neither is paired.
    expect(
      alignListingArtists(['First Stranger', 'Second Stranger'], [ondine]),
    ).toEqual([undefined, undefined])
    // One name with two artists credited: the extra artist is not added.
    expect(alignListingArtists(['Ondine Vale'], [ondine, corwin])).toEqual([
      ondine,
    ])
    expect(
      alignListingArtists(['Ondine Vale', 'Ondine Vale'], [ondine]),
    ).toEqual([ondine, undefined])
    expect(alignListingArtists(['Ondine Vale'], [])).toEqual([undefined])
  })
})
