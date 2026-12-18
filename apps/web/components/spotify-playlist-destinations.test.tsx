import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { LibraryPlaylistSummarySchema } from '@repo/schemas/library-playlists'
import { SpotifyAccountStatusSchema } from '@repo/schemas/spotify'
import { PlaylistSummarySchema } from '@repo/schemas/tracks'
import {
  itemSubject,
  libraryPlaylistPickerKey,
} from '@/utils/library-playlists'
import { MusicPickerContent } from './library-playlist-picker'
import { useAddToPlaylist } from './playlist-addition-controls'
import { ConfigContext } from './providers'

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in UI tests')
})

const account = SpotifyAccountStatusSchema.parse({
  configured: true,
  connected: true,
  expiresAt: null,
  scope: null,
  redirectUri: null,
  playback: false,
  playlists: true,
  playlistChanges: true,
})

const summary = {
  source: 'spotify',
  ownerName: 'Example owner',
  description: null,
  artworkUrl: null,
  spotifyUrl: null,
  importedAt: '2026-01-02T00:00:00.000Z',
  trackCount: 12,
  linkedTrackCount: 7,
  albumCount: 3,
  durationSec: 3900,
}

// The server lists only playlists that accept additions.
const writable = [
  PlaylistSummarySchema.parse({
    ...summary,
    id: 'p1',
    name: 'Synthetic mix',
    acceptsAdditions: true,
  }),
  PlaylistSummarySchema.parse({
    ...summary,
    id: 'p3',
    name: 'Second mix',
    acceptsAdditions: true,
  }),
]
const pickerKey = ['playlists', 'folder-picker', 'albums', '', true]
const localPickerKey = [
  ...libraryPlaylistPickerKey('albums', '', 'item-1'),
  'hierarchy',
]
const subject = itemSubject('albums', {
  id: 'item-1',
  title: 'Synthetic album',
})
const manual = LibraryPlaylistSummarySchema.parse({
  id: 'p2',
  name: 'Manual mix',
  type: 'playlist',
  library: 'albums',
  view: null,
  entryCount: 3,
  updatedAt: '2026-01-02T00:00:00.000Z',
})

function pickerPage(items = writable) {
  return { items, page: 1, size: 25, hasMore: false, totalCount: items.length }
}

function pages(...items: Array<ReturnType<typeof pickerPage>>) {
  return { pages: items, pageParams: items.map(({ page }) => page) }
}

function render(
  data: Array<[unknown[], unknown]>,
  children: React.ReactNode,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  for (const [key, value] of data) client.setQueryData(key, value)
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          {children}
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

function results() {
  return (
    <MusicPickerContent
      mediaType="album"
      itemId="item-1"
      subject={subject}
      spotifySubject={subject}
      spotifyOnly={false}
      panel={{ current: null }}
      headingId="picker-heading"
      suggestedName=""
      close={() => assert.fail('Rendering does not close')}
    />
  )
}

function Notice({ mediaType }: { mediaType: 'album' | 'track' }) {
  return <>{useAddToPlaylist(mediaType, 'item-1').notice}</>
}

test('the picker groups editable Spotify and manual playlists in the same folder', () => {
  const folderId = 'folder-1'
  const html = render(
    [
      [['spotify-account'], account],
      [pickerKey, pages(pickerPage())],
      [
        localPickerKey,
        { pageParams: [1], pages: [{ ...pickerPage([]), items: [manual] }] },
      ],
      [
        ['library-playlists', 'folders', 'albums'],
        {
          folders: [
            {
              id: folderId,
              name: 'Listening',
              library: 'albums',
              parentId: null,
              updatedAt: manual.updatedAt,
            },
          ],
          members: [
            { playlistId: 'p1', folderId, origin: 'imported' },
            { playlistId: manual.id, folderId, origin: 'library' },
          ],
        },
      ],
    ],
    results(),
  )
  assert.match(html, /role="region" aria-label="Playlists"/)
  assert.match(
    html,
    /role="group" aria-label="Listening".*>Manual mix<.*>Synthetic mix<\/span><span class="ds-muted">Spotify · 12 tracks/,
  )
  assert.match(html, />Second mix</)
  assert.doesNotMatch(html, /Filter playlists/)
})

test('a Spotify playlist with an addition running for the item cannot be chosen again', async () => {
  const client = new QueryClient()
  let complete: (() => void) | undefined
  const pending = new Promise<void>((resolve) => {
    complete = resolve
  })
  const addition = client
    .getMutationCache()
    .build(client, {
      mutationKey: [
        'add-to-spotify-playlist',
        'album',
        'item-1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ],
      mutationFn: () => pending,
    })
    .execute({ id: 'p1' })
  try {
    const html = render(
      [
        [['spotify-account'], account],
        [pickerKey, pages(pickerPage())],
      ],
      results(),
      client,
    )
    assert.match(html, /disabled="" title="Synthetic mix"/)
    assert.doesNotMatch(html, /disabled="" title="Second mix"/)
  } finally {
    complete?.()
    await addition
  }
})

test('further Spotify pages remain reachable and an empty result explains eligibility', () => {
  const firstPage = Array.from({ length: 25 }, (_, index) =>
    PlaylistSummarySchema.parse({
      ...summary,
      id: 'mix-' + index,
      name: 'Mix ' + index,
      acceptsAdditions: true,
    }),
  )
  const first = { ...pickerPage(firstPage), hasMore: true, totalCount: 27 }
  const cached = (result: ReturnType<typeof pages>) =>
    render(
      [
        [['spotify-account'], account],
        [pickerKey, result],
      ],
      results(),
    )
  const long = cached(pages(first))
  assert.match(long, /Mix 24/)
  assert.doesNotMatch(long, /Load more playlists/)
  assert.match(long, /data-placeholder=""/)
  assert.doesNotMatch(long, /Synthetic mix/)
  const complete = cached(
    pages(first, { ...pickerPage(), page: 2, totalCount: 27 }),
  )
  assert.match(complete, /Mix 24/)
  assert.match(complete, /Synthetic mix/)
  assert.doesNotMatch(complete, /data-placeholder=""/)
  assert.match(
    render([[['spotify-account'], account]], results()),
    /class="ds-skel"/,
  )
  const empty = cached(pages(pickerPage([])))
  assert.match(empty, /No imported playlist accepts albums\./)
  assert.match(empty, /href="\/imports\/spotify-playlists\?mediaType=album"/)
})

test('a connection without playlist changes offers to allow them instead', () => {
  const html = render(
    [[['spotify-account'], { ...account, playlistChanges: false }]],
    <Notice mediaType="album" />,
  )
  assert.match(html, /The Spotify connection does not allow playlist changes\./)
  assert.match(html, />Allow playlist changes</)
})

test('without a Spotify connection the notice links to the playlist import page of its library', () => {
  for (const mediaType of ['album', 'track'] as const)
    assert.match(
      render(
        [[['spotify-account'], { ...account, connected: false }]],
        <Notice mediaType={mediaType} />,
      ),
      new RegExp(
        `href="/imports/spotify-playlists\\?mediaType=${mediaType}">Connect Spotify`,
      ),
    )
  assert.equal(
    render([[['spotify-account'], account]], <Notice mediaType="track" />),
    '',
  )
})
