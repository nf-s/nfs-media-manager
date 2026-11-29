import { describe, expect, it, vi } from 'vitest'
import type { PlayableItem, SavedSource } from '@repo/schemas/playback'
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
