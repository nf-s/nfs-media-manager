import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SpotifyAccountStatusSchema } from '@repo/schemas/spotify'
import { PlaylistSummarySchema } from '@repo/schemas/tracks'
import {
  ImportedPlaylistResults,
  useAddToPlaylist,
} from './playlist-addition-controls'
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
const pickerKey = ['playlists', 'picker', '', 1]

function pickerPage(items = writable) {
  return { items, page: 1, size: 25, hasMore: false, totalCount: items.length }
}

function render(data: Array<[unknown[], unknown]>, children: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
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

function results(busy: (id: string) => boolean = () => false) {
  return (
    <ImportedPlaylistResults
      mediaType="album"
      recentIds={[]}
      name=""
      rowHeight={32}
      busy={busy}
      onChoose={() => {
        throw new Error('Rendering does not choose')
      }}
    />
  )
}

function Notice({ mediaType }: { mediaType: 'album' | 'track' }) {
  return <>{useAddToPlaylist(mediaType, 'item-1', []).notice}</>
}

test('the picker lists Spotify playlists that accept additions under their own heading', () => {
  const html = render([[pickerKey, pickerPage()]], results())
  assert.match(html, /<div class="ds-pop-head">Spotify playlists<\/div>/)
  assert.match(
    html,
    /class="ds-menu-item"[^>]*><span class="ds-truncate">Synthetic mix<\/span><span class="ds-muted">Spotify · 12 tracks/,
  )
  assert.match(html, />Second mix</)
  assert.doesNotMatch(html, /Filter playlists/)
})

test('a Spotify playlist with an addition running for the item cannot be chosen again', () => {
  const html = render(
    [[pickerKey, pickerPage()]],
    results((id) => id === 'p1'),
  )
  assert.match(
    html,
    /disabled=""[^>]*><span class="ds-truncate">Synthetic mix</,
  )
  assert.doesNotMatch(
    html,
    /disabled=""[^>]*><span class="ds-truncate">Second mix</,
  )
})

test('a long Spotify list keeps server-backed scroll space and an empty one explains eligibility', () => {
  const firstPage = Array.from({ length: 25 }, (_, index) =>
    PlaylistSummarySchema.parse({
      ...summary,
      id: `mix-${index}`,
      name: `Mix ${index}`,
      acceptsAdditions: true,
    }),
  )
  const long = render(
    [
      [
        pickerKey,
        { ...pickerPage(firstPage), hasMore: true, totalCount: undefined },
      ],
      [['playlists', 'picker-count', ''], { totalCount: 800 }],
    ],
    results(),
  )
  assert.match(long, /aria-setsize="800"/)
  const reservedHeight = /<li aria-hidden="true" style="height:(\d+)px"/.exec(
    long,
  )?.[1]
  assert.ok(Number(reservedHeight) > 24000)
  assert.match(
    render(
      [[['playlists', 'picker-count', ''], { totalCount: 800 }]],
      results(),
    ),
    /class="dtl-pop-placeholder"[^>]*><div class="ds-skel"/,
  )
  assert.match(
    render([[pickerKey, pickerPage([])]], results()),
    /No imported playlist accepts albums\./,
  )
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
