import { afterEach, expect, it, vi } from 'vitest'
import type {
  PlayableItem,
  PlaybackSnapshot,
  SavedPlayback,
} from '@repo/schemas/playback'
import { PlaybackSessionStore } from './playback-session-store'
import {
  emptyConnectJournal,
  type ConnectJournal,
  type runConnectQueue,
} from '@/services/spotify-connect-queue'

const reconcile = vi.hoisted(() => vi.fn<typeof runConnectQueue>())

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(readonly ctx: object) {}
  },
}))
vi.mock('./db', () => ({
  withCloudDatabase: (run: () => Promise<unknown>) => run(),
}))
vi.mock('@/services/spotify-connect-queue', async (original) => ({
  ...(await original<typeof import('@/services/spotify-connect-queue')>()),
  runConnectQueue: reconcile,
}))

afterEach(() => {
  vi.restoreAllMocks()
  reconcile.mockReset()
})

const account = 'fixture-account'
const client = { clientId: 'fixture-client', clientName: 'Browser' }

/** One account's storage, kept while its object is evicted and reopened. */
function durableObject() {
  const clock = { now: 1000 }
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
  let alarm: number | null = null
  const pending: Promise<unknown>[] = []
  const values = new Map<string, unknown>()
  const valuesStore = {
    async get(key: string) {
      return values.get(key)
    },
    async put(key: string, value: unknown) {
      if (
        typeof value === 'string' &&
        Buffer.byteLength(value) > 2 * 1024 * 1024
      )
        throw new Error('Storage value exceeds the fixture limit')
      values.set(key, value)
    },
    async delete(key: string) {
      return values.delete(key)
    },
    async getAlarm() {
      return alarm
    },
    async setAlarm(at: number) {
      alarm = at
    },
    async deleteAlarm() {
      alarm = null
    },
  }
  const storage = {
    ...valuesStore,
    transaction<T>(run: (tx: typeof valuesStore) => Promise<T>) {
      return run(valuesStore)
    },
  }
  const fixtureContext = {
    storage,
    blockConcurrencyWhile: <T>(run: () => Promise<T>) => run(),
    waitUntil: (operation: Promise<unknown>) => pending.push(operation),
  }
  return {
    clock,
    get alarm() {
      return alarm
    },
    settleDiagnostics: () => Promise.all(pending.splice(0)),
    open: (): PlaybackSessionStore =>
      Reflect.construct(PlaybackSessionStore, [fixtureContext, {}]),
  }
}

function connectState(run: string): SavedPlayback {
  return {
    version: 1,
    connectRun: run,
    savedAt: 1000,
    queue: [],
    sequence: 0,
    current: null,
    currentFromSource: false,
    session: null,
    snapshot: null,
    shuffle: false,
    source: null,
    target: {
      kind: 'spotify',
      browser: null,
      device: {
        id: 'fixture-speaker',
        name: 'Speaker',
        type: 'Speaker',
        volume: null,
      },
    },
  }
}

function queuedTrack(title: string): PlayableItem {
  return {
    kind: 'track',
    uri: `spotify:track:${title}`,
    title,
    artist: 'Artist',
    albumId: null,
    albumTitle: 'Album',
    artworkUrl: null,
    trackCount: null,
  }
}

function playingSnapshot(item: PlayableItem, at: number): PlaybackSnapshot {
  return {
    trackUri: item.uri,
    linkedFromUri: null,
    trackName: item.title,
    artists: item.artist,
    albumName: item.albumTitle,
    albumUri: null,
    artistLinks: [],
    artworkUrl: null,
    durationMs: 120_000,
    positionMs: 1000,
    paused: false,
    contextUri: null,
    hasNext: null,
    trackNumber: null,
    discNumber: null,
    at,
  }
}

/** A run's journal after it added these tracks to Spotify's queue. */
function queuedJournal(
  run: string,
  queued: string[],
  unconfirmed?: string,
): ConnectJournal {
  const occurrence = (title: string): ConnectJournal['native'][number] => ({
    item: queuedTrack(title),
    origin: { kind: 'context' },
    last: true,
  })
  return {
    ...emptyConnectJournal(),
    run,
    native: queued.map(occurrence),
    pending: unconfirmed
      ? { occurrence: occurrence(unconfirmed), at: 1000, accepted: false }
      : null,
  }
}

it('records a saved queue edit once even when the client retries its old revision', async () => {
  const fixture = durableObject()
  const store = fixture.open()
  const state = connectState('fixture-run')
  reconcile.mockResolvedValue(30_000)
  await store.sync(account, { ...client, revision: 0, claim: false, state })
  await store.alarm()
  expect(fixture.alarm).toBe(31_000)
  fixture.clock.now = 2000
  const update = {
    ...client,
    revision: 1,
    claim: false,
    state: {
      ...state,
      queue: [{ key: 'queue-1', item: queuedTrack('Fixture track') }],
      shuffle: true,
    },
  }
  await store.sync(account, update)
  expect(fixture.alarm).toBe(2000)
  await store.sync(account, update)
  await fixture.settleDiagnostics()
  expect((await fixture.open().readDiagnostics()).events).toMatchObject([
    {
      stage: 'connect',
      reason: 'state-accepted',
      revision: 2,
      queued: 1,
      shuffle: true,
      changes: ['queue', 'shuffle'],
    },
  ])
})

it('records the observed phone handover and one transition after reopening the session', async () => {
  const fixture = durableObject()
  const store = fixture.open()
  const run = 'fixture-run'
  const first = queuedTrack('First')
  const second = queuedTrack('Second')
  const state: SavedPlayback = {
    ...connectState(run),
    current: first,
    snapshot: playingSnapshot(first, fixture.clock.now),
    target: {
      kind: 'spotify',
      browser: client.clientId,
      device: {
        id: 'fixture-browser',
        name: 'Browser',
        type: 'Computer',
        volume: null,
      },
    },
  }
  const phone: SavedPlayback['target'] = {
    kind: 'spotify',
    browser: null,
    device: {
      id: 'fixture-phone',
      name: 'Phone',
      type: 'Smartphone',
      volume: null,
    },
  }
  reconcile
    .mockImplementationOnce(async (_account, saved, _journal, commit) => {
      const journal = queuedJournal(run, [first.title, second.title])
      journal.current = journal.native.shift() ?? null
      expect(await commit(saved, journal)).toBe(true)
      return 1000
    })
    .mockImplementationOnce(async (_account, saved, journal, commit) => {
      const moved = { ...saved, target: phone }
      expect(await commit(moved, journal)).toBe(true)
      const next = {
        ...moved,
        current: second,
        snapshot: playingSnapshot(second, fixture.clock.now),
      }
      const [current, ...native] = journal.native
      const advanced = { ...journal, current: current ?? null, native }
      expect(await commit(next, advanced)).toBe(true)
      expect(
        await commit(
          { ...next, snapshot: playingSnapshot(second, fixture.clock.now + 1) },
          advanced,
        ),
      ).toBe(true)
      return null
    })
  await store.sync(account, { ...client, revision: 0, claim: false, state })
  await store.alarm()
  await fixture.settleDiagnostics()
  fixture.clock.now = 2000
  await fixture.open().alarm()
  await fixture.settleDiagnostics()
  const { events } = await fixture.open().readDiagnostics()
  expect(events).toMatchObject([
    {
      reason: 'device-confirmed',
      target: 'local',
      deviceType: 'computer',
      revision: 1,
    },
    {
      reason: 'device-confirmed',
      fromTarget: 'local',
      target: 'spotify',
      fromDeviceType: 'computer',
      deviceType: 'phone',
      revision: 2,
    },
    {
      reason: 'track-transition',
      target: 'spotify',
      deviceType: 'phone',
      revision: 3,
      trackOrigin: 'context',
    },
  ])
  expect(JSON.stringify(events)).not.toMatch(
    /Fixture|fixture-|spotify:track:|First|Second/,
  )
})

it('restores a Connect journal larger than a single storage value after eviction', async () => {
  const fixture = durableObject()
  const run = 'fixture-run'
  const state = connectState(run)
  const oversized: ConnectJournal = {
    ...emptyConnectJournal(),
    run,
    beganAt: fixture.clock.now,
    context: Array.from({ length: 20 }, () => ({
      item: {
        ...queuedTrack('Track'),
        uri: 'spotify:track:0000000000000000000001',
        credits: Array.from({ length: 60 }, () => ({
          id: null,
          name: 'a'.repeat(2000),
        })),
      },
      origin: { kind: 'context' },
      last: true,
    })),
  }
  expect(Buffer.byteLength(JSON.stringify(oversized))).toBeGreaterThan(
    2 * 1024 * 1024,
  )
  reconcile
    .mockImplementationOnce(async (_account, state, _journal, commit) => {
      expect(await commit(state, oversized)).toBe(true)
      return 100
    })
    .mockResolvedValue(null)
  const store = fixture.open()
  await store.sync(account, { ...client, revision: 0, claim: false, state })
  await store.release(account, { clientId: client.clientId, revision: 1 })
  await store.alarm()
  expect(fixture.alarm).toBe(1100)
  fixture.clock.now = 1100
  await fixture.open().alarm()
  expect(reconcile).toHaveBeenCalledTimes(2)
  expect(reconcile.mock.calls[1]?.[2]).toEqual(oversized)
  expect(fixture.alarm).toBeNull()
})

it('wakes a deferred Connect alarm for an expansion saved as a browser closes', async () => {
  const fixture = durableObject()
  const state = connectState('fixture-run')
  const expandedAlbum = {
    uri: `spotify:album:${'A'.repeat(22)}`,
    key: 'album-entry',
  }
  reconcile.mockResolvedValueOnce(30_000).mockResolvedValueOnce(null)
  const store = fixture.open()
  await store.sync(account, { ...client, revision: 0, claim: false, state })
  await store.alarm()
  expect(fixture.alarm).toBe(31_000)
  fixture.clock.now = 2000
  await store.release(account, {
    clientId: client.clientId,
    revision: 1,
    state: { ...state, expandedAlbum },
  })
  expect(fixture.alarm).toBe(2000)
  await fixture.open().alarm()
  expect(reconcile.mock.calls[1]?.[1].expandedAlbum).toEqual(expandedAlbum)
})

it('carries an active album and already accepted tracks to a new Spotify device', async () => {
  const fixture = durableObject()
  const run = 'fixture-run'
  const before = connectState(run)
  const journal = queuedJournal(run, ['First', 'Second'])
  journal.current = journal.native.shift() ?? null
  const album: PlayableItem = {
    ...queuedTrack('Album'),
    kind: 'album',
    uri: `spotify:album:${'A'.repeat(22)}`,
  }
  const state: SavedPlayback = {
    ...before,
    session: {
      item: album,
      albumKey: 'album-entry',
      sent: [],
      index: 0,
      anchorUri: null,
    },
  }
  reconcile
    .mockImplementationOnce(async (_account, state, _journal, commit) => {
      expect(await commit(state, journal)).toBe(true)
      return 30_000
    })
    .mockResolvedValueOnce(null)
  const store = fixture.open()
  await store.sync(account, { ...client, revision: 0, claim: false, state })
  await store.alarm()
  fixture.clock.now = 2000
  const transferRun = 'transfer-fixture'
  await store.sync(account, {
    ...client,
    revision: 1,
    claim: false,
    state: {
      ...state,
      connectRun: transferRun,
      target: {
        kind: 'spotify',
        browser: null,
        device: {
          id: 'fixture-other-speaker',
          name: 'Other speaker',
          type: 'Speaker',
          volume: null,
        },
      },
    },
  })
  await fixture.open().alarm()
  expect(reconcile.mock.calls[1]?.[2]).toEqual({
    ...journal,
    run: transferRun,
    beganAt: 2000,
  })
})

it('keeps what ended Connect queues left in Spotify’s queue until a new start takes it', async () => {
  const fixture = durableObject()
  reconcile.mockImplementation(async (_account, state, _journal, commit) => {
    const run = state.connectRun
    if (run === 'first-run')
      expect(await commit(state, queuedJournal(run, ['One', 'Two']))).toBe(true)
    if (run === 'next-run') {
      await commit(state, queuedJournal(run, ['Three'], 'Four'))
      // The server stops running this queue itself.
      expect(
        await commit(
          { ...state, connectRun: undefined, session: null },
          emptyConnectJournal(),
          'unknown-track',
        ),
      ).toBe(true)
    }
    if (run === 'third-run') await commit(state, queuedJournal(run, ['Five']))
    return null
  })
  const store = fixture.open()
  const save = (revision: number, run: string) =>
    store.sync(account, {
      ...client,
      revision,
      claim: false,
      state: connectState(run),
    })
  await save(0, 'first-run')
  await store.alarm()
  // A start the page saves replaces the first queue.
  await save(1, 'next-run')
  await store.alarm()
  await fixture.settleDiagnostics()
  expect((await store.readDiagnostics()).events).toEqual([
    expect.objectContaining({
      stage: 'connect',
      target: 'spotify',
      reason: 'unknown-track',
    }),
  ])
  await save(3, 'third-run')
  await store.alarm()
  expect(reconcile).toHaveBeenCalledTimes(3)

  const reopened = fixture.open()
  const taken = await reopened.takeConnectLeftovers({ run: 'unsaved-run' })
  expect(taken.tracks.map(({ title }) => title)).toEqual([
    'One',
    'Two',
    'Three',
    'Four',
    'Five',
  ])
  expect(taken.tracks[0]).toEqual({ uri: 'spotify:track:One', title: 'One' })
  // The running queue ended, and neither it nor the unsaved start returns.
  for (const run of ['third-run', 'unsaved-run'])
    expect(
      await reopened.sync(account, {
        ...client,
        revision: 5,
        claim: false,
        state: connectState(run),
      }),
    ).toMatchObject({ revision: 5, state: null })
  expect(await fixture.open().takeConnectLeftovers({})).toEqual({ tracks: [] })
  await fixture.open().alarm()
  expect(reconcile).toHaveBeenCalledTimes(3)
})
