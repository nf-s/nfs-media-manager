import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  LastfmSimilarSchema,
  SimilarGenreSourceSchema,
  TidalSimilarItemSchema,
  TidalSimilarSchema,
  type LastfmSimilar,
  type SimilarProvider,
  type TidalSimilar,
  type TidalSimilarUnmatched,
} from '@repo/schemas/tidal'
import { TrackDetailSchema } from '@repo/schemas/tracks'
import { type DetailEntry } from '@/utils/detail-inspector'
import { InspectorEntryContext } from './detail-inspector-context'
import { ConfigContext } from './providers'
import { PlaybackViewContext } from './playback-provider'
import { type BrowseView } from '@/utils/media-grid'
import { idlePlaybackState } from '@/utils/playback-engine'
import { createSimilarTracksPlaybackSource } from '@/utils/playback-source'
import { similarBrowseRows } from '@/utils/similar-track-browse'
import {
  defaultTrackColumns,
  orderedTrackBrowseFields,
} from '@/utils/track-browse'
let components: typeof import('./similar-items')

require.extensions['.css'] = (module) => {
  module.exports = {}
}

before(async () => {
  components = await import('./similar-items')
})

const createdAt = '2026-01-01T00:00:00.000Z'
const job = (status: NonNullable<TidalSimilar['job']>['status']) => ({
  jobId: `example-${status}`,
  status,
  errorMessage: status === 'failed' ? 'Example failure.' : null,
  createdAt,
  finishedAt: status === 'queued' || status === 'running' ? null : createdAt,
})
const suggestion = (
  tidalId: string,
  state: 'library' | 'spotify' | 'none' | 'unsearched',
  title: string,
) =>
  TidalSimilarItemSchema.parse({
    tidalId,
    title,
    version: null,
    artists: ['Example artist'],
    code: '000000000017',
    durationSec: 348,
    releaseDate: '2023-04-01',
    url: `https://tidal.com/browse/album/${tidalId}`,
    state,
    library:
      state === 'library'
        ? {
            id: `library-${tidalId}`,
            title,
            artworkUrl: null,
            spotifyId: null,
            album: null,
            albumName: null,
            trackCount: 9,
          }
        : null,
    spotify:
      state === 'spotify'
        ? {
            spotifyId: '0000000000000000000017',
            url: 'https://open.spotify.com/album/0000000000000000000017',
            title,
            artists: ['Example artist'],
            albumName: null,
            spotifyAlbumId: null,
            artworkUrl: null,
            durationSec: null,
            trackCount: 9,
          }
        : null,
  })
const items = [
  suggestion('100001', 'library', 'Library album'),
  suggestion('100002', 'spotify', 'Spotify album'),
  suggestion('100003', 'none', 'Missing album'),
  suggestion('100004', 'unsearched', 'Unsearched album'),
]
const similar = (values: Partial<TidalSimilar> = {}) =>
  TidalSimilarSchema.parse({
    kind: 'album',
    itemId: 'example-album',
    matched: true,
    matchJob: null,
    unmatched: null,
    job: job('succeeded'),
    lookupJob: null,
    readAt: createdAt,
    source: null,
    items,
    ...values,
  })

test('Similar playback changes invalidate only the affected Browse pages and track details', async () => {
  const client = new QueryClient()
  const id = 'shadow-track'
  const withLookup = suggestion('100005', 'spotify', 'Shadow track')
  assert.ok(withLookup.spotify)
  const unmatched = TidalSimilarItemSchema.parse({
    ...withLookup,
    code: 'ZZAAA2600001',
    state: 'unsearched',
    spotify: null,
    track: {
      id,
      title: withLookup.title,
      inLibrary: false,
      artworkUrl: null,
      album: null,
      albumName: null,
      spotifyTrackId: null,
      spotifyAlbumId: null,
    },
  })
  const pending = similar({ kind: 'track', items: [unmatched] })
  const matched = similar({
    kind: 'track',
    items: [{ ...unmatched, spotify: withLookup.spotify, state: 'spotify' }],
  })
  const unchanged = similar({ ...matched, lookupJob: job('succeeded') })
  const replacement = similar({
    kind: 'track',
    items: [
      {
        ...unmatched,
        state: 'spotify',
        spotify: {
          ...withLookup.spotify,
          spotifyId: '0000000000000000000018',
          url: 'https://open.spotify.com/track/0000000000000000000018',
        },
      },
    ],
  })
  const affectedBrowse = ['tracks', 'browse', 'results', 1]
  const otherBrowse = ['tracks', 'browse', 'results', 2]
  const affectedDetail = ['track', id]
  const otherDetail = ['track', 'other-track']
  const trackHistory = ['track', id, 'listening-series']
  function cacheRows() {
    client.setQueryData(affectedBrowse, { items: [{ id }] })
    client.setQueryData(otherBrowse, { items: [{ id: 'other-track' }] })
    client.setQueryData(affectedDetail, { id })
    client.setQueryData(otherDetail, { id: 'other-track' })
    client.setQueryData(trackHistory, {})
  }
  const invalidated = (key: readonly (string | number)[]) =>
    client.getQueryState(key)?.isInvalidated
  try {
    cacheRows()
    await components.invalidateChangedSimilarPlayback(
      client,
      undefined,
      matched,
    )
    assert.equal(invalidated(affectedBrowse), true)
    assert.equal(invalidated(affectedDetail), true)
    cacheRows()
    await components.invalidateChangedSimilarPlayback(
      client,
      matched,
      unchanged,
    )
    assert.equal(invalidated(affectedBrowse), false)
    assert.equal(invalidated(affectedDetail), false)

    for (const { previous, next } of [
      { previous: pending, next: matched },
      { previous: matched, next: replacement },
      { previous: matched, next: pending },
    ]) {
      cacheRows()
      await components.invalidateChangedSimilarPlayback(client, previous, next)
      assert.equal(invalidated(affectedBrowse), true)
      assert.equal(invalidated(affectedDetail), true)
      assert.equal(invalidated(otherBrowse), false)
      assert.equal(invalidated(otherDetail), false)
      assert.equal(invalidated(trackHistory), false)
    }
  } finally {
    client.clear()
  }
})

function render(element: React.ReactNode, client = new QueryClient()) {
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          {element}
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  } finally {
    client.clear()
  }
}

/** Renders inside a track's drawer whose view names the Similar source. */
function inSimilarSource(source: SimilarProvider, element: React.ReactNode) {
  const active: DetailEntry = {
    kind: 'track',
    id: 'example-track',
    view: `tab=similar&${components.SIMILAR_SOURCE_PARAM}=${source}`,
  }
  return (
    <InspectorEntryContext.Provider value={{ active, replaceView: () => {} }}>
      {element}
    </InspectorEntryContext.Provider>
  )
}

const body = (values: Partial<TidalSimilar> = {}, requestFailed = false) =>
  render(
    <components.SimilarBody
      similar={similar(values)}
      requesting={false}
      requestFailed={requestFailed}
      onRequest={() => assert.fail('Rendering must not request')}
    />,
  )

const detailRow = (
  kind: TidalSimilar['kind'],
  item: TidalSimilar['items'][number],
) =>
  kind === 'album' ? (
    <components.SimilarRow kind="album" itemId="example-item" item={item} />
  ) : (
    trackRow(item)
  )

function trackRow(
  item: TidalSimilar['items'][number],
  view: BrowseView = 'list',
) {
  const [row] = similarBrowseRows([item])
  assert.ok(row)
  return (
    <components.SimilarRow
      kind="track"
      itemId="example-track"
      item={item}
      options={{
        row,
        view,
        compact: false,
        columns: orderedTrackBrowseFields.filter((field) =>
          defaultTrackColumns.includes(field.key),
        ),
        select: null,
        index: 0,
        selected: false,
        sortedValue: null,
        onFilter: () => assert.fail('Rendering must not filter'),
        filterHref: () => '/tracks',
        createPlaybackSource: (selected) =>
          createSimilarTracksPlaybackSource('example-track', [selected], 0),
      }}
    />
  )
}

test('a completed match request displays the actual match outcome', () => {
  function outcome(
    status: 'failed' | 'cancelled',
    unmatched: TidalSimilar['unmatched'] = null,
  ) {
    return render(
      <components.SimilarBody
        similar={similar({
          kind: 'track',
          matched: false,
          matchJob: job(status),
          job: null,
          unmatched,
          readAt: null,
          items: [],
        })}
        requesting={false}
        requestCompleted
        onRequest={() => {}}
      />,
    )
  }
  assert.match(
    outcome('failed'),
    /data-feedback="failed"[^>]*>.*?Match failed · retry/,
  )
  assert.match(
    outcome('cancelled'),
    /data-feedback="cancelled"[^>]*>.*?Match cancelled/,
  )
  assert.match(
    outcome('failed', { reason: 'not-found', isrc: 'QZFX22800001' }),
    /data-feedback="done"[^>]*>.*?No match/,
  )
})

test('tracks default to Table and offer the same three views as Browse', () => {
  const albums = body()
  const tracks = body({ kind: 'track' })
  for (const { html, views, selected } of [
    { html: albums, views: ['Grid', 'Detail', 'Table'], selected: 'Detail' },
    {
      html: tracks,
      views: ['Grid', 'List', 'Table'],
      selected: 'Table',
    },
  ]) {
    for (const view of views) {
      assert.match(
        html,
        new RegExp(
          `<button(?=[^>]*aria-label="${view} view")(?=[^>]*aria-pressed="${view === selected}")[^>]*>`,
        ),
      )
    }
    for (const item of items) assert.ok(html.includes(item.title))
  }
  assert.doesNotMatch(albums, /aria-label="List view"/)
  assert.doesNotMatch(tracks, /aria-label="Detail view"/)
  assert.match(tracks, /<table\b/)
})

test('each suggestion says where it plays and links where it opens', () => {
  const html = body()
  assert.match(html, /4 from TIDAL · 1 in library · 1 on Spotify/)
  assert.match(html, /Example artist · 2023 · In library</)
  assert.match(html, /Example artist · 2023 · On Spotify</)
  assert.match(html, /Example artist · 2023 · Not on Spotify</)
  assert.match(html, /Example artist · 2023 · Not looked up on Spotify</)
  // The library title opens the library album; the others are text.
  assert.match(html, /href="[^"]*library-100001[^"]*"[^>]*>Library album</)
  assert.match(
    html,
    /href="https:\/\/open.spotify.com\/album\/0000000000000000000017"/,
  )
  assert.match(html, /href="https:\/\/tidal.com\/browse\/album\/100003"/)
  assert.match(html, /href="https:\/\/tidal.com\/browse\/album\/100004"/)
  assert.doesNotMatch(html, /tidal.com\/browse\/album\/100001/)
  // Library and Spotify suggestions have the play pair, the others none.
  assert.match(html, /aria-label="Play Library album/)
  assert.match(html, /aria-label="Play Spotify album/)
  assert.doesNotMatch(html, /aria-label="Play Missing album/)
  assert.doesNotMatch(html, /aria-label="Play Unsearched album/)
  assert.match(html, /Read again from TIDAL · updated 2026-01-01/)
  // A suggestion that cannot be played keeps the play slot empty.
  assert.match(
    html,
    /Example artist · 2023 · Not on Spotify<\/span><\/div><span><\/span>/,
  )
})

test('external albums offer Add to Library beside their service link', () => {
  const html = render(
    items.map((item) => (
      <React.Fragment key={item.tidalId}>
        {detailRow('album', item)}
      </React.Fragment>
    )),
  )
  assert.equal(html.match(/lucide-book-plus/g)?.length, 3)
  assert.doesNotMatch(html, /lucide-book-check/)
  for (const item of items) {
    const action = `aria-label="Add album to library · ${item.title}"`
    if (item.library) {
      assert.ok(!html.includes(action))
      assert.ok(
        !html.includes(`aria-label="${item.title} is in your library (album)"`),
      )
    } else {
      const url = item.spotify?.url ?? item.url
      const link = html.indexOf(`href="${url}"`)
      assert.ok(link >= 0)
      assert.match(
        html.slice(link, html.indexOf('</button>', link)),
        new RegExp(action),
      )
    }
  }
})

test('similar rows show genre names with generic grouping and keep stored evidence links', () => {
  const item = suggestion('100005', 'none', 'External suggestion')
  const kinds: TidalSimilar['kind'][] = ['album', 'track']
  for (const kind of kinds) {
    for (const source of SimilarGenreSourceSchema.options) {
      const genreEvidence = source.startsWith('sonovault')
        ? { jobId: 'example-job', responseId: 'example-response' }
        : null
      const genreArtist =
        source === 'artist'
          ? { id: 'example-artist', name: 'Genre artist' }
          : null
      const html = render(
        detailRow(kind, {
          ...item,
          genreSource: source,
          genreEvidence,
          genreArtist,
          genres: ['Ambient', 'Dub'],
        }),
      )
      assert.match(html, /aria-label="Genres for External suggestion"/)
      assert.match(html, /class="ds-pill-label">Ambient</)
      assert.match(html, /class="ds-pill-label">Dub</)
      assert.doesNotMatch(
        html,
        /(?:Track|Album|Artist|Library|TIDAL|Spotify|Sonovault) (?:track )?genres|Genre artist|title="[^"]*genres/i,
      )
      if (genreEvidence) assert.match(html, /example-job[^"]+example-response/)
      if (genreArtist) assert.match(html, /example-artist[^"]*"/)
    }
    assert.doesNotMatch(render(detailRow(kind, item)), /class="ds-pills"/)
  }
})

test('a hidden exact suggestion keeps its service link without an add control', () => {
  const item = {
    ...suggestion('100007', 'none', 'Hidden suggestion'),
    hiddenLibraryMatch: true,
  } satisfies TidalSimilar['items'][number]
  const html = body({ items: [item] })
  assert.ok(html.includes(`href="${item.url}"`))
  assert.doesNotMatch(html, /lucide-book-plus|lucide-book-check/)
})

test('a saved track offers its match evidence in More without Add to Library', () => {
  const item = suggestion('100006', 'library', 'Library track')
  const html = body({
    kind: 'track',
    items: [
      { ...item, libraryMatch: { basis: 'isrc', value: 'QZFX22800001' } },
    ],
  })
  assert.match(html, /aria-label="More actions for Library track"/)
  assert.match(
    html,
    /<a (?=[^>]*role="menuitem")(?=[^>]*title="Matched by ISRC QZFX22800001")(?=[^>]*href="[^"]*library-100006[^"]*tab=sources")[^>]*>Library match<\/a>/,
  )
  assert.doesNotMatch(html, /aria-label="Add track to library · Library track"/)
})

test('a Core-matched Similar album opens the library album’s Sources', () => {
  const item = suggestion('100006', 'library', 'Library album')
  const html = body({
    kind: 'album',
    items: [
      {
        ...item,
        libraryMatch: { basis: 'musicbrainz-core', value: 'fixture-release' },
      },
    ],
  })
  assert.match(
    html,
    /<a (?=[^>]*title="Matched by MusicBrainz Core fixture-release")(?=[^>]*href="[^"]*library-100006[^"]*tab=sources")[^>]*>In library<\/a>/,
  )
})

test('the counts say which TIDAL ID the list was read with', () => {
  const sonovault = body({
    kind: 'track',
    source: { kind: 'sonovault', tidalId: '200001', jobId: 'example-lookup' },
  })
  assert.match(
    sonovault,
    /4 from TIDAL · <a [^>]*>TIDAL ID from Sonovault<\/a>/,
  )
  assert.match(sonovault, /href="[^"]*example-lookup[^"]*"/)
  const match = body({
    source: { kind: 'tidal', tidalId: '200002', jobId: null },
  })
  assert.match(match, /on Spotify · TIDAL match/)
  assert.doesNotMatch(body(), /TIDAL ID from|TIDAL match/)
  assert.match(
    body({
      items: [],
      source: { kind: 'sonovault', tidalId: '200001', jobId: null },
    }),
    /Read 2026-01-01 · TIDAL ID from Sonovault/,
  )
})

test('a Similar operation displays its current phase once', () => {
  const cases: [string, string][] = [
    [body({ matchJob: job('running') }), 'Matching on TIDAL'],
    [
      body({ job: job('running'), readAt: null, items: [] }),
      'Reading from TIDAL',
    ],
    [body({ lookupJob: job('running') }), 'Finding on Spotify'],
  ]
  for (const [state, label] of cases) {
    const visible = state.replace(/<[^>]*>/g, '')
    assert.equal(visible.split(label).length - 1, 1, label)
  }
})

test('a running Spotify lookup keeps the received counts beside its status', () => {
  const html = body({ lookupJob: job('running') })
  assert.match(html, /Finding on Spotify/)
  assert.match(html, /4 from TIDAL ·/)
  assert.match(html, /Spotify album/)
})

test('a pending refresh preserves saved rows, and a failed first save preserves received tracks', () => {
  const active = body({ kind: 'track', job: job('running') })
  assert.match(active, /Library album/)
  assert.match(active, /Reading from TIDAL/)
  const failed = body({ kind: 'track', job: job('failed'), readAt: null })
  assert.match(failed, /TIDAL returned these tracks/)
  assert.match(failed, /Missing album/)
  assert.match(failed, /Read again from TIDAL/)
})

test("a track's read names Sonovault, which maps it in the same request", () => {
  const reading = (kind: TidalSimilar['kind'], items?: []) =>
    render(
      <components.SimilarBody
        similar={similar({ kind, ...(items ? { items } : {}) })}
        requesting
        onRequest={() => assert.fail('Rendering must not request')}
      />,
    )
  assert.match(reading('track'), /Reading from TIDAL and Sonovault/)
  assert.match(reading('track', []), /Reading from TIDAL and Sonovault/)
  assert.doesNotMatch(reading('album'), /Sonovault/)
})

test('the tab says what TIDAL is doing and what is missing', () => {
  assert.match(body({ matchJob: job('running') }), /Matching on TIDAL/)
  assert.match(
    body({ job: job('queued'), readAt: null, items: [] }),
    /TIDAL read queued/,
  )
  // A matched album never read: Loading while the tab reads it.
  assert.match(body({ job: null, readAt: null, items: [] }), /Reading from/)
  // A matched track never read waits for the owner to ask (SIMILAR-10).
  const unreadTrack = body({
    kind: 'track',
    job: null,
    readAt: null,
    items: [],
  })
  assert.match(unreadTrack, /Not read from TIDAL/)
  assert.match(unreadTrack, />Read from TIDAL</)
  assert.doesNotMatch(unreadTrack, /Reading from|ds-skel/)
  assert.match(
    body({ job: null, readAt: null, items: [] }, true),
    /Read failed · retry/,
  )
  const unmatched = body({ matched: false, job: null, readAt: null, items: [] })
  assert.match(unmatched, /Not matched on TIDAL/)
  assert.match(unmatched, /Similar albums come from TIDAL\./)
  assert.match(unmatched, />Match on TIDAL</)
  assert.match(
    body({
      matched: false,
      matchJob: job('failed'),
      job: null,
      readAt: null,
      items: [],
    }),
    /Example failure\./,
  )
  const failed = body({ job: job('failed'), readAt: null, items: [] })
  assert.match(failed, /Example failure\./)
  assert.match(failed, /Read failed · retry/)
  const empty = body({ items: [] })
  assert.match(empty, /TIDAL has no similar albums/)
  assert.match(empty, /Read 2026-01-01/)
  const tracks = render(
    <components.SimilarBody
      similar={similar({ kind: 'track', items: [] })}
      requesting={false}
      onRequest={() => undefined}
    />,
  )
  assert.match(tracks, /TIDAL has no similar tracks/)
})

test('an unmatched track says why, and what can be done', () => {
  const unmatched = (values: Partial<TidalSimilar>, onReview?: () => void) =>
    render(
      <components.SimilarBody
        similar={similar({
          kind: 'track',
          itemId: 'example-track',
          matched: false,
          matchJob: job('succeeded'),
          job: null,
          readAt: null,
          items: [],
          ...values,
        })}
        requesting={false}
        onRequest={() => assert.fail('Rendering must not request')}
        {...(onReview ? { onReview } : {})}
      />,
    )
  const review: TidalSimilarUnmatched = { reason: 'review', candidateCount: 3 }
  const rematching = unmatched({ unmatched: review, matchJob: job('running') })
  assert.match(rematching, /data-feedback="running"/)
  assert.doesNotMatch(rematching, /aria-haspopup="dialog"/)
  const reviewing = unmatched({ unmatched: review }, () => undefined)
  assert.match(reviewing, /3 TIDAL tracks to review/)
  assert.match(reviewing, /Choose one to read similar tracks\./)
  assert.match(reviewing, /<button[^>]*aria-haspopup="dialog"[^>]*>Review</)
  assert.doesNotMatch(reviewing, /disabled=""[^>]*>Review</)
  assert.doesNotMatch(reviewing, /Match on TIDAL/)
  // Until the track is loaded, the dialog cannot open.
  assert.match(
    unmatched({ unmatched: review }),
    /<button[^>]*disabled=""[^>]*>Review</,
  )
  assert.match(
    unmatched({ unmatched: { reason: 'review', candidateCount: 1 } }),
    /1 TIDAL track to review/,
  )
  const noIsrc = unmatched({ matchJob: null, unmatched: { reason: 'no-isrc' } })
  assert.match(noIsrc, /No ISRC/)
  assert.match(noIsrc, /TIDAL matches tracks by ISRC\./)
  assert.doesNotMatch(noIsrc, /<button/)
  const notFound = unmatched({
    matchJob: job('failed'),
    unmatched: { reason: 'not-found', isrc: 'QZFX22800001' },
  })
  assert.match(notFound, /Not on TIDAL/)
  assert.match(notFound, /TIDAL has no track with ISRC QZFX22800001/)
  assert.match(notFound, /href="[^"]*example-failed[^"]*"[^>]*>Match job</)
  assert.match(notFound, />Match on TIDAL</)
  const running = unmatched({ matchJob: job('running'), unmatched: null })
  assert.match(running, /Matching on TIDAL/)
  assert.match(running, /<button[^>]*data-feedback="running"[^>]*disabled=""/)
  const never = unmatched({ matchJob: null })
  assert.match(never, /Not matched on TIDAL/)
  assert.match(never, /Similar tracks come from TIDAL\./)
})

test("the review opens from the track's loaded detail", () => {
  const client = new QueryClient()
  client.setQueryData(
    ['tracks', 'tidal-similar', 'example-track'],
    similar({
      kind: 'track',
      itemId: 'example-track',
      matched: false,
      matchJob: job('succeeded'),
      unmatched: { reason: 'review', candidateCount: 2 },
      job: null,
      readAt: null,
      items: [],
    }),
  )
  client.setQueryData(
    ['track', 'example-track'],
    TrackDetailSchema.parse({
      id: 'example-track',
      mediaType: 'track',
      title: 'Example track',
      artworkUrl: null,
      releaseDate: null,
      artists: ['Example artist'],
      artistCredits: [{ id: 'example-artist', name: 'Example artist' }],
      albumName: 'Example album',
      album: null,
      albumLinkStrategy: null,
      albumTags: [],
      playlists: [],
      sources: ['spotify'],
      durationSec: 348,
      dateAdded: createdAt,
      spotifyTrackId: null,
      spotifyMatch: 'unmatched',
      spotifyUrl: null,
      isrc: 'QZFX22800002',
      scrobbles: 0,
      lastListenedAt: null,
      lastfmSources: [],
      spotifyAlbumId: null,
      scrobbledAlbums: [],
      listedInLibrary: true,
      isrcs: [],
      listening: {
        total: 0,
        firstListenedAt: null,
        lastListenedAt: null,
        months: [],
        sources: [],
      },
    }),
  )
  const original = globalThis.fetch
  globalThis.fetch = () => assert.fail('Rendering must not fetch')
  try {
    const html = render(
      inSimilarSource(
        'tidal',
        <components.SimilarItems kind="track" id="example-track" />,
      ),
      client,
    )
    assert.match(html, /2 TIDAL tracks to review/)
    assert.match(html, /<button[^>]*aria-haspopup="dialog"[^>]*>Review</)
    assert.doesNotMatch(html, /disabled=""[^>]*>Review</)
  } finally {
    globalThis.fetch = original
  }
})

test('the tab shows the stored result without fetching again', () => {
  const client = new QueryClient()
  client.setQueryData(['tidal-similar', 'album', 'example-album'], similar())
  const original = globalThis.fetch
  globalThis.fetch = () => assert.fail('Rendering must not fetch')
  try {
    const html = render(
      <components.SimilarItems kind="album" id="example-album" />,
      client,
    )
    assert.match(html, /4 from TIDAL/)
  } finally {
    globalThis.fetch = original
  }
})

test('a Spotify-only suggestion plays by its Spotify URI', () => {
  const [, spotify] = items
  assert.ok(spotify)
  assert.deepEqual(components.spotifyAlbumPlayable(spotify), {
    kind: 'album',
    uri: 'spotify:album:0000000000000000000017',
    title: 'Spotify album',
    artist: 'Example artist',
    albumId: null,
    albumTitle: 'Spotify album',
    artworkUrl: null,
    trackCount: 9,
    credits: [{ id: null, name: 'Example artist' }],
  })
  assert.equal(
    components.similarCounts([]),
    '0 from TIDAL · 0 in library · 0 on Spotify',
  )
})

test('a discovered track uses the Browse list row with linked credits, album and artwork', () => {
  const html = render(
    detailRow('track', {
      ...suggestion('100008', 'unsearched', 'External title'),
      catalogMediaItemId: 'old-track-id',
      track: {
        id: 'discovered-track',
        title: 'Discovered track',
        inLibrary: false,
        artistCredits: [
          { id: 'first-artist', name: 'Fixture Ensemble' },
          { id: 'second-artist', name: 'Fixture Orchestra' },
        ],
        album: { id: 'discovered-album', title: 'Recorded album' },
        albumName: null,
        artworkUrl: 'https://example.test/cover.jpg',
        spotifyTrackId: null,
        spotifyAlbumId: null,
      },
    }),
  )
  assert.match(html, /class="ds-row"/)
  assert.match(html, /src="https:\/\/example\.test\/cover\.jpg"/)
  assert.match(html, /href="[^"]*first-artist"[^>]*>Fixture Ensemble</)
  assert.match(html, /href="[^"]*second-artist"[^>]*>Fixture Orchestra</)
  assert.match(html, /href="[^"]*discovered-album"[^>]*>Recorded album</)
  assert.match(html, /href="[^"]*discovered-track"[^>]*>Discovered track</)
  assert.match(html, /aria-label="Add track to library · Discovered track"/)
  assert.match(html, /aria-label="Play Discovered track: [^"]+"/)
  assert.match(html, /aria-label="Add Discovered track to queue: [^"]+"/)
  assert.match(html, /aria-label="More actions for Discovered track"/)
  assert.doesNotMatch(html, /old-track-id|ds-detail-title/)
})

test('track cards show two tags, the remaining count and their evidence', () => {
  const item = TidalSimilarItemSchema.parse({
    ...suggestion('100009', 'none', 'External recording'),
    genres: ['Ambient', 'Dub', 'Techno', 'House'],
    genreSource: 'sonovault',
    genreEvidence: { jobId: 'example-job', responseId: 'example-response' },
  })
  const html = render(trackRow(item, 'grid'))
  assert.match(html, /class="ds-pill-label">Ambient</)
  assert.match(html, /class="ds-pill-label">Dub</)
  assert.match(html, /class="ds-more" title="Techno, House">\+2</)
  assert.match(html, /example-job[^"]+example-response/)
  assert.doesNotMatch(html, /class="ds-pill-label">(?:Techno|House)</)
})

test('cached provider-only tracks appear in the table without inventing catalog links', () => {
  const item = suggestion('100010', 'none', 'Unlinked recording')
  const client = new QueryClient()
  client.setQueryData(
    ['tracks', 'tidal-similar', 'example-track'],
    similar({
      kind: 'track',
      itemId: 'example-track',
      items: [item],
    }),
  )
  const html = render(
    <components.SimilarItems kind="track" id="example-track" />,
    client,
  )
  assert.match(html, /<table\b/)
  assert.match(html, />Unlinked recording</)
  assert.match(html, />5:48</)
  assert.doesNotMatch(html, /<a [^>]*>Unlinked recording<\/a>/)

  for (const view of ['list', 'grid'] as const) {
    const markup = render(trackRow(item, view))
    assert.match(
      markup,
      /class="ds-(?:row|card)-title"[^>]*>Unlinked recording</,
    )
    assert.match(markup, />5:48</)
    assert.match(markup, /aria-label="More actions for Unlinked recording"/)
    assert.doesNotMatch(markup, /<a [^>]*>Unlinked recording<\/a>/)
  }
})

test('a connected player enables the play pair for a Spotify match without a local ID', () => {
  const item = suggestion('100011', 'spotify', 'Playable recording')
  const html = render(
    <PlaybackViewContext.Provider
      value={{ ...idlePlaybackState, enabled: true, connection: 'connected' }}
    >
      {detailRow('track', item)}
    </PlaybackViewContext.Provider>,
  )
  for (const label of [
    'Play Playable recording',
    'Add Playable recording to queue',
  ]) {
    const button = html.match(
      new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`),
    )?.[0]
    assert.ok(button)
    assert.doesNotMatch(button, /disabled/)
  }
  assert.doesNotMatch(html, /<a [^>]*>Playable recording<\/a>/)
})

const lastfmItem = (
  path: string,
  title: string,
  match: number,
  library: string | null = null,
) => ({
  provider: 'lastfm',
  lastfmPath: path,
  title,
  artists: ['Example artist'],
  durationSec: 201,
  url: `https://www.last.fm/music/Example+artist/_/${encodeURIComponent(title)}`,
  match,
  state: library ? 'library' : 'unsearched',
  library: library
    ? {
        id: library,
        title,
        artworkUrl: null,
        spotifyId: '0000000000000000000042',
        album: null,
        albumName: null,
        trackCount: null,
      }
    : null,
  libraryMatch: library
    ? { basis: 'lastfm-scrobble', value: `Example artist – ${title}` }
    : null,
})
const lastfmSimilar = (values: Partial<LastfmSimilar> = {}) =>
  LastfmSimilarSchema.parse({
    provider: 'lastfm',
    kind: 'track',
    itemId: 'example-track',
    job: job('succeeded'),
    readAt: createdAt,
    response: { jobId: 'example-succeeded', responseId: 'example-response' },
    items: [
      lastfmItem('example artist/mapped song', 'Mapped song', 0.9, 'mapped'),
      lastfmItem('example artist/other song', 'Other song', 0.425),
    ],
    ...values,
  })
const unmatchedTidal = similar({
  kind: 'track',
  itemId: 'example-track',
  matched: false,
  matchJob: null,
  unmatched: { reason: 'no-isrc' },
  job: null,
  readAt: null,
  items: [],
})

/** The track's Similar tab with both sources' stored lists in the cache. */
function trackTab(
  tidal: TidalSimilar,
  lastfm: LastfmSimilar,
  source?: SimilarProvider,
) {
  const client = new QueryClient()
  client.setQueryData(['tracks', 'tidal-similar', 'example-track'], tidal)
  client.setQueryData(['tracks', 'lastfm-similar', 'example-track'], lastfm)
  const tab = <components.SimilarItems kind="track" id="example-track" />
  const original = globalThis.fetch
  globalThis.fetch = () => assert.fail('Rendering must not fetch')
  try {
    return render(source ? inSimilarSource(source, tab) : tab, client)
  } finally {
    globalThis.fetch = original
  }
}

test('a track starts on TIDAL when it has a TIDAL list, otherwise on Last.fm', () => {
  const tidalTrack = (values: Partial<TidalSimilar>) =>
    similar({ kind: 'track', itemId: 'example-track', ...values })
  assert.equal(components.defaultSimilarSource(tidalTrack({})), 'tidal')
  // Matched and never read: the tab offers Read from TIDAL.
  assert.equal(
    components.defaultSimilarSource(
      tidalTrack({ job: null, readAt: null, items: [] }),
    ),
    'tidal',
  )
  assert.equal(
    components.defaultSimilarSource(tidalTrack({ items: [] })),
    'lastfm',
  )
  assert.equal(components.defaultSimilarSource(unmatchedTidal), 'lastfm')
  assert.equal(components.defaultSimilarSource(undefined), 'lastfm')
})

test('a track with no TIDAL match lists its Last.fm suggestions with Match and the stored response', () => {
  const html = trackTab(unmatchedTidal, lastfmSimilar())
  assert.match(html, /aria-label="Similar tracks from"/)
  assert.match(html, /aria-pressed="false">TIDAL</)
  assert.match(html, /aria-pressed="true">Last\.fm</)
  assert.match(html, /2 from Last\.fm/)
  assert.match(
    html,
    /href="[^"]*example-succeeded[^"]*example-response[^"]*"[^>]*>Last\.fm response</,
  )
  assert.match(html, />Match</)
  assert.match(html, />90\.0%</)
  assert.match(html, />42\.5%</)
  // A mapped suggestion opens its library track and plays what it has.
  assert.match(html, /href="[^"]*mapped[^"]*"[^>]*>Mapped song</)
  assert.match(html, /aria-label="Play Mapped song: [^"]+"/)
  // An unmapped one is text, cannot play and offers no Add.
  assert.doesNotMatch(html, /<a [^>]*>Other song<\/a>/)
  assert.match(html, /Unavailable/)
  assert.doesNotMatch(html, /Add track to library/)
  assert.doesNotMatch(html, /TIDAL has no|Not matched on TIDAL|No ISRC/)
})

test('the chosen source comes from the URL', () => {
  const tidal = similar({
    kind: 'track',
    itemId: 'example-track',
    items: [suggestion('100011', 'none', 'TIDAL suggestion')],
  })
  const lastfm = lastfmSimilar()
  const first = trackTab(tidal, lastfm)
  assert.match(first, /aria-pressed="true">TIDAL</)
  assert.match(first, /1 from TIDAL/)
  assert.doesNotMatch(first, /from Last\.fm|>Match</)
  const chosen = trackTab(tidal, lastfm, 'lastfm')
  assert.match(chosen, /aria-pressed="true">Last\.fm</)
  assert.match(chosen, /2 from Last\.fm/)
  assert.doesNotMatch(chosen, /TIDAL suggestion/)
  // The TIDAL states keep the source choice above them.
  const unmatched = trackTab(unmatchedTidal, lastfm, 'tidal')
  assert.match(unmatched, /aria-pressed="true">TIDAL</)
  assert.match(unmatched, /No ISRC/)
})

test('an empty Last.fm read says Last.fm has no similar tracks', () => {
  const html = trackTab(unmatchedTidal, lastfmSimilar({ items: [] }))
  assert.match(html, /Last\.fm has no similar tracks/)
  assert.match(html, /Read 2026-01-01/)
  assert.match(html, />Last\.fm response</)
  assert.match(html, /Read again/)
})

test('a track never read from Last.fm waits for Read from Last.fm', () => {
  const html = trackTab(
    unmatchedTidal,
    lastfmSimilar({ job: null, readAt: null, response: null, items: [] }),
  )
  assert.match(html, /Not read from Last\.fm/)
  assert.match(html, />Read from Last\.fm</)
  assert.doesNotMatch(html, /Reading from Last\.fm|ds-skel/)
})
