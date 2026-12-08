import { describe, expect, it, vi } from 'vitest'
import {
  PLAYBACK_LEASE_MS,
  SavedPlaybackSchema,
  type PlaybackSyncInput,
  type SavedPlayback,
  type SharedSonosObservation,
} from '@repo/schemas/playback'
import {
  EMPTY_PLAYBACK_SESSION,
  PlaybackSessionRecordSchema,
  releasePlaybackSession,
  syncPlaybackSession,
  type PlaybackSessionRecord,
} from '@/services/playback-session'
import { createMemoryPlaybackSessions } from '@/services/playback-session-store'
import {
  emptyConnectJournal,
  type ConnectJournal,
} from '@/services/spotify-connect-queue'

function savedConnect(run: string): SavedPlayback {
  return {
    ...savedPlayback('Connect'),
    connectRun: run,
    target: {
      kind: 'spotify',
      browser: null,
      device: {
        id: 'fixture-device',
        name: 'Speaker',
        type: 'Speaker',
        volume: null,
      },
    },
  }
}

/** A run's journal after it added these tracks to Spotify's queue. */
function queuedJournal(
  run: string,
  queued: string[],
  unconfirmed?: string,
): ConnectJournal {
  const occurrence = (title: string): ConnectJournal['native'][number] => ({
    item: {
      kind: 'track',
      uri: `spotify:track:${title}`,
      title,
      artist: 'Example Artist',
      albumId: null,
      albumTitle: 'Example Album',
      artworkUrl: null,
      trackCount: null,
    },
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

const first = 'client-aaaaaaaa'
const second = 'client-bbbbbbbb'

const observation: SharedSonosObservation = {
  target: {
    kind: 'room',
    room: { id: 'fixture-group', household: 'fixture-household', name: 'Room' },
  },
  snapshot: null,
  volume: 0.4,
}

function savedPlayback(title: string): SavedPlayback {
  return SavedPlaybackSchema.parse({
    version: 1,
    savedAt: 1000,
    queue: [],
    sequence: 0,
    current: {
      kind: 'track',
      uri: 'spotify:track:fixture',
      title,
      artist: 'Example Artist',
      albumId: null,
      albumTitle: 'Example Album',
      artworkUrl: null,
      trackCount: null,
    },
    currentFromSource: false,
    session: null,
    snapshot: null,
    shuffle: false,
    target: { kind: 'spotify', device: null, browser: null },
    source: null,
  })
}

function input(
  clientId: string,
  overrides: Partial<PlaybackSyncInput> = {},
): PlaybackSyncInput {
  return {
    clientId,
    clientName: clientId === first ? 'Laptop' : 'Phone',
    revision: 0,
    claim: false,
    ...overrides,
  }
}

function held(clientId: string, expiresAt: number, revision = 3) {
  const state = savedPlayback('Stored')
  return {
    revision,
    state,
    driver: {
      clientId,
      name: clientId === first ? 'Laptop' : 'Phone',
      expiresAt,
    },
  } satisfies PlaybackSessionRecord
}

describe('syncPlaybackSession', () => {
  it('gives a free lease to the first client', () => {
    const { stored, result } = syncPlaybackSession(
      EMPTY_PLAYBACK_SESSION,
      input(first),
      1000,
    )
    expect(result).toEqual({
      revision: 0,
      role: 'driver',
      driver: { clientId: first, name: 'Laptop' },
      changed: false,
      state: null,
      sonosManaged: false,
    })
    expect(stored.driver).toEqual({
      clientId: first,
      name: 'Laptop',
      expiresAt: 1000 + PLAYBACK_LEASE_MS,
    })
    expect(PlaybackSessionRecordSchema.parse(stored)).toEqual(stored)
  })

  it('renews the lease for the client holding it', () => {
    const { stored, result } = syncPlaybackSession(
      held(first, 5000),
      input(first, { revision: 3, clientName: 'Renamed laptop' }),
      4000,
    )
    expect(result.role).toBe('driver')
    expect(stored.driver).toEqual({
      clientId: first,
      name: 'Renamed laptop',
      expiresAt: 4000 + PLAYBACK_LEASE_MS,
    })
  })

  it('keeps another client as a follower while the lease is live', () => {
    const before = held(first, 5000)
    const { stored, result } = syncPlaybackSession(
      before,
      input(second, { revision: 3, state: savedPlayback('Ignored') }),
      4000,
    )
    expect(result).toEqual({
      revision: 3,
      role: 'follower',
      driver: { clientId: first, name: 'Laptop' },
      changed: false,
      state: null,
      sonosManaged: false,
    })
    expect(stored).toEqual(before)
  })

  it('returns the stored state to a follower with an older revision', () => {
    const before = held(first, 5000)
    const { result } = syncPlaybackSession(before, input(second), 4000)
    expect(result).toMatchObject({
      role: 'follower',
      revision: 3,
      changed: true,
      state: before.state,
    })
  })

  it('lets a claim take a live lease', () => {
    const { stored, result } = syncPlaybackSession(
      held(first, 5000),
      input(second, { revision: 3, claim: true }),
      4000,
    )
    expect(result.role).toBe('driver')
    expect(result.driver).toEqual({ clientId: second, name: 'Phone' })
    expect(stored.driver?.clientId).toBe(second)
  })

  it('gives an expired lease to another client', () => {
    const { result } = syncPlaybackSession(
      held(first, 5000),
      input(second, { revision: 3 }),
      5000,
    )
    expect(result.role).toBe('driver')
    expect(result.driver).toEqual({ clientId: second, name: 'Phone' })
  })

  it('saves the driver state at the current revision', () => {
    const state = savedPlayback('New')
    const { stored, result } = syncPlaybackSession(
      held(first, 5000),
      input(first, { revision: 3, state }),
      4000,
    )
    expect(stored.revision).toBe(4)
    expect(stored.state).toEqual(state)
    expect(result).toMatchObject({
      revision: 4,
      role: 'driver',
      changed: false,
      state: null,
    })
  })

  it('saves and returns a session playing a library playlist', () => {
    const state = SavedPlaybackSchema.parse({
      ...savedPlayback('From a playlist'),
      currentFromSource: true,
      source: {
        descriptor: {
          type: 'library-playlist',
          id: 'fixture-playlist',
          library: 'tracks',
        },
        label: 'Late Shift',
        href: '/playlists/library/fixture-playlist',
        length: 52,
        startIndex: 3,
        kind: 'list',
        remaining: [[4, 52]],
        played: ['3:0'],
        skipped: [],
        exhausted: [3],
        upcoming: [],
        history: [],
      },
    })
    const { stored } = syncPlaybackSession(
      held(first, 5000),
      input(first, { revision: 3, state }),
      4000,
    )
    expect(PlaybackSessionRecordSchema.parse(stored)).toEqual(stored)
    const { result } = syncPlaybackSession(
      stored,
      input(second, { revision: 0 }),
      4500,
    )
    expect(result.state?.source?.descriptor).toEqual({
      type: 'library-playlist',
      id: 'fixture-playlist',
      library: 'tracks',
    })
    // Only playable libraries can be a source.
    expect(
      SavedPlaybackSchema.safeParse({
        ...state,
        source: {
          ...state.source,
          descriptor: {
            type: 'library-playlist',
            id: 'fixture-playlist',
            library: 'films',
          },
        },
      }).success,
    ).toBe(false)
  })

  it('rejects a stale write and returns the current state', () => {
    const before = held(first, 5000)
    const { stored, result } = syncPlaybackSession(
      before,
      input(first, { revision: 2, state: savedPlayback('Stale') }),
      4000,
    )
    expect(stored.revision).toBe(3)
    expect(stored.state).toEqual(before.state)
    expect(result).toMatchObject({
      revision: 3,
      role: 'driver',
      changed: true,
      state: before.state,
    })
  })

  it('clears the state when the driver saves null', () => {
    const { stored, result } = syncPlaybackSession(
      held(first, 5000),
      input(first, { revision: 3, state: null }),
      4000,
    )
    expect(stored).toMatchObject({ revision: 4, state: null })
    expect(result.revision).toBe(4)
  })
})

describe('releasePlaybackSession', () => {
  it('drops the lease and saves the final state for the holder', () => {
    const state = savedPlayback('Final')
    const { stored, result } = releasePlaybackSession(
      held(first, 5000),
      { clientId: first, revision: 3, state },
      4000,
    )
    expect(result).toEqual({ released: true, revision: 4 })
    expect(stored).toEqual({ revision: 4, state, driver: null })
  })

  it('drops the lease without writing a stale state', () => {
    const before = held(first, 5000)
    const { stored, result } = releasePlaybackSession(
      before,
      { clientId: first, revision: 2, state: savedPlayback('Stale') },
      4000,
    )
    expect(result).toEqual({ released: true, revision: 3 })
    expect(stored).toEqual({ ...before, driver: null })
  })

  it('changes nothing for a client not holding the lease', () => {
    const before = held(first, 5000)
    expect(
      releasePlaybackSession(
        before,
        { clientId: second, revision: 3, state: null },
        4000,
      ),
    ).toEqual({ stored: before, result: { released: false, revision: 3 } })
  })

  it('changes nothing once the lease has expired', () => {
    const before = held(first, 5000)
    expect(
      releasePlaybackSession(before, { clientId: first, revision: 3 }, 5000),
    ).toEqual({ stored: before, result: { released: false, revision: 3 } })
  })
})

describe('createMemoryPlaybackSessions', () => {
  it('records the Connect observation and the queue edit accepted on release', async () => {
    const reconcile = vi
      .fn<NonNullable<Parameters<typeof createMemoryPlaybackSessions>[1]>>()
      .mockImplementationOnce(async (_userId, state, _journal, commit) => {
        const journal = queuedJournal('fixture-run', ['First'])
        journal.current = journal.native.shift() ?? null
        expect(await commit(state, journal)).toBe(true)
        return 30_000
      })
      .mockResolvedValue(null)
    const sessions = createMemoryPlaybackSessions(() => 1000, reconcile)
    const user = 'fixture-user'
    const state = savedConnect('fixture-run')
    const started = await sessions.sync(user, input(first, { state }))
    await vi.waitFor(async () => {
      expect((await sessions.readDiagnostics(user)).events).toMatchObject([
        { reason: 'device-confirmed', revision: started.revision },
      ])
    })
    await sessions.release(user, {
      clientId: first,
      revision: started.revision,
      state: { ...state, shuffle: true },
    })
    expect((await sessions.readDiagnostics(user)).events).toMatchObject([
      { reason: 'device-confirmed', revision: started.revision },
      {
        reason: 'state-accepted',
        revision: started.revision + 1,
        shuffle: true,
        changes: ['shuffle'],
      },
    ])
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(2))
  })

  it('keeps running after the browser releases the session', async () => {
    const reconcile =
      vi.fn<NonNullable<Parameters<typeof createMemoryPlaybackSessions>[1]>>()
    reconcile
      .mockImplementationOnce(async (_userId, state, journal, commit) => {
        expect(
          await commit({ ...state, savedAt: state.savedAt + 1 }, journal),
        ).toBe(true)
        return 1
      })
      .mockResolvedValue(null)
    const sessions = createMemoryPlaybackSessions(() => 1000, reconcile)
    const user = 'fixture-user'
    const started = await sessions.sync(
      user,
      input(first, { state: savedConnect('fixture-run') }),
    )
    const released = await sessions.release(user, {
      clientId: first,
      revision: started.revision,
      state: null,
    })
    expect(released).toEqual({ released: true, revision: started.revision })
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(2))
    const restored = await sessions.sync(user, input(second))
    expect(restored.state).toMatchObject({
      connectRun: 'fixture-run',
      savedAt: 1001,
    })
  })

  it('registers a new Connect start sent with the browser’s final release', async () => {
    const reconcile = vi
      .fn<NonNullable<Parameters<typeof createMemoryPlaybackSessions>[1]>>()
      .mockResolvedValue(null)
    const sessions = createMemoryPlaybackSessions(() => 1000, reconcile)
    const user = 'fixture-user'
    const started = await sessions.sync(
      user,
      input(first, { state: savedConnect('first-run') }),
    )
    const next = savedConnect('next-run')
    const released = await sessions.release(user, {
      clientId: first,
      revision: started.revision,
      state: next,
    })
    expect(released).toEqual({ released: true, revision: started.revision + 1 })
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1))
    expect(reconcile.mock.calls[0]?.[1]).toBe(next)
  })

  it('waits for in-flight Spotify work on Leave and rejects stale snapshots', async () => {
    let finish: (() => void) | undefined
    const waitForSpotify = new Promise<void>((resolve) => {
      finish = resolve
    })
    const reconcile =
      vi.fn<NonNullable<Parameters<typeof createMemoryPlaybackSessions>[1]>>()
    const commitResults: boolean[] = []
    reconcile.mockImplementation(async (_userId, state, journal, commit) => {
      if (state.connectRun === 'next-run') return null
      commitResults.push(await commit(state, journal))
      await waitForSpotify
      commitResults.push(await commit({ ...state, savedAt: 1001 }, journal))
      return 1
    })
    const user = 'fixture-user'
    const state = savedConnect('fixture-run')
    const sessions = createMemoryPlaybackSessions(() => 1000, reconcile)
    const started = await sessions.sync(user, input(first, { state }))
    await vi.waitFor(() => expect(commitResults).toEqual([true]))
    let left = false
    const leaving = sessions
      .leaveConnect(user, { run: 'fixture-run' })
      .then(() => {
        left = true
      })
    try {
      const retired = await sessions.sync(
        user,
        input(first, { revision: started.revision + 1, state }),
      )
      expect(retired).toMatchObject({ revision: 2, changed: true, state: null })
      expect(left).toBe(false)
      expect(reconcile.mock.calls[0]?.[4]?.aborted).toBe(true)
    } finally {
      finish?.()
      await leaving
    }
    expect(commitResults).toEqual([true, false])

    await sessions.sync(
      user,
      input(first, { revision: 2, state: savedConnect('next-run') }),
    )
    await sessions.leaveConnect(user, { run: 'fixture-run' })
    const restored = await sessions.sync(user, input(second))
    expect(restored.state?.connectRun).toBe('next-run')
    await sessions.leaveConnect(user, { run: 'next-run' })
  })

  it('hands a new start what ended Connect queues left in Spotify’s queue, once', async () => {
    const reconciled: string[] = []
    const reconcile =
      vi.fn<NonNullable<Parameters<typeof createMemoryPlaybackSessions>[1]>>()
    reconcile.mockImplementation(async (_userId, state, _journal, commit) => {
      const run = state.connectRun
      if (!run) return null
      if (run === 'first-run')
        await commit(state, queuedJournal(run, ['One', 'Two']))
      if (run === 'next-run') {
        await commit(state, queuedJournal(run, ['Three'], 'Four'))
        // The server stops running this queue itself.
        await commit(
          { ...state, connectRun: undefined, session: null },
          emptyConnectJournal(),
          'unknown-track',
        )
      }
      if (run === 'third-run') await commit(state, queuedJournal(run, ['Five']))
      reconciled.push(run)
      return null
    })
    const user = 'fixture-user'
    const sessions = createMemoryPlaybackSessions(() => 1000, reconcile)
    await sessions.sync(
      user,
      input(first, { state: savedConnect('first-run') }),
    )
    await vi.waitFor(() => expect(reconciled).toEqual(['first-run']))
    // A start the page saves replaces the first queue.
    await sessions.sync(
      user,
      input(first, { revision: 1, state: savedConnect('next-run') }),
    )
    await vi.waitFor(() => expect(reconciled).toHaveLength(2))
    expect((await sessions.readDiagnostics(user)).events).toEqual([
      expect.objectContaining({
        stage: 'connect',
        target: 'spotify',
        reason: 'unknown-track',
      }),
    ])
    await sessions.sync(
      user,
      input(first, { revision: 3, state: savedConnect('third-run') }),
    )
    await vi.waitFor(() => expect(reconciled).toHaveLength(3))

    const taken = await sessions.takeConnectLeftovers(user, {
      run: 'unsaved-run',
    })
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
        await sessions.sync(
          user,
          input(first, { revision: 5, state: savedConnect(run) }),
        ),
      ).toMatchObject({ revision: 5, state: null })
    expect(await sessions.takeConnectLeftovers(user, {})).toEqual({
      tracks: [],
    })
    expect(
      await sessions.sync(
        user,
        input(first, { revision: 5, state: savedConnect('new-run') }),
      ),
    ).toMatchObject({ revision: 6, changed: false })
  })

  it('keeps one session per user', async () => {
    let now = 1000
    const sessions = createMemoryPlaybackSessions(() => now)
    const state = savedPlayback('Saved')
    expect(
      await sessions.sync('user-1', input(first, { state })),
    ).toMatchObject({ revision: 1, role: 'driver' })
    expect(await sessions.sync('user-2', input(second))).toMatchObject({
      revision: 0,
      role: 'driver',
      changed: false,
    })
    now = 2000
    expect(await sessions.sync('user-1', input(second))).toMatchObject({
      revision: 1,
      role: 'follower',
      changed: true,
      state,
    })
  })

  it('keeps a session nobody holds for hours, for the next client to carry on', async () => {
    let now = 1000
    const sessions = createMemoryPlaybackSessions(() => now)
    const state = savedPlayback('Left playing')
    await sessions.sync('user-1', input(first, { state }))
    expect(
      await sessions.release('user-1', { clientId: first, revision: 1 }),
    ).toEqual({ released: true, revision: 1 })
    now += 6 * 60 * 60 * 1000
    expect(await sessions.sync('user-1', input(second))).toEqual({
      revision: 1,
      role: 'driver',
      driver: { clientId: second, name: 'Phone' },
      changed: true,
      state,
      sonosManaged: false,
    })
  })
})

describe('shared Sonos playback', () => {
  it('shares the driver observation without changing the saved queue', async () => {
    let now = 1000
    const sessions = createMemoryPlaybackSessions(() => now)
    await sessions.sync('user-1', input(first, { sonosManaged: true }))
    await sessions.sync(
      'user-1',
      input(first, { sonosManaged: true, sonosObservation: observation }),
    )
    const follower = await sessions.sync(
      'user-1',
      input(second, {
        sonosManaged: true,
        sonosObservation: { ...observation, volume: 0.99 },
      }),
    )
    expect(follower).toMatchObject({
      role: 'follower',
      sonosObservation: observation,
      revision: 0,
      state: null,
    })
    now += 10000
    await sessions.sync('user-1', input(first, { sonosManaged: true }))
    now += 2500
    expect(
      await sessions.sync('user-1', input(second, { sonosManaged: true })),
    ).toMatchObject({ role: 'follower', sonosObservation: observation })
    await sessions.release('user-1', { clientId: first, revision: 0 })
    const promoted = await sessions.sync(
      'user-1',
      input(second, { sonosManaged: true, sonosObservation: null }),
    )
    expect(promoted).toMatchObject({
      role: 'driver',
      sonosObservation: observation,
    })
    now += PLAYBACK_LEASE_MS
    expect(
      await sessions.sync('user-1', input(first, { sonosManaged: true })),
    ).toMatchObject({ role: 'driver', sonosObservation: null })
  })

  it('coalesces room opens and accepts only the current driver reply for the pending request', async () => {
    const sessions = createMemoryPlaybackSessions(() => 1000)
    const sync = (client: string, options: Partial<PlaybackSyncInput> = {}) =>
      sessions.sync('user-1', input(client, { sonosManaged: true, ...options }))
    const roomsA = { households: [] }
    const report = {
      id: 1,
      result: { ok: true, rooms: roomsA },
    } satisfies PlaybackSyncInput['sonosRoomsReport']
    await sync(first)
    const [a, b] = await Promise.all([
      sync(second, { sonosRoomsRequest: 0 }),
      sync('client-cccccccc', { sonosRoomsRequest: 0 }),
    ])
    expect(a.sonosRooms).toEqual({ requested: 1, completed: null })
    expect(b.sonosRooms).toEqual(a.sonosRooms)
    expect(
      (await sync(second, { sonosRoomsReport: report })).sonosRooms,
    ).toEqual({ requested: 1, completed: null })
    expect(
      (await sync(first, { sonosRoomsReport: report })).sonosRooms,
    ).toEqual({ requested: 1, completed: report })
    expect((await sync(second, { sonosRoomsRequest: 0 })).sonosRooms).toEqual({
      requested: 1,
      completed: report,
    })
    expect((await sync(second, { sonosRoomsRequest: 1 })).sonosRooms).toEqual({
      requested: 2,
      completed: report,
    })
    expect(
      (await sync(first, { sonosRoomsReport: report })).sonosRooms,
    ).toEqual({ requested: 2, completed: report })
    const failed = {
      id: 2,
      result: { ok: false },
    } satisfies PlaybackSyncInput['sonosRoomsReport']
    expect(
      (await sync(first, { sonosRoomsReport: failed })).sonosRooms,
    ).toEqual({ requested: 2, completed: failed })
    expect(
      (await sync(second, { sonosRoomsSeen: 2 })).sonosRooms,
    ).toBeUndefined()
    expect((await sync(second, { sonosRoomsSeen: 1 })).sonosRooms).toEqual({
      requested: 2,
      completed: failed,
    })
  })

  it('checks a live managed lease without renewing it and preserves legacy queue control', async () => {
    let now = 1000
    const sessions = createMemoryPlaybackSessions(() => now)
    expect(await sessions.canDispatchSonos('user-1', null)).toBe(false)
    await sessions.sync('user-1', input(first, { sonosManaged: true }))
    expect(await sessions.canDispatchSonos('user-1', first)).toBe(true)
    expect(await sessions.canDispatchSonos('user-1', second)).toBe(false)
    expect(await sessions.canDispatchSonos('user-1', null)).toBe(false)
    expect(await sessions.canDispatchSonos('user-2', null)).toBe(false)
    now += PLAYBACK_LEASE_MS
    expect(await sessions.canDispatchSonos('user-1', first)).toBe(false)
    expect(await sessions.canDispatchSonos('user-1', null)).toBe(false)
    expect(
      await sessions.sync(
        'user-1',
        input(second, { state: savedPlayback('Legacy') }),
      ),
    ).toMatchObject({ role: 'driver', revision: 1, sonosManaged: true })
    expect(await sessions.canDispatchSonos('user-1', second)).toBe(false)
    expect(
      await sessions.sync('user-1', input(first, { sonosManaged: true })),
    ).toMatchObject({ role: 'driver', revision: 1, sonosManaged: true })
    expect(await sessions.canDispatchSonos('user-1', first)).toBe(true)
    expect(await sessions.canDispatchSonos('user-1', second)).toBe(false)
  })
})
