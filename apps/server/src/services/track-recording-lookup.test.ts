import { describe, expect, it } from 'vitest'
import type {
  MusicBrainzLocalRecordingIdentifiers,
  MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import {
  interpretTrackRecordingLookup,
  type TrackRecordingLookupKey,
} from './track-recording-lookup'

const recording = '00000000-0000-4000-8000-000000000001'
const track = '00000000-0000-4000-8000-000000000002'
const key: TrackRecordingLookupKey = {
  recordingIds: [recording],
  trackIds: [track],
  rejected: [],
  dismissed: false,
  artist: null,
  title: 'Fixture',
}
const inputs = [
  { kind: 'recording', input: { key: 'a', mbid: recording } },
  { kind: 'track', input: { key: 'b', mbid: track } },
] satisfies Parameters<typeof interpretTrackRecordingLookup>[1]
const result = (
  method: MusicBrainzLocalRecordingIdentifiers['method'],
  mbid = recording,
) => ({
  method,
  mbid,
  isrcs: [],
  spotifyTrackIds: [],
  tidalTrackIds: [],
  lengthMs: null,
})
function answer(): Extract<
  MusicBrainzLocalRecordingLookupResult,
  { status: 'ok' }
> {
  return {
    status: 'ok',
    elapsedMs: 1,
    exportName: 'fixture',
    results: [
      {
        key: 'a',
        outcome: 'matched',
        truncated: false,
        recordings: [result('mbid')],
      },
      {
        key: 'b',
        outcome: 'matched',
        truncated: false,
        recordings: [result('track-redirect')],
      },
    ],
  }
}

describe('identifying a local recording for a library track', () => {
  it('requires typed recording and release-track IDs to agree after redirects', () => {
    const service = answer()
    expect(interpretTrackRecordingLookup(key, inputs, service)).toMatchObject({
      status: 'confirmed',
      recordings: [result('mbid')],
    })
    const row = service.results[1]
    if (!row) throw new Error('Missing fixture row')
    row.recordings = [result('mbid-redirect')]
    expect(interpretTrackRecordingLookup(key, inputs, service).status).toBe(
      'conflict',
    )
    row.recordings = [result('track', track)]
    expect(interpretTrackRecordingLookup(key, inputs, service).status).toBe(
      'conflict',
    )
    row.outcome = 'unmatched'
    row.recordings = []
    expect(interpretTrackRecordingLookup(key, inputs, service).status).toBe(
      'conflict',
    )
  })

  it('keeps skipped, truncated, rejected and offline evidence out of exact matches', () => {
    const service = answer()
    expect(
      interpretTrackRecordingLookup(
        { ...key, rejected: [recording] },
        inputs,
        service,
      ).status,
    ).toBe('conflict')
    const row = service.results[0]
    if (!row) throw new Error('Missing fixture row')
    row.truncated = true
    expect(interpretTrackRecordingLookup(key, inputs, service).status).toBe(
      'incomplete',
    )
    row.truncated = false
    row.outcome = 'skipped'
    expect(interpretTrackRecordingLookup(key, inputs, service).status).toBe(
      'incomplete',
    )
    expect(
      interpretTrackRecordingLookup(key, inputs, {
        status: 'unavailable',
        reason: 'timeout',
        retryAfterMs: 0,
      }),
    ).toMatchObject({
      status: 'unavailable',
      reason: 'timeout',
      recordings: [],
    })
  })
})
