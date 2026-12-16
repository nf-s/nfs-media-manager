import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  LastfmSimilarItemSchema,
  LastfmSimilarSchema,
  SimilarGenreSourceSchema,
  SimilarHopsSchema,
  TidalSimilarItemSchema,
  TidalSimilarSchema,
  type LastfmSimilar,
  type SimilarHops,
  type SimilarLookupRow,
  type TidalSimilar,
  type TidalSimilarUnmatched,
} from '@repo/schemas/tidal'
import { JobSchema } from '@repo/schemas/job'
import { TrackDetailSchema } from '@repo/schemas/tracks'
import {
  CollectionSimilarSchema,
  type AlbumSimilarSource,
  type CollectionSimilar,
} from '@repo/schemas/collection-similar'
import { type DetailEntry } from '@/utils/detail-inspector'
import { InspectorEntryContext } from './detail-inspector-context'
import { ConfigContext } from './providers'
import { PlaybackViewContext } from './playback-provider'
import { type BrowseView } from '@/utils/media-grid'
import type { SimilarAlbumEntry } from './similar-album-browser'
import type { ExploreLookup } from './similar-items'
import { idlePlaybackState } from '@/utils/playback-engine'
import { createSimilarTracksPlaybackSource } from '@/utils/playback-source'
import { similarBrowseRows } from '@/utils/similar-track-browse'
import {
  type ExploreDepth,
  type TrackSimilarSource,
} from '@/utils/similar-explore'
import {
  defaultTrackColumns,
  orderedTrackBrowseFields,
} from '@/utils/track-browse'
let components: typeof import('./similar-items')
let albumBrowser: typeof import('./similar-album-browser')

require.extensions['.css'] = (module) => {
  module.exports = {}
}

before(async () => {
  components = await import('./similar-items')
  albumBrowser = await import('./similar-album-browser')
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
    // Each suggestion its own recording: one ISRC is one Explore row.
    code: `QZ0000${tidalId}`,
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

/** The job indicator that opens the named job, showing `word`. */
function opens(word: string, name: string) {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`aria-label="${escape(word)}\\. Open job: ${escape(name)}"`)
}

/** The opening tag of the button with this accessible name. */
function buttonTag(html: string, label: string) {
  const tag = html
    .match(/<button[^>]*>/g)
    ?.find((button) => button.includes(`aria-label="${label}"`))
  assert.ok(tag, label)
  return tag
}

/** The job indicators' links in the markup. */
function jobLinks(html: string) {
  return html.match(/<a[^>]*class="ds-job"[^>]*>/g) ?? []
}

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
function inSimilarSource(source: TrackSimilarSource, element: React.ReactNode) {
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

/** Album suggestions in one of the Albums Browse views of a Similar list. */
function albumViews(
  entries: readonly SimilarAlbumEntry[],
  view: BrowseView = 'list',
) {
  return (
    <albumBrowser.SimilarAlbumBrowser
      storage="similar-album"
      label="Similar albums"
      entries={entries}
      count={() => null}
      end={null}
      defaultView={view}
    />
  )
}

const tidalEntries = (list: readonly TidalSimilar['items'][number][]) =>
  list.map((item) => components.tidalAlbumEntry('example-item', item, false))

const detailRow = (
  kind: TidalSimilar['kind'],
  item: TidalSimilar['items'][number],
) => (kind === 'album' ? albumViews(tidalEntries([item])) : trackRow(item))

function trackRow(
  item: TidalSimilar['items'][number],
  view: BrowseView = 'list',
) {
  const [row] = similarBrowseRows([item])
  assert.ok(row)
  return (
    <components.SimilarRow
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
        onRequest={() => {}}
      />,
    )
  }
  // The match job's state shows in its indicator only; Match on TIDAL stays
  // enabled to try again.
  const failed = outcome('failed')
  assert.match(failed, opens('Failed', 'Match on TIDAL'))
  assert.match(failed, /Not matched on TIDAL/)
  assert.match(failed, /<button[^>]*>Match on TIDAL</)
  assert.doesNotMatch(failed, /data-feedback|disabled=""[^>]*>Match on TIDAL/)
  assert.match(outcome('cancelled'), opens('Cancelled', 'Match on TIDAL'))
  const notFound = outcome('failed', {
    reason: 'not-found',
    isrc: 'QZFX22800001',
  })
  assert.match(notFound, /Not on TIDAL/)
  assert.match(notFound, opens('Failed', 'Match on TIDAL'))
})

test('albums start in Grid and tracks in Table, with the three views of Browse', () => {
  const albums = body()
  const tracks = body({ kind: 'track' })
  for (const { html, selected } of [
    { html: albums, selected: 'Grid' },
    { html: tracks, selected: 'Table' },
  ]) {
    for (const view of ['Grid', 'List', 'Table']) {
      assert.match(
        html,
        new RegExp(
          `<button(?=[^>]*aria-label="${view} view")(?=[^>]*aria-pressed="${view === selected}")[^>]*>`,
        ),
      )
    }
    for (const item of items) assert.ok(html.includes(item.title))
  }
  assert.doesNotMatch(albums + tracks, /aria-label="Detail view"/)
  assert.match(tracks, /<table\b/)
  assert.equal(albums.match(/class="ds-card"/g)?.length, items.length)
})

test('each suggestion says where it plays and links where it opens', () => {
  assert.match(body(), /4 from TIDAL · 1 in library · 1 on Spotify/)
  assert.match(body(), /Read again from TIDAL · updated 1 Jan 2026/)
  const html = render(albumViews(tidalEntries(items)))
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
  // A suggestion that cannot be played holds More alone in the play slot.
  assert.match(
    html,
    /<span class="ds-play" data-place="row"><button [^>]*aria-label="More actions for Missing album"/,
  )
})

test('external albums offer Add to library and Add to playlist in More', () => {
  const html = render(albumViews(tidalEntries(items)))
  const outside = items.filter((item) => !item.library)
  assert.equal(html.match(/lucide-book-plus/g)?.length, outside.length)
  assert.equal(
    html.match(/role="menuitem"[^>]*>(?:(?!<\/button>).)*Add to library</g)
      ?.length,
    outside.length,
  )
  assert.doesNotMatch(html, /lucide-book-check|ds-library-action/)
  for (const item of items) {
    const more = html.indexOf(`aria-label="More actions for ${item.title}"`)
    assert.ok(more >= 0, item.title)
    const menu = html.slice(more, html.indexOf('</div>', more))
    if (item.library) assert.doesNotMatch(menu, /Add to library/)
    else {
      assert.match(menu, /Add to library/)
      assert.match(menu, /Add to playlist…/)
      assert.ok(html.includes(`href="${item.spotify?.url ?? item.url}"`))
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

test('a saved track offers its match evidence in More without Add to library', () => {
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
  assert.doesNotMatch(html, /Add to library/)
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
    /Read 1 Jan 2026 · TIDAL ID from Sonovault/,
  )
})

test('a Similar job shows its state once, in its indicator', () => {
  const cases: [string, RegExp][] = [
    [body({ matchJob: job('running') }), opens('Running', 'Match on TIDAL')],
    [
      body({ job: job('running'), readAt: null, items: [] }),
      opens('Running', 'Read from TIDAL'),
    ],
    [
      body({ lookupJobs: { sonovault: null, spotify: job('running') } }),
      opens('Running', 'Spotify lookup'),
    ],
  ]
  for (const [html, indicator] of cases) {
    assert.equal(
      html.match(new RegExp(indicator.source, 'g'))?.length,
      1,
      String(indicator),
    )
    assert.doesNotMatch(
      html,
      /data-feedback|Matching on|Reading from|Finding on/,
    )
  }
})

test('a running Spotify lookup keeps the received counts beside its indicator', () => {
  const html = body({
    lookupJobs: { sonovault: null, spotify: job('running') },
  })
  assert.match(html, /<dt>Spotify lookup<\/dt>/)
  assert.match(html, /4 from TIDAL ·/)
  assert.match(html, /Spotify album/)
})

test('a queued Sonovault job shows as Sonovault, not Spotify', () => {
  const html = body({
    lookupJob: job('queued'),
    lookupJobs: { sonovault: job('queued'), spotify: job('succeeded') },
  })
  assert.match(html, /<dt>Sonovault lookup<\/dt>/)
  assert.match(html, opens('Queued', 'Sonovault lookup'))
  assert.doesNotMatch(html, /Spotify lookup/)
})

test('a Sonovault and a Spotify lookup both pending show both', () => {
  const html = body({
    lookupJobs: { sonovault: job('running'), spotify: job('queued') },
  })
  assert.match(html, opens('Running', 'Sonovault lookup'))
  assert.match(html, opens('Queued', 'Spotify lookup'))
  assert.ok(html.indexOf('Sonovault lookup') < html.indexOf('Spotify lookup'))
})

test('a lookup held back by a rate limit shows Waiting from its job', () => {
  const client = new QueryClient()
  const queued = { ...job('queued'), jobId: 'example-held' }
  client.setQueryData(['jobs', 'detail', 'example-held'], {
    ...JobSchema.parse({
      id: 'example-held',
      provider: 'spotify',
      status: 'queued',
      createdAt,
      startedAt: null,
      finishedAt: null,
      errorMessage: null,
      scope: { mediaType: 'track', mediaItemIds: [], limit: 1 },
      options: {},
      confirmBroadRun: false,
      items: [],
      logs: [],
    }),
    waiting: {
      reason: 'rate-limit',
      until: null,
      detail: 'Spotify is rate limited.',
    },
  })
  const html = render(
    <components.SimilarBody
      similar={similar({ lookupJobs: { sonovault: null, spotify: queued } })}
      requesting={false}
      onRequest={() => assert.fail('Rendering must not request')}
    />,
    client,
  )
  assert.match(html, opens('Waiting', 'Spotify lookup'))
  assert.match(
    html,
    /title="Spotify is rate limited\.\nOpen job: Spotify lookup"/,
  )
})

test('a failed lookup and a failed read show Failed from their jobs, with Read again to retry', () => {
  const lookup = body({
    lookupJobs: { sonovault: null, spotify: job('failed') },
  })
  assert.match(lookup, opens('Failed', 'Spotify lookup'))
  const read = body({ job: job('failed') })
  assert.match(read, opens('Failed', 'Read from TIDAL'))
  assert.match(read, /Example failure\./)
  assert.doesNotMatch(buttonTag(read, 'Read again from TIDAL'), /disabled=""/)
})

test('a failed refresh keeps failed lookup indicators for the displayed list only', () => {
  const saved = new Date(Date.parse(createdAt) + 60_000).toISOString()
  const later = new Date(Date.parse(saved) + 60_000).toISOString()
  const values = {
    readAt: saved,
    savedReadCreatedAt: new Date(Date.parse(saved) - 2_000).toISOString(),
    job: { ...job('failed'), createdAt: later, finishedAt: later },
    lookupJobs: {
      sonovault: job('failed'),
      spotify: {
        ...job('failed'),
        jobId: 'saved-lookup',
        createdAt: new Date(Date.parse(saved) - 1_000).toISOString(),
        finishedAt: saved,
      },
    },
  }
  for (const html of [
    body(values),
    trackTab(unmatchedTidal, lastfmSimilar(values)),
  ]) {
    assert.match(html, opens('Failed', 'Spotify lookup'))
    assert.doesNotMatch(html, /Sonovault lookup/)
  }
})

test('a failed lookup from an earlier read is not shown under a newer read', () => {
  const later = new Date(Date.parse(createdAt) + 60_000).toISOString()
  const newerRead = { ...job('succeeded'), createdAt: later }
  const earlier = body({
    job: newerRead,
    lookupJobs: { sonovault: job('failed'), spotify: job('queued') },
  })
  assert.doesNotMatch(earlier, /Sonovault lookup/)
  // A lookup still at work is shown whichever read queued it.
  assert.match(earlier, opens('Queued', 'Spotify lookup'))
  const current = body({
    job: newerRead,
    lookupJobs: {
      sonovault: { ...job('failed'), createdAt: later },
      spotify: null,
    },
  })
  assert.match(current, opens('Failed', 'Sonovault lookup'))
})

test('a pending refresh preserves saved rows, and a failed first save preserves received tracks', () => {
  const active = body({ kind: 'track', job: job('running') })
  assert.match(active, /Library album/)
  assert.match(active, opens('Running', 'Read from TIDAL and Sonovault'))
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
  // Once the read shows its job, the job's record names its steps.
  const steps = body({
    kind: 'track',
    job: { ...job('succeeded'), steps: ['tidal', 'sonovault'] },
  })
  assert.match(steps, opens('Done', 'Read from TIDAL and Sonovault'))
  assert.match(
    body({ job: { ...job('succeeded'), steps: ['tidal'] } }),
    opens('Done', 'Read from TIDAL'),
  )
})

test('the tab says what TIDAL is doing and what is missing', () => {
  assert.match(
    body({ matchJob: job('running') }),
    opens('Running', 'Match on TIDAL'),
  )
  assert.match(
    body({ job: job('queued'), readAt: null, items: [] }),
    opens('Queued', 'Read from TIDAL'),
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
  // A read refused before it had a job offers Read again; the request's
  // error shows beside the tab.
  const refused = body({ job: null, readAt: null, items: [] }, true)
  assert.match(refused, /Could not read from TIDAL/)
  assert.match(refused, /<button[^>]*>.*?Read again</)
  assert.doesNotMatch(refused, /class="ds-job"/)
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
  assert.match(failed, opens('Failed', 'Read from TIDAL'))
  const empty = body({ items: [] })
  assert.match(empty, /TIDAL has no similar albums/)
  assert.match(empty, /Read 1 Jan 2026/)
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
  assert.match(rematching, opens('Running', 'Match on TIDAL'))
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
  assert.ok(jobLinks(notFound).some((link) => link.includes('example-failed')))
  assert.doesNotMatch(notFound, /Match job/)
  assert.match(notFound, />Match on TIDAL</)
  const running = unmatched({ matchJob: job('running'), unmatched: null })
  assert.match(running, opens('Running', 'Match on TIDAL'))
  assert.match(running, /<button[^>]*disabled=""[^>]*>Match on TIDAL</)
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
  assert.match(html, /aria-label="Play Discovered track: [^"]+"/)
  assert.match(html, /aria-label="Add Discovered track to queue: [^"]+"/)
  assert.match(html, /aria-label="More actions for Discovered track"/)
  assert.match(html, /role="menuitem"[^>]*>.*Add to library</)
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
  source?: TrackSimilarSource,
  playback?: React.ContextType<typeof PlaybackViewContext>,
) {
  const client = new QueryClient()
  client.setQueryData(['tracks', 'tidal-similar', 'example-track'], tidal)
  client.setQueryData(['tracks', 'lastfm-similar', 'example-track'], lastfm)
  const items = <components.SimilarItems kind="track" id="example-track" />
  const tab = playback ? (
    <PlaybackViewContext.Provider value={playback}>
      {items}
    </PlaybackViewContext.Provider>
  ) : (
    items
  )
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
  assert.doesNotMatch(html, /Add to library/)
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
  assert.match(html, /Read 1 Jan 2026/)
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

const lastfmSpotify = (id: string, title: string) => ({
  spotifyId: id,
  url: `https://open.spotify.com/track/${id}`,
  title,
  artists: ['Example artist'],
  albumName: null,
  spotifyAlbumId: null,
  artworkUrl: null,
  durationSec: 201,
  trackCount: null,
})
const recordingMbid = '00000000-0000-4000-8000-000000000051'
const matchedRecording = (
  isrc: string | null,
  spotifyTrackId: string | null = null,
) => ({
  status: 'matched',
  at: createdAt,
  recordingMbid,
  method: 'name',
  lengthMs: 201_000,
  isrc,
  spotifyTrackId,
})
const lookedUp = (
  path: string,
  title: string,
  values: Record<string, unknown>,
) =>
  LastfmSimilarItemSchema.parse({
    ...lastfmItem(path, title, 0.5),
    ...values,
  })
const sonovaultFound = lookedUp('example artist/sonovault', 'Sonovault song', {
  state: 'spotify',
  spotify: lastfmSpotify('0000000000000000000051', 'Sonovault song'),
  spotifySource: 'sonovault',
  musicbrainz: matchedRecording('QZAAA2600051'),
})
const notFound = lookedUp('example artist/missing', 'Missing song', {
  state: 'none',
  musicbrainz: { status: 'unmatched', at: createdAt },
})
const unmatchedLibrary = lookedUp('example artist/saved', 'Saved song', {
  state: 'library',
  library: {
    id: 'saved-song',
    title: 'Saved song',
    artworkUrl: null,
    spotifyId: null,
    album: null,
    albumName: null,
    trackCount: null,
  },
  libraryMatch: { basis: 'track-name', value: 'example artist saved song' },
})
const lookupJob = job('succeeded')

/** The Last.fm source of the tab with a connected browser player. */
function playableLastfmTab(lastfm: LastfmSimilar) {
  return trackTab(unmatchedTidal, lastfm, undefined, {
    ...idlePlaybackState,
    enabled: true,
    connection: 'connected',
  })
}

function playButton(html: string, label: string) {
  return html.match(
    new RegExp(`<button[^>]*aria-label="${label}[^"]*"[^>]*>`),
  )?.[0]
}

test('a Last.fm suggestion found on Spotify plays and queues with no search icon', () => {
  const html = playableLastfmTab(
    lastfmSimilar({ items: [sonovaultFound], lookupJob }),
  )
  for (const label of ['Play Sonovault song', 'Add Sonovault song to queue']) {
    const button = playButton(html, label)
    assert.ok(button, label)
    assert.doesNotMatch(button, /disabled/)
  }
  assert.doesNotMatch(html, /Match Sonovault song to Spotify/)
  assert.doesNotMatch(html, /Unavailable/)
  // More says how it was found: its MusicBrainz recording, ISRC and source.
  assert.match(
    html,
    new RegExp(
      `href="https://musicbrainz\\.org/recording/${recordingMbid}"[^>]*>MusicBrainz recording · ISRC QZAAA2600051<`,
    ),
  )
  assert.match(
    html,
    /href="https:\/\/open\.spotify\.com\/search\/Sonovault%20song%20Example%20artist"[^>]*>Spotify match: Sonovault by ISRC</,
  )
})

test('a Last.fm suggestion with no playable match offers Spotify search and says what was tried', () => {
  const html = playableLastfmTab(
    lastfmSimilar({ items: [notFound, unmatchedLibrary], lookupJob }),
  )
  assert.match(html, /aria-label="Match Missing song to Spotify"/)
  const play = playButton(html, 'Play Missing song')
  assert.ok(play)
  assert.match(play, /disabled/)
  assert.match(html, /Unavailable/)
  assert.match(
    html,
    /href="[^"]*example-succeeded[^"]*"[^>]*>Not on Spotify · No MusicBrainz recording</,
  )
  // A saved library track keeps the library track's own search.
  assert.match(html, /aria-label="Match Saved song to Spotify"/)
  assert.equal(html.match(/aria-label="Match [^"]+ to Spotify"/g)?.length, 2)
})

test('Last.fm playback evidence names each way a Spotify track was found', () => {
  const evidence = (values: Record<string, unknown>) =>
    components
      .lastfmSpotifyEvidence(lookedUp('example artist/song', 'Song', values), {
        job: job('succeeded'),
        lookupJob: null,
      })
      .map((item) => ('label' in item ? item.label : item.group))
  const spotify = lastfmSpotify('0000000000000000000052', 'Song')
  assert.deepEqual(
    evidence({ state: 'spotify', spotify, spotifySource: 'manual' }),
    ['Spotify match: chosen by hand'],
  )
  assert.deepEqual(
    evidence({
      state: 'spotify',
      spotify,
      spotifySource: 'musicbrainz',
      musicbrainz: matchedRecording(null, spotify.spotifyId),
    }),
    ['MusicBrainz recording', 'Spotify match: MusicBrainz link'],
  )
  assert.deepEqual(
    evidence({
      state: 'spotify',
      spotify,
      spotifySource: 'spotify',
      musicbrainz: matchedRecording('QZAAA2600052'),
    }),
    [
      'MusicBrainz recording · ISRC QZAAA2600052',
      'Spotify match: Spotify search by ISRC',
    ],
  )
  assert.deepEqual(
    evidence({
      state: 'spotify',
      spotify,
      spotifySource: 'spotify',
      musicbrainz: { status: 'ambiguous', at: createdAt },
    }),
    ['Spotify match: Spotify search by name'],
  )
  assert.deepEqual(evidence({ state: 'unsearched' }), [
    'Not looked up on Spotify · Not looked up in MusicBrainz',
  ])
  assert.deepEqual(
    evidence({
      state: 'none',
      musicbrainz: { status: 'unavailable', at: createdAt, reason: 'timeout' },
    }),
    ['Not on Spotify · MusicBrainz unavailable'],
  )
  assert.deepEqual(
    evidence({ state: 'none', musicbrainz: matchedRecording('QZAAA2600053') }),
    ['MusicBrainz recording · ISRC QZAAA2600053', 'Not on Spotify'],
  )
})

test('the Last.fm list names each lookup its read queued', () => {
  const lookups = (sonovault: string | null, spotify: string | null) =>
    trackTab(
      unmatchedTidal,
      lastfmSimilar({
        items: [notFound],
        lookupJobs: {
          sonovault:
            sonovault === null ? null : { ...job('queued'), jobId: sonovault },
          spotify:
            spotify === null ? null : { ...job('running'), jobId: spotify },
        },
      }),
    )
  const sonovault = lookups('example-sonovault', null)
  assert.match(sonovault, opens('Queued', 'Sonovault lookup'))
  assert.doesNotMatch(sonovault, /Spotify lookup/)
  const both = lookups('example-sonovault', 'example-spotify')
  assert.match(both, opens('Queued', 'Sonovault lookup'))
  assert.match(both, opens('Running', 'Spotify lookup'))
  const failed = trackTab(
    unmatchedTidal,
    lastfmSimilar({
      items: [notFound],
      lookupJobs: { sonovault: null, spotify: job('failed') },
    }),
  )
  assert.match(failed, opens('Failed', 'Spotify lookup'))
})

test('a finished Last.fm read shows its job and the steps it ran, and opens it', () => {
  const html = trackTab(
    unmatchedTidal,
    lastfmSimilar({
      job: {
        ...job('succeeded'),
        steps: ['lastfm', 'musicbrainz', 'sonovault'],
      },
    }),
  )
  assert.match(
    html,
    opens('Done', 'Read from Last.fm, MusicBrainz and Sonovault'),
  )
  assert.ok(jobLinks(html).some((link) => link.includes('example-succeeded')))
  const running = trackTab(
    unmatchedTidal,
    lastfmSimilar({
      job: { ...job('running'), steps: ['lastfm', 'musicbrainz'] },
    }),
  )
  assert.match(running, opens('Running', 'Read from Last.fm and MusicBrainz'))
  assert.match(buttonTag(running, 'Read again from Last.fm'), /disabled=""/)
})

const sharedList = (
  collectionId: string,
  name: string,
  weight: number,
  counted = true,
) => ({
  collectionId,
  name,
  provider: 'musicbrainz',
  memberCount: 12,
  weight,
  counted,
})
const listAlbum = (
  id: string,
  title: string,
  inLibrary: boolean,
  spotifyId: string | null,
) => ({
  id,
  title,
  artists: ['Example artist'],
  releaseDate: '2021-05-01',
  artworkUrl: null,
  inLibrary,
  spotifyId,
  score: 2.31 / Math.sqrt(5.62),
  shared: 2.31,
  norm: 5.62,
  listCount: 3,
  lists: [
    sharedList('example-list-1', 'Example list one', 1.31),
    sharedList('example-list-2', 'Example list two', 1),
    sharedList('example-list-3', 'Example list two, second edition', 1, false),
  ],
})
const listItems = [
  listAlbum('example-owned', 'Owned album', true, null),
  listAlbum('example-shadow', 'Shadow album', false, '0000000000000000000021'),
  listAlbum('example-unplayable', 'Unplayable album', false, null),
]
const listSimilar = (values: Partial<CollectionSimilar> = {}) =>
  CollectionSimilarSchema.parse({
    itemId: 'example-album',
    lists: 3,
    computedAt: createdAt,
    stale: false,
    job: job('succeeded'),
    items: listItems,
    ...values,
  })
const listBody = (values: Partial<CollectionSimilar> = {}) =>
  render(
    <components.ListSimilarBody
      similar={listSimilar(values)}
      requesting={false}
      onRequest={() => assert.fail('Rendering must not request')}
      choice={null}
    />,
  )

/** The album's Similar tab with both sources' stored lists in the cache. */
function albumTab(
  tidal: TidalSimilar,
  lists: CollectionSimilar,
  source?: AlbumSimilarSource,
  inLibrary = true,
) {
  const client = new QueryClient()
  client.setQueryData(['tidal-similar', 'album', 'example-album'], tidal)
  client.setQueryData(['albums', 'similar-lists', 'example-album'], lists)
  const active: DetailEntry = {
    kind: 'album',
    id: 'example-album',
    view: source
      ? `tab=similar&${components.SIMILAR_SOURCE_PARAM}=${source}`
      : 'tab=similar',
  }
  const original = globalThis.fetch
  globalThis.fetch = () => assert.fail('Rendering must not fetch')
  try {
    return render(
      <InspectorEntryContext.Provider value={{ active, replaceView: () => {} }}>
        <components.SimilarItems
          kind="album"
          id="example-album"
          inLibrary={inLibrary}
        />
      </InspectorEntryContext.Provider>,
      client,
    )
  } finally {
    globalThis.fetch = original
  }
}

test('an album starts on TIDAL when matched there, otherwise on its lists', () => {
  assert.equal(components.defaultAlbumSimilarSource(similar()), 'tidal')
  assert.equal(
    components.defaultAlbumSimilarSource(
      similar({ job: null, readAt: null, items: [] }),
    ),
    'tidal',
  )
  const unmatched = similar({
    matched: false,
    job: null,
    readAt: null,
    items: [],
  })
  assert.equal(components.defaultAlbumSimilarSource(unmatched), 'lists')
  assert.equal(components.defaultAlbumSimilarSource(undefined), 'lists')

  const unread = similar({ job: null, readAt: null, items: [] })
  const outside = albumTab(unread, listSimilar(), 'tidal', false)
  assert.match(outside, />Read from TIDAL</)
  assert.doesNotMatch(outside, /Reading from|ds-skel/)
  assert.match(albumTab(unread, listSimilar(), 'tidal'), /Reading from/)
  const matched = albumTab(similar(), listSimilar())
  assert.match(matched, /aria-label="Similar albums from"/)
  assert.match(matched, /aria-pressed="true">TIDAL</)
  assert.match(matched, /aria-pressed="false">Lists</)
  assert.match(matched, /4 from TIDAL/)
  assert.doesNotMatch(matched, /from lists/)

  // No TIDAL match: the switch still shows, starting on Lists.
  const listed = albumTab(unmatched, listSimilar())
  assert.match(listed, /aria-pressed="true">Lists</)
  assert.match(listed, /3 from lists · 1 in library · 1 on Spotify/)
  assert.doesNotMatch(listed, /Not matched on TIDAL/)

  // The URL's choice wins, and TIDAL keeps its unmatched state.
  const chosen = albumTab(unmatched, listSimilar(), 'tidal')
  assert.match(chosen, /aria-pressed="true">TIDAL</)
  assert.match(chosen, /Not matched on TIDAL/)
  assert.match(albumTab(similar(), listSimilar(), 'lists'), /from lists/)
})

test('a Lists row counts its shared lists and opens their evidence', () => {
  const item = listSimilar().items[0]
  assert.ok(item)
  const row = render(albumViews([components.listAlbumEntry(item)]))
  assert.match(row, /Example artist · 2021 · In library</)
  assert.match(row, />3 shared lists</)
  assert.match(
    row,
    /<button[^>]*aria-label="Sources for Owned album"[^>]*><span class="ds-pill-label">3 shared lists<\/span>/,
  )
  assert.match(row, /data-hit="touch"/)
  assert.match(row, /href="[^"]*example-owned[^"]*"[^>]*>Owned album</)
  assert.match(row, /aria-label="Play Owned album/)
  assert.doesNotMatch(row, /Outside library|Add to library/)

  const evidence = render(<components.SharedListsEvidence item={item} />)
  assert.match(evidence, /2\.31 ÷ √5\.62 = 0\.97/)
  assert.match(
    evidence,
    /href="[^"]*example-list-1[^"]*"[^>]*>Example list one</,
  )
  assert.match(evidence, /MusicBrainz · 12 albums · weight 1\.31/)
  // Heaviest first; a second list of one family counts once.
  assert.ok(
    evidence.indexOf('Example list one') < evidence.indexOf('Example list two'),
  )
  assert.match(
    evidence,
    /second edition<\/a><span class="ds-help">MusicBrainz · 12 albums · weight 1\.00 · counted once with its near-duplicate</,
  )
  assert.equal(evidence.match(/counted once/g)?.length, 1)
  assert.doesNotMatch(evidence, /not shown/)
})

test('More explains a Lists suggestion when the view omits its pill', () => {
  for (const item of listSimilar().items) {
    const entry = components.listAlbumEntry(item)
    const compact = render(<>{entry.play('tile', true)}</>)
    assert.match(compact, /role="menuitem"[^>]*>Why this album</)
    assert.doesNotMatch(render(<>{entry.play('tile')}</>), /Why this album/)
    if (item.spotifyId) assert.match(compact, /Open on Spotify/)
    if (!item.inLibrary) assert.match(compact, /Add to library/)
  }
})

test('a Lists row with more shared lists than kept counts them all', () => {
  const first = listSimilar().items[0]
  assert.ok(first)
  const item = { ...first, listCount: 1203 }
  const row = render(albumViews([components.listAlbumEntry(item)]))
  assert.match(row, />1 May 2021</)
  assert.match(row, />1,203 shared lists</)
  const table = render(albumViews([components.listAlbumEntry(item)], 'table'))
  assert.match(table, />1 May 2021</)
  assert.match(table, />1,203 shared lists</)
  const evidence = render(<components.SharedListsEvidence item={item} />)
  assert.equal(evidence.match(/<li>/g)?.length, 4)
  assert.match(
    evidence,
    /<li><span class="ds-help">1,200 more not shown<\/span><\/li><\/ul>/,
  )
})

test('the Lists source counts its albums and ranks again from the line above', () => {
  const html = listBody()
  assert.match(html, /3 from lists · 1 in library · 1 on Spotify/)
  assert.match(html, /aria-label="Rank again"/)
  assert.match(html, /title="Rank again · ranked 1 Jan 2026"/)
  for (const view of ['Grid', 'List', 'Table'])
    assert.match(html, new RegExp(`aria-label="${view} view"`))
})

test('an album on no list with other albums says so without a ranking', () => {
  const html = listBody({
    lists: 0,
    computedAt: null,
    job: null,
    items: [],
  })
  assert.match(html, /On no list with other albums/)
  assert.doesNotMatch(html, /Rank again|Ranking|ds-skel/)
})

test('an unranked album shows the ranking, and a failed one offers Rank again', () => {
  const unranked = listBody({ computedAt: null, job: null, items: [] })
  assert.match(unranked, /Ranking…/)
  assert.match(unranked, /ds-skel/)
  const failed = listBody({ computedAt: null, job: job('failed'), items: [] })
  assert.match(failed, /Rank failed · retry/)
  assert.match(failed, /Example failure\./)
  assert.doesNotMatch(failed, /ds-skel/)
})

test('an album outside the library says so and offers Add to library in More', () => {
  const [, shadow, unplayable] = listSimilar().items
  assert.ok(shadow && unplayable)
  const html = render(albumViews([components.listAlbumEntry(shadow)]))
  assert.match(html, /Example artist · 2021 · On Spotify</)
  assert.match(html, /href="[^"]*example-shadow[^"]*"[^>]*>Shadow album</)
  assert.match(html, /aria-label="More actions for Shadow album"/)
  assert.match(html, /role="menuitem"[^>]*>.*Add to library</)
  assert.match(html, /Add to playlist…/)
  assert.match(
    html,
    /href="https:\/\/open.spotify.com\/album\/0000000000000000000021"/,
  )
  assert.match(html, /aria-label="Play Shadow album/)
  const none = render(albumViews([components.listAlbumEntry(unplayable)]))
  assert.match(none, /Example artist · 2021 · Not on Spotify</)
  assert.match(none, /aria-label="More actions for Unplayable album"/)
  assert.match(none, /role="menuitem"[^>]*>.*Add to library</)
  assert.doesNotMatch(none, /aria-label="Play Unplayable album/)
  const table = render(albumViews([components.listAlbumEntry(shadow)], 'table'))
  assert.match(table, />3 shared lists</)
  assert.match(table, />On Spotify</)
})

const tidalTrackList = (values: Partial<TidalSimilar> = {}) =>
  similar({
    kind: 'track',
    itemId: 'example-track',
    items: [
      suggestion('100021', 'none', 'TIDAL only song'),
      suggestion('100022', 'none', 'Other song'),
    ],
    ...values,
  })
const neverReadTidal = tidalTrackList({ job: null, readAt: null, items: [] })
const neverReadLastfm = lastfmSimilar({
  job: null,
  readAt: null,
  response: null,
  items: [],
})
const noRead = {
  requesting: false,
  onRequest: () => assert.fail('Rendering must not read'),
}

test('Explore is chosen from the URL and lists both stored lists as one', () => {
  const html = trackTab(tidalTrackList(), lastfmSimilar(), 'explore')
  assert.match(html, /aria-pressed="true">Explore</)
  // "Other song" is on both lists: one row, first.
  assert.match(html, /3 from Explore/)
  assert.equal(html.match(/aria-label="Evidence for Other song"/g)?.length, 1)
  assert.ok(html.indexOf('Other song') < html.indexOf('TIDAL only song'))
  assert.ok(html.indexOf('TIDAL only song') < html.indexOf('Mapped song'))
  assert.match(html, />Evidence</)
  assert.match(html, />Links</)
  assert.match(html, /aria-label="Evidence for Other song"/)
  assert.match(html, />TIDAL 2</)
  assert.match(html, />Last\.fm 42\.5%</)
  assert.match(html, />Last\.fm 90\.0%</)
  assert.match(html, /aria-label="Sources for Other song"/)
  assert.doesNotMatch(html, /Not read from|Read from/)
})

test('Explore never reads by itself and offers each read not made', () => {
  const html = trackTab(neverReadTidal, neverReadLastfm, 'explore')
  assert.match(html, /Not read from TIDAL or Last\.fm/)
  assert.match(html, />Read from TIDAL</)
  assert.match(html, />Read from Last\.fm</)
  assert.doesNotMatch(html, /Reading from|ds-skel/)
  // A track not matched on TIDAL is matched in the TIDAL source.
  const unmatched = trackTab(unmatchedTidal, neverReadLastfm, 'explore')
  assert.match(unmatched, /Not matched on TIDAL/)
  assert.match(unmatched, />Show TIDAL</)
  assert.match(unmatched, /Not read from Last\.fm/)
  assert.match(unmatched, />Read from Last\.fm</)
  assert.doesNotMatch(unmatched, />Read from TIDAL</)
})

test('Explore from here opens a stored recommendation as the new seed', () => {
  const tidal = tidalTrackList({
    items: [
      suggestion('100011', 'library', 'Saved'),
      suggestion('100012', 'spotify', 'No track entry'),
    ],
  })
  const html = trackTab(tidal, lastfmSimilar(), 'explore')
  assert.equal(html.match(/>Explore from here</g)?.length, 4)
  for (const id of ['library-100011', 'mapped'])
    assert.ok(
      html.includes(
        `href="/tracks/${id}?tab=similar&amp;similarSource=explore"`,
      ),
    )
  assert.doesNotMatch(
    trackTab(tidal, lastfmSimilar(), 'tidal'),
    /Explore from here/,
  )
})

test('a Spotify-only match plays without inventing a track to seed Explore', () => {
  const playback = {
    ...idlePlaybackState,
    enabled: true,
    connection: 'connected',
  } satisfies React.ContextType<typeof PlaybackViewContext>
  const tidal = suggestion('100012', 'spotify', 'Matched song')
  const html = trackTab(
    tidalTrackList({ items: [tidal] }),
    lastfmSimilar({ items: [sonovaultFound] }),
    'explore',
    playback,
  )
  for (const title of ['Matched song', 'Sonovault song']) {
    const button = playButton(html, `Play ${title}`)
    assert.ok(button)
    assert.doesNotMatch(button, /disabled/)
  }
  assert.equal(html.match(/>Explore from here</g)?.length, 2)
  assert.doesNotMatch(html, /href="[^"]*"[^>]*>Explore from here</)
  // Only the direct TIDAL suggestion supports an explicit library addition.
  assert.equal(html.match(/>Add to library</g)?.length, 1)
  const stored = trackTab(
    tidalTrackList({ items: [{ ...tidal, catalogMediaItemId: 'stored' }] }),
    lastfmSimilar({ items: [] }),
    'explore',
    playback,
  )
  assert.match(
    stored,
    /href="\/tracks\/stored\?tab=similar&amp;similarSource=explore"[^>]*>Explore from here</,
  )
})

test('the radio action receives only playable tracks in filtered Browse order', async () => {
  const { SimilarTrackBrowser } = await import('./track-browser')
  const active: DetailEntry = {
    kind: 'track',
    id: 'example-track',
    view: 'tab=similar&similarSource=explore&q=song&sortBy=title&direction=asc',
  }
  const items = [
    suggestion('100011', 'spotify', 'Third song'),
    suggestion('100012', 'unsearched', 'Second song'),
    suggestion('100013', 'spotify', 'Excluded'),
    ...lastfmSimilar().items,
  ]
  const html = render(
    <InspectorEntryContext.Provider value={{ active, replaceView: () => {} }}>
      <SimilarTrackBrowser
        source="explore"
        seedId={active.id}
        items={items}
        readAt={null}
        count={(visible) => `${visible} rows`}
        end={null}
        line={(tracks) => tracks.map(({ title }) => title).join(' → ')}
      >
        {() => null}
      </SimilarTrackBrowser>
    </InspectorEntryContext.Provider>,
  )
  assert.match(html, /4 rows/)
  assert.match(html, />Mapped song → Third song</)
})

test('Play as radio needs playback and a playable Explore row', () => {
  const connected = {
    ...idlePlaybackState,
    enabled: true,
    connection: 'connected',
  } satisfies React.ContextType<typeof PlaybackViewContext>
  const button = (html: string) =>
    html.match(/<button[^>]*>Play as radio<\/button>/)?.[0]
  const enabled = button(
    trackTab(tidalTrackList(), lastfmSimilar(), 'explore', connected),
  )
  assert.ok(enabled)
  assert.doesNotMatch(enabled, /disabled/)
  const unavailable = button(
    trackTab(tidalTrackList(), neverReadLastfm, 'explore', connected),
  )
  assert.ok(unavailable)
  assert.match(unavailable, /disabled/)
  assert.match(unavailable, /No playable tracks are shown/)
  const disconnected = button(
    trackTab(tidalTrackList(), lastfmSimilar(), 'explore'),
  )
  assert.ok(disconnected)
  assert.match(disconnected, /disabled/)
  const providers: TrackSimilarSource[] = ['tidal', 'lastfm']
  for (const provider of providers)
    assert.equal(
      button(trackTab(tidalTrackList(), lastfmSimilar(), provider, connected)),
      undefined,
    )
})

test('Explore lists the one list read and offers the other source’s read', () => {
  const html = trackTab(tidalTrackList(), neverReadLastfm, 'explore')
  assert.match(html, /2 from Explore/)
  assert.match(html, />TIDAL only song</)
  assert.match(html, /Not read from Last\.fm/)
  assert.match(html, />Read from Last\.fm</)
  assert.doesNotMatch(html, /Last\.fm \d/)
  const lastfmOnly = trackTab(neverReadTidal, lastfmSimilar(), 'explore')
  assert.match(lastfmOnly, /2 from Explore/)
  assert.match(lastfmOnly, /Not read from TIDAL/)
  assert.match(lastfmOnly, />Read from TIDAL</)
})

test('Explore shows a running read and a failed one', () => {
  const html = render(
    <components.ExploreSimilarBody
      tidal={tidalTrackList({ job: job('failed'), readAt: null, items: [] })}
      lastfm={neverReadLastfm}
      readTidal={noRead}
      readLastfm={{ ...noRead, requesting: true }}
      onShowTidal={() => assert.fail('Rendering must not switch')}
      choice={null}
    />,
  )
  assert.match(html, /Could not read from TIDAL/)
  assert.match(html, />Read again</)
  assert.match(
    html,
    /data-feedback="running" disabled=""[^>]*aria-label="Reading from Last\.fm…"/,
  )
  assert.doesNotMatch(html, /No similar tracks/)
  const empty = render(
    <components.ExploreSimilarBody
      tidal={tidalTrackList({ items: [] })}
      lastfm={lastfmSimilar({ items: [] })}
      readTidal={noRead}
      readLastfm={noRead}
      onShowTidal={() => assert.fail('Rendering must not switch')}
      choice={null}
    />,
  )
  assert.match(empty, /No similar tracks from TIDAL or Last\.fm/)
  // Only TIDAL was read: the empty state names TIDAL alone.
  const tidalOnly = render(
    <components.ExploreSimilarBody
      tidal={tidalTrackList({ items: [] })}
      lastfm={neverReadLastfm}
      readTidal={noRead}
      readLastfm={noRead}
      onShowTidal={() => assert.fail('Rendering must not switch')}
      choice={null}
    />,
  )
  assert.match(tidalOnly, /Not read from Last\.fm/)
  assert.match(tidalOnly, /No similar tracks from TIDAL</)
  assert.doesNotMatch(tidalOnly, /No similar tracks from TIDAL or Last\.fm/)
})

test('the Match on Spotify line reports the request beside a plain button', () => {
  const tidalRow: SimilarLookupRow = { provider: 'tidal', key: '940101' }
  const lastfmRow: SimilarLookupRow = {
    provider: 'lastfm',
    key: 'hop band/hop song',
  }
  const idle: ExploreLookup = {
    requesting: [],
    failed: new Map(),
    done: null,
    onLookup: () => assert.fail('Rendering must not match'),
  }
  const line = (rows: SimilarLookupRow[], lookup: Partial<ExploreLookup>) =>
    render(
      <components.ExploreLookupAction
        seedId="seed-track"
        rows={rows}
        lookup={{ ...idle, ...lookup }}
      />,
    )
  const counting = line([tidalRow], {})
  assert.match(counting, /<span class="ds-muted">Counting lookups…<\/span>/)
  assert.doesNotMatch(counting, /data-feedback|data-size/)
  assert.match(
    line([tidalRow], { requesting: [tidalRow] }),
    /<span role="status">Matching 1 row…<\/span>/,
  )
  assert.match(
    line([tidalRow], {
      failed: new Map([['tidal:940101', 'Example failure.']]),
    }),
    /<span role="alert">Example failure\.<\/span>/,
  )
  // Spotify refused its job: the rows it held stay selected and unmatched.
  const sent = new Set(['tidal:940101', 'lastfm:hop band/hop song'])
  const refused = line([lastfmRow], {
    done: { sent, queued: 1, refused: 'Provider is cooling down' },
  })
  assert.match(
    refused,
    /class="ds-selectbar-result" role="status">.*<span>Queued 1 row · Spotify: Provider is cooling down<\/span>/,
  )
  assert.match(
    line([], { done: { sent, queued: 2, refused: null } }),
    /<span>Queued 2 rows<\/span>/,
  )
  // A row the request did not send brings back what a click would spend.
  const another: SimilarLookupRow = { provider: 'tidal', key: '940102' }
  assert.match(
    line([lastfmRow, another], {
      done: { sent, queued: 1, refused: 'Provider is cooling down' },
    }),
    /<span class="ds-muted">Counting lookups…<\/span>/,
  )
})

test('Explore keeps manual search beside the title before More checks for a lookup', () => {
  const html = render(
    <components.ExploreSimilarBody
      tidal={neverReadTidal}
      lastfm={lastfmSimilar()}
      lookup={{
        requesting: [],
        failed: new Map(),
        done: null,
        onLookup: () => assert.fail('Rendering must not match'),
      }}
      readTidal={noRead}
      readLastfm={noRead}
      onShowTidal={() => assert.fail('Rendering must not switch')}
      choice={null}
    />,
  )
  assert.match(html, /aria-label="Match Other song to Spotify"/)
  assert.doesNotMatch(html, /role="menuitem"[^>]*>Match on Spotify</)
  assert.doesNotMatch(html, />Match to Spotify</)
})

test('an Explore row a click found nothing to look up for says so', () => {
  const idle: ExploreLookup = {
    requesting: [],
    failed: new Map(),
    done: null,
    onLookup: () => assert.fail('Rendering must not match'),
  }
  const row = (lookup: ExploreLookup) =>
    render(
      <components.ExploreSimilarBody
        tidal={tidalTrackList({
          items: [suggestion('100021', 'unsearched', 'Lonely song')],
        })}
        lastfm={neverReadLastfm}
        lookup={lookup}
        readTidal={noRead}
        readLastfm={noRead}
        onShowTidal={() => assert.fail('Rendering must not switch')}
        choice={null}
      />,
    )
  const ready = row(idle)
  assert.match(ready, />Unavailable</)
  assert.doesNotMatch(ready, /Nothing to look up/)
  const sent = new Set(['tidal:100021'])
  const nothing = row({ ...idle, done: { sent, queued: 0, refused: null } })
  assert.match(nothing, />Nothing to look up</)
  assert.doesNotMatch(nothing, />Unavailable</)
  // A click that queued its lookups leaves the row to the lookup's state.
  const queued = row({ ...idle, done: { sent, queued: 1, refused: null } })
  assert.doesNotMatch(queued, /Nothing to look up/)
})

test('an Explore track’s evidence names each list’s position and match', () => {
  const evidence = {
    tidal: { position: 39, of: 100 },
    lastfm: { position: 2, of: 244, match: 0.975 },
    sources: 2,
    links: 2,
  }
  const details = render(
    <components.ExploreEvidenceDetails evidence={evidence} />,
  )
  assert.match(details, /<dt>TIDAL list<\/dt><dd>Position 39 of 100<\/dd>/)
  assert.match(
    details,
    /<dt>Last\.fm list<\/dt><dd>Match 97\.5%, position 2 of 244<\/dd>/,
  )
  assert.match(details, /<dt>Sources<\/dt><dd>2<\/dd>/)
  assert.match(details, /<dt>Links<\/dt><dd>2<\/dd>/)
  const tidalOnly = render(
    <components.ExploreEvidenceDetails
      evidence={{ ...evidence, lastfm: null, sources: 1, links: 1 }}
    />,
  )
  assert.doesNotMatch(tidalOnly, /Last\.fm list/)
  const pills = render(
    <components.ExploreEvidencePills evidence={evidence} title="Do it" />,
  )
  assert.match(pills, /class="dtl-similar-evidence"/)
  assert.match(pills, />TIDAL 39</)
  assert.match(pills, />Last\.fm 97\.5%</)
  assert.match(pills, /aria-label="Sources for Do it"/)
  assert.match(pills, /data-hit="touch"/)
})

test('Explore rows show their evidence pills in List and Grid', () => {
  const item = suggestion('100031', 'none', 'Listed song')
  const [row] = similarBrowseRows([item])
  assert.ok(row)
  for (const view of ['list', 'grid'] as const) {
    const html = render(
      <components.SimilarRow
        itemId="example-track"
        item={item}
        options={{
          row: {
            ...row,
            explore: {
              tidal: { position: 4, of: 10 },
              lastfm: null,
              sources: 1,
              links: 1,
            },
          },
          view,
          compact: false,
          columns: [],
          select: null,
          index: 0,
          selected: false,
          sortedValue: null,
          onFilter: () => assert.fail('Rendering must not filter'),
          filterHref: () => '/tracks',
          createPlaybackSource: (selected) =>
            createSimilarTracksPlaybackSource('example-track', [selected], 0),
        }}
      />,
    )
    assert.match(html, /aria-label="Evidence for Listed song"/)
    assert.match(html, />TIDAL 4</)
  }
})

test('album Similar uses the Albums Browse card, row and table for both sources', () => {
  for (const entries of [
    tidalEntries(items),
    listSimilar().items.map(components.listAlbumEntry),
  ]) {
    const grid = render(albumViews(entries, 'grid'))
    assert.equal(grid.match(/class="ds-card"/g)?.length, entries.length)
    assert.match(grid, /grid-template-columns:repeat\(\d+, minmax\(0, 1fr\)\)/)
    const list = render(albumViews(entries, 'list'))
    assert.equal(list.match(/class="ds-row"/g)?.length, entries.length)
    const table = render(albumViews(entries, 'table'))
    assert.match(table, /<table class="ds-table" data-layout="fixed"/)
    assert.match(
      table,
      /<col style="width:min\(280px, var\(--ds-col-max, 280px\)\)"\/>/,
    )
    assert.match(table, /class="ds-cell-id"/)
    for (const entry of entries) assert.ok(table.includes(`>${entry.title}<`))
    // The list scrolls in its own region, as a Browse list inside a detail.
    assert.match(
      table,
      /class="ds-table-wrap table-scroll browse-scroll bi-scroll dtl-browse-entries"/,
    )
  }
  const lists = render(
    albumViews(listSimilar().items.map(components.listAlbumEntry), 'table'),
  )
  assert.match(lists, />Shared lists</)
  assert.doesNotMatch(lists, />Genres</)
})

test('a failed album addition shows above the list, not in its row', async () => {
  const client = new QueryClient()
  await client
    .getMutationCache()
    .build(client, {
      mutationKey: ['add-similar', 'album', 'example-album', '100003'],
      meta: { title: 'Missing album' },
      mutationFn: () => Promise.reject(new Error('Example add failure.')),
    })
    .execute(undefined)
    .catch(() => undefined)
  const html = render(
    <components.SimilarBody
      similar={similar()}
      requesting={false}
      onRequest={() => assert.fail('Rendering must not request')}
    />,
    client,
  )
  const notice = html.indexOf('Example add failure.')
  assert.ok(notice >= 0)
  assert.ok(notice < html.indexOf('aria-label="Similar albums"'))
  assert.equal(html.match(/Example add failure\./g)?.length, 1)
})

test('the track Grid uses the Browse virtual grid', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['tracks', 'tidal-similar', 'example-track'],
    similar({ kind: 'track', itemId: 'example-track' }),
  )
  const active: DetailEntry = {
    kind: 'track',
    id: 'example-track',
    view: `tab=similar&${components.SIMILAR_SOURCE_PARAM}=tidal&view=grid`,
  }
  const html = render(
    <InspectorEntryContext.Provider value={{ active, replaceView: () => {} }}>
      <components.SimilarItems kind="track" id="example-track" />
    </InspectorEntryContext.Provider>,
    client,
  )
  assert.match(html, /<div class="bi-virtual" style="height:\d+(?:\.\d+)?px">/)
  assert.match(html, /class="ds-grid bi-window"/)
  assert.equal(html.match(/class="ds-card"/g)?.length, items.length)
})

test('an album saved by Add to library sorts by the status its row shows', () => {
  const spotifyAlbum = items[1]
  assert.ok(spotifyAlbum)
  const read = components.tidalAlbumEntry('example-item', spotifyAlbum, false)
  const saved = components.tidalAlbumEntry(
    'example-item',
    spotifyAlbum,
    false,
    true,
  )
  assert.equal(read.status, 'On Spotify')
  assert.equal(saved.status, 'In library')
})

test('each Similar album source keeps its column choice and order in browser storage', async () => {
  const { readStoredKeys, writeStoredKeys } = await import('./secondary-table')
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  }
  const tidal = albumBrowser.similarAlbumColumnKeys('similar-album')
  const lists = albumBrowser.similarAlbumColumnKeys('similar-album-lists')
  assert.notEqual(tidal.columns, lists.columns)
  assert.notEqual(tidal.order, tidal.columns)
  writeStoredKeys(storage, tidal.columns, ['title', 'status'])
  writeStoredKeys(storage, tidal.order, ['title', 'status', 'artist'])
  assert.deepEqual(readStoredKeys(storage, tidal.columns), ['title', 'status'])
  assert.deepEqual(readStoredKeys(storage, tidal.order), [
    'title',
    'status',
    'artist',
  ])
  assert.equal(readStoredKeys(storage, lists.columns), null)
  writeStoredKeys(storage, tidal.order, null)
  assert.equal(readStoredKeys(storage, tidal.order), null)
  values.set(lists.columns, '{"not":"keys"}')
  assert.equal(readStoredKeys(storage, lists.columns), null)
})

/** 20 first results per provider, the first `read` of each with a stored list. */
const hopsRead = (tidalRead: number, lastfmRead: number): SimilarHops => {
  const branches = (read: number) =>
    Array.from({ length: 20 }, (_, index) => ({
      key: `branch-${index + 1}`,
      title: `Title ${index + 1}`,
      artists: [`Artist ${index + 1}`],
      position: index + 1,
      readAt: index < read ? createdAt : null,
      rows: [],
    }))
  return SimilarHopsSchema.parse({
    itemId: 'example-track',
    tidal: { branches: branches(tidalRead), job: null },
    lastfm: { branches: branches(lastfmRead), job: null },
    tidalItems: [],
    lastfmItems: [],
    versionGroups: {},
    lookups: {
      job: null,
      pending: { isrcs: [], paths: [] },
      failed: { isrcs: [], paths: [], error: null },
    },
  })
}

const exploreDepth = (hops: SimilarHops, depth: ExploreDepth) =>
  render(
    <components.ExploreSimilarBody
      tidal={tidalTrackList()}
      lastfm={lastfmSimilar()}
      hops={hops}
      depth={depth}
      onDepthChange={() => assert.fail('Rendering must not change depth')}
      readHops={noRead}
      readTidal={noRead}
      readLastfm={noRead}
      onShowTidal={() => assert.fail('Rendering must not switch')}
      choice={null}
    />,
  )

test('the depth line counts the requests Two hops would make and reads only on a click', () => {
  const unread = hopsRead(0, 6)
  const two = exploreDepth(unread, 'two')
  assert.match(two, /aria-pressed="true">Two hops</)
  assert.match(two, /TIDAL 20 requests · Last\.fm 14 requests/)
  assert.match(two, />Read lists</)
  const direct = exploreDepth(unread, 'direct')
  assert.match(direct, /aria-pressed="true">Direct</)
  assert.match(direct, /TIDAL 20 requests · Last\.fm 14 requests/)
  assert.doesNotMatch(direct, />Read lists</)
  const stored = exploreDepth(hopsRead(20, 20), 'two')
  assert.match(stored, /TIDAL 20 lists stored · Last\.fm 20 lists stored/)
  assert.doesNotMatch(stored, /requests/)
  assert.doesNotMatch(stored, />Read lists</)
})

test('an Explore track’s evidence names the branch lists that name it', () => {
  const links = Array.from({ length: 14 }, (_, index) => ({
    from: `Artist ${index + 1} – Title ${index + 1}`,
    position: index + 1,
  }))
  const evidence = {
    tidal: null,
    lastfm: null,
    tidalLists: { links, of: 20 },
    lastfmLists: { links: links.slice(0, 11), of: 20 },
    sources: 2,
    links: 25,
  }
  const pills = render(
    <components.ExploreEvidencePills evidence={evidence} title="Do it" />,
  )
  assert.match(pills, />TIDAL 14 lists</)
  assert.match(pills, />Last\.fm 11 lists</)
  const details = render(
    <components.ExploreEvidenceDetails evidence={evidence} />,
  )
  assert.match(
    details,
    /<h3>TIDAL lists<\/h3><span class="ds-muted">14 of 20<\/span>/,
  )
  assert.match(details, /<ul class="data-picker" aria-label="TIDAL lists">/)
  for (const link of links) {
    assert.match(details, new RegExp(`>${link.from}</span>`))
    assert.match(details, new RegExp(`>Position ${link.position}</span>`))
  }
  assert.match(details, /<dt>Last\.fm lists<\/dt><dd>11 of 20<\/dd>/)
  assert.match(details, /<dt>Links<\/dt><dd>25<\/dd>/)
  assert.doesNotMatch(details, /TIDAL list<\/dt>|Last\.fm list<\/dt>/)
})
