import { expect, it } from 'vitest'
import {
  findPlaylistOverlap,
  playlistDateOrder,
} from '../public-playlist-incremental'

function row(id: string, day: number) {
  return {
    recordingId: id,
    spotifyId: id,
    addedAt: new Date(Date.UTC(2025, 0, day)).toISOString(),
  }
}

const first = row('a', 10)
const tied = row('b', 10)
const older = row('a', 9)
const saved = [first, tied, older, row('c', 8)]

const identities: ('recordingId' | 'spotifyId')[] = ['recordingId', 'spotifyId']
it.each(identities)(
  'matches by %s and date, preserving repeated tracks on distinct dates',
  (identity) => {
    expect(
      findPlaylistOverlap(
        [row('a', 12), ...saved.slice(0, 3)],
        saved,
        identity,
      ),
    ).toEqual({
      kind: 'overlap',
      added: 1,
      matched: 3,
    })
  },
)

it('waits to validate the entire equal-date group at the saved head', () => {
  expect(
    findPlaylistOverlap([row('new', 12), first], saved, 'recordingId'),
  ).toEqual({ kind: 'pending' })
  expect(findPlaylistOverlap(saved.slice(0, 2), saved, 'recordingId')).toEqual({
    kind: 'pending',
  })
})

it('rejects reordered ties, new entries at the same date and ambiguous duplicates', () => {
  for (const fresh of [
    [tied, first, older],
    [row('other', 10), ...saved],
    [first, tied, row('other', 10), older],
  ])
    expect(findPlaylistOverlap(fresh, saved, 'spotifyId').kind).toBe('unsafe')
  const duplicates = [first, first, older]
  expect(findPlaylistOverlap(duplicates, duplicates, 'spotifyId').kind).toBe(
    'unsafe',
  )
})

it('does not match the same source identity added at a different time', () => {
  expect(
    findPlaylistOverlap([row('a', 12), row('a', 11)], saved, 'spotifyId'),
  ).toEqual({ kind: 'pending' })
  expect(
    findPlaylistOverlap([row('a', 11), row('a', 9)], saved, 'spotifyId').kind,
  ).toBe('unsafe')
})

it('rejects missing dates, unknown head identities and increasing dates across pages', () => {
  expect(playlistDateOrder(saved)).toBeUndefined()
  expect(playlistDateOrder([first, {}])).toMatch(/date added/)
  expect(playlistDateOrder([older, first])).toMatch(/newest first/)
  expect(findPlaylistOverlap([older, first], saved, 'spotifyId').kind).toBe(
    'unsafe',
  )
  expect(
    findPlaylistOverlap(
      [{ ...first, spotifyId: null }, ...saved.slice(1)],
      saved,
      'spotifyId',
    ).kind,
  ).toBe('unsafe')
})
