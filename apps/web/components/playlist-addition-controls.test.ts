import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  checkTrackPlaylistAddition,
  requestTrackPlaylistAddition,
  type TrackPlayback,
} from './playlist-addition-controls'

const apiBaseUrl = 'http://localhost:4001'

/** Answers the check and the addition, and records each request. */
function mockApi(t: TestContext) {
  const requests: Array<{ url: URL; method?: string; body: unknown }> = []
  t.mock.method(
    globalThis,
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      requests.push({
        url,
        method: init?.method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      })
      return Response.json({
        statusCode: 200,
        message: 'OK',
        data: url.pathname.endsWith('/check')
          ? { total: 1, present: 0, sample: [] }
          : {
              trackId: 'track-1',
              resolvedTrackId: null,
              playlistId: 'p1',
              job: {
                jobId: 'job-1',
                status: 'queued',
                errorMessage: null,
                finishedAt: null,
              },
            },
      })
    },
  )
  return requests
}

test('a track’s Spotify playlist check and addition send the recording it plays and its Similar row', async (t) => {
  const requests = mockApi(t)
  const playback: TrackPlayback = {
    spotifyTrackId: '0000000000000000000201',
    similar: { source: 'lastfm', seedId: 'seed-1', key: 'synthetic duo/dawn' },
  }
  await checkTrackPlaylistAddition(apiBaseUrl, 'track-1', 'p1', playback)
  await requestTrackPlaylistAddition(apiBaseUrl, 'track-1', 'p1', playback)

  const [check, add] = requests
  assert.ok(check && add)
  assert.equal(
    check.url.pathname,
    '/api/v1/tracks/track-1/playlist-additions/check',
  )
  assert.deepEqual(Object.fromEntries(check.url.searchParams), {
    playlistId: 'p1',
    spotifyTrackId: '0000000000000000000201',
    similarSource: 'lastfm',
    similarSeedId: 'seed-1',
    similarKey: 'synthetic duo/dawn',
  })
  assert.equal(add.url.pathname, '/api/v1/tracks/track-1/playlist-additions')
  assert.equal(add.method, 'POST')
  assert.deepEqual(add.body, { playlistId: 'p1', ...playback })
})

test('a track’s Spotify playlist addition without a recording or Similar row sends neither', async (t) => {
  const requests = mockApi(t)
  const entry = { playlistEntryKey: 'entry-1' }
  await checkTrackPlaylistAddition(apiBaseUrl, 'track-1', 'p1', entry)
  await requestTrackPlaylistAddition(apiBaseUrl, 'track-1', 'p1', entry)

  const [check, add] = requests
  assert.ok(check && add)
  assert.deepEqual(Object.fromEntries(check.url.searchParams), {
    playlistId: 'p1',
    playlistEntryKey: 'entry-1',
  })
  assert.deepEqual(add.body, { playlistId: 'p1', playlistEntryKey: 'entry-1' })
})
