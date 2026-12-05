import { describe, expect, it, vi } from 'vitest'
import type { AlbumDetail } from '@repo/schemas/media'
import type { PlayableItem, SavedSource } from '@repo/schemas/playback'
import { TrackListItemSchema } from '@repo/schemas/tracks'
import { getAlbumDetail, listAlbumBrowsePage } from '../media'
import { refillConnectSource } from '../spotify-connect-source'

vi.mock('../library-playlists', () => ({ listLibraryPlaylistEntries: vi.fn() }))
vi.mock('../media', () => ({
  getAlbumDetail: vi.fn(),
  listAlbumBrowsePage: vi.fn(),
}))
vi.mock('../tracks', () => ({
  getPlaylistDetail: vi.fn(),
  listTrackBrowsePage: vi.fn(),
  listTracksAtPositions: vi.fn(),
}))

const tracks = Array.from(
  { length: 80 },
  (_, i): PlayableItem => ({
    kind: 'track',
    uri: 'spotify:track:' + String(i).padStart(22, '0'),
    title: String(i),
    artist: '',
    albumTitle: '',
    albumId: null,
    trackCount: 1,
    artworkUrl: null,
  }),
)

function source(
  descriptor: SavedSource['descriptor'],
  length: number,
): SavedSource {
  return {
    descriptor,
    label: 'Test',
    href: '/tracks',
    length,
    startIndex: 0,
    kind: 'list',
    played: [],
    skipped: [],
    exhausted: [],
    history: [],
    upcoming: [],
    remaining: [[0, length]],
  }
}

describe('Connect source refill without a browser', () => {
  it('refills grouped Albums Browse with one playable album per row', async () => {
    const album: AlbumDetail = {
      id: 'fixture-album',
      mediaType: 'album',
      slug: 'fixture-album',
      title: 'Fixture album',
      originalTitle: null,
      summary: null,
      artworkUrl: null,
      releaseDate: null,
      sourceLabel: null,
      metadata: null,
      tags: [],
      credits: [],
      links: [],
      providerReferences: [],
      playlists: [],
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
      artistTags: [],
      dateAdded: null,
      durationSec: null,
      spotifyUrl: `https://open.spotify.com/album/${'A'.repeat(22)}`,
      trackCount: 2,
      tracks: [1, 2].map((position) => ({
        position,
        track: TrackListItemSchema.parse({
          id: `fixture-track-${position}`,
          mediaType: 'track',
          title: `Track ${position}`,
          artworkUrl: null,
          releaseDate: null,
          artists: [],
          albumName: 'Fixture album',
          album: null,
          albumLinkStrategy: null,
          albumTags: [],
          playlists: [],
          durationSec: null,
          dateAdded: null,
          spotifyTrackId: String(position).padStart(22, '0'),
          spotifyMatch: 'album-track-list',
          spotifyUrl: null,
          isrc: null,
          scrobbles: 0,
          lastListenedAt: null,
        }),
      })),
    }
    vi.mocked(getAlbumDetail).mockResolvedValue(album)
    vi.mocked(listAlbumBrowsePage).mockResolvedValue({
      items: [album],
      page: 1,
      size: 100,
      hasMore: false,
    })
    const descriptor = {
      type: 'browse',
      collection: 'albums',
      params: '',
    } satisfies SavedSource['descriptor']
    const grouped = await refillConnectSource(
      source({ ...descriptor, groupAlbums: true }, 1),
      false,
    )
    expect(grouped.upcoming).toEqual([
      {
        index: 0,
        position: 0,
        item: expect.objectContaining({
          kind: 'album',
          uri: `spotify:album:${'A'.repeat(22)}`,
        }),
      },
    ])
    const legacy = await refillConnectSource(source(descriptor, 1), false)
    expect(legacy.upcoming.map(({ item }) => item.kind)).toEqual([
      'track',
      'track',
    ])
  })

  it('continues beyond the original album preview, preserving edits and individual occurrences', async () => {
    const saved = source({ type: 'album', tracks }, 1)
    saved.played = Array.from({ length: 29 }, (_, position) => `0:${position}`)
    saved.skipped = ['0:30']
    const queued = tracks.at(31)
    if (!queued) throw new Error('Missing album track fixture')
    saved.upcoming = [{ index: 0, position: 31, item: queued }]
    const next = await refillConnectSource(saved, false)
    expect(next.upcoming.map(({ position }) => position)).toEqual([
      31,
      29,
      ...Array.from({ length: 28 }, (_, i) => 32 + i),
    ])
    expect(await refillConnectSource(next, false)).toBe(next)
    const exhausted = await refillConnectSource(
      { ...next, upcoming: [], played: tracks.map((_, i) => `0:${i}`) },
      false,
    )
    expect(exhausted.remaining).toEqual([])
    expect(exhausted.exhausted).toEqual([0])
  })

  it('uses only the remaining recommendation rows and preserves shuffled track identities', async () => {
    const saved = source(
      { type: 'similar-tracks', itemId: 'track', tracks: tracks.slice(0, 10) },
      10,
    )
    saved.remaining = [
      [2, 4],
      [7, 10],
    ]
    const next = await refillConnectSource(saved, true)
    expect(
      next.upcoming.map(({ index }) => index).sort((a, b) => a - b),
    ).toEqual([2, 3, 7, 8, 9])
    expect(
      next.upcoming.every(({ index, item }) => tracks[index]?.uri === item.uri),
    ).toBe(true)
  })
})
