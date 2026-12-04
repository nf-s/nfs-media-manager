import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  LastfmSimilarItemSchema,
  TidalSimilarItemSchema,
} from '@repo/schemas/tidal'
import {
  filterSimilarBrowseRows,
  getSimilarBrowseValues,
  similarBrowseFacets,
  similarBrowseListeningCounts,
  similarBrowseRows,
  similarMatchField,
} from './similar-track-browse'

const providerOnly = TidalSimilarItemSchema.parse({
  tidalId: '188',
  title: 'Signal',
  version: 'Extended mix',
  artists: ['Synthetic duo'],
  code: null,
  durationSec: 320,
  releaseDate: null,
  url: 'https://tidal.com/browse/track/188',
  genres: ['Synth Pop'],
  genreSource: 'tidal',
  state: 'unsearched',
  library: null,
  spotify: null,
})

const catalog = TidalSimilarItemSchema.parse({
  ...providerOnly,
  tidalId: '189',
  url: 'https://tidal.com/browse/track/189',
  catalogMediaItemId: 'prior-alias',
  genres: [],
  genreSource: null,
  track: {
    id: 'catalog-track',
    inLibrary: true,
    title: 'Dawn',
    artistCredits: [{ id: 'artist-1', name: 'Synthetic duo' }],
    album: null,
    albumName: 'Horizon',
    artworkUrl: null,
    spotifyTrackId: null,
    spotifyAlbumId: null,
    bpm: 113,
    trackTags: ['House'],
    albumTags: ['Ambient'],
    tagFilterNames: {
      house: {
        matches: ['house', 'electronic', 'old house'],
        suggestedParents: ['electronic'],
      },
    },
    musicalKey: '7B',
    scrobbles: 3,
    listeningTimes: [
      Date.parse('2025-01-01T00:00:00Z'),
      Date.parse('2025-01-01T23:59:00Z'),
      Date.parse('2025-01-02T00:00:00Z'),
    ],
  },
})

const rows = similarBrowseRows([providerOnly, catalog])
const titles = (params: Record<string, string> = {}) =>
  filterSimilarBrowseRows(rows, new URLSearchParams(params)).map(
    ({ track }) => track.title,
  )

test('keeps recommendation order by default and routes only catalog identities', () => {
  assert.deepEqual(titles(), ['Signal (Extended mix)', 'Dawn'])
  assert.deepEqual(
    rows.map(({ track, detailId }) => [track.id, detailId]),
    [
      ['similar:tidal:188', undefined],
      ['catalog-track', 'catalog-track'],
    ],
  )
  const [hidden] = similarBrowseRows([
    {
      ...providerOnly,
      hiddenLibraryMatch: true,
      catalogMediaItemId: 'archived',
    },
  ])
  assert.equal(hidden?.detailId, undefined)
  assert.deepEqual(titles({ sortBy: 'title', direction: 'asc' }), [
    'Dawn',
    'Signal (Extended mix)',
  ])
  assert.deepEqual(titles({ sortBy: 'bpm', direction: 'desc' }), [
    'Dawn',
    'Signal (Extended mix)',
  ])
  assert.deepEqual(titles({ libraryScope: 'library' }), ['Dawn'])
  assert.deepEqual(titles({ libraryScope: 'outside' }), [
    'Signal (Extended mix)',
  ])
})

test('filters and suggests real Browse values, with tag location and missing ranges', () => {
  assert.deepEqual(titles({ q: 'horizon synthetic' }), ['Dawn'])
  assert.deepEqual(
    titles({
      filters: JSON.stringify([
        { field: 'artist', value: 'Synthetic duo', mode: 'required' },
        { field: 'title', value: 'Dawn', mode: 'any' },
        { field: 'title', value: 'Signal (Extended mix)', mode: 'any' },
        { field: 'genre', value: 'ambient', mode: 'exclude' },
      ]),
    }),
    ['Signal (Extended mix)'],
  )
  assert.deepEqual(
    titles({
      tagLevels: 'track',
      filters: JSON.stringify([{ field: 'genre', value: 'ambient' }]),
    }),
    [],
  )
  assert.deepEqual(
    titles({
      tagLevels: 'track',
      filters: JSON.stringify([{ field: 'genre', value: 'old house' }]),
    }),
    ['Dawn'],
  )
  assert.deepEqual(
    similarBrowseFacets(
      rows,
      'electronic',
      new URLSearchParams({ tagLevels: 'track' }),
    ),
    [
      {
        field: 'genre',
        value: 'electronic',
        label: 'Tags: Electronic',
        count: 1,
        subtags: 1,
      },
      {
        field: 'trackTag',
        value: 'electronic',
        label: 'Track tags: Electronic',
        count: 1,
        subtags: 1,
      },
    ],
  )
  assert.deepEqual(
    titles({
      ranges: JSON.stringify([
        { field: 'bpm', min: 120, includeMissing: true },
      ]),
    }),
    ['Signal (Extended mix)'],
  )
  assert.deepEqual(
    similarBrowseFacets(
      rows,
      'tags ambient',
      new URLSearchParams({ tagLevels: 'album' }),
    ),
    [
      {
        field: 'albumTag',
        value: 'ambient',
        label: 'Album tags: Ambient',
        count: 1,
      },
      { field: 'genre', value: 'ambient', label: 'Tags: Ambient', count: 1 },
    ],
  )
})

test('counts and sorts linked history with the same inclusive UTC date as Tracks Browse', () => {
  const period = {
    kind: 'dates',
    from: '2025-01-01',
    to: '2025-01-01',
  } satisfies Parameters<typeof similarBrowseListeningCounts>[1]
  assert.deepEqual(similarBrowseListeningCounts(rows, period), [0, 2])
  const result = filterSimilarBrowseRows(
    rows,
    new URLSearchParams({
      listening: JSON.stringify({ match: 'all', rules: [{ period, min: 1 }] }),
      listeningSort: JSON.stringify(period),
      sortBy: 'listeningScrobbles',
    }),
  )
  assert.deepEqual(
    result.map(({ track }) => [track.title, track.listeningScrobbles]),
    [['Dawn', 2]],
  )
})

const lastfm = (
  path: string,
  title: string,
  match: number,
  library: string | null = null,
) =>
  LastfmSimilarItemSchema.parse({
    provider: 'lastfm',
    lastfmPath: path,
    title,
    artists: ['Synthetic duo'],
    durationSec: 200,
    url: `https://www.last.fm/music/Synthetic+duo/_/${encodeURIComponent(title)}`,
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
      ? { basis: 'lastfm-scrobble', value: `Synthetic duo – ${title}` }
      : null,
  })

test('Last.fm suggestions keep their own identity, link and Match value, and sort by Match', () => {
  const lastfmRows = similarBrowseRows([
    lastfm('synthetic duo/low', 'Low', 0.25),
    lastfm('synthetic duo/high', 'High', 0.9, 'library-high'),
    lastfm('synthetic duo/middle', 'Middle', 0.5),
  ])
  assert.deepEqual(
    lastfmRows.map(({ track, detailId }) => [track.id, detailId]),
    [
      ['similar:lastfm:synthetic duo/low', undefined],
      ['library-high', 'library-high'],
      ['similar:lastfm:synthetic duo/middle', undefined],
    ],
  )
  const [, mapped] = lastfmRows
  assert.equal(mapped?.track.inLibrary, true)
  assert.equal(mapped?.track.spotifyTrackId, '0000000000000000000042')
  assert.deepEqual(
    mapped?.track.links?.map(({ provider }) => provider),
    ['lastfm'],
  )
  assert.equal(mapped?.track.isrc, null)
  assert.equal(
    mapped && getSimilarBrowseValues(mapped)[similarMatchField.key],
    0.9,
  )
  const order = (params: Record<string, string>) =>
    filterSimilarBrowseRows(lastfmRows, new URLSearchParams(params)).map(
      ({ track }) => track.title,
    )
  assert.deepEqual(order({}), ['Low', 'High', 'Middle'])
  assert.deepEqual(order({ sortBy: similarMatchField.key }), [
    'High',
    'Middle',
    'Low',
  ])
  assert.deepEqual(order({ sortBy: similarMatchField.key, direction: 'asc' }), [
    'Low',
    'Middle',
    'High',
  ])
  // TIDAL rows have no Match value.
  assert.equal(
    rows[0] && getSimilarBrowseValues(rows[0])[similarMatchField.key],
    undefined,
  )
})

test('a Last.fm suggestion found on Spotify plays and links by that Spotify track', () => {
  const spotifyId = '0000000000000000000077'
  const found = LastfmSimilarItemSchema.parse({
    ...lastfm('synthetic duo/found', 'Found', 0.6),
    state: 'spotify',
    spotify: {
      spotifyId,
      url: `https://open.spotify.com/track/${spotifyId}`,
      title: 'Found',
      artists: ['Synthetic duo'],
      albumName: 'Found (Single)',
      spotifyAlbumId: '0000000000000000000078',
      artworkUrl: 'https://example.test/found.jpg',
      durationSec: 201,
      trackCount: null,
    },
    spotifySource: 'sonovault',
    musicbrainz: {
      status: 'matched',
      at: '2026-01-01T00:00:00.000Z',
      recordingMbid: '00000000-0000-4000-8000-000000000077',
      method: 'name',
      lengthMs: 201_000,
      isrc: 'QZAAA2600077',
      spotifyTrackId: null,
    },
  })
  const unsearched = lastfm('synthetic duo/missing', 'Missing', 0.4)
  const [row, missing] = similarBrowseRows([found, unsearched])
  assert.ok(row && missing)
  assert.equal(row.detailId, undefined)
  assert.equal(row.track.id, 'similar:lastfm:synthetic duo/found')
  assert.equal(row.track.inLibrary, false)
  assert.equal(row.track.spotifyTrackId, spotifyId)
  assert.equal(
    row.track.spotifyUrl,
    `https://open.spotify.com/track/${spotifyId}`,
  )
  assert.equal(row.track.spotifyAlbumId, '0000000000000000000078')
  assert.equal(row.track.albumName, 'Found (Single)')
  assert.equal(row.track.artworkUrl, 'https://example.test/found.jpg')
  assert.equal(row.track.isrc, 'QZAAA2600077')
  assert.deepEqual(
    row.track.links?.map(({ provider }) => provider),
    ['lastfm', 'spotify'],
  )
  assert.ok(row.track.providers?.includes('spotify'))
  // One with no Spotify track stays unplayable.
  assert.equal(missing.track.spotifyTrackId, null)
  assert.equal(missing.track.spotifyUrl, null)
  assert.equal(missing.track.isrc, null)
})

test('a Last.fm suggestion matched by hand plays the chosen Spotify track, not the catalog track it maps to', () => {
  const chosenId = '0000000000000000000091'
  const catalogId = '0000000000000000000092'
  const item = LastfmSimilarItemSchema.parse({
    ...lastfm('synthetic duo/chosen', 'Chosen', 0.7),
    state: 'spotify',
    track: {
      id: 'catalog-chosen',
      inLibrary: false,
      title: 'Chosen',
      artistCredits: [{ id: 'artist-1', name: 'Synthetic duo' }],
      album: null,
      albumName: 'Chosen (Other Version)',
      artworkUrl: null,
      spotifyTrackId: catalogId,
      spotifyAlbumId: '0000000000000000000093',
      spotifyUrl: `https://open.spotify.com/track/${catalogId}`,
    },
    spotify: {
      spotifyId: chosenId,
      url: `https://open.spotify.com/track/${chosenId}`,
      title: 'Chosen',
      artists: ['Synthetic duo'],
      albumName: 'Chosen (Single)',
      spotifyAlbumId: '0000000000000000000094',
      artworkUrl: null,
      durationSec: 200,
      trackCount: null,
    },
    spotifySource: 'manual',
  })
  const [row] = similarBrowseRows([item])
  assert.ok(row)
  assert.equal(row.detailId, 'catalog-chosen')
  assert.equal(row.track.spotifyTrackId, chosenId)
  assert.equal(
    row.track.spotifyUrl,
    `https://open.spotify.com/track/${chosenId}`,
  )
  assert.equal(row.track.spotifyAlbumId, '0000000000000000000094')
  // Another source does not displace a catalog track that plays.
  const [found] = similarBrowseRows([
    LastfmSimilarItemSchema.parse({ ...item, spotifySource: 'spotify' }),
  ])
  assert.equal(found?.track.spotifyTrackId, catalogId)
})
