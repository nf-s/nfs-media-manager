import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { AlbumDetailSchema } from '@repo/schemas/media'
import AlbumTracksTable, { albumTrackPreviewLimit } from './album-tracks-table'
import { tableHeaderHeight, tableRowHeight } from '@/hooks/useVirtualTable'
import { ConfigContext } from './providers'
import { PlaybackViewContext } from './playback-provider'
import { idlePlaybackState } from '@/utils/playback-engine'
import { albumTrackView } from '@/utils/playback-source'
import { albumUnlistedNamesKey } from '@/utils/track-versions'
import {
  orderedTrackBrowseFields,
  trackColumnWidth,
} from '@/utils/track-browse'

// Detail components import CSS modules; class names are not under test.
require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in UI tests')
})
function albumTrack(
  position: number,
  title: string,
  spotifyTrackId: string | null,
  durationSec: number | null,
) {
  return {
    position,
    track: {
      id: `fixture-track-${position}`,
      mediaType: 'track',
      title,
      artworkUrl: null,
      releaseDate: null,
      artists: ['Fixture artist'],
      albumName: 'Fixture album',
      album: { id: 'fixture-album', title: 'Fixture album' },
      albumLinkStrategy: null,
      albumTags: [],
      playlists: [],
      sources: ['album'],
      durationSec,
      dateAdded: null,
      spotifyTrackId,
      spotifyMatch: spotifyTrackId ? 'album-track-list' : 'unmatched',
      spotifyUrl: spotifyTrackId
        ? `https://open.spotify.com/track/${spotifyTrackId}`
        : null,
      isrc: null,
      scrobbles: 0,
      lastListenedAt: null,
    },
  }
}

const album = AlbumDetailSchema.parse({
  id: 'fixture-album',
  mediaType: 'album',
  slug: 'fixture-album',
  title: 'Fixture album',
  originalTitle: null,
  summary: null,
  artworkUrl: null,
  releaseDate: null,
  sourceLabel: null,
  metadata: null,
  tags: [],
  credits: [],
  links: [],
  providerReferences: [],
  playlists: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  dateAdded: null,
  durationSec: null,
  spotifyUrl: `https://open.spotify.com/album/${'A'.repeat(22)}`,
  trackCount: 3,
  tracks: [
    albumTrack(1, 'Song A', 'B'.repeat(22), 180),
    albumTrack(2, 'Song Z', 'C'.repeat(22), 200),
    albumTrack(3, 'Instrumental', 'D'.repeat(22), 220),
  ],
})

function noNavigation(): never {
  throw new Error('Unexpected navigation')
}
const router = {
  back: noNavigation,
  forward: noNavigation,
  refresh: noNavigation,
  hmrRefresh: noNavigation,
  push: noNavigation,
  replace: noNavigation,
  prefetch: noNavigation,
}

async function render(search: URLSearchParams, detail = false, record = album) {
  const Detail = detail ? (await import('./media-detail')).default : null
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(['album', record.id], record)
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{ appUrl: 'http://localhost', apiBaseUrl: 'http://localhost' }}
        >
          <SearchParamsContext.Provider value={search}>
            <PlaybackViewContext.Provider
              value={{
                ...idlePlaybackState,
                enabled: true,
                connection: 'connected',
              }}
            >
              <AppRouterContext.Provider value={router}>
                {Detail ? (
                  <Detail mediaType="album" id={record.id} />
                ) : (
                  <AlbumTracksTable album={record} />
                )}
              </AppRouterContext.Provider>
            </PlaybackViewContext.Provider>
          </SearchParamsContext.Provider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

function returnParams() {
  const view = albumTrackView(
    JSON.stringify({
      id: album.id,
      q: 'Song ',
      sortBy: 'title',
      direction: 'desc',
    }),
    album.id,
  )
  return new URLSearchParams({
    item: album.id,
    albumTrackView: JSON.stringify(view),
    tab: 'tracks',
  })
}

test('album track tables are compact and restore a playback source sort', async () => {
  const html = await render(returnParams())
  assert.doesNotMatch(html, /aria-label="(Grid|List|Table) view"|type="search"/)
  assert.match(
    html,
    /<table class="ds-table" data-layout="fixed" aria-label="Album tracks"/,
  )
  assert.match(
    html,
    /<th scope="col" data-sticky="edge" style="--ds-sticky-left:92px" aria-sort="descending"><button type="button" class="ds-th-sort">Title/,
  )
  assert.ok(html.indexOf('Play Song Z') < html.indexOf('Play Song A'))
  assert.ok(html.indexOf('Play Song Z') < html.indexOf('Add Song Z to queue'))
  assert.match(html, /Instrumental/)
  assert.doesNotMatch(html, />Artists</)
  assert.match(html, /<td data-align="end">3:20<\/td>/)
})

function browseWidth(key: string) {
  const field = orderedTrackBrowseFields.find((item) => item.key === key)
  assert.ok(field)
  return trackColumnWidth(field)
}

function colWidth(px: number) {
  return `<col style="width:min(${px}px, var(--ds-col-max, ${px}px))"/>`
}

test('album track rows use Browse cells with both numeric headers inside the default drawer', async () => {
  const html = await render(new URLSearchParams())
  // Selection, then the track number, the Title that takes the spare width,
  // then Duration and Scrobbles within the drawer's 567px table viewport.
  assert.ok(
    html.includes(
      `<colgroup>${colWidth(36)}${colWidth(56)}<col/>${colWidth(84)}${colWidth(96)}${colWidth(120)}</colgroup>`,
    ),
  )
  assert.match(
    html,
    /<th scope="col" data-align="end" data-sticky="" style="--ds-sticky-left:36px" aria-sort="ascending"><button type="button" class="ds-th-sort" aria-label="Track number">#<svg/,
  )
  assert.match(html, /aria-valuenow="248"[^>]*><\/span><\/th>/)
  assert.doesNotMatch(html, /ds-thumb|bi-thumb-link/)
  // Without a cover the title comes first, then the play group with More.
  assert.match(
    html,
    /<td class="ds-muted" data-align="end" data-sticky="" style="--ds-sticky-left:36px">1<\/td><td data-sticky="edge" style="--ds-sticky-left:92px"><span class="ds-cell-id"><a class="ds-cell-title" title="Song A" href="\/tracks\/fixture-track-1">Song A<\/a><span class="ds-play" data-place="row"><button[^>]*aria-label="Play Song A"/,
  )
  assert.match(html, /aria-label="More actions for Song A"/)
  assert.match(html, /aria-label="No tracks played"/)
  assert.doesNotMatch(html, /NaN%|Infinity%/)
  // Duration and Scrobbles as Browse values.
  assert.match(
    html,
    /<td data-align="end">3:00<\/td><td data-align="end">0<\/td>/,
  )
  // The default order is the track list's.
  assert.ok(html.indexOf('Play Song A') < html.indexOf('Play Song Z'))
  assert.ok(html.indexOf('Play Song Z') < html.indexOf('Play Instrumental'))
})

const albumCover = 'https://example.com/album.jpg'

function withCovers(covers: (string | null)[]) {
  return {
    ...album,
    artworkUrl: albumCover,
    tracks: album.tracks.map(({ track, ...entry }, index) => ({
      ...entry,
      track: { ...track, artworkUrl: covers[index] ?? null },
    })),
  }
}

test('repeated album covers take no space in the title column', async () => {
  const html = await render(
    new URLSearchParams(),
    false,
    withCovers([albumCover, albumCover, albumCover]),
  )
  assert.doesNotMatch(html, /ds-thumb|bi-thumb-link/)
  assert.match(html, /aria-label="Resize Title"[^>]*aria-valuenow="248"/)
})

test('one distinct cover keeps the Browse width and aligns missing and repeated covers', async () => {
  const html = await render(
    new URLSearchParams(),
    false,
    withCovers([albumCover, albumCover + '?edition=2', null]),
  )
  assert.match(html, /aria-label="Resize Title"[^>]*aria-valuenow="280"/)
  assert.equal(html.match(/class="bi-thumb-link"/g)?.length, 1)
  assert.match(
    html,
    /class="bi-thumb-link" aria-label="Open details for Song Z"/,
  )
  assert.equal(
    html.match(/class="ds-thumb-slot" aria-hidden="true"/g)?.length,
    2,
  )
  assert.doesNotMatch(html, />Artists</)
})

test('a compilation shows Artists as the Browse artist value', async () => {
  const compilationTracks = withCovers([
    'https://example.com/a.jpg',
    albumCover,
    'https://example.com/b.jpg',
  ])
  const compilation = AlbumDetailSchema.parse({
    ...compilationTracks,
    tracks: compilationTracks.tracks.map((entry, index) =>
      index === 1
        ? { ...entry, track: { ...entry.track, artists: ['Guest artist'] } }
        : index === 2
          ? { ...entry, track: { ...entry.track, inLibrary: false } }
          : entry,
    ),
  })
  const client = new QueryClient()
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SearchParamsContext.Provider value={new URLSearchParams()}>
        <AppRouterContext.Provider value={router}>
          <AlbumTracksTable album={compilation} />
        </AppRouterContext.Provider>
      </SearchParamsContext.Provider>
    </QueryClientProvider>,
  )
  assert.ok(
    html.includes(
      `${colWidth(56)}<col/>${colWidth(browseWidth('artist'))}${colWidth(84)}`,
    ),
  )
  assert.match(html, /<button type="button" class="ds-th-sort">Artists</)
  assert.equal(html.match(/class="bi-thumb-link"/g)?.length, 2)
  assert.match(
    html,
    /class="ds-thumb-slot" aria-hidden="true"><\/span><a class="ds-cell-title" title="Song Z"/,
  )
  assert.doesNotMatch(html, /Outside library/)
  assert.match(html, />Instrumental<\/a><span class="ds-play"/)
  // Without a page of its own, the artist opens Tracks filtered to it.
  assert.match(
    html,
    /<td><span class="inline-values"><span data-workspace-href="\/tracks\?filters=[^"]*Guest\+artist[^"]*"[^>]*>Guest artist<\/span><\/span><\/td>/,
  )
})

test('an old Tracks link opens the album Overview with its saved table order', async () => {
  const html = await render(returnParams(), true)
  const tabs = [...html.matchAll(/role="tab"[^>]*>([^<]+)</g)].map(
    (match) => match[1],
  )
  assert.deepEqual(tabs, [
    'Overview',
    'Appears in',
    'Similar',
    'Listening',
    'Sources',
    'Edit',
  ])
  assert.match(html, /role="tab" aria-selected="true"[^>]*>Overview/)
  assert.match(html, /<h3>Tracks<\/h3>/)
  assert.match(html, /aria-label="Tracks heard"[^>]*aria-valuetext="0 of 3"/)
  assert.match(html, /aria-label="Album tracks"/)
  assert.ok(html.indexOf('Play Song Z') < html.indexOf('Play Song A'))
  assert.doesNotMatch(html, /<h3>Playlists<\/h3>/)
  assert.match(html, /aria-expanded="false"[^>]*>All fields</)
})

test('the album preview adds only whole rows that fit below the header', () => {
  const roomForThirty = tableHeaderHeight + 30 * tableRowHeight
  assert.equal(albumTrackPreviewLimit(0), 20)
  assert.equal(albumTrackPreviewLimit(roomForThirty - 1), 29)
  assert.equal(albumTrackPreviewLimit(roomForThirty), 30)
})

test('long albums initially show twenty tracks and compilations add Artists', async () => {
  const tracks = Array.from({ length: 21 }, (_, index) => {
    const entry = albumTrack(index + 1, `Track ${index + 1}`, null, 100)
    entry.track.scrobbles = index
    return index === 3
      ? { ...entry, track: { ...entry.track, artists: ['Guest artist'] } }
      : entry
  })
  const long = AlbumDetailSchema.parse({
    ...album,
    credits: [
      { id: 'a1', name: 'Fixture artist', role: 'artist', billingOrder: 0 },
    ],
    tracks,
  })
  const client = new QueryClient()
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SearchParamsContext.Provider value={new URLSearchParams()}>
        <AppRouterContext.Provider value={router}>
          <AlbumTracksTable album={long} />
        </AppRouterContext.Provider>
      </SearchParamsContext.Provider>
    </QueryClientProvider>,
  )
  assert.match(html, />Artists</)
  assert.match(html, />Track 20</)
  assert.doesNotMatch(html, />Track 21</)
  assert.match(
    html,
    /aria-valuetext="10 scrobbles, most played track 20"[^>]*><div class="ds-meter"><i style="width:50%"/,
  )
  assert.match(html, /aria-expanded="false">Show all 21</)
})

function renderWithUnlisted(
  names: Array<{ trackId: string; trackName: string; scrobbles: number }>,
  subject = album,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(albumUnlistedNamesKey(subject.id), {
    names: names.map((name) => ({
      ...name,
      artistKey: 'fixture artist',
      trackKey: name.trackName.toLowerCase(),
      artistName: 'Fixture artist',
    })),
  })
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{ appUrl: 'http://localhost', apiBaseUrl: 'http://localhost' }}
        >
          <SearchParamsContext.Provider value={new URLSearchParams()}>
            <AppRouterContext.Provider value={router}>
              <AlbumTracksTable album={subject} />
            </AppRouterContext.Provider>
          </SearchParamsContext.Provider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

test('album tracks and the names scrobbled under the album can be selected to merge', () => {
  const html = renderWithUnlisted([
    { trackId: 'lastfm-song-a', trackName: 'Song A (Live)', scrobbles: 12 },
    { trackId: 'lastfm-song-b', trackName: 'Song B', scrobbles: 4 },
  ])
  assert.match(
    html,
    /<th scope="col"[^>]*><input type="checkbox" class="ds-check" aria-label="Select visible rows"\/><\/th>/,
  )
  assert.match(html, /aria-label="Select row 1, Song A"/)
  assert.match(html, /aria-label="Select row 3, Instrumental"/)
  assert.match(
    html,
    /<tr data-group=""><td colSpan="6">Scrobbled under this album, not on its track list<\/td><\/tr>/,
  )
  const group = html.indexOf('Scrobbled under this album')
  assert.ok(html.indexOf('Play Instrumental') < group)
  assert.ok(
    group < html.indexOf('Select row 4, Song A (Live) by Fixture artist'),
  )
  assert.ok(
    html.indexOf('Select row 4, Song A (Live) by Fixture artist') <
      html.indexOf('Select row 5, Song B by Fixture artist'),
  )
  assert.match(html, /href="\/tracks\/lastfm-song-a"[^>]*>Song A \(Live\)</)
  assert.match(html, /<td data-align="end">12<\/td>/)
  assert.match(html, /aria-valuetext="4 scrobbles, most played track 12"/)
  // The selection bar is hidden until a row is selected.
  assert.doesNotMatch(html, /ds-selection-footer/)
})

test('a name scrobbled under the album is listed once its whole track list shows', () => {
  const tracks = Array.from({ length: 21 }, (_, index) =>
    albumTrack(index + 1, `Track ${index + 1}`, null, 100),
  )
  const long = AlbumDetailSchema.parse({ ...album, tracks })
  const html = renderWithUnlisted(
    [{ trackId: 'lastfm-track', trackName: 'Bonus', scrobbles: 2 }],
    long,
  )
  assert.doesNotMatch(html, /Scrobbled under this album|Bonus/)
  assert.match(html, />Show all 21</)
  assert.doesNotMatch(
    renderWithUnlisted([]),
    /Scrobbled under this album, not on its track list/,
  )
})
