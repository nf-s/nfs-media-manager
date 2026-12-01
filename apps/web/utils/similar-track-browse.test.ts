import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TidalSimilarItemSchema } from '@repo/schemas/tidal'
import {
  filterSimilarBrowseRows,
  similarBrowseFacets,
  similarBrowseListeningCounts,
  similarBrowseRows,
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
