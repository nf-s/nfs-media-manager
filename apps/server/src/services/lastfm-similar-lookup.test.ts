import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MusicBrainzLocalRecordingLookupRequestSchema,
  type MusicBrainzLocalRecordingIdentifiers,
  type MusicBrainzLocalRecordingLookupInput,
  type MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import type { SpotifyTrackSearchCandidate } from '@repo/schemas/spotify-track-search'

const { lookup } = vi.hoisted(() => ({
  lookup:
    vi.fn<
      (
        inputs: readonly MusicBrainzLocalRecordingLookupInput[],
        options: { timeoutMs?: number },
      ) => Promise<MusicBrainzLocalRecordingLookupResult>
    >(),
}))
vi.mock('@/services/musicbrainz-local/lookup', () => ({
  lookupMusicBrainzLocalRecordings: lookup,
}))

import {
  chooseLastfmRecording,
  chooseLastfmSpotifyCandidate,
  lookupLastfmRecordings,
} from './lastfm-similar-lookup'

const mbid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function recording(
  n: number,
  facts: Partial<MusicBrainzLocalRecordingIdentifiers> = {},
): MusicBrainzLocalRecordingIdentifiers {
  return {
    mbid: mbid(n),
    method: 'name',
    lengthMs: 200_000,
    isrcs: [],
    spotifyTrackIds: [],
    tidalTrackIds: [],
    ...facts,
  }
}
const coded = (
  n: number,
  facts: Partial<MusicBrainzLocalRecordingIdentifiers> = {},
) => recording(n, { isrcs: [`QZFX2600000${n}`], ...facts })
const answer = (
  recordings: MusicBrainzLocalRecordingIdentifiers[],
  truncated = false,
) => ({ key: '0', outcome: 'matched' as const, truncated, recordings })
const chosen = (choice: ReturnType<typeof chooseLastfmRecording>) =>
  choice.status === 'matched' ? choice.recording.mbid : choice.status

describe('chooseLastfmRecording', () => {
  it('takes the recording its MBID found, or a coded name match of the same length', () => {
    const own = recording(1, { method: 'mbid', lengthMs: 200_000 })
    expect(
      chosen(
        chooseLastfmRecording(answer([coded(1, { method: 'track' })]), null),
      ),
    ).toBe(mbid(1))
    expect(
      chosen(
        chooseLastfmRecording(
          answer([own, coded(2, { lengthMs: 202_900 })]),
          null,
        ),
      ),
    ).toBe(mbid(2))
    // Lengths 3.1 s apart are another recording's.
    expect(
      chosen(
        chooseLastfmRecording(
          answer([own, coded(2, { lengthMs: 203_100 })]),
          null,
        ),
      ),
    ).toBe(mbid(1))
    expect(
      chosen(
        chooseLastfmRecording(
          answer([{ ...own, lengthMs: null }, coded(2)]),
          200,
        ),
      ),
    ).toBe(mbid(1))
  })

  it('accepts one name match whatever Last.fm says its duration is', () => {
    expect(chosen(chooseLastfmRecording(answer([coded(3)]), 999))).toBe(mbid(3))
  })

  it('accepts several name matches only when the list is whole and their lengths agree', () => {
    const agreeing = [recording(4), coded(5, { lengthMs: 202_000 })]
    expect(chosen(chooseLastfmRecording(answer(agreeing), null))).toBe(mbid(5))
    // Truncated: an unlisted recording may differ.
    expect(chosen(chooseLastfmRecording(answer(agreeing, true), null))).toBe(
      'ambiguous',
    )
    // A length unknown.
    expect(
      chosen(
        chooseLastfmRecording(
          answer([coded(4, { lengthMs: null }), coded(5)]),
          null,
        ),
      ),
    ).toBe('ambiguous')
    // Lengths apart, and no Last.fm duration to settle it.
    expect(
      chosen(
        chooseLastfmRecording(
          answer([coded(4), coded(5, { lengthMs: 300_000 })]),
          null,
        ),
      ),
    ).toBe('ambiguous')
  })

  it('lets Last.fm’s duration settle several name matches when those near it agree', () => {
    const apart = [
      coded(6, { lengthMs: 180_000 }),
      coded(7, { lengthMs: 300_000 }),
    ]
    expect(chosen(chooseLastfmRecording(answer(apart), 301))).toBe(mbid(7))
    expect(chosen(chooseLastfmRecording(answer(apart, true), 181))).toBe(
      mbid(6),
    )
    // Near it but not near each other.
    expect(
      chosen(
        chooseLastfmRecording(
          answer([
            coded(6, { lengthMs: 298_000 }),
            coded(7, { lengthMs: 302_000 }),
          ]),
          300,
        ),
      ),
    ).toBe('ambiguous')
    // None near it.
    expect(chosen(chooseLastfmRecording(answer(apart), 240))).toBe('ambiguous')
  })

  it('keeps unmatched and skipped answers', () => {
    expect(
      chooseLastfmRecording(
        { key: '0', outcome: 'skipped', truncated: false, recordings: [] },
        null,
      ),
    ).toEqual({ status: 'skipped' })
    expect(
      chooseLastfmRecording(
        { key: '0', outcome: 'unmatched', truncated: false, recordings: [] },
        null,
      ),
    ).toEqual({ status: 'unmatched' })
  })
})

describe('lookupLastfmRecordings', () => {
  beforeEach(() => {
    lookup.mockReset()
    // Validates as the real lookup does: one invalid entry throws for all.
    lookup.mockImplementation(async (inputs, options) => {
      const request = MusicBrainzLocalRecordingLookupRequestSchema.parse({
        inputs,
        timeoutMs: options.timeoutMs,
      })
      return {
        status: 'ok',
        exportName: 'fixture',
        elapsedMs: 1,
        results: request.inputs.map(({ key }) => ({
          key,
          outcome: 'matched',
          truncated: false,
          recordings: [
            coded(Number(key), {
              method: 'mbid',
              lengthMs: 201_400,
              spotifyTrackIds: ['4uLU6hMCjMI75M1A2tKUQC'],
            }),
          ],
        })),
      }
    })
  })

  it('never throws for malformed names or invalid MBIDs', async () => {
    const outcomes = await lookupLastfmRecordings(
      [
        { title: 'Plain', artists: ['Artist'], durationSec: null },
        // Over-long and blank names, and an MBID that is not one.
        { title: 'x'.repeat(2500), artists: ['Artist'], durationSec: null },
        { title: '   ', artists: [' '], durationSec: null, mbid: mbid(9) },
        { title: 'Song', artists: [], durationSec: null },
        { title: 'Song', artists: ['A'], durationSec: null, mbid: 'not-an-id' },
      ],
      2500,
      new Date('2026-12-01T00:00:00Z'),
    )
    const [inputs, options] = lookup.mock.calls[0] ?? []
    expect(options).toEqual({ timeoutMs: 2500 })
    expect(inputs).toEqual([
      { key: '0', artist: 'Artist', title: 'Plain' },
      { key: '2', mbid: mbid(9) },
      { key: '4', artist: 'A', title: 'Song' },
    ])
    expect([...outcomes.keys()]).toEqual([0, 2, 4])
    expect(outcomes.get(0)).toEqual({
      status: 'matched',
      at: '2026-12-01T00:00:00.000Z',
      recordingMbid: mbid(0),
      method: 'mbid',
      lengthMs: 201_400,
      isrc: 'QZFX26000000',
      spotifyTrackId: '4uLU6hMCjMI75M1A2tKUQC',
    })
  })

  it('answers unavailable when the lookup cannot be made or fails', async () => {
    lookup.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'not-configured',
      retryAfterMs: null,
    })
    const targets = [{ title: 'Song', artists: ['A'], durationSec: null }]
    expect(await lookupLastfmRecordings(targets, 2500)).toEqual(
      new Map([
        [
          0,
          {
            status: 'unavailable',
            at: expect.any(String),
            reason: 'not-configured',
          },
        ],
      ]),
    )
    lookup.mockRejectedValueOnce(new Error('boom'))
    expect((await lookupLastfmRecordings(targets, 2500)).get(0)).toMatchObject({
      status: 'unavailable',
      reason: 'error',
    })
    lookup.mockClear()
    expect(await lookupLastfmRecordings([], 2500)).toEqual(new Map())
    expect(lookup).not.toHaveBeenCalled()
  })
})

describe('chooseLastfmSpotifyCandidate', () => {
  const candidate = (
    n: number,
    facts: Partial<SpotifyTrackSearchCandidate> = {},
  ): SpotifyTrackSearchCandidate => {
    const spotifyTrackId = `fixturespotify${String(n).padStart(8, '0')}`
    return {
      spotifyTrackId,
      title: 'Harbour Lights',
      artists: ['Fixture Band'],
      artistCredits: [],
      albumName: `Release ${n}`,
      spotifyAlbumId: null,
      durationSec: 240,
      isrc: null,
      artworkUrl: null,
      spotifyUrl: `https://open.spotify.com/track/${spotifyTrackId}`,
      ...facts,
    }
  }
  const suggestion = { title: 'Harbour Lights', artists: ['Fixture Band'] }

  it('links the single compatible result, never on duration alone', () => {
    expect(
      chooseLastfmSpotifyCandidate(
        suggestion,
        [
          candidate(1, { durationSec: 400 }),
          candidate(2, { artists: ['Other Band'] }),
          candidate(3, { title: 'Harbour Lights (Live)' }),
        ],
        240,
      )?.spotifyTrackId,
    ).toBe('fixturespotify00000001')
  })

  it('settles several compatible results only by one duration within three seconds', () => {
    const several = [
      candidate(1, { durationSec: 240 }),
      candidate(2, { durationSec: 300 }),
    ]
    expect(
      chooseLastfmSpotifyCandidate(suggestion, several, 298)?.spotifyTrackId,
    ).toBe('fixturespotify00000002')
    expect(chooseLastfmSpotifyCandidate(suggestion, several, 270)).toBeNull()
    expect(chooseLastfmSpotifyCandidate(suggestion, several, null)).toBeNull()
    expect(
      chooseLastfmSpotifyCandidate(
        suggestion,
        [candidate(1), candidate(2, { durationSec: 241 })],
        240,
      ),
    ).toBeNull()
  })

  it('links a remaster or original mix as the same recording', () => {
    expect(
      chooseLastfmSpotifyCandidate(
        suggestion,
        [candidate(1, { title: 'Harbour Lights - 2011 Remaster' })],
        null,
      )?.spotifyTrackId,
    ).toBe('fixturespotify00000001')
  })
})
