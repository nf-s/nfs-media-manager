import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from '@tanstack/react-query'
import { SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { TrackDetailSchema, type TrackDetail } from '@repo/schemas/tracks'
import type { CatalogMembershipResult } from '@repo/schemas/manual-add'
import {
  SpotifyTrackSearchCandidateSchema,
  SpotifyTrackSearchJobSchema,
  type SpotifyTrackSearch,
  type SpotifyTrackSearchCandidate,
  type SpotifyTrackSearchJob,
} from '@repo/schemas/spotify-track-search'
import { ConfigContext } from './providers'
import { PlaybackViewContext } from './playback-provider'
import { idlePlaybackState } from '@/utils/playback-engine'
import { installDeviceSeam } from '@/utils/device-store/seam'
import {
  publishDeviceStoreStatus,
  type DeviceStoreStatus,
} from '@/utils/device-store/status'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { trackDetailOptions } from '@/utils/detail-queries'
import { beginLibraryWrite, libraryWriteState } from '@/utils/library-writes'

// The detail page imports a CSS module, which Node cannot load; class names are not under test.
require.extensions['.css'] = (module) => {
  module.exports = {}
}
let TrackDetailView: typeof import('./track-detail').default
const router = {
  back: mock.fn(),
  forward: mock.fn(),
  refresh: mock.fn(),
  hmrRefresh: mock.fn(),
  push: mock.fn(),
  replace: mock.fn(),
  prefetch: mock.fn(),
}
before(async () => {
  const detail = await import('./track-detail')
  TrackDetailView = detail.default
})

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in UI tests')
})

const scrobbled = TrackDetailSchema.parse({
  id: 'lastfm-track',
  mediaType: 'track',
  title: 'Synthetic track',
  artworkUrl: null,
  releaseDate: null,
  artists: ['Example artist'],
  artistCredits: [{ id: 'fixture-artist', name: 'Example artist' }],
  albumName: 'Recorded album',
  album: null,
  albumLinkStrategy: null,
  albumTags: [],
  playlists: [],
  sources: ['lastfm'],
  durationSec: null,
  dateAdded: '2026-01-02T00:00:00.000Z',
  spotifyTrackId: null,
  spotifyMatch: 'unmatched',
  spotifyUrl: null,
  isrc: null,
  scrobbles: 3,
  lastListenedAt: '2026-01-04T00:00:00.000Z',
  lastfmSources: [
    {
      artistKey: 'example artist',
      trackKey: 'synthetic track',
      artistName: 'Example artist',
      trackName: 'Synthetic track',
      albumNames: ['Recorded album'],
      count: 3,
      manuallyMatched: false,
      keptSeparate: false,
    },
  ],
  spotifyAlbumId: null,
  scrobbledAlbums: [],
  listedInLibrary: true,
  isrcs: [],
  listening: {
    total: 3,
    firstListenedAt: '2026-01-02T00:00:00.000Z',
    lastListenedAt: '2026-01-04T00:00:00.000Z',
    months: [{ month: '2026-01', count: 3 }],
    sources: [
      {
        artistKey: 'example artist',
        trackKey: 'synthetic track',
        artistName: 'Example artist',
        trackName: 'Synthetic track',
        count: 3,
        strategy: 'exact',
      },
    ],
  },
})

function render(
  item: TrackDetail,
  filters = '',
  view: 'detail' | 'sources' = 'detail',
  searchJob: SpotifyTrackSearchJob | null = null,
  searchCandidates: SpotifyTrackSearchCandidate[] = [],
  resultJob?: SpotifyTrackSearchJob | null,
  earlierResults?: SpotifyTrackSearch['earlierResults'],
  albumMembership?: CatalogMembershipResult['items'][number],
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(['track', item.id], item)
  if (albumMembership)
    client.setQueryData(
      ['catalog-membership', [`album:${albumMembership.externalId}`]],
      { items: [albumMembership] },
    )
  client.setQueryData(['tracks', 'spotify-track-search', item.id], {
    job: searchJob,
    query: item.title,
    candidates: searchCandidates,
    resultJob,
    earlierResults,
  })
  const params = new URLSearchParams(filters)
  if (view === 'sources') params.set('tab', 'sources')
  try {
    return renderView(client, item.id, params)
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

function renderView(
  client: QueryClient,
  id: string,
  params = new URLSearchParams(),
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <SearchParamsContext.Provider value={params}>
          <PlaybackViewContext.Provider
            value={{
              ...idlePlaybackState,
              enabled: true,
              connection: 'connected',
            }}
          >
            <AppRouterContext.Provider value={router}>
              <TrackDetailView id={id} />
            </AppRouterContext.Provider>
          </PlaybackViewContext.Provider>
        </SearchParamsContext.Provider>
      </ConfigContext.Provider>
    </QueryClientProvider>,
  )
}

function pillHref(html: string, label: string) {
  const href = new RegExp(
    `href="([^"]+)"[^>]*><span class="ds-pill-label">${label}<`,
  ).exec(html)?.[1]
  assert.ok(href, `Expected a pill link for ${label}`)
  return JSON.parse(
    new URL(href.replaceAll('&amp;', '&'), 'http://localhost').searchParams.get(
      'filters',
    ) ?? '[]',
  )
}

test('shows the known recording ID on both Sources rows before a MusicBrainz read', () => {
  const client = new QueryClient()
  const id = '11111111-1111-4111-8111-111111111111'
  const matchesKey = ['history', scrobbled.id, 'track', 'musicbrainz-matches']
  const recording = {
    externalId: id,
    manual: false,
    updatedAt: '2026-10-01T00:00:00.000Z',
    provider: 'sonovault',
  }
  client.setQueryData(['track', scrobbled.id], scrobbled)
  try {
    client.setQueryData(matchesKey, {
      recording,
      liveRecording: null,
      liveReadAt: null,
      core: null,
    })
    const html = renderView(
      client,
      scrobbled.id,
      new URLSearchParams('tab=sources'),
    )
    assert.equal(html.split('>ID known<').length - 1, 2)
    assert.equal(
      html.split('href="https://musicbrainz.org/recording/' + id + '"').length -
        1,
      2,
    )
    assert.doesNotMatch(html, /dateTime="2026-10-01T00:00:00.000Z"/)
    client.setQueryData(matchesKey, {
      recording,
      liveRecording: null,
      liveReadAt: null,
      core: {
        status: 'dismissed',
        updatedAt: recording.updatedAt,
        evidence: {
          revision: 'fixture',
          snapshotDate: '2026-10-01',
          matchedBy: 'recording',
          identities: [],
        },
      },
    })
    const dismissed = renderView(
      client,
      scrobbled.id,
      new URLSearchParams('tab=sources'),
    )
    assert.equal(dismissed.split('>ID known<').length - 1, 1)
    assert.match(dismissed, />Dismissed</)
  } finally {
    client.clear()
  }
})

test('Appears in lists playlists and collections and looks up public playlists only on request', () => {
  const html = render(scrobbled, 'tab=appearances')
  assert.match(html, /role="tab" aria-selected="true"[^>]*>Appears in</)
  assert.match(html, /<h3>Playlists and collections<\/h3>/)
  assert.match(
    html,
    /Match this track to Spotify to add it to a Spotify playlist/,
  )
  assert.match(html, /<table class="ds-table" aria-label="Appears in"/)
  assert.match(
    html,
    /<h3>Public playlists<\/h3>.*Looking up uses Soundcharts credits\./,
  )
  assert.match(html, /<button[^>]*>Look up public playlists<\/button>/)
  assert.doesNotMatch(html, /Checking Soundcharts/)
})

test('unmatched Last.fm tracks show recorded metadata, listening and an actionable source filter', () => {
  const html = render(scrobbled)
  assert.match(
    html,
    /by <span class="inline-values"><a[^>]*href="\/artists\/fixture-artist">Example artist<\/a>/,
  )
  const recordedAlbum =
    /<\/span> · on <span data-workspace-href="([^"]+)"[^>]*tabindex="0">Recorded album<\/span><\/div>/.exec(
      html,
    )?.[1]
  assert.ok(recordedAlbum)
  const albumFilter = new URL(recordedAlbum, 'http://localhost')
  assert.equal(albumFilter.pathname, '/tracks')
  assert.deepEqual(
    JSON.parse(albumFilter.searchParams.get('filters') ?? '[]'),
    [{ field: 'album', value: 'Recorded album' }],
  )
  const tabs = [...html.matchAll(/role="tab"[^>]*>([^<]+)</g)].map(
    (match) => match[1],
  )
  assert.deepEqual(tabs, ['Overview', 'Appears in', 'Similar', 'Sources'])
  assert.match(html, /<h3>Listening<\/h3>/)
  assert.match(html, /<h3>Albums<\/h3>/)
  assert.doesNotMatch(html, /<h3>Discoveries<\/h3>/)
  assert.match(
    html,
    /<h2 class="ds-detail-title">Synthetic track <button[^>]*aria-label="Match Synthetic track to Spotify"/,
  )
  assert.doesNotMatch(html, /aria-label="Find album in library/)
  assert.match(
    html,
    /data-workspace-label="Match to Spotify"[^>]*>Match to Spotify<\/button>/,
  )
  assert.match(
    html,
    /href="https:\/\/www.last.fm\/music\/Example%20artist\/_\/Synthetic%20track"/,
  )
  assert.doesNotMatch(html, /Recorded by Last.fm|Spotify has not been searched/)
  assert.match(
    html,
    /aria-label="Play Synthetic track"[^>]*disabled=""[^>]*title="No Spotify recording is available\."|disabled=""[^>]*title="No Spotify recording is available\."[^>]*aria-label="Play Synthetic track"/,
  )
  assert.match(
    html,
    /<div class="ds-detail-facts">.*<span class="ds-fact-figure">3 scrobbles<\/span><span class="ds-fact-figure">Last played [^<]+<\/span><span class="ds-fact-figure">Added [^<]+<\/span><\/div>/,
  )
  assert.doesNotMatch(html, /ds-stats|ds-stat-value/)
  assert.deepEqual(pillHref(html, 'Last.fm'), [
    { field: 'source', value: 'Last.fm' },
  ])
  assert.match(
    render(scrobbled, 'tab=playlists'),
    /role="tab" aria-selected="true"[^>]*>Appears in/,
  )
})

test('tracks with a Spotify match keep album metadata, playback and every source', () => {
  const matched = TrackDetailSchema.parse({
    ...scrobbled,
    album: { id: 'album-1', title: 'Library album' },
    albumLinkStrategy: 'album-track-list',
    albumTags: ['Electronic'],
    artistTags: ['Synth-pop'],
    durationSec: 243,
    releaseDate: '2020-01-01T00:00:00.000Z',
    sources: ['lastfm', 'spotify', 'spotify-liked'],
    spotifyTrackId: '1234567890ABCDEFGHIJKL',
    spotifyMatch: 'spotify-import',
    spotifyUrl: 'https://open.spotify.com/track/1234567890ABCDEFGHIJKL',
  })
  const html = render(matched)
  assert.match(html, /href="\/albums\/album-1">Library album<\/a>/)
  assert.doesNotMatch(html, />Add to Library</)
  assert.deepEqual(pillHref(html, 'Electronic'), [
    { field: 'albumTag', value: 'Electronic' },
  ])
  assert.match(html, /<h3>Album tags<\/h3>/)
  assert.match(html, /<h3>Artist tags<\/h3>/)
  assert.deepEqual(pillHref(html, 'Synth-Pop'), [
    { field: 'artistTag', value: 'Synth-pop' },
  ])
  assert.match(
    html,
    /<button type="button"[^>]*aria-label="Sources for Electronic"[^>]*class="browse-pill-action"/,
  )
  assert.match(
    html,
    /<button type="button"[^>]*aria-label="Sources for Synth-Pop"[^>]*class="browse-pill-action"/,
  )
  assert.match(html, /4:03/)
  assert.match(html, /aria-label="Play Synthetic track">.*Play<\/button>/)
  assert.match(
    html,
    /title="Add to queue" aria-label="Add Synthetic track to queue"><svg/,
  )
  for (const source of ['Last.fm', 'Spotify playlists', 'Liked Songs'])
    assert.ok(pillHref(html, source).length)
  assert.doesNotMatch(html, /No Spotify match/)
  // The Spotify logo, on the line under the facts.
  assert.match(
    html,
    /<div class="ds-detail-links"><span class="service-links"[^>]*><a [^>]*aria-label="Open on Spotify: Synthetic track \(opens in a new tab\)"/,
  )
  assert.doesNotMatch(html, /Open at Spotify/)
  assert.match(
    html,
    /href="https:\/\/open.spotify.com\/search\/Synthetic%20track%20Example%20artist"/,
  )
  assert.match(render(matched, '', 'sources'), /unique artist and title match/)
})

test('details list the track’s own tags first, then Sonovault’s unverified and the removed ones', () => {
  const tagged = TrackDetailSchema.parse({
    ...scrobbled,
    album: { id: 'album-1', title: 'Library album' },
    albumTags: ['Electronic', 'Synthetic Wave'],
    trackTags: ['Deep Current', 'Harbour Bass'],
    tags: {
      own: [
        { id: 'tag-deep', name: 'Deep Current', added: false, sonovault: true },
        {
          id: 'tag-harbour',
          name: 'Harbour Bass',
          added: true,
          sonovault: false,
        },
      ],
      unverified: [{ id: 'tag-glass', name: 'Glass Pop' }],
      removed: [{ id: 'tag-tide', name: 'Peak Hour Tide' }],
    },
  })
  const html = render(tagged)
  const trackTags = html.indexOf('<h3>Track tags</h3>')
  assert.ok(trackTags >= 0)
  assert.ok(trackTags < html.indexOf('<h3>Album tags</h3>'))
  // TTAG-11: a pill opens Tracks filtered on the tag at the Track location.
  assert.deepEqual(pillHref(html, 'Deep Current'), [
    { field: 'trackTag', value: 'Deep Current' },
  ])
  assert.deepEqual(pillHref(html, 'Harbour Bass'), [
    { field: 'trackTag', value: 'Harbour Bass' },
  ])
  assert.match(
    html,
    /<button type="button"[^>]*aria-label="Sources for Deep Current"[^>]*class="browse-pill-action"/,
  )
  assert.match(
    html,
    /<span class="ds-label">Sonovault, may be another version<\/span><div>.*Glass Pop.*aria-label="Sources for Glass Pop"/,
  )
  assert.doesNotMatch(
    html,
    /href="[^"]*"[^>]*><span class="ds-pill-label">Glass Pop</,
  )
  assert.match(
    html,
    /<span class="ds-label">Removed by you<\/span><div>.*Peak Hour Tide.*aria-label="Restore Peak Hour Tide"[^>]*>Restore</,
  )
  assert.match(html, />Edit tags</)
})

test('a track without tags of its own still offers Edit tags', () => {
  const html = render(scrobbled)
  assert.match(html, /<h3>Track tags<\/h3>/)
  assert.match(html, />Edit tags</)
  assert.doesNotMatch(html, /Removed by you|may be another version/)
})

test('details list every recorded ISRC with the services that reported it', () => {
  const html = render(
    TrackDetailSchema.parse({
      ...scrobbled,
      isrc: 'ZZAAA2600001',
      isrcs: [
        { isrc: 'ZZAAA2600001', providers: ['spotify'] },
        { isrc: 'ZZAAA2600002', providers: ['spotify', 'tidal'] },
      ],
    }),
  )
  assert.match(
    html,
    /<span class="ds-mono">ZZAAA2600001<\/span> <span class="ds-muted">Spotify<\/span>/,
  )
  assert.match(
    html,
    /<span class="ds-mono">ZZAAA2600002<\/span> <span class="ds-muted">Spotify, TIDAL<\/span>/,
  )
})

test('Sources offers Spotify search on uncovered tracks and opens a verified alternate directly', () => {
  assert.match(render(scrobbled, '', 'sources'), />Search Spotify<\/button>/)
  const alternate = render(
    TrackDetailSchema.parse({
      ...scrobbled,
      spotifyAlternate: {
        trackId: 'alternate-recording',
        name: 'Synthetic track',
        albumName: null,
        identifier: '1234567890ABCDEFGHIJKL',
      },
    }),
    '',
    'sources',
  )
  assert.match(alternate, /Other Spotify version/)
  assert.match(alternate, /href="\/tracks\/alternate-recording\?tab=sources"/)
  assert.doesNotMatch(alternate, />Search Spotify<\/button>/)
})

test('Spotify Sources opens the exact playback recording and its saved match evidence', () => {
  const spotifyId = '1234567890ABCDEFGHIJKL'
  const isrc = 'ZZAAA2600001'
  const historical = { source: 'spotify', isrc }
  const withReceipt = {
    source: 'sonovault',
    isrc,
    jobId: 'playback-lookup',
    responseId: 'lookup-response',
  }
  for (const evidence of [historical, withReceipt]) {
    const track = TrackDetailSchema.parse({
      ...scrobbled,
      inLibrary: false,
      spotifyTrackId: null,
      playbackSpotifyTrackId: spotifyId,
      playbackMatch: evidence,
    })
    const html = render(track, 'sourceProvider=spotify', 'sources')
    assert.match(html, />Playback match</)
    assert.match(html, /<h4>Playback evidence<\/h4>/)
    assert.match(html, /ZZAAA2600001<\/span> matched by (Spotify|Sonovault)/)
    assert.match(
      html,
      /href="https:\/\/open\.spotify\.com\/search\/Synthetic%20track%20Example%20artist"/,
    )
    if ('jobId' in evidence)
      assert.match(
        html,
        /href="\/jobs\/playback-lookup\?tab=data&amp;jobResponse=lookup-response"/,
      )
    else assert.doesNotMatch(html, /Open response|Open job data/)
    assert.match(html, />Search Spotify<\/button>/)
    assert.doesNotMatch(html, />Unmatched</)
  }
})

const completedSearch = SpotifyTrackSearchJobSchema.parse({
  jobId: 'fixture-search',
  status: 'succeeded',
  resultCount: null,
  errorMessage: null,
  createdAt: '2026-01-03T00:00:00.000Z',
  startedAt: '2026-01-03T00:00:00.000Z',
  finishedAt: '2026-01-03T00:00:01.000Z',
})

const savedCandidate = SpotifyTrackSearchCandidateSchema.parse({
  spotifyTrackId: '1234567890ABCDEFGHIJKL',
  title: 'Synthetic track',
  artists: ['Example artist'],
  albumName: 'Catalog album',
  spotifyAlbumId: null,
  durationSec: 180,
  isrc: null,
  artworkUrl: null,
  spotifyUrl: 'https://open.spotify.com/track/1234567890ABCDEFGHIJKL',
})

test('expanded unmatched Spotify Sources shows selectable saved candidates without another search', () => {
  for (const resultCount of [1, null]) {
    const html = render(
      scrobbled,
      'sourceProvider=spotify',
      'sources',
      { ...completedSearch, resultCount },
      [savedCandidate],
    )
    assert.match(html, />Unmatched</)
    assert.match(html, /<details class="ds-source" open=""/)
    assert.match(html, /Saved Spotify matches/)
    assert.match(html, /aria-label="Review Synthetic track from Catalog album"/)
  }
})

test('an empty recent search keeps older saved Spotify results in the expanded source', () => {
  const html = render(
    scrobbled,
    'sourceProvider=spotify',
    'sources',
    { ...completedSearch, jobId: 'latest-empty-search', resultCount: 0 },
    [savedCandidate],
    { ...completedSearch, resultCount: 1 },
  )
  assert.match(html, /Saved Spotify matches/)
  assert.match(html, /Search from /)
  assert.match(html, /aria-label="Review Synthetic track from Catalog album"/)
  assert.doesNotMatch(html, />No matches</)
})

test('expanded Spotify Sources shows distinct candidates from both successful searches', () => {
  const older = { ...completedSearch, jobId: 'earlier-search', resultCount: 1 }
  const html = render(
    scrobbled,
    'sourceProvider=spotify',
    'sources',
    { ...completedSearch, resultCount: 1 },
    [savedCandidate],
    undefined,
    [
      {
        job: older,
        query: 'Earlier query',
        candidates: [
          {
            ...savedCandidate,
            spotifyTrackId: 'ABCDEFGHIJKLMNOPQRSTUV',
            spotifyUrl: 'https://open.spotify.com/track/ABCDEFGHIJKLMNOPQRSTUV',
            title: 'Earlier candidate',
          },
        ],
      },
    ],
  )
  assert.match(html, /aria-label="Review Synthetic track from Catalog album"/)
  assert.match(html, /aria-label="Review Earlier candidate from Catalog album"/)
})

test('an alternate Spotify version leaves the saved candidates read-only', () => {
  const track = TrackDetailSchema.parse({
    ...scrobbled,
    spotifyAlternate: {
      trackId: 'alternate-recording',
      name: 'Synthetic track',
      albumName: null,
      identifier: 'ABCDEFGHIJKLMNOPQRSTUV',
    },
  })
  const html = render(
    track,
    'sourceProvider=spotify',
    'sources',
    { ...completedSearch, resultCount: 1 },
    [savedCandidate],
  )
  assert.match(html, /Open version/)
  assert.match(html, /Saved Spotify matches/)
  assert.match(html, /Catalog album/)
  assert.doesNotMatch(
    html,
    /Search Spotify|Review Synthetic track from Catalog album/,
  )
})

test('unmatched Sources opens Spotify search when there are no saved candidates', () => {
  const empty = render(scrobbled, '', 'sources', {
    ...completedSearch,
    resultCount: 0,
  })
  assert.match(empty, />No matches</)
  assert.match(empty, /aria-haspopup="dialog"[^>]*>Search Spotify<\/button>/)
  assert.doesNotMatch(empty, /Match to Spotify/)
})

test('unmatched Sources can open the search panel while a lookup runs', () => {
  const running = render(scrobbled, '', 'sources', {
    ...completedSearch,
    status: 'running',
    finishedAt: null,
  })
  assert.match(running, />Running</)
  assert.match(running, /aria-haspopup="dialog"[^>]*>Search Spotify<\/button>/)
  assert.doesNotMatch(running, /Match to Spotify/)
})

test('album-derived Spotify IDs identify the stored track list that supplied them', () => {
  const html = render(
    TrackDetailSchema.parse({
      ...scrobbled,
      album: { id: 'album-1', title: 'Library album' },
      spotifyTrackId: '1234567890ABCDEFGHIJKL',
      spotifyUrl: 'https://open.spotify.com/track/1234567890ABCDEFGHIJKL',
      spotifyMatch: 'album-track-list',
    }),
    '',
    'sources',
  )
  assert.match(html, /stored track list supplied the Spotify track ID/)
  assert.doesNotMatch(html, />Search Spotify<\/button>/)
  assert.doesNotMatch(html, /Spotify ID came from a playlist/)
})

test('manual source choices are identified separately from automatic matches', () => {
  const html = render(
    TrackDetailSchema.parse({
      ...scrobbled,
      spotifyTrackId: '1234567890ABCDEFGHIJKL',
      spotifyUrl: 'https://open.spotify.com/track/1234567890ABCDEFGHIJKL',
      spotifyMatch: 'spotify-import',
      lastfmSources: scrobbled.lastfmSources.map((source) => ({
        ...source,
        manuallyMatched: true,
      })),
    }),
    '',
    'sources',
  )
  assert.match(html, /chosen manually/)
  assert.match(html, /Manually matched/)
  assert.match(html, />Add scrobbled name<\/button>/)
  assert.match(html, />Merge Last.fm names<\/button>/)
  assert.doesNotMatch(html, />Merge with Spotify track<\/button>/)
  assert.doesNotMatch(html, /unique artist and title match/)
})

test('source metadata reflects an active exclusion filter', () => {
  const filters = new URLSearchParams({
    filters: JSON.stringify([
      { field: 'source', value: 'Last.fm', mode: 'exclude' },
    ]),
  })
  assert.match(
    render(scrobbled, filters.toString()),
    /class="ds-pill" data-mode="exclude"[^>]*><span class="ds-pill-label">Last.fm</,
  )
})

test('Sources lists the recorded and scrobbled Last.fm names in tables', () => {
  const html = render(scrobbled, '', 'sources')
  assert.match(html, /<h3>Recorded by Last.fm<\/h3>/)
  assert.match(
    html,
    /<table class="ds-table" data-layout="fixed" aria-label="Scrobbled names"/,
  )
  assert.match(html, /Example artist — Synthetic track/)
  assert.match(html, />Add scrobbled name<\/button>/)
  assert.match(html, />Merge Last.fm names<\/button>/)
  assert.match(html, />Merge with Spotify track<\/button>/)
  assert.match(
    html,
    /aria-label="Change match for Synthetic track by Example artist"/,
  )
  assert.match(html, /aria-label="Remove Synthetic track by Example artist"/)
  assert.match(
    html,
    /https:\/\/www.last.fm\/music\/Example%20artist\/_\/Synthetic%20track/,
  )
})

test('Sources offers to add a missing Spotify album and warns about albums that do not list the track', () => {
  const externalId = '1234567890ABCDEFGHIJKL'
  const html = render(
    TrackDetailSchema.parse({
      ...scrobbled,
      albumName: 'Harbour Lights',
      spotifyAlbumId: externalId,
      scrobbledAlbums: [
        { id: 'fixture-single', title: 'Harbour Lights', scrobbles: 115 },
        { id: 'fixture-live', title: 'Live Set', scrobbles: 1 },
      ],
    }),
    '',
    'sources',
    null,
    [],
    undefined,
    undefined,
    { mediaType: 'album', externalId, mediaItemId: null, ambiguous: false },
  )
  assert.equal(html.match(/<h3>Album<\/h3>/g)?.length, 1)
  assert.match(
    html,
    />Harbour Lights<\/a><\/span><span class="ds-actions">.*?href="https:\/\/open\.spotify\.com\/album\/1234567890ABCDEFGHIJKL".*?<button[^>]*aria-label="More actions for Harbour Lights"[^>]*>.*?<div [^>]*role="menu"[^>]*><button type="button" role="menuitem" class="ds-menu-item"><svg[^>]*lucide-book-plus[^>]*>.*?<\/svg>Add to Library<\/button>/,
  )
  assert.match(
    html,
    /data-tone="attention" role="status"><svg[^>]*>.*?<\/svg><span>115 plays of this track are counted on “<a[^>]*href="\/albums\/fixture-single"[^>]*>Harbour Lights<\/a>”, which does not list it\.<\/span><\/div>/,
  )
  assert.match(
    html,
    /1 play of this track is counted on “<a[^>]*href="\/albums\/fixture-live"[^>]*>Live Set<\/a>”, which does not list it\./,
  )
})

test('offers an exact Spotify album add on Overview even without an album name', () => {
  const externalId = '1234567890ABCDEFGHIJKL'
  const html = render(
    TrackDetailSchema.parse({
      ...scrobbled,
      albumName: null,
      spotifyAlbumId: externalId,
    }),
    '',
    'detail',
    null,
    [],
    undefined,
    undefined,
    { mediaType: 'album', externalId, mediaItemId: null, ambiguous: false },
  )
  assert.match(
    html,
    /<span class="ds-row-title"[^>]*>Album<\/span><span class="ds-row-by"><a [^>]*>Recorded album<\/a><\/span>.*<button[^>]*aria-label="More actions for Album"[^>]*>.*?<div [^>]*role="menu"[^>]*><button type="button" role="menuitem" class="ds-menu-item"><svg[^>]*lucide-book-plus[^>]*>.*?<\/svg>Add to Library<\/button>/,
  )
})

test('Sources keeps the Spotify link and withholds add while release membership is unresolved', () => {
  const externalId = '1234567890ABCDEFGHIJKL'
  const html = render(
    { ...scrobbled, spotifyAlbumId: externalId },
    '',
    'sources',
  )
  assert.ok(
    html.includes(`href="https://open.spotify.com/album/${externalId}"`),
  )
  assert.doesNotMatch(html, />Add to Library<|lucide-book-plus/)
})

test('shows the recorded name in Sources without offering an album search', () => {
  const html = render(scrobbled, '', 'sources')
  assert.match(html, /“Recorded album” has no linked library album\./)
  assert.doesNotMatch(html, /aria-label="Find album in library/)
})

test('a legacy Spotify match opens by track ID instead of a name-linked album', () => {
  const html = render({
    ...scrobbled,
    spotifyTrackId: '1234567890ABCDEFGHIJKL',
    spotifyMatch: 'spotify-search',
    album: { id: 'name-matched-album', title: 'Name matched album' },
    albumLinkStrategy: 'album-title',
  })
  assert.match(
    html,
    /href="\/albums\/from-track\?trackId=lastfm-track"[^>]*>Recorded album<\/a>/,
  )
  assert.doesNotMatch(
    html,
    /name-matched-album|Find album in library|Match Synthetic track to Spotify/,
  )
})

test('an unmatched track outside the library has no title match action', () => {
  const html = render({ ...scrobbled, inLibrary: false })
  assert.doesNotMatch(
    html,
    /Match Synthetic track to Spotify|Find album in library/,
  )
})

test('Sources marks an exact Spotify release saved even when the track is absent from it', () => {
  const externalId = '1234567890ABCDEFGHIJKL'
  const html = render(
    { ...scrobbled, spotifyAlbumId: externalId },
    '',
    'sources',
    null,
    [],
    undefined,
    undefined,
    {
      mediaType: 'album',
      externalId,
      mediaItemId: 'saved-release',
      ambiguous: false,
    },
  )
  assert.match(
    html,
    /href="\/albums\/saved-release"[^>]*>Recorded album<\/a>” is in the library but does not list this track\./,
  )
  assert.doesNotMatch(html, />Add to Library<|lucide-book-check/)
})

test('Sources shows no album notices for a track on its library album', () => {
  const html = render(
    TrackDetailSchema.parse({
      ...scrobbled,
      album: { id: 'album-1', title: 'Library album' },
      albumLinkStrategy: 'spotify-album',
      spotifyAlbumId: '1234567890ABCDEFGHIJKL',
    }),
    '',
    'sources',
  )
  assert.doesNotMatch(
    html,
    /<h3>Album<\/h3>|has no linked library album|>Add to Library<|does not list it/,
  )
})

test('a cached album outside the library opens by release ID and can be added', () => {
  const externalId = '1234567890ABCDEFGHIJKL'
  const track = TrackDetailSchema.parse({
    ...scrobbled,
    album: { id: 'cached-release', title: 'Cached release', inLibrary: false },
    albumLinkStrategy: 'spotify-album',
    spotifyAlbumId: externalId,
    spotifyTrackId: 'ABCDEFGHIJKL1234567890',
    spotifyMatch: 'spotify-import',
  })
  const tabs: Array<'detail' | 'sources'> = ['detail', 'sources']
  for (const tab of tabs) {
    const html = render(track, '', tab, null, [], undefined, undefined, {
      mediaType: 'album',
      externalId,
      mediaItemId: null,
      ambiguous: false,
    })
    assert.match(
      html,
      /href="\/albums\/from-track\?trackId=lastfm-track&amp;spotifyAlbumId=1234567890ABCDEFGHIJKL"[^>]*>Cached release<\/a>/,
    )
    assert.match(
      html,
      /<button[^>]*aria-label="More actions for Cached release"[^>]*>.*?<div [^>]*role="menu"[^>]*><button type="button" role="menuitem" class="ds-menu-item"><svg[^>]*lucide-book-plus[^>]*>.*?<\/svg>Add to Library<\/button>/,
    )
    assert.doesNotMatch(
      html,
      /is in the library|Find album in library|href="\/albums\/cached-release"/,
    )
  }
})

test('details offer Add to playlist for a track Tracks Browse lists or one outside the library', () => {
  const addButton =
    /<button[^>]*aria-haspopup="dialog"[^>]*>(?:(?!<\/button>).)*Add to playlist/
  assert.match(render(scrobbled), addButton)
  // Outside the library it adds the track to the library first (PL-28).
  assert.match(
    render({ ...scrobbled, inLibrary: false, listedInLibrary: false }),
    addButton,
  )
  // The server says Browse hides it, as for a Last.fm row with scrobbles of its own.
  assert.doesNotMatch(
    render({ ...scrobbled, listedInLibrary: false }),
    addButton,
  )
})

/** The track's Tracks Browse row, with values that differ from its record. */
const listRow = {
  id: scrobbled.id,
  mediaType: 'track',
  title: 'Listed title',
  artworkUrl: null,
  releaseDate: '2024-03-01',
  artists: ['Example artist'],
  artistCredits: [{ id: 'fixture-artist', name: 'Example artist' }],
  albumName: 'Recorded album',
  album: null,
  albumLinkStrategy: null,
  trackTags: ['Listed tag'],
  albumTags: ['Album mood'],
  artistTags: [],
  playlists: [],
  sources: ['lastfm'],
  durationSec: 245,
  dateAdded: '2026-01-02T00:00:00.000Z',
  spotifyTrackId: null,
  spotifyMatch: 'unmatched',
  spotifyUrl: null,
  isrc: 'XX0000000001',
  scrobbles: 5,
  listeningScrobbles: 2,
  lastListenedAt: '2026-01-04T00:00:00.000Z',
}

/** Caches a Tracks Browse page holding the row, by default fetched after any write settled. */
function seedRow(
  client: QueryClient,
  updatedAt = Math.max(Date.now(), libraryWriteState().settledAt) + 1,
) {
  client.setQueryData(
    ['tracks', 'browse', 'identity', 1],
    { items: [listRow], page: 1, size: 50, hasMore: false },
    { updatedAt },
  )
}

/** Lets pending promises and response bodies settle. */
async function flush() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setImmediate(resolve))
}

const writeControls =
  /<button|role="tab"|Edit tags|Add to playlist|Merge|Add to queue|aria-label="Play |Sources for|Add album to library/

test('a cached list row shows at once while the track loads, without controls that act', () => {
  const client = new QueryClient()
  seedRow(client)
  const html = renderView(client, scrobbled.id)
  assert.match(html, /<h2 class="ds-detail-title">Listed title<\/h2>/)
  assert.match(html, /href="\/artists\/fixture-artist">Example artist<\/a>/)
  assert.match(html, / · on <span[^>]*>Recorded album<\/span>/)
  assert.match(html, /<span>4:05<\/span><span>2024<\/span>/)
  assert.match(
    html,
    /<div class="ds-detail-facts">.*<span class="ds-fact-figure">5 scrobbles<\/span><span class="ds-fact-figure">Last played [^<]+<\/span><span class="ds-fact-figure">Added [^<]+<\/span><\/div>/,
  )
  assert.doesNotMatch(html, /ds-stats|ds-stat-value/)
  assert.match(html, /<h3>Track tags<\/h3>.*>Listed Tag</)
  assert.match(html, /<h3>Album tags<\/h3>.*>Album Mood</)
  assert.match(html, /<h3>Details<\/h3>.*XX0000000001/)
  assert.match(
    html,
    /role="status" aria-label="Loading the rest of this track"/,
  )
  assert.doesNotMatch(html, writeControls)
  assert.doesNotMatch(html, /aria-label="Loading track"/)
  assert.equal(client.getQueryData(['track', scrobbled.id]), undefined)
  assert.equal(network.mock.callCount(), 0)
})

test("the API's record replaces the placeholder and brings the controls", () => {
  const client = new QueryClient()
  seedRow(client)
  client.setQueryData(['track', scrobbled.id], scrobbled)
  const html = renderView(client, scrobbled.id)
  assert.match(html, /<h2 class="ds-detail-title">Synthetic track /)
  assert.doesNotMatch(html, /Listed title|Listed Tag|Loading the rest/)
  assert.match(
    html,
    /<div class="ds-detail-facts">.*<span class="ds-fact-figure">3 scrobbles<\/span>/,
  )
  assert.doesNotMatch(html, /ds-stats|ds-stat-value/)
  assert.match(html, /role="tab"/)
  assert.match(html, />Edit tags</)
  assert.match(html, /aria-label="Play Synthetic track"/)
  assert.match(
    html,
    /<div class="ds-detail-actions">.*aria-label="Play Synthetic track".*aria-label="Add Synthetic track to queue".*>Add to playlist<.*<span class="ds-spacer"><\/span><button[^>]*aria-label="More actions"/,
  )
})

test('a failed request keeps the row with a notice and Retry, and Retry shows the record', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The view stays mounted after a failure; a fresh static render must not refetch.
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  let answer: 'fail' | 'record' = 'fail'
  const fetches = t.mock.method(globalThis, 'fetch', async () =>
    answer === 'fail'
      ? Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 })
      : Response.json({ statusCode: 200, message: 'OK', data: scrobbled }),
  )
  assert.match(renderView(client, scrobbled.id), /Loading the rest/)
  const query = client
    .getQueryCache()
    .find({ queryKey: ['track', scrobbled.id] })
  assert.ok(query)
  const failed = query.fetch().catch(() => undefined)
  for (let step = 0; step < 10; step += 1) {
    await flush()
    t.mock.timers.tick(1000)
  }
  await failed
  assert.equal(query.state.status, 'error')
  assert.equal(fetches.mock.callCount(), 4)
  const html = renderView(client, scrobbled.id)
  assert.match(html, /<h2 class="ds-detail-title">Listed title<\/h2>/)
  assert.match(html, /<h3>Track tags<\/h3>.*>Listed Tag</)
  assert.match(html, /Could not load the rest of this track\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /aria-label="Loading/)

  answer = 'record'
  const retried = query.fetch()
  await flush()
  await retried
  const loaded = renderView(client, scrobbled.id)
  assert.match(loaded, /<h2 class="ds-detail-title">Synthetic track /)
  assert.doesNotMatch(loaded, /Could not load|Listed title/)
})

test('a request that never answers ends in the failure state after the time limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  const fetches = t.mock.method(
    globalThis,
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal
        signal?.addEventListener('abort', () => reject(signal.reason))
      }),
  )
  renderView(client, scrobbled.id)
  const query = client
    .getQueryCache()
    .find({ queryKey: ['track', scrobbled.id] })
  assert.ok(query)
  const request = query.fetch().catch(() => undefined)
  await flush()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
  await flush()
  await request
  assert.equal(query.state.status, 'error')
  assert.equal(query.state.error?.name, 'TimeoutError')
  assert.equal(query.options.networkMode, 'always')
  assert.equal(fetches.mock.callCount(), 1)
  const html = renderView(client, scrobbled.id)
  assert.match(html, /Listed title/)
  assert.match(html, /Could not load the rest of this track\./)
  assert.doesNotMatch(html, /aria-label="Loading/)
})

test('offline, the request fails, is retried and ends in the failure state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  onlineManager.setOnline(false)
  t.after(() => onlineManager.setOnline(true))
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  const fetches = t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('Failed to fetch')
  })
  renderView(client, scrobbled.id)
  const query = client
    .getQueryCache()
    .find({ queryKey: ['track', scrobbled.id] })
  assert.ok(query)
  void query.fetch().catch(() => undefined)
  // Retries wait 1, 2 and 4 seconds.
  for (let step = 0; step < 8; step += 1) {
    await flush()
    t.mock.timers.tick(1000)
  }
  await flush()
  assert.equal(query.state.status, 'error')
  assert.equal(query.state.fetchStatus, 'idle')
  assert.equal(fetches.mock.callCount(), 4)
  const html = renderView(client, scrobbled.id)
  assert.match(html, /Listed title/)
  assert.match(html, /Could not load the rest of this track\./)
  assert.doesNotMatch(html, /aria-label="Loading/)
})

test('a request that failed offline is made again when the browser comes back online, and the record shows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  onlineManager.setOnline(false)
  t.after(() => onlineManager.setOnline(true))
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  client.mount()
  t.after(() => client.unmount())
  seedRow(client)
  let online = false
  const fetches = t.mock.method(globalThis, 'fetch', async () => {
    if (!online) throw new TypeError('Failed to fetch')
    return Response.json({ statusCode: 200, message: 'OK', data: scrobbled })
  })
  // The mounted view observes the detail's key with the detail's options.
  const view = new QueryObserver(
    client,
    trackDetailOptions('http://localhost:4001', scrobbled.id),
  )
  const stop = view.subscribe(() => undefined)
  t.after(stop)
  for (let step = 0; step < 8; step += 1) {
    await flush()
    t.mock.timers.tick(1000)
  }
  await flush()
  assert.equal(view.getCurrentResult().status, 'error')
  assert.equal(fetches.mock.callCount(), 4)
  assert.match(
    renderView(client, scrobbled.id),
    /Could not load the rest of this track\./,
  )

  online = true
  onlineManager.setOnline(true)
  await flush()
  assert.equal(fetches.mock.callCount(), 5)
  assert.equal(view.getCurrentResult().status, 'success')
  const loaded = renderView(client, scrobbled.id)
  assert.match(loaded, /<h2 class="ds-detail-title">Synthetic track /)
  assert.doesNotMatch(loaded, /Could not load|Listed title/)
})

test('without a local row the loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient(), scrobbled.id)
  assert.match(pending, /role="status" aria-label="Loading track"/)
  assert.doesNotMatch(pending, /Loading the rest/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: ['track', scrobbled.id],
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client, scrobbled.id)
  assert.match(failed, /Could not load this track/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})

test("with the copy installed and no cached row, the copy's row is shown", async (t) => {
  const paths: string[] = []
  installDeviceSeam({
    read: async (path) => {
      paths.push(path)
      return { data: { entity: 'track', item: listRow } }
    },
    beginWrite: () => () => undefined,
    unauthorized: () => undefined,
  })
  t.after(() => installDeviceSeam(undefined))
  const client = new QueryClient()
  assert.match(renderView(client, scrobbled.id), /aria-label="Loading track"/)
  const reads = client
    .getQueryCache()
    .findAll({ queryKey: ['detail-placeholder'] })
  assert.equal(reads.length, 1)
  await Promise.all(reads.map((query) => query.fetch()))
  const html = renderView(client, scrobbled.id)
  assert.match(html, /<h2 class="ds-detail-title">Listed title<\/h2>/)
  assert.match(html, /Loading the rest of this track/)
  assert.deepEqual(paths, [`/api/v1/device/items/track/${scrobbled.id}`])
  assert.equal(client.getQueryData(['track', scrobbled.id]), undefined)
  assert.equal(network.mock.callCount(), 0)
})

/** Renders with a cached row listed at `listedAt` and the copy's row read under `status`, after the copy's one read. */
async function renderBothRows(
  t: { after: (fn: () => void) => void },
  listedAt: number,
  status: DeviceStoreStatus,
) {
  installDeviceSeam({
    read: async () => ({
      data: { entity: 'track', item: { ...listRow, title: 'Copied title' } },
    }),
    beginWrite: () => () => undefined,
    unauthorized: () => undefined,
  })
  t.after(() => installDeviceSeam(undefined))
  publishDeviceStoreStatus(status)
  t.after(() => publishDeviceStoreStatus({ state: 'off' }))
  const client = new QueryClient()
  seedRow(client, listedAt)
  assert.match(
    renderView(client, scrobbled.id),
    /<h2 class="ds-detail-title">Listed title<\/h2>/,
  )
  const reads = client
    .getQueryCache()
    .findAll({ queryKey: ['detail-placeholder'] })
  assert.equal(reads.length, 1)
  await Promise.all(reads.map((query) => query.fetch()))
  return renderView(client, scrobbled.id)
}

test("with a cached row, the copy is asked too and its row replaces the cached one's when the copy synced after that list was fetched", async (t) => {
  const listedAt = Math.max(Date.now(), libraryWriteState().settledAt) + 1
  const html = await renderBothRows(t, listedAt, {
    state: 'ready',
    syncedAt: listedAt + 10,
  })
  assert.match(html, /<h2 class="ds-detail-title">Copied title<\/h2>/)
  assert.doesNotMatch(html, /Listed title/)
})

test("a list fetched after the copy's last sync keeps the cached row", async (t) => {
  const listedAt = Math.max(Date.now(), libraryWriteState().settledAt) + 1
  const html = await renderBothRows(t, listedAt, {
    state: 'ready',
    syncedAt: listedAt - 10,
  })
  assert.match(html, /<h2 class="ds-detail-title">Listed title<\/h2>/)
  assert.doesNotMatch(html, /Copied title/)
})

test("when the copy's last sync time is unknown the cached row stays", async (t) => {
  const listedAt = Math.max(Date.now(), libraryWriteState().settledAt) + 1
  for (const status of [
    { state: 'ready', syncedAt: null },
    { state: 'other-tab' },
  ] satisfies DeviceStoreStatus[]) {
    const html = await renderBothRows(t, listedAt, status)
    assert.match(html, /<h2 class="ds-detail-title">Listed title<\/h2>/)
    assert.doesNotMatch(html, /Copied title/)
  }
})

test('a copy that does not answer leaves the cached row', async (t) => {
  installDeviceSeam({
    read: async () => undefined,
    beginWrite: () => () => undefined,
    unauthorized: () => undefined,
  })
  t.after(() => installDeviceSeam(undefined))
  const client = new QueryClient()
  seedRow(client)
  renderView(client, scrobbled.id)
  const reads = client
    .getQueryCache()
    .findAll({ queryKey: ['detail-placeholder'] })
  assert.equal(reads.length, 1)
  await Promise.all(reads.map((query) => query.fetch()))
  assert.equal(reads[0]?.state.data, null)
  assert.match(
    renderView(client, scrobbled.id),
    /<h2 class="ds-detail-title">Listed title<\/h2>/,
  )
})

test('a write that begins while the placeholder is shown removes it, until a list is fetched after it', async () => {
  const client = new QueryClient()
  seedRow(client, Date.now() - 1)
  assert.match(renderView(client, scrobbled.id), /Listed title/)
  const settle = beginLibraryWrite()
  const during = renderView(client, scrobbled.id)
  assert.doesNotMatch(during, /Listed title/)
  assert.match(during, /aria-label="Loading track"/)
  settle()
  assert.doesNotMatch(renderView(client, scrobbled.id), /Listed title/)
  seedRow(client, Date.now())
  assert.doesNotMatch(renderView(client, scrobbled.id), /Listed title/)
  await client.fetchQuery({
    queryKey: ['tracks', 'browse', 'identity', 1],
    queryFn: async () => ({
      items: [listRow],
      page: 1,
      size: 50,
      hasMore: false,
    }),
  })
  assert.match(renderView(client, scrobbled.id), /Listed title/)
})
