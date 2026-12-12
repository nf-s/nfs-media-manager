import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  requestTrackPlaylistAddition,
  type TrackPlayback,
} from './playlist-addition-controls'

const apiBaseUrl = 'http://localhost:4001'

/** Records requests and returns a pending addition. */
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
        data: {
          outcome: 'added',
          added: 1,
          skipped: 0,
          repeated: 0,
          batchId: 'batch-1',
        },
      })
    },
  )
  return requests
}

test('a track’s Spotify playlist addition sends the recording it plays and its Similar row', async (t) => {
  const requests = mockApi(t)
  const playback: TrackPlayback = {
    spotifyTrackId: '0000000000000000000201',
    similar: { source: 'lastfm', seedId: 'seed-1', key: 'synthetic duo/dawn' },
  }
  await requestTrackPlaylistAddition(apiBaseUrl, 'track-1', 'p1', playback)

  assert.equal(requests.length, 1)
  const [add] = requests
  assert.ok(add)
  assert.equal(add.url.pathname, '/api/v1/tracks/track-1/playlist-additions')
  assert.equal(add.method, 'POST')
  assert.deepEqual(add.body, { playlistId: 'p1', ...playback })
})

test('a track’s Spotify playlist addition without a recording or Similar row sends neither', async (t) => {
  const requests = mockApi(t)
  const entry = { playlistEntryKey: 'entry-1' }
  await requestTrackPlaylistAddition(
    apiBaseUrl,
    'track-1',
    'p1',
    entry,
    'again',
  )

  const [add] = requests
  assert.ok(add)
  assert.deepEqual(add.body, {
    playlistId: 'p1',
    playlistEntryKey: 'entry-1',
    duplicates: 'again',
  })
})
