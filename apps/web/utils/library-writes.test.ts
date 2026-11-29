import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import { findCachedRow } from './detail-placeholder'
import { trackPlaceholder } from './detail-placeholders/track'
import {
  beginLibraryWrite,
  libraryWriteState,
  subscribeLibraryWrites,
  trackListFetches,
} from './library-writes'

test('a write is pending from its start until it settles, once', () => {
  let calls = 0
  const unsubscribe = subscribeLibraryWrites(() => {
    calls += 1
  })
  const before = libraryWriteState()
  const settle = beginLibraryWrite()
  const during = libraryWriteState()
  assert.equal(during.pending, before.pending + 1)
  assert.notEqual(during.generation, before.generation)
  assert.equal(libraryWriteState(), during)
  const other = beginLibraryWrite()
  settle()
  assert.equal(libraryWriteState().pending, before.pending + 1)
  other()
  const after = libraryWriteState()
  assert.equal(after.pending, before.pending)
  assert.ok(after.settledAt > 0)
  settle()
  assert.equal(libraryWriteState(), after)
  assert.equal(calls, 4)
  unsubscribe()
  beginLibraryWrite()()
  assert.equal(calls, 4)
})

/** A `BroadcastChannel` whose other tabs the test plays. */
class FakeChannel {
  static opened: FakeChannel[] = []
  readonly posted: unknown[] = []
  readonly #listeners = new Set<(event: MessageEvent<unknown>) => void>()
  constructor(readonly name: string) {
    FakeChannel.opened.push(this)
  }
  postMessage(message: unknown) {
    this.posted.push(message)
  }
  addEventListener(
    _type: 'message',
    listener: (event: MessageEvent<unknown>) => void,
  ) {
    this.#listeners.add(listener)
  }
  close() {
    this.#listeners.clear()
  }
  /** A message another tab posted. */
  receive(data: unknown) {
    for (const listener of this.#listeners)
      listener(new MessageEvent('message', { data }))
  }
}

function replaceGlobal(t: TestContext, name: string, value: unknown) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  })
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, name, saved)
    else Reflect.deleteProperty(globalThis, name)
  })
}

test('without BroadcastChannel a write is still counted', (t) => {
  replaceGlobal(t, 'window', {})
  replaceGlobal(t, 'BroadcastChannel', undefined)
  const before = libraryWriteState()
  beginLibraryWrite()()
  assert.equal(libraryWriteState().pending, before.pending)
  assert.equal(libraryWriteState().generation, before.generation + 2)
})

test("this tab's writes are announced, and another tab's start or settling ends the use of earlier rows", async (t) => {
  replaceGlobal(t, 'window', {})
  replaceGlobal(t, 'BroadcastChannel', FakeChannel)
  const settle = beginLibraryWrite()
  settle()
  const [channel, ...others] = FakeChannel.opened
  assert.ok(channel)
  assert.equal(others.length, 0)
  assert.equal(channel.name, 'media-library-writes')
  assert.deepEqual(channel.posted, [
    { type: 'write-started' },
    { type: 'write-settled' },
  ])

  const client = new QueryClient()
  trackListFetches(client)
  await client.fetchQuery({
    queryKey: ['tracks', 'browse', 'other-tab', 1],
    queryFn: async () => ({
      items: [
        {
          id: 'track-1',
          mediaType: 'track',
          title: 'Synthetic track',
          artworkUrl: null,
          releaseDate: '2024-03-01',
          artists: ['Example artist'],
          artistCredits: [{ id: 'artist-1', name: 'Example artist' }],
          albumName: 'Example album',
          album: null,
          albumLinkStrategy: null,
          trackTags: [],
          albumTags: [],
          artistTags: [],
          playlists: [],
          sources: ['spotify'],
          durationSec: 200,
          dateAdded: '2025-01-02T00:00:00.000Z',
          spotifyTrackId: null,
          spotifyMatch: 'unmatched',
          spotifyUrl: null,
          isrc: null,
          scrobbles: 7,
          lastListenedAt: '2026-01-04T00:00:00.000Z',
        },
      ],
      page: 1,
      size: 50,
      hasMore: false,
    }),
  })
  assert.equal(
    findCachedRow(client, trackPlaceholder, 'track-1')?.id,
    'track-1',
  )

  let calls = 0
  const unsubscribe = subscribeLibraryWrites(() => {
    calls += 1
  })
  t.after(unsubscribe)
  const before = libraryWriteState()
  channel.receive({ type: 'unknown' })
  channel.receive('write-settled')
  assert.equal(libraryWriteState(), before)
  channel.receive({ type: 'write-started' })
  const after = libraryWriteState()
  assert.equal(after.pending, before.pending)
  assert.equal(after.generation, before.generation + 1)
  assert.ok(after.settledAt >= before.settledAt)
  assert.equal(calls, 1)
  assert.equal(findCachedRow(client, trackPlaceholder, 'track-1'), undefined)
  channel.receive({ type: 'write-settled' })
  assert.equal(libraryWriteState().generation, after.generation + 1)
  assert.equal(calls, 2)
  assert.equal(FakeChannel.opened.length, 1)
  assert.equal(channel.posted.length, 2)
})
