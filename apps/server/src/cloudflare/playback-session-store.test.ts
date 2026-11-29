import { afterEach, expect, it, vi } from 'vitest'
import type { SavedPlayback } from '@repo/schemas/playback'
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

afterEach(() => vi.restoreAllMocks())

it('restores a Connect journal larger than a single storage value after eviction', async () => {
  let now = 1000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  let alarm: number | null = null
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
  }
  const openStore = (): PlaybackSessionStore =>
    Reflect.construct(PlaybackSessionStore, [fixtureContext, {}])
  const run = 'fixture-run'
  const account = 'fixture-account'
  const state: SavedPlayback = {
    version: 1,
    connectRun: run,
    savedAt: now,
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
  const oversized: ConnectJournal = {
    ...emptyConnectJournal(),
    run,
    beganAt: now,
    context: Array.from({ length: 20 }, () => ({
      item: {
        kind: 'track',
        uri: 'spotify:track:0000000000000000000001',
        title: 'Track',
        artist: 'Artist',
        albumId: null,
        albumTitle: 'Album',
        artworkUrl: null,
        trackCount: null,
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
  const store = openStore()
  await store.sync(account, {
    clientId: 'fixture-client',
    clientName: 'Browser',
    revision: 0,
    claim: false,
    state,
  })
  await store.release(account, { clientId: 'fixture-client', revision: 1 })
  await store.alarm()
  expect(alarm).toBe(1100)
  now = 1100
  await openStore().alarm()
  expect(reconcile).toHaveBeenCalledTimes(2)
  expect(reconcile.mock.calls[1]?.[2]).toEqual(oversized)
  expect(alarm).toBeNull()
})
