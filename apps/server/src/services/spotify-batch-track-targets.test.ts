import { describe, expect, it, vi } from 'vitest'
import { spotifyTrackSearchQuery } from '@repo/schemas/spotify-track-search'

const { execute, targets } = vi.hoisted(() => ({
  execute: vi.fn(),
  targets: vi.fn(),
}))
vi.mock('@/lib/db', () => ({
  db: {
    execute,
    select: () => ({
      from: () => ({ innerJoin: () => ({ where: targets }) }),
    }),
  },
}))

import { spotifyBatchTrackTargets } from './spotify-track-search'

const first = 'A'.repeat(22)
const second = 'B'.repeat(22)
const artist = 'Fixture Artist'
const title = 'Fixture Title'
function job(trackId: string) {
  return {
    id: `job-${trackId}`,
    options: {
      trackId,
      groupKey: `group-${trackId}`,
      trackTitle: title,
      trackArtists: [artist],
      query: spotifyTrackSearchQuery(title, artist),
    },
  }
}

describe('Spotify batch track targets', () => {
  it('reads eligible stored keys and current subjects once for the selection', async () => {
    const keys = { override: null, accepted: [first], rejected: [] }
    const rows = [
      { ...keys, id: 'conflict', accepted: [first, second] },
      { ...keys, id: 'rejected', rejected: [first] },
      { ...keys, id: 'changed' },
      { ...keys, id: 'override', override: second },
      { ...keys, id: 'invalid', override: 'invalid' },
      { ...keys, id: 'missing', accepted: [] },
      { ...keys, id: 'direct' },
    ]
    execute.mockResolvedValueOnce({ rows })
    targets.mockResolvedValueOnce(
      rows.map(({ id }) => ({
        trackId: id,
        title,
        artists: id === 'changed' ? [artist, 'New Credit'] : [artist],
        durationSec: null,
        sourceLabel: 'lastfm',
      })),
    )
    const jobs = [...rows.map(({ id }) => job(id)), job('covered')]
    expect(await spotifyBatchTrackTargets(jobs)).toEqual(
      new Map([
        ['job-override', second],
        ['job-direct', first],
      ]),
    )
    expect(execute).toHaveBeenCalledTimes(1)
    expect(targets).toHaveBeenCalledTimes(1)
  })

  it('leaves manual searches, Sonovault steps and malformed jobs alone', async () => {
    const { options } = job('manual')
    expect(
      await spotifyBatchTrackTargets([
        { id: 'review', options: { ...options, reviewOnly: true } },
        {
          id: 'step',
          options: {
            ...options,
            spotifyTrackId: first,
            sonovaultTrackId: 'step',
          },
        },
        { id: 'invalid', options: {} },
      ]),
    ).toEqual(new Map())
  })
})
