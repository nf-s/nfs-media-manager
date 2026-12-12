import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  PlaybackSyncInputSchema,
  type PlaybackSyncInput,
  type SavedPlayback,
} from '@repo/schemas/playback'
import {
  createSimilarTracksPlaybackSource,
  restorePlaybackSource,
} from './playback-source'
import { EXPLORE_TRACKS_LIMIT, SIMILAR_TRACKS_LIMIT } from '@repo/schemas/tidal'
import {
  releasePlaybackSession,
  syncPlaybackSession,
  type PlaybackSessionRecord,
} from '../../server/src/services/playback-session'
import { createPlaybackEngine } from './playback-engine'
import type { PlayableItem } from './playback'
import {
  createPlaybackSync,
  createSessionApi,
  type SessionApi,
} from './playback-sync'
import { createPlayerApi } from './spotify-player-api'

function track(id: string): PlayableItem {
  return {
    kind: 'track',
    uri: `spotify:track:${id}`,
    title: `Fixture ${id}`,
    artist: 'Fixture artist',
    albumId: null,
    albumTitle: 'Fixture album',
    artworkUrl: null,
    trackCount: 1,
  }
}

const current = track('current')
const first = track('first')
const second = track('second')
const third = track('third')

function fixture(t: TestContext, source: SavedPlayback['source'] = null) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state: SavedPlayback = {
    version: 1,
    connectRun: 'fixture-run',
    savedAt: 0,
    queue: [first, second, third].map((item, index) => ({
      key: `queue-${index + 1}`,
      item,
    })),
    sequence: 3,
    current,
    currentFromSource: false,
    session: {
      item: current,
      sent: [current],
      index: 0,
      anchorUri: current.uri,
    },
    snapshot: null,
    shuffle: false,
    target: {
      kind: 'spotify',
      device: {
        id: 'fixture-device',
        name: 'Fixture phone',
        type: 'smartphone',
        volume: null,
      },
      browser: null,
    },
    source,
  }
  let record: PlaybackSessionRecord = { revision: 1, state, driver: null }
  let delay: Promise<void> | undefined
  let visible = true
  const writes: PlaybackSyncInput[] = []
  const keepaliveWrites: (boolean | undefined)[] = []
  const api: SessionApi = {
    async sync(input, keepalive) {
      if (input.state !== undefined) {
        writes.push(structuredClone(input))
        keepaliveWrites.push(keepalive)
      }
      const waiting = delay
      delay = undefined
      await waiting
      const next = syncPlaybackSession(record, input, 0)
      record = next.stored
      return next.result
    },
    async leaveConnect() {
      throw new Error('Unexpected call to leave the queue')
    },
    release(input) {
      record = releasePlaybackSession(record, input, 0).stored
    },
  }
  const token = async () => 'fixture-token'
  const engine = createPlaybackEngine({
    api: createPlayerApi(
      token,
      async () => new Response(null, { status: 204 }),
    ),
    token,
    loadSdk: async () => {
      throw new Error('Unexpected browser playback')
    },
    playerName: 'Fixture browser',
    initialVolume: 0.5,
    now: () => 0,
    serverConnect: true,
    visible: () => visible,
    restoreSource: (saved) => ({ ...saved, load: async () => [] }),
  })
  const sync = createPlaybackSync({
    engine,
    api,
    clientId: 'fixture-client',
    clientName: 'Fixture browser',
    now: () => 0,
    visible: () => visible,
  })
  t.after(() => {
    sync.dispose()
    engine.dispose()
  })
  sync.start()
  return {
    sync,
    writes,
    keepaliveWrites,
    get record() {
      return record
    },
    advance(state: SavedPlayback) {
      record = { ...record, revision: record.revision + 1, state }
    },
    hold() {
      let resume = () => {}
      delay = new Promise<void>((resolve) => {
        resume = resolve
      })
      return resume
    },
    hide() {
      visible = false
      sync.hide()
    },
  }
}

function settle() {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

test('an Explore radio session saves and restores more than one provider list', async (t) => {
  const { state } = fixture(t).record
  assert.ok(state)
  for (const length of [SIMILAR_TRACKS_LIMIT + 1, EXPLORE_TRACKS_LIMIT]) {
    const tracks = Array.from({ length }, (_, index) =>
      track(String(index + 1).padStart(22, '0')),
    )
    const source = createSimilarTracksPlaybackSource('seed', tracks, 0, {
      name: 'Explore',
      href: '/tracks/seed?tab=similar&similarSource=explore',
    })
    const input = PlaybackSyncInputSchema.parse({
      clientId: 'fixture-client',
      clientName: 'Fixture browser',
      revision: 1,
      claim: false,
      state: {
        ...state,
        source: {
          ...source,
          remaining: [[1, length]],
          played: ['0:0'],
          skipped: [],
          exhausted: [],
          upcoming: [],
          history: [],
        },
      },
    })
    assert.ok(Buffer.byteLength(JSON.stringify(input)) < 2 * 1024 * 1024)
    const saved = input.state?.source
    assert.ok(saved)
    const restored = restorePlaybackSource('http://localhost', saved)
    assert.deepEqual(await restored.load(250), [tracks[250]])
    assert.deepEqual(await restored.load(length - 1), [tracks.at(-1)])
  }
})

test('a Connect queue edit starts its save before the browser can suspend timers', async (t) => {
  const { sync, writes, keepaliveWrites } = fixture(t)
  await settle()
  sync.moveInQueue(2, 0)
  assert.deepEqual(
    writes[0]?.state?.queue.map(({ item }) => item.uri),
    [third.uri, first.uri, second.uri],
  )
  assert.deepEqual(keepaliveWrites, [true])
})

test('Connect saves drain after a stale response while hidden', async (t) => {
  const page = fixture(t)
  await settle()
  const accept = page.hold()
  page.sync.moveInQueue(2, 0)
  assert.equal(page.writes.length, 1)
  page.sync.removeFromQueue('queue-2')
  page.sync.toggleShuffle()
  page.hide()
  const before = page.record.state
  assert.ok(before)
  const target: SavedPlayback['target'] = {
    kind: 'spotify',
    device: {
      id: 'fixture-other-phone',
      name: 'Fixture second phone',
      type: 'smartphone',
      volume: null,
    },
    browser: null,
  }
  page.advance({
    ...before,
    target,
    current: first,
    queue: before.queue.slice(1),
  })
  accept()
  await settle()
  assert.equal(page.writes.length, 2)
  assert.equal(page.record.state?.current?.uri, first.uri)
  assert.deepEqual(
    page.record.state?.queue.map(({ item }) => item.uri),
    [third.uri],
  )
  assert.equal(page.record.state?.shuffle, true)
  assert.deepEqual(page.record.state?.target, target)
  assert.equal(page.sync.getState().queueSync, 'saved')
})

test('source reorder and removal are saved while hidden after the device consumes an entry', async (t) => {
  const sourceTracks = ['source-a', 'source-b', 'source-c', 'source-d'].map(
    track,
  )
  const source: NonNullable<SavedPlayback['source']> = {
    descriptor: { type: 'browse', collection: 'tracks', params: '' },
    label: 'Tracks',
    href: '/tracks',
    length: sourceTracks.length,
    startIndex: 0,
    kind: 'list',
    remaining: [],
    upcoming: sourceTracks.map((item, index) => ({ item, index, position: 0 })),
    played: [],
    skipped: [],
    exhausted: [],
    history: [],
  }
  const page = fixture(t, source)
  await settle()
  const accept = page.hold()
  page.sync.moveUpcoming(3, 0)
  page.sync.removeUpcoming('1:0')
  page.hide()
  const before = page.record.state
  assert.ok(before)
  page.advance({
    ...before,
    source: {
      ...source,
      played: ['0:0'],
      upcoming: source.upcoming.slice(1),
    },
  })
  accept()
  await settle()
  assert.deepEqual(
    page.record.state?.source?.upcoming.map(({ index }) => index),
    [3, 2],
  )
  assert.deepEqual(page.record.state?.source?.played, ['0:0', '1:0'])
  assert.equal(page.sync.getState().queueSync, 'saved')
})

test('closing during a Connect save gives up the updated revision and saves subsequent edits', async (t) => {
  const page = fixture(t)
  await settle()
  const accept = page.hold()
  page.sync.moveInQueue(2, 0)
  page.sync.removeFromQueue('queue-2')
  assert.equal(page.sync.close(), true)
  accept()
  await settle()
  assert.equal(page.record.driver, null)
  assert.deepEqual(
    page.record.state?.queue.map(({ item }) => item.uri),
    [third.uri, first.uri],
  )
})

test('a Connect save uses keepalive only when the encoded request fits', async (t) => {
  const page = fixture(t)
  await settle()
  const keepalive: (boolean | undefined)[] = []
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: string, init?: RequestInit) => {
      keepalive.push(init?.keepalive)
      return Response.json({
        statusCode: 200,
        message: 'Saved',
        data: {
          revision: 2,
          role: 'driver',
          driver: null,
          changed: false,
          state: null,
        },
      })
    },
  )
  const api = createSessionApi('https://fixture.invalid')
  const input = {
    clientId: 'fixture-client',
    clientName: 'Fixture browser',
    revision: 1,
    claim: false,
  }
  const state = page.record.state
  assert.ok(state)
  await api.sync({ ...input, state }, true)
  const longTrack = { ...current, title: '界'.repeat(250) }
  const queue = Array.from({ length: 80 }, (_, index) => ({
    key: `queue-${index}`,
    item: longTrack,
  }))
  await api.sync({ ...input, state: { ...state, queue } }, true)
  assert.deepEqual(keepalive, [true, false])
})
