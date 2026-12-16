import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { MixSubscriptionItemSchema } from '@repo/schemas/subscriptions'
import {
  createBrowsePlaybackSource,
  createLibraryPlaylistPlaybackSource,
  createPlaylistPlaybackSource,
  createSimilarTracksPlaybackSource,
  restorePlaybackSource,
} from './playback-source'
import type { PlayableItem, PlaybackSource } from './playback'
import {
  forgetRecentSources,
  readRecentSources,
  rememberMix,
  rememberPlaybackSource,
  removeRecentSource,
  subscribeRecentSources,
} from './recently-played'

const key = 'media-manager:recently-played-from'
function storage(t: TestContext) {
  const values = new Map<string, string>()
  const events = new EventTarget()
  const localStorage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => void values.set(name, value),
    removeItem: (name: string) => void values.delete(name),
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    },
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
  })
  return { values, localStorage }
}
const options = {
  apiBaseUrl: 'http://localhost',
  label: 'Tracks',
  total: 3,
  startIndex: 2,
}
function browse(query: string) {
  return createBrowsePlaybackSource({
    ...options,
    href: '/tracks?' + query,
    params: new URLSearchParams(query),
    collection: 'tracks',
  })
}
test('starts move to the top once, with a normalized URL and at most eight sources', (t) => {
  const { values } = storage(t)
  let changes = 0
  const stop = subscribeRecentSources(() => changes++)
  for (let i = 0; i < 9; i++)
    rememberPlaybackSource(browse('q=term+' + i + '&sortBy=title'))
  assert.equal(readRecentSources().length, 8)
  assert.equal(readRecentSources().at(-1)?.title, 'Tracks matching “term 1”')
  rememberPlaybackSource(browse('sortBy=title&q=term%203'))
  const entries = readRecentSources()
  assert.equal(entries[0]?.title, 'Tracks matching “term 3”')
  assert.equal(entries[1]?.title, 'Tracks matching “term 8”')
  assert.equal(new Set(entries.map((row) => row.title)).size, 8)
  assert.equal(readRecentSources(), entries)
  const first = entries[0]
  assert.ok(first)
  removeRecentSource(first.key)
  assert.equal(readRecentSources().length, 7)
  forgetRecentSources()
  stop()
  assert.equal(values.has(key), false)
  assert.equal(changes, 12)
  rememberPlaybackSource(browse('q=unsubscribed'))
  assert.equal(changes, 12)
})
test('invalid entries, non-app URLs and unavailable storage are harmless', (t) => {
  const { values, localStorage } = storage(t)
  rememberPlaybackSource(browse('q=clear'))
  const [entry] = readRecentSources()
  assert.ok(entry)
  for (const href of [
    'https://example.test/tracks',
    '//example.test',
    '/\\example.test',
    'javascript:bad',
    '/tracks/../login',
    '/api/v1/jobs',
    '/tracks/%FF',
  ]) {
    values.set(key, JSON.stringify([{ ...entry, href }]))
    assert.deepEqual(readRecentSources(), [])
    rememberPlaybackSource({ ...browse('q=test'), href })
    assert.deepEqual(readRecentSources(), [])
  }
  for (const raw of [
    'bad',
    '{}',
    '[{}]',
    JSON.stringify([entry, entry]),
    JSON.stringify([{ ...entry, playedAt: 'bad' }]),
    JSON.stringify([{ ...entry, replay: {} }]),
  ]) {
    values.set(key, raw)
    assert.deepEqual(readRecentSources(), [])
  }
  localStorage.setItem = () => {
    throw Error('quota')
  }
  localStorage.getItem = () => {
    throw Error('blocked')
  }
  rememberPlaybackSource(browse('q=test'))
  assert.deepEqual(readRecentSources(), [])
})
test('Browse filter and sort, text only, pending and artist sources stay distinct', (t) => {
  storage(t)
  const query = new URLSearchParams({
    q: 'rain',
    filters: JSON.stringify([{ field: 'genre', value: 'ambient' }]),
    sortBy: 'dateAdded',
    direction: 'desc',
  })
  rememberPlaybackSource(browse(query.toString()))
  assert.equal(
    readRecentSources()[0]?.detail,
    'Tag: Ambient · Search: “rain” · Added, newest first',
  )
  const source = browse('q=rain&filters=%5B%5D&ranges=%5B%5D')
  const { length, ...pending } = source
  rememberPlaybackSource({
    ...pending,
    resolve: async () => source,
    withLength: () => source,
    readPageEnd: async () => ({ end: length, hasMore: false }),
  })
  assert.equal(readRecentSources()[0]?.kind, 'search')
  assert.equal(readRecentSources()[0]?.replay, null)
  rememberPlaybackSource({
    ...source,
    title: 'Example',
    itemId: 'artist',
    href: '/artists/artist?tab=tracks',
  })
  assert.equal(readRecentSources()[0]?.kind, 'artist')
  assert.equal(readRecentSources().length, 3)
})
function track(title: string): PlayableItem {
  return {
    kind: 'track',
    title,
    uri: 'spotify:track:' + title,
    artist: 'Example',
    albumId: 'record',
    albumTitle: 'Record',
    trackCount: 1,
    artworkUrl: null,
  }
}
test('Explore preserves captured order without network reads, albums omit large selections', async (t) => {
  const { values } = storage(t)
  const tracks = [track('A'), null, track('B')]
  const source = createSimilarTracksPlaybackSource('seed', tracks, 2, {
    name: 'Explore',
    href: '/tracks/seed?tab=similar&similarSource=explore',
  })
  rememberPlaybackSource({ ...source, title: 'Seed', detail: 'Example' })
  const [entry] = readRecentSources()
  assert.ok(entry?.replay)
  assert.equal(entry.kind, 'explore')
  const restored = restorePlaybackSource(options.apiBaseUrl, {
    ...entry.replay,
    href: entry.href,
    startIndex: 0,
  })
  assert.deepEqual(await Promise.all([0, 1, 2].map(restored.load)), [
    [track('A')],
    [],
    [track('B')],
  ])
  assert.equal(readRecentSources()[0], entry)
  const album: PlaybackSource = {
    ...source,
    label: 'Record',
    href: '/albums/record',
    itemId: 'record',
    descriptor: {
      type: 'album',
      tracks: Array.from({ length: 2000 }, () => track('A')),
    },
  }
  rememberPlaybackSource(album)
  assert.equal(readRecentSources()[0]?.replay, null)
  assert.ok((values.get(key)?.length ?? Infinity) < 2000)
})
test('imported and library playlists, smart views and mixes keep independent identities', (t) => {
  storage(t)
  const id = 'list'
  rememberPlaybackSource(
    createPlaylistPlaybackSource({
      ...options,
      id,
      params: new URLSearchParams('direction=desc'),
      href: '/playlists/list',
    }),
  )
  rememberPlaybackSource(
    createLibraryPlaylistPlaybackSource({
      ...options,
      id,
      library: 'tracks',
      href: '/playlists/library/list',
    }),
  )
  rememberPlaybackSource(browse('smartPlaylist=smart'))
  rememberMix(
    MixSubscriptionItemSchema.parse({
      type: 'nts',
      id: 'nts.sample',
      sourceId: 'nts.show',
      sourceTitle: 'Station',
      sourceThumbnailUrl: null,
      title: 'Mix',
      description: '',
      tags: [],
      publishedAt: '2026-01-01T00:00:00.000Z',
      publishedPrecision: 'day',
      durationSec: 7200,
      url: 'https://example.test/show',
      artworkUrl: null,
      artists: [],
      audioUrl: 'https://audio.example.test/mix.mp3',
    }),
  )
  assert.deepEqual(
    readRecentSources().map((row) => row.key),
    [
      'mix:nts.sample',
      'library-playlist:smart',
      'library-playlist:list',
      'playlist:list',
    ],
  )
  assert.equal(readRecentSources()[0]?.href, '/mixes/nts.sample')
})
