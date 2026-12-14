import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderRequestError } from '@repo/media-plugin-sdk'
import {
  SavedPlaybackSchema,
  type PlayableItem,
  type PlaybackSnapshot,
  type SavedPlayback,
  type SavedSource,
} from '@repo/schemas/playback'
import {
  connectLeftovers,
  ConnectJournalSchema,
  emptyConnectJournal,
  runConnectQueue,
  type ConnectLeaveReason,
} from '../spotify-connect-queue'
import type {
  ConnectAlbumTrack,
  SpotifyConnectTransport,
} from '../spotify-connect-transport'

const mocks = vi.hoisted(() => ({
  open: vi.fn<
    (userId: string, signal?: AbortSignal) => Promise<SpotifyConnectTransport>
  >(),
  refill:
    vi.fn<
      (
        source: NonNullable<SavedPlayback['source']>,
        shuffle: boolean,
      ) => Promise<NonNullable<SavedPlayback['source']>>
    >(),
}))

vi.mock('../spotify-connect-transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../spotify-connect-transport')>()),
  openSpotifyConnect: mocks.open,
}))
vi.mock('../spotify-connect-source', () => ({
  refillConnectSource: mocks.refill,
}))

const deviceId = 'fixture-speaker'
const albumUri = `spotify:album:${'A'.repeat(22)}`
const otherAlbumUri = `spotify:album:${'B'.repeat(22)}`

function track(number: number): PlayableItem {
  return {
    kind: 'track',
    uri: `spotify:track:${String(number).padStart(22, '0')}`,
    albumId: null,
    albumUri,
    title: `Fixture track ${number}`,
    artist: 'Fixture artist',
    albumTitle: 'Fixture album',
    artworkUrl: null,
    trackCount: 1,
  }
}

function album(): PlayableItem {
  return {
    ...track(1),
    uri: albumUri,
    kind: 'album',
    title: 'Fixture album',
    trackCount: 3,
  }
}

function tracks(first: number, length: number) {
  return Array.from({ length }, (_, index) => track(first + index))
}

function account(
  current: PlayableItem,
  manual: PlayableItem[] = [],
  context = [current],
) {
  let saved = SavedPlaybackSchema.parse({
    version: 1,
    connectRun: 'fixture-start',
    savedAt: Date.now(),
    queue: manual.map((item, index) => ({ item, key: `fixture:${index}` })),
    sequence: manual.length,
    current,
    currentFromSource: false,
    session: { item: current, sent: context, index: 0, anchorUri: null },
    snapshot: null,
    source: null,
    shuffle: false,
    target: {
      kind: 'spotify',
      browser: null,
      device: { id: deviceId, name: 'Fixture', type: 'speaker', volume: 0.5 },
    },
  })
  let journal = emptyConnectJournal()
  let left: ConnectLeaveReason | undefined
  const commit = vi.fn(
    async (
      state: SavedPlayback,
      value: typeof journal,
      reason?: ConnectLeaveReason,
    ) => {
      // A new alarm reconstructs the state from storage without a browser.
      saved = SavedPlaybackSchema.parse(JSON.parse(JSON.stringify(state)))
      journal = ConnectJournalSchema.parse(JSON.parse(JSON.stringify(value)))
      left = reason
      return true
    },
  )
  return {
    get saved() {
      return saved
    },
    get journal() {
      return journal
    },
    /** Why the run ended, as given with the commit that ended it. */
    get left() {
      return left
    },
    setSaved(state: SavedPlayback) {
      saved = state
    },
    commit,
    async wake() {
      const wait = await runConnectQueue('fixture-user', saved, journal, commit)
      if (wait !== null) vi.setSystemTime(Date.now() + wait)
      return wait
    },
    async wakeTimes(times: number) {
      for (let offset = 0; offset < times; offset++) await this.wake()
    },
  }
}

function spotify(
  playing: PlayableItem,
  context: PlayableItem[] = [],
  contextUri: string | null = null,
  linkedFromUri: string | null = null,
) {
  const native: PlayableItem[] = []
  let activeDevice = deviceId
  let paused = false
  let restricted = false
  let current = playing
  let positionMs = 170_000
  let ordered = true
  let foreign: PlayableItem[] = []
  let autoplay: PlayableItem[] = []
  const heard = [playing.uri]
  const wire = (track: PlayableItem) => ({
    uri: track.uri,
    linkedFromUri: null,
    title: track.title,
    artists: track.artist,
    durationMs: 180_000,
  })
  const media = [...tracks(1, 100)]
  const albumTracks = tracks(1, 3).map(
    (item, index): ConnectAlbumTrack => ({
      uri: item.uri,
      linkedFromUri: null,
      title: item.title,
      disc: index < 2 ? 1 : 2,
      number: index < 2 ? index + 1 : 1,
    }),
  )

  const api: SpotifyConnectTransport = {
    recording: vi.fn(async (uri: string) => {
      const item = media.find((item) => item.uri === uri)
      return item
        ? {
            uri: item.uri,
            title: item.title,
            artists: item.artist,
            durationMs: 180_000,
            isrc: undefined,
          }
        : null
    }),
    state: vi.fn(async () => {
      const position = albumTracks.find((track) => track.uri === current.uri)
      const snapshot: PlaybackSnapshot = {
        trackUri: current.uri,
        linkedFromUri,
        trackName: current.title,
        artists: current.artist,
        albumName: current.albumTitle,
        albumUri: current.albumUri ?? null,
        artistLinks: [],
        artworkUrl: null,
        durationMs: 180_000,
        positionMs,
        paused,
        contextUri,
        hasNext: null,
        trackNumber: position?.number ?? null,
        discNumber: position?.disc ?? null,
        at: Date.now(),
      }
      return {
        deviceId: activeDevice,
        device: { name: 'Fixture phone', type: 'Smartphone', volume: null },
        restricted,
        active: true,
        ordered,
        snapshot,
      }
    }),
    queue: vi.fn(async () => ({
      current: wire(current),
      upcoming: [...foreign, ...native, ...context, ...autoplay].map(wire),
    })),
    append: vi.fn(async (target, uri) => {
      if (target !== activeDevice) throw new Error('Unexpected device')
      const item = media.find((item) => item.uri === uri)
      if (!item) throw new Error('Unexpected track')
      native.push(item)
    }),
    albumTracks: vi.fn(async ({ uri }) =>
      uri === otherAlbumUri
        ? albumTracks.map((row, index) => ({
            ...row,
            uri: track(index + 4).uri,
            title: track(index + 4).title,
          }))
        : albumTracks,
    ),
  }
  mocks.open.mockResolvedValue(api)
  return {
    api,
    heard,
    native,
    setPaused(value: boolean) {
      paused = value
    },
    nearEnd() {
      positionMs = 170_000
    },
    remaining(ms: number) {
      positionMs = 180_000 - ms
    },
    setRestricted() {
      restricted = true
    },
    setShuffle() {
      ordered = false
    },
    addForeign(item: PlayableItem) {
      foreign.push(item)
    },
    setAutoplay(items: PlayableItem[]) {
      autoplay = items
    },
    startElsewhere(item: PlayableItem) {
      activeDevice = 'fixture-other-speaker'
      current = item
      foreign = []
    },
    advance() {
      const next =
        foreign.shift() ?? native.shift() ?? context.shift() ?? autoplay.shift()
      if (next) {
        current = next
        heard.push(next.uri)
      }
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  mocks.open.mockReset()
  mocks.refill.mockImplementation(async (source) => source)
})

afterEach(() => vi.useRealTimers())

describe('server-managed Spotify Connect', () => {
  it('follows a browser start onto a phone and plays the edited order after the last browser closes', async () => {
    const phone = spotify(track(1))
    phone.remaining(150_000)
    const playback = account(track(1))
    const target = playback.saved.target
    if (target.kind !== 'spotify') throw new Error('Expected Spotify')
    playback.setSaved({
      ...playback.saved,
      target: { ...target, browser: 'fixture-browser' },
      currentFromSource: true,
      source: browseSource(),
    })
    await playback.wakeTimes(2)
    expect(phone.api.append).not.toHaveBeenCalled()
    phone.remaining(143_000)
    phone.startElsewhere(track(1))
    await playback.wake()
    expect(playback.saved.target).toMatchObject({
      browser: null,
      device: { id: 'fixture-other-speaker' },
    })
    const source = playback.saved.source
    if (!source) throw new Error('Expected source')
    playback.setSaved({
      ...playback.saved,
      source: { ...source, upcoming: [...source.upcoming].reverse() },
    })
    await playback.wakeTimes(2)
    expect(phone.native).toEqual([])
    for (const number of [5, 4, 3, 2]) {
      phone.nearEnd()
      await playback.wakeTimes(3)
      expect(phone.native).toEqual([track(number)])
      phone.advance()
      phone.remaining(180_000)
      await playback.wakeTimes(2)
      expect(playback.saved.current).toEqual(track(number))
      expect(phone.native).toEqual([])
    }
    expect(phone.heard).toEqual(
      [1, 5, 4, 3, 2].map((number) => track(number).uri),
    )
  })

  it('keeps the manual queue when the browser pauses during a switch to the phone', async () => {
    const phone = spotify(track(1))
    const playback = account(track(1), [track(8), track(9)])
    const target = playback.saved.target
    if (target.kind !== 'spotify') throw new Error('Expected Spotify')
    playback.setSaved({
      ...playback.saved,
      target: { ...target, browser: 'fixture-browser' },
      currentFromSource: true,
      source: browseSource(),
    })
    await playback.wakeTimes(3)
    phone.advance()
    phone.remaining(179_000)
    await playback.wake()
    expect(playback.saved.current).toEqual(track(8))
    phone.remaining(172_000)
    phone.setPaused(true)
    expect(await playback.wake()).toBe(30_000)

    // The phone resumed partway through the paused polling interval.
    phone.startElsewhere(track(8))
    phone.setPaused(false)
    phone.remaining(150_000)
    await playback.wake()
    expect(playback.left).toBeUndefined()
    expect(playback.saved.target).toMatchObject({
      browser: null,
      device: { id: 'fixture-other-speaker' },
    })
    expect(playback.saved.queue.map(({ item }) => item)).toEqual([track(9)])
    expect(phone.native).toEqual([])
    for (const next of [track(9), track(2)]) {
      phone.nearEnd()
      await playback.wakeTimes(3)
      expect(phone.native).toEqual([next])
      phone.advance()
      phone.remaining(179_000)
      await playback.wake()
      expect(playback.saved.current).toEqual(next)
    }
    expect(phone.heard).toEqual([1, 8, 9, 2].map((n) => track(n).uri))
    expect(phone.api.append).toHaveBeenCalledTimes(3)
  })

  it('checks a paused phone before a prompt resume can run out of music', async () => {
    const phone = spotify(track(1))
    const playback = account(track(1), [track(2)])
    phone.remaining(17_000)
    await playback.wakeTimes(2)
    phone.startElsewhere(track(1))
    phone.setPaused(true)
    phone.remaining(13_000)
    const pausedAt = Date.now()
    await playback.wake()
    expect(playback.left).toBeUndefined()
    expect(playback.saved.snapshot?.paused).toBe(true)
    expect(phone.api.append).not.toHaveBeenCalled()
    const resumedAt = pausedAt + 1_000
    const remaining = 13_000 - (Date.now() - resumedAt)
    expect(remaining).toBeGreaterThan(0)
    phone.setPaused(false)
    phone.remaining(remaining)
    await playback.wakeTimes(2)
    expect(phone.native).toEqual([track(2)])
    expect(phone.api.append).toHaveBeenCalledTimes(1)
  })

  it('checks a new pause near the end once before returning to paused polling', async () => {
    const phone = spotify(track(1))
    const playback = account(track(1), [track(2)])
    phone.remaining(19_000)
    await playback.wakeTimes(2)
    phone.remaining(15_000)
    phone.setPaused(true)
    expect(await playback.wake()).toBeLessThan(15_000)
    expect(await playback.wake()).toBe(30_000)
    expect(phone.api.append).not.toHaveBeenCalled()
  })

  it('keeps managing the queue when the phone resumes and reaches a confirmed successor between checks', async () => {
    const phone = spotify(track(1))
    const playback = account(track(1), [track(2), track(3)])
    await playback.wakeTimes(3)
    expect(playback.journal.native).toHaveLength(1)
    phone.setPaused(true)
    await playback.wake()
    phone.advance()
    phone.startElsewhere(track(2))
    phone.setPaused(false)
    phone.remaining(175_000)
    await playback.wake()
    expect(playback.left).toBeUndefined()
    expect(playback.saved.current).toEqual(track(2))
    expect(playback.saved.queue.map(({ item }) => item)).toEqual([track(3)])
    phone.nearEnd()
    await playback.wakeTimes(2)
    expect(phone.native).toEqual([track(3)])
    expect(phone.api.append).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['restarted', 150_000, 180_000],
    ['rewound', 150_000, 156_000],
    ['skipped ahead', 150_000, 90_000],
    ['previously at zero', 180_000, 150_000],
  ])(
    'does not follow a recording %s after a pause',
    async (_, before, after) => {
      const phone = spotify(track(1))
      const playback = account(track(1), [track(2)])
      phone.remaining(before)
      phone.setPaused(true)
      await playback.wakeTimes(2)
      phone.startElsewhere(track(1))
      phone.setPaused(false)
      phone.remaining(after)
      await playback.wake()
      expect(playback.left).toBe('other-device')
      expect(playback.saved.queue.map(({ item }) => item)).toEqual([track(2)])
      expect(phone.api.append).not.toHaveBeenCalled()
    },
  )

  it('continues over a device change at the boundary of a confirmed successor', async () => {
    const phone = spotify(track(1))
    const playback = account(track(1), [track(2), track(3)])
    await playback.wakeTimes(3)
    expect(playback.journal.native).toHaveLength(1)
    phone.advance()
    phone.startElsewhere(track(2))
    phone.remaining(179_000)
    await playback.wake()
    expect(playback.saved.current).toEqual(track(2))
    expect(playback.saved.queue.map((entry) => entry.item)).toEqual([track(3)])
    phone.nearEnd()
    await playback.wakeTimes(2)
    expect(phone.native).toEqual([track(3)])
  })

  it('verifies an accepted append that starts on the phone before readback', async () => {
    const phone = spotify(track(1))
    const playback = account(track(1), [track(2), track(3)])
    await playback.wakeTimes(2)
    expect(playback.journal.pending?.accepted).toBe(true)
    phone.advance()
    phone.startElsewhere(track(2))
    phone.remaining(179_800)
    vi.setSystemTime(Date.now() + 8_700)
    await playback.wake()
    expect(playback.left).toBeUndefined()
    expect(playback.saved.current).toEqual(track(2))
    expect(playback.journal.pending).toBeNull()
    expect(playback.saved.queue.map((entry) => entry.item)).toEqual([track(3)])
    expect(phone.api.append).toHaveBeenCalledTimes(1)
  })

  it('plays the edited successor before the original Autoplay tail of a single-track start', async () => {
    const phone = spotify(track(1))
    phone.remaining(90_000)
    phone.setAutoplay(tracks(30, 3))
    const playback = account(track(1), [track(2), track(3)])
    await playback.wakeTimes(2)
    playback.setSaved({
      ...playback.saved,
      queue: [...playback.saved.queue].reverse(),
    })
    phone.nearEnd()
    await playback.wakeTimes(3)
    expect(phone.native).toEqual([track(3)])
    phone.advance()
    await playback.wakeTimes(2)
    expect(playback.saved.current).toEqual(track(3))
    expect(phone.native).toEqual([track(2)])
  })

  it('does not follow a fresh start of the same recording on another device', async () => {
    const phone = spotify(track(1))
    phone.remaining(100_000)
    const playback = account(track(1), [track(2)])
    await playback.wakeTimes(2)
    phone.startElsewhere(track(1))
    phone.remaining(180_000)
    await playback.wake()
    expect(playback.left).toBe('other-device')
    expect(playback.saved.queue.map(({ item }) => item)).toEqual([track(2)])
    expect(phone.api.append).not.toHaveBeenCalled()
  })

  it('retains a confirmed successor through a late edit and applies the edit immediately after it', async () => {
    const phone = spotify(track(1))
    const playback = account(track(1), tracks(2, 3))
    await playback.wakeTimes(3)
    expect(phone.native).toEqual([track(2)])
    playback.setSaved({
      ...playback.saved,
      queue: playback.saved.queue.slice(1).reverse(),
    })
    await playback.wakeTimes(2)
    expect(phone.native).toEqual([track(2)])
    phone.advance()
    await playback.wakeTimes(2)
    expect(phone.native).toEqual([track(4)])
    expect(phone.api.append).toHaveBeenCalledTimes(2)
  })

  it('restores a lost phone batch before a track with ten seconds left ends', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), [track(2)], tracks(1, 2))
    playback.setSaved({ ...playback.saved, connectRun: 'transfer-phone' })
    const end = Date.now() + 10_000
    while (Date.now() < end) {
      speaker.remaining(end - Date.now())
      if ((await playback.wake()) === null) break
    }
    speaker.advance()
    expect(speaker.heard).toEqual([track(1).uri, track(2).uri])
  })

  it('skips a confirmed unavailable Browse append and keeps filling without counting it as played', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1))
    playback.setSaved({
      ...playback.saved,
      currentFromSource: true,
      source: browseSource(),
    })
    vi.mocked(speaker.api.append).mockResolvedValueOnce(undefined)
    vi.mocked(speaker.api.recording).mockResolvedValueOnce(null)
    await playback.wakeTimes(14)
    for (const item of tracks(3, 3)) {
      expect(speaker.native).toEqual([item])
      speaker.advance()
      await playback.wakeTimes(2)
    }
    expect(playback.saved.source?.skipped).toEqual(['1:0'])
    expect(playback.saved.source?.played).toEqual(['0:0', '2:0', '3:0', '4:0'])
    expect(speaker.api.append).toHaveBeenCalledTimes(4)
    expect(speaker.api.recording).toHaveBeenCalledWith(track(2).uri)
  })

  it('follows a phone Play list that Spotify shortened by an unavailable track', async () => {
    const speaker = spotify(track(1), [track(4)])
    const playback = account(track(1), [], tracks(1, 4))
    playback.setSaved({
      ...playback.saved,
      currentFromSource: true,
      source: browseSource(),
    })
    vi.mocked(speaker.api.recording)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
    await playback.wakeTimes(4)
    expect(playback.saved.source?.skipped).toEqual(['1:0', '2:0'])
    speaker.advance()
    await playback.wake()
    expect(playback.saved.current).toEqual(track(4))
    expect(playback.saved.source?.played).toEqual(['0:0', '3:0'])
  })

  it('fills the real queue when a direct Play accepts only the first track of the requested list', async () => {
    const speaker = spotify(track(1))
    const playback = account(
      track(1),
      [track(60)],
      [track(1), track(60), ...tracks(2, 3)],
    )
    playback.setSaved({
      ...playback.saved,
      currentFromSource: true,
      source: browseSource(),
    })
    await playback.wakeTimes(2)
    expect(speaker.api.append).not.toHaveBeenCalled()
    await playback.wakeTimes(10)
    for (const item of [track(60), ...tracks(2, 4)]) {
      expect(speaker.native).toEqual([item])
      speaker.advance()
      await playback.wakeTimes(2)
    }
  })

  it('restores the missing browser batch after consistent empty phone reads without repeating a write', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), tracks(2, 3), tracks(1, 4))
    playback.setSaved({ ...playback.saved, connectRun: 'transfer-phone' })
    await playback.wakeTimes(2)
    expect(speaker.api.append).not.toHaveBeenCalled()
    await playback.wakeTimes(10)
    for (const item of tracks(2, 3)) {
      expect(speaker.native).toEqual([item])
      speaker.advance()
      await playback.wake()
      expect(playback.saved.current).toEqual(item)
    }
    expect(speaker.api.append).toHaveBeenCalledTimes(3)
    expect(playback.saved.queue).toEqual([])
  })

  it('does not replace a transferred batch on one empty read or over a foreign queue', async () => {
    const context: PlayableItem[] = []
    const speaker = spotify(track(1), context)
    const playback = account(track(1), tracks(2, 3), tracks(1, 4))
    playback.setSaved({ ...playback.saved, connectRun: 'transfer-phone' })
    await playback.wakeTimes(2)
    context.push(...tracks(2, 3))
    await playback.wakeTimes(5)
    speaker.addForeign(track(10))
    await playback.wakeTimes(5)
    expect(speaker.api.append).not.toHaveBeenCalled()
  })

  it('consumes an existing batch once and continues one song at a time', async () => {
    const batch = [track(60), track(61), ...tracks(2, 8)]
    const speaker = spotify(track(1), [...batch])
    const playback = account(track(1), tracks(60, 2), [track(1), ...batch])
    playback.setSaved({
      ...playback.saved,
      currentFromSource: true,
      source: browseSource(32),
    })
    await playback.wakeTimes(3)
    for (const item of batch) {
      speaker.advance()
      await playback.wake()
      expect(playback.saved.current).toEqual(item)
    }
    expect(playback.saved.queue).toEqual([])
    await playback.wakeTimes(12)
    for (let i = 0; i < 10; i++) {
      expect(speaker.native).toEqual([track(10 + i)])
      speaker.advance()
      await playback.wakeTimes(7)
    }
    expect(speaker.native).toEqual([track(20)])
    expect(speaker.heard).toEqual(
      [track(1), ...batch, ...tracks(10, 10)].map((item) => item.uri),
    )
  })

  it('follows a Browse batch through a relinked phone queue and then refills it', async () => {
    const tail = tracks(2, 3)
    const speaker = spotify(track(1), [
      track(2),
      { ...track(3), uri: track(93).uri },
      track(4),
    ])
    const playback = account(track(1), [], [track(1), ...tail])
    playback.setSaved({
      ...playback.saved,
      currentFromSource: true,
      source: browseSource(),
    })
    await playback.wakeTimes(4)
    expect(speaker.api.append).not.toHaveBeenCalled()
    for (const item of tail) {
      speaker.advance()
      await playback.wakeTimes(2)
      expect(playback.saved.current).toEqual(item)
    }
    expect(speaker.native).toEqual([track(5)])
    expect(speaker.api.append).toHaveBeenCalledTimes(1)
    expect(speaker.api.recording).toHaveBeenCalledTimes(1)
  })

  function browseSource(length = 5): SavedSource {
    return {
      kind: 'list',
      label: 'Tracks',
      href: '/',
      length,
      startIndex: 0,
      descriptor: { type: 'browse', collection: 'tracks', params: '' },
      remaining: [],
      played: ['0:0'],
      skipped: [],
      exhausted: [],
      history: [{ index: 0, position: 0, item: track(1) }],
      upcoming: tracks(2, length - 1).map((item, index) => ({
        index: index + 1,
        position: 0,
        item,
      })),
    }
  }

  it('keeps advancing Browse when Spotify plays another market edition without linked_from', async () => {
    const edition = { ...track(1), uri: track(91).uri }
    const speaker = spotify(edition)
    const playback = account(track(1))
    playback.setSaved({
      ...playback.saved,
      currentFromSource: true,
      source: browseSource(4),
    })
    await playback.wakeTimes(10)
    expect(playback.left).toBeUndefined()
    expect(playback.saved.current).toEqual(track(1))
    expect(playback.saved.snapshot?.verifiedRequestedTrackUri).toBe(
      track(1).uri,
    )
    expect(speaker.api.recording).toHaveBeenCalledTimes(1)
    for (const item of tracks(2, 3)) {
      expect(speaker.native).toEqual([item])
      speaker.advance()
      await playback.wake()
      expect(playback.saved.current).toEqual(item)
    }
    expect(playback.saved.source?.upcoming).toEqual([])
    expect(speaker.api.append).toHaveBeenCalledTimes(3)
  })

  it('recognises the market URI on queue readback and again when the device advances', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), tracks(2, 3))
    await playback.wakeTimes(2)
    speaker.native[0] = { ...track(2), uri: track(92).uri }
    vi.mocked(speaker.api.recording).mockResolvedValueOnce({
      uri: track(92).uri,
      title: track(2).title,
      artists: track(2).artist,
      durationMs: 180_000,
      isrc: undefined,
    })
    await playback.wakeTimes(5)
    expect(speaker.native.map((item) => item.uri)).toEqual([track(92).uri])
    speaker.advance()
    await playback.wake()
    expect(playback.saved.current).toEqual(track(2))
    speaker.native[0] = { ...track(3), uri: track(93).uri }
    speaker.advance()
    vi.mocked(speaker.api.queue).mockResolvedValue({
      current: { uri: track(3).uri, linkedFromUri: null },
      upcoming: [],
    })
    await playback.wakeTimes(2)
    expect(playback.saved.current).toEqual(track(3))
    expect(playback.saved.queue.map((entry) => entry.item)).toEqual([track(4)])
    expect(speaker.api.append).toHaveBeenCalledTimes(3)
    expect(speaker.api.recording).toHaveBeenCalledTimes(2)
  })

  it('checks the recording when queue readback alone uses a different ID', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), tracks(2, 2))
    await playback.wakeTimes(2)
    speaker.native[0] = { ...track(2), uri: track(92).uri }
    await playback.wakeTimes(12)
    expect(playback.left).toBeUndefined()
    expect(speaker.api.append).toHaveBeenCalledTimes(1)
    expect(speaker.api.recording).toHaveBeenCalledTimes(1)
    speaker.advance()
    await playback.wake()
    expect(playback.saved.current).toEqual(track(2))
  })

  it('respects an explicit link to a different requested track despite identical metadata', async () => {
    const speaker = spotify(
      { ...track(1), uri: track(91).uri },
      [],
      null,
      track(90).uri,
    )
    const playback = account(track(1), [track(2)])
    await playback.wakeTimes(10)
    expect(playback.left).toBe('start-track')
    expect(speaker.api.recording).not.toHaveBeenCalled()
    expect(speaker.api.append).not.toHaveBeenCalled()
  })

  it('does not take over an unrelated track with the same title', async () => {
    const speaker = spotify({
      ...track(91),
      title: track(1).title,
      artist: 'Other artist',
    })
    const playback = account(track(1), [track(2)])
    await playback.wakeTimes(10)
    expect(playback.left).toBe('start-track')
    expect(speaker.api.append).not.toHaveBeenCalled()
    expect(playback.saved.queue).toHaveLength(1)
  })

  it('plays a managed album and manual additions ahead of Autoplay while the browser is closed', async () => {
    const speaker = spotify(track(1), tracks(2, 2), albumUri)
    speaker.setAutoplay(tracks(30, 3))
    const playback = account(album(), [track(9)])
    const session = playback.saved.session
    if (!session) throw new Error('Missing fixture session')
    playback.setSaved({
      ...playback.saved,
      session: { ...session, albumKey: 'current-fixture' },
    })

    await playback.wakeTimes(4)
    expect(speaker.api.append).not.toHaveBeenCalled()
    expect(playback.saved.session?.item).toEqual(album())
    expect(playback.saved.session?.albumKey).toBe('current-fixture')
    speaker.advance()
    await playback.wakeTimes(2)
    expect(speaker.api.append).not.toHaveBeenCalled()
    speaker.advance()
    await playback.wakeTimes(3)
    expect(speaker.native).toEqual([track(9)])
    speaker.advance()
    await playback.wake()
    expect(playback.saved.queue).toEqual([])
    speaker.advance()
    await playback.wake()
    expect(speaker.heard).toEqual(
      [1, 2, 3, 9, 30].map((index) => track(index).uri),
    )
    expect(playback.left).toBe('unknown-track')
  })

  it('keeps a foreign queue track separate from the AutoPlay tail of a managed album', async () => {
    const speaker = spotify(track(1), tracks(2, 2), albumUri)
    speaker.setAutoplay(tracks(30, 3))
    const playback = account(album(), [track(9)])
    await playback.wakeTimes(2)
    speaker.addForeign(track(8))
    speaker.nearEnd()
    await playback.wakeTimes(3)
    expect(speaker.api.append).not.toHaveBeenCalled()
    speaker.advance()
    await playback.wake()
    expect(playback.left).toBe('unknown-track')
    expect(playback.saved.queue).toMatchObject([{ item: track(9) }])
  })

  it('applies a current album expansion saved before the first alarm without changing paused playback', async () => {
    const speaker = spotify(track(1), tracks(2, 2), albumUri)
    speaker.setAutoplay(tracks(30, 3))
    speaker.remaining(150_000)
    speaker.setPaused(true)
    const playback = account(album())
    const session = playback.saved.session
    if (!session) throw new Error('Missing fixture session')
    const key = 'current-fixture'
    playback.setSaved({
      ...playback.saved,
      expandedAlbum: { uri: albumUri, key },
      session: { ...session, albumKey: key },
      queue: [
        { key: `${key}~1`, item: track(2) },
        { key: 'fixture:insert', item: { ...album(), uri: otherAlbumUri } },
        { key: `${key}~2`, item: track(3) },
      ],
    })

    await playback.wakeTimes(3)
    expect(playback.saved.connectRun).toBe('fixture-start')
    expect(playback.saved.expandedAlbum).toBeUndefined()
    expect(playback.saved.session?.item).toMatchObject(track(1))
    expect(playback.saved.snapshot).toMatchObject({
      paused: true,
      positionMs: 30_000,
    })
    expect(speaker.api.append).not.toHaveBeenCalled()
    speaker.setPaused(false)
    speaker.nearEnd()
    await playback.wakeTimes(2)
    expect(speaker.native).toEqual([])
    speaker.advance()
    for (const number of [4, 5, 6]) {
      await playback.wakeTimes(3)
      expect(speaker.native.map(({ uri }) => uri)).toEqual([track(number).uri])
      speaker.advance()
      await playback.wake()
    }
    expect(speaker.native).toEqual([])
    speaker.advance()
    await playback.wake()
    expect(speaker.heard).toEqual(
      [1, 2, 4, 5, 6, 3].map((index) => track(index).uri),
    )
    expect(playback.saved.queue).toEqual([])
  })

  it('lets a two-disc context finish before three additions while every browser stays closed', async () => {
    const speaker = spotify(track(1), tracks(2, 2), albumUri)
    speaker.setAutoplay(tracks(30, 3))
    const playback = account(album(), tracks(4, 3))
    await playback.wakeTimes(4)
    expect(speaker.api.append).not.toHaveBeenCalled()
    speaker.advance()
    await playback.wakeTimes(2)
    expect(speaker.api.append).not.toHaveBeenCalled()
    speaker.advance()
    await playback.wakeTimes(4)
    for (let index = 0; index < 3; index++) {
      expect(speaker.native).toEqual([track(4 + index)])
      speaker.advance()
      await playback.wake()
    }
    expect(speaker.heard).toEqual(tracks(1, 6).map((item) => item.uri))
    expect(playback.saved.queue).toEqual([])
    expect(playback.saved.current?.uri).toBe(track(6).uri)
    speaker.advance()
    await playback.wake()
    expect(speaker.heard.at(-1)).toBe(track(30).uri)
    expect(playback.saved.connectRun).toBeUndefined()
    expect(playback.left).toBe('unknown-track')
    expect(speaker.api.append).toHaveBeenCalledTimes(3)
  })

  it('inserts between natural album context tracks without appending them again', async () => {
    const speaker = spotify(track(1), tracks(2, 2), albumUri)
    const playback = account(album())
    await playback.wakeTimes(2)
    const key = playback.saved.session?.albumKey
    if (!key) throw new Error('Missing natural album identity')
    playback.setSaved({
      ...playback.saved,
      expandedAlbum: { uri: albumUri, key },
      queue: [
        { key: `${key}~1`, item: track(2) },
        { key: 'fixture:insert', item: track(9) },
        { key: `${key}~2`, item: track(3) },
      ],
    })
    speaker.nearEnd()
    await playback.wakeTimes(2)
    expect(speaker.native).toEqual([])
    speaker.advance()
    await playback.wakeTimes(3)
    expect(speaker.native).toEqual([track(9)])
    speaker.advance()
    await playback.wakeTimes(2)
    speaker.advance()
    await playback.wakeTimes(2)
    expect(speaker.api.append).toHaveBeenCalledTimes(1)
    expect(speaker.heard).toEqual([1, 2, 9, 3].map((index) => track(index).uri))
    expect(playback.saved.queue).toEqual([])
    expect(playback.saved.session?.item.kind).toBe('track')
  })

  it('keeps edits open until the final window and confirms only one successor', async () => {
    const speaker = spotify(track(1))
    speaker.remaining(60_000)
    const playback = account(track(1), tracks(2, 20))
    await playback.wakeTimes(4)
    expect(speaker.native).toEqual([])
    playback.setSaved({
      ...playback.saved,
      queue: playback.saved.queue.slice(2).reverse(),
    })
    speaker.remaining(16_000)
    await playback.wake()
    expect(speaker.native).toEqual([])
    speaker.nearEnd()
    await playback.wakeTimes(5)
    expect(speaker.native).toEqual([track(21)])
    expect(playback.journal.native).toHaveLength(1)
    expect(speaker.api.append).toHaveBeenCalledTimes(1)
    speaker.advance()
    await playback.wakeTimes(3)
    expect(speaker.native).toEqual([track(20)])
  })

  it('uses source positions for an expanded album and its continuation ahead of manual entries', async () => {
    const speaker = spotify(track(1), [track(2)])
    const playback = account(track(1), [track(6)], tracks(1, 2))
    const source: SavedSource = {
      kind: 'list',
      label: 'Fixture playlist',
      href: '/',
      length: 2,
      startIndex: 0,
      descriptor: { type: 'playlist', id: 'fixture', params: '' },
      remaining: [],
      played: ['0:0'],
      skipped: [],
      exhausted: [],
      history: [{ index: 0, position: 0, item: track(1) }],
      upcoming: [
        { index: 0, position: 1, item: track(2) },
        { index: 0, position: 2, item: track(3) },
        { index: 0, position: 3, item: track(4) },
        { index: 1, position: 0, item: track(5) },
      ],
    }
    playback.setSaved({ ...playback.saved, source, currentFromSource: true })
    await playback.wakeTimes(3)
    expect(speaker.api.append).not.toHaveBeenCalled()
    speaker.advance()
    await playback.wakeTimes(5)
    for (const number of [3, 4, 6, 5]) {
      expect(speaker.native).toEqual([track(number)])
      speaker.advance()
      await playback.wake()
    }
    expect(playback.saved.source?.played).toEqual([
      '0:0',
      '0:1',
      '0:2',
      '0:3',
      '1:0',
    ])
    expect(playback.saved.source?.upcoming).toEqual([])
  })

  it('continues protecting each later album reached through a saved album playlist', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1))
    const source: SavedSource = {
      kind: 'album',
      label: 'Fixture albums',
      href: '/',
      length: 2,
      startIndex: 0,
      descriptor: {
        type: 'library-playlist',
        id: 'fixture',
        library: 'albums',
      },
      remaining: [],
      played: ['0:0'],
      skipped: [],
      exhausted: [],
      history: [{ index: 0, position: 0, item: track(1) }],
      upcoming: tracks(2, 12).map((item, position) => ({
        index: 1,
        position,
        item,
      })),
    }
    playback.setSaved({ ...playback.saved, source, currentFromSource: true })
    await playback.wakeTimes(12)
    expect(speaker.native).toEqual([track(2)])
    speaker.advance()
    await playback.wake()
    playback.setSaved({
      ...playback.saved,
      queue: [{ key: 'fixture:manual', item: track(20) }],
    })
    for (let index = 0; index < 4; index++) {
      speaker.advance()
      await playback.wake()
    }
    for (const item of [...tracks(7, 7), track(20)]) {
      await playback.wakeTimes(2)
      expect(speaker.native).toEqual([item])
      speaker.advance()
    }
  })

  it('consumes a grouped source album as it starts and continues its edited tracks before the next source row', async () => {
    const speaker = spotify(track(8))
    const playback = account(track(8))
    const grouped = { index: 0, position: 0, item: album() }
    const next = { index: 1, position: 0, item: track(9) }
    playback.setSaved({
      ...playback.saved,
      source: {
        kind: 'album',
        label: 'Fixture albums',
        href: '/',
        length: 2,
        startIndex: 0,
        descriptor: {
          type: 'browse',
          collection: 'albums',
          params: '',
          groupAlbums: true,
        },
        remaining: [],
        played: [],
        skipped: [],
        exhausted: [],
        history: [],
        upcoming: [grouped, next],
      },
    })
    speaker.nearEnd()
    await playback.wakeTimes(4)
    speaker.advance()
    await playback.wake()
    const key = 'source:0:0'
    expect(playback.saved.session?.albumKey).toBe(key)
    expect(playback.saved.source?.upcoming).toEqual([next])
    expect(playback.saved.source?.history).toEqual([grouped])
    playback.setSaved({
      ...playback.saved,
      expandedAlbum: { uri: albumUri, key },
      queue: [{ key: `${key}~2`, item: track(3) }],
    })
    for (const number of [2, 3, 9]) {
      await playback.wakeTimes(3)
      expect(speaker.native.map(({ uri }) => uri)).toEqual([track(number).uri])
      speaker.advance()
      await playback.wake()
    }
    expect(playback.saved.source?.history).toEqual([grouped, next])
    expect(speaker.api.albumTracks).toHaveBeenCalledTimes(1)
  })

  it('resolves and plays a queued album as one occurrence ahead of later manual tracks', async () => {
    const speaker = spotify(track(8))
    const playback = account(track(8), [album(), track(9)])
    speaker.nearEnd()
    for (const number of [1, 2, 3, 9]) {
      await playback.wakeTimes(3)
      expect(speaker.native.map(({ uri }) => uri)).toEqual([track(number).uri])
      speaker.advance()
      await playback.wake()
      expect(playback.saved.queue.map(({ key }) => key)).toEqual(
        number === 9 ? [] : ['fixture:1'],
      )
    }
    expect(speaker.api.albumTracks).toHaveBeenCalledTimes(1)
  })

  it('keeps the active album in the session when another occurrence is already staged', async () => {
    const speaker = spotify(track(8))
    const playback = account(track(8), [album(), album(), track(9)])
    speaker.nearEnd()
    for (let index = 0; index < 6; index++) {
      await playback.wakeTimes(3)
      expect(speaker.native.map(({ uri }) => uri)).toEqual([
        track((index % 3) + 1).uri,
      ])
      speaker.advance()
      await playback.wake()
      expect(playback.saved.session?.item.kind).toBe('album')
      expect(playback.saved.session?.albumKey).toBe(
        index < 3 ? 'fixture:0' : 'fixture:1',
      )
      expect(playback.saved.current?.kind).toBe('track')
    }
    await playback.wakeTimes(3)
    speaker.advance()
    await playback.wake()
    expect(playback.saved.session?.item.kind).toBe('track')
    expect(playback.saved.queue).toEqual([])
  })

  it('explodes a staged album without resending its buffered tracks or showing its played prefix', async () => {
    const speaker = spotify(track(8))
    const playback = account(track(8), [album(), track(9)])
    speaker.nearEnd()
    await playback.wakeTimes(4)
    speaker.advance()
    await playback.wakeTimes(2)
    playback.setSaved({
      ...playback.saved,
      expandedAlbum: { uri: albumUri, key: 'fixture:0' },
      queue: [
        ...tracks(1, 3).map((item, index) => ({
          key: `fixture:0~${index}`,
          item,
        })),
        { key: 'fixture:1', item: track(9) },
      ],
    })
    await playback.wakeTimes(2)
    expect(playback.saved.queue.map(({ key }) => key)).toEqual([
      'fixture:0~1',
      'fixture:0~2',
      'fixture:1',
    ])
    expect(speaker.native.map(({ uri }) => uri)).toEqual([track(2).uri])
    expect(speaker.api.append).toHaveBeenCalledTimes(2)
    speaker.advance()
    await playback.wake()
    expect(playback.saved.queue.map(({ key }) => key)).toEqual([
      'fixture:0~2',
      'fixture:1',
    ])
  })

  it('deduplicates an append whose response was lost using the ordered readback, preserving repeated URIs', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), [track(2), track(2), track(3)])
    vi.mocked(speaker.api.append).mockImplementationOnce(async () => {
      speaker.native.push(track(2))
      throw new Error('Lost response')
    })
    await playback.wakeTimes(2)
    expect(playback.journal.pending?.accepted).toBe(false)
    expect(playback.saved.queue).toHaveLength(3)
    await playback.wakeTimes(3)
    expect(speaker.native).toEqual([track(2)])
    expect(speaker.api.append).toHaveBeenCalledTimes(1)
    speaker.advance()
    await playback.wakeTimes(2)
    expect(playback.saved.queue.map(({ key }) => key)).toEqual([
      'fixture:1',
      'fixture:2',
    ])
    speaker.advance()
    await playback.wake()
    expect(playback.saved.queue.map(({ key }) => key)).toEqual(['fixture:2'])
    expect(speaker.api.append).toHaveBeenCalledTimes(3)
    expect(speaker.native).toEqual([track(3)])
  })

  it('keeps an unresolved intent from being sent again and retains the manual entry', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), [track(2)])
    vi.mocked(speaker.api.append).mockRejectedValueOnce(
      new Error('Unknown result'),
    )
    await playback.wakeTimes(3)
    vi.setSystemTime(Date.now() + 31_000)
    await playback.wake()
    expect(speaker.api.append).toHaveBeenCalledTimes(1)
    expect(playback.saved.connectRun).toBeUndefined()
    expect(playback.left).toBe('queue-unconfirmed')
    expect(playback.saved.queue.map(({ item }) => item.uri)).toEqual([
      track(2).uri,
    ])
  })

  it('stops on Spotify quota exhaustion without rescheduling the append', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), [track(2)])
    vi.mocked(speaker.api.append).mockRejectedValueOnce(
      new ProviderRequestError(
        'Quota exhausted',
        'rate-limit',
        Date.now() + 90000,
        true,
        {
          diagnostics: {
            source: 'provider-response',
            httpStatus: 429,
            responseReceivedAt: new Date().toISOString(),
            quotaError: true,
            spotifyLimit: 'quota',
          },
        },
      ),
    )
    await playback.wake()
    expect(await playback.wake()).toBeNull()
    expect(playback.left).toBe('command-failed')
    expect(speaker.api.append).toHaveBeenCalledOnce()
    expect(playback.saved.queue).toHaveLength(1)
  })

  it('honors a definite rate limit without forgetting the track or resending before Retry-After', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), [track(2)])
    vi.mocked(speaker.api.append).mockRejectedValueOnce(
      new ProviderRequestError(
        'Rate limited',
        'rate-limit',
        Date.now() + 90_000,
        true,
        {
          diagnostics: {
            source: 'provider-response',
            httpStatus: 429,
            responseReceivedAt: new Date().toISOString(),
          },
        },
      ),
    )
    await playback.wake()
    const wait = await playback.wake()
    expect(wait).toBeGreaterThan(85_000)
    expect(playback.journal.pending).toBeNull()
    await playback.wake()
    expect(speaker.native.map((item) => item.uri)).toEqual([track(2).uri])
    expect(speaker.api.append).toHaveBeenCalledTimes(2)
  })

  it('makes no writes while paused, protects foreign queue entries, and ends ownership after a device takeover', async () => {
    const speaker = spotify(track(1))
    speaker.setPaused(true)
    const playback = account(track(1), [track(2)])
    await playback.wakeTimes(3)
    expect(speaker.api.append).not.toHaveBeenCalled()
    speaker.setPaused(false)
    speaker.addForeign(track(12))
    await playback.wake()
    expect(speaker.api.append).not.toHaveBeenCalled()
    speaker.startElsewhere(track(12))
    await playback.wake()
    expect(playback.saved.connectRun).toBeUndefined()
    expect(playback.left).toBe('other-device')
    expect(playback.saved.queue).toHaveLength(1)
    expect(speaker.api.append).not.toHaveBeenCalled()
  })

  it.each(['restricted', 'shuffle'])(
    'leaves a %s device with its queue intact',
    async (reason) => {
      const speaker = spotify(track(1))
      if (reason === 'restricted') speaker.setRestricted()
      else speaker.setShuffle()
      const playback = account(track(1), [track(2)])
      await playback.wakeTimes(2)
      expect(speaker.api.append).not.toHaveBeenCalled()
      expect(playback.saved.connectRun).toBeUndefined()
      expect(playback.left).toBe(
        reason === 'restricted' ? 'restricted' : 'unsupported',
      )
      expect(playback.saved.queue).toHaveLength(1)
    },
  )

  it('says which part of a start it did not recognise when the grace period ends', async () => {
    const elsewhere = `spotify:album:${'B'.repeat(22)}`
    spotify(track(1), tracks(2, 2), elsewhere)
    const context = account(album())
    await context.wake()
    expect(context.saved.connectRun).toBe('fixture-start')
    vi.setSystemTime(Date.now() + 12_000)
    await context.wake()
    expect(context.saved.connectRun).toBeUndefined()
    expect(context.left).toBe('start-context')

    spotify(track(9))
    const other = account(track(1))
    await other.wake()
    vi.setSystemTime(Date.now() + 12_000)
    await other.wake()
    expect(other.saved.connectRun).toBeUndefined()
    expect(other.left).toBe('start-track')
  })

  it('lists what a run added to Spotify’s queue that has not played', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), tracks(2, 4))
    await playback.wakeTimes(6)
    expect(speaker.native).toHaveLength(1)
    speaker.advance()
    await playback.wakeTimes(2)
    const unplayed = tracks(3, 1).map(({ uri, title }) => ({ uri, title }))
    expect(connectLeftovers([], playback.journal)).toEqual(unplayed)
    // An append whose result is not yet known may be in the queue too.
    const [first] = playback.journal.native
    if (!first) throw new Error('Expected a queued track')
    const pending = {
      occurrence: { ...first, item: track(8) },
      at: Date.now(),
      accepted: false,
    }
    const kept = tracks(40, 39).map(({ uri, title }) => ({ uri, title }))
    const all = connectLeftovers(kept, { ...playback.journal, pending })
    expect(all).toHaveLength(40)
    expect(all.slice(-2)).toEqual([
      ...unplayed,
      { uri: track(8).uri, title: track(8).title },
    ])
    expect(connectLeftovers(kept, null)).toBe(kept)
  })

  it('stops immediately when an edit prevents the append intent from being saved', async () => {
    const speaker = spotify(track(1))
    const playback = account(track(1), [track(2)])
    await playback.wake()
    playback.commit
      .mockImplementationOnce(async () => true)
      .mockImplementationOnce(async () => false)
    expect(await playback.wake()).toBeNull()
    expect(speaker.api.append).not.toHaveBeenCalled()
  })
})
