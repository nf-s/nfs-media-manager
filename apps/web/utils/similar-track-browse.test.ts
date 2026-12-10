import assert from 'node:assert/strict'
import { test } from 'node:test'
import { libraryTrackPlayable } from '@repo/schemas/playback-items'
import { SoundchartsPlaylistEntrySchema } from '@repo/schemas/soundcharts'
import {
  LastfmSimilarItemSchema,
  SimilarMatchReviewSchema,
  TidalSimilarItemSchema,
  similarItemKey,
} from '@repo/schemas/tidal'
import {
  filterSimilarBrowseRows,
  getSimilarBrowseValues,
  readSimilarMatchOrigin,
  similarBrowseFacets,
  similarBrowseListeningCounts,
  similarBrowseRows,
  similarEvidenceField,
  browseColumnAlign,
  similarLinksField,
  similarMatchField,
  similarMatchOriginView,
  similarPlaybackTrack,
  similarBrowseRow,
  similarTrackPlayback,
  type PublicPlaylistBrowseItem,
} from './similar-track-browse'
import { exploreEvidenceByKey, exploreSimilarEntries } from './similar-explore'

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

test('plays the supplied Spotify edition and never retries its restricted ID through a library match', () => {
  const exactId = 'N'.repeat(22)
  const alternativeId = 'A'.repeat(22)
  const stored = catalog.track
  assert.ok(stored)
  const occurrence = SoundchartsPlaylistEntrySchema.parse({
    key: 'playlist-entry-1',
    position: 1,
    recordingId: null,
    title: 'Playlist edition',
    artist: 'Synthetic duo',
    artworkUrl: null,
    durationSec: 320,
    track: null,
    spotifyId: exactId,
  })
  const item: PublicPlaylistBrowseItem = {
    ...providerOnly,
    playlistEntryKey: occurrence.key,
    artworkUrl: null,
    occurrence,
    playbackSpotifyTrackId: exactId,
    track: { ...stored, spotifyTrackId: alternativeId },
  }
  const play = (entry: PublicPlaylistBrowseItem) =>
    libraryTrackPlayable(similarPlaybackTrack(similarBrowseRow(entry)))
  assert.equal(play(item)?.uri, `spotify:track:${exactId}`)
  assert.equal(play(item)?.trackId, undefined)
  const restricted = {
    ...occurrence,
    unavailableReason: 'Restricted on Spotify',
  }
  assert.equal(
    play({ ...item, occurrence: restricted })?.uri,
    `spotify:track:${alternativeId}`,
  )
  assert.equal(
    play({
      ...item,
      occurrence: restricted,
      track: { ...stored, spotifyTrackId: exactId },
    }),
    null,
  )
})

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

const unreviewed = SimilarMatchReviewSchema.parse({
  targetId: 'catalog-track',
  basis: 'isrc',
  value: 'XZDEM2600170',
  decision: null,
  candidates: ['catalog-track', 'second-edition'].map((id) => ({
    id,
    title: 'Dawn',
    artist: 'Synthetic duo',
    albumName: 'Horizon',
    artworkUrl: null,
    durationSec: 241,
    releaseDate: null,
    spotifyTrackId: null,
    scrobbles: 3,
    isrc: 'XZDEM2600170',
    preferred: id === 'catalog-track',
  })),
})

test('a verified Last.fm choice plays an included library version before the manual Spotify fallback', () => {
  const [kept, version] = unreviewed.candidates
  assert.ok(kept && version)
  const includedId = '0000000000000000000095'
  const manualId = '0000000000000000000096'
  const review = {
    ...unreviewed,
    candidates: [
      kept,
      {
        ...version,
        id: 'unselected-edition',
        spotifyTrackId: '0000000000000000000097',
      },
      { ...version, spotifyTrackId: includedId },
    ],
  }
  const item = LastfmSimilarItemSchema.parse({
    ...lastfm('synthetic duo/dawn', 'Dawn', 0.7),
    state: 'library',
    track: catalog.track,
    spotify: {
      spotifyId: manualId,
      url: `https://open.spotify.com/track/${manualId}`,
      title: 'Dawn (Spotify Match)',
      artists: ['Synthetic duo'],
      albumName: 'Dawn (Single)',
      spotifyAlbumId: null,
      artworkUrl: null,
      durationSec: 200,
      trackCount: null,
    },
    spotifySource: 'manual',
    matchReview: review,
  })
  const decision = {
    targetId: kept.id,
    trackIds: [kept.id, version.id],
    changeId: 'reviewed',
  }
  const [provisional, merged, matched] = similarBrowseRows([
    item,
    { ...item, matchReview: { ...review, decision } },
    {
      ...item,
      matchReview: {
        ...review,
        decision: { ...decision, trackIds: [kept.id] },
      },
    },
  ])
  assert.ok(provisional && merged && matched)
  assert.equal(similarPlaybackTrack(provisional).spotifyTrackId, manualId)
  assert.equal(similarPlaybackTrack(merged).id, version.id)
  assert.equal(similarPlaybackTrack(merged).spotifyTrackId, includedId)
  assert.equal(similarPlaybackTrack(matched).spotifyTrackId, manualId)
})

test('an unresolved Last.fm tie plays the manual Spotify edition without the provisional library identity', () => {
  assert.ok(catalog.track)
  const manualId = '0000000000000000000098'
  const albumId = '0000000000000000000099'
  const provisionalSpotifyId = '0000000000000000000100'
  const item = LastfmSimilarItemSchema.parse({
    ...lastfm('synthetic duo/dawn', 'Dawn', 0.7),
    state: 'library',
    track: {
      ...catalog.track,
      spotifyTrackId: provisionalSpotifyId,
      artworkUrl: 'https://example.test/provisional.jpg',
    },
    spotify: {
      spotifyId: manualId,
      url: `https://open.spotify.com/track/${manualId}`,
      title: 'Dawn (Spotify Version)',
      artists: ['Spotify Artist'],
      albumName: 'Spotify Release',
      spotifyAlbumId: albumId,
      artworkUrl: 'https://example.test/spotify.jpg',
      durationSec: 200,
      trackCount: null,
    },
    spotifySource: 'manual',
    matchReview: {
      ...unreviewed,
      candidates: unreviewed.candidates.map((candidate) =>
        candidate.preferred
          ? { ...candidate, spotifyTrackId: provisionalSpotifyId }
          : candidate,
      ),
    },
  })
  const [row] = similarBrowseRows([item])
  assert.ok(row)
  assert.equal(row.detailId, 'catalog-track')
  const played = libraryTrackPlayable(similarPlaybackTrack(row))
  assert.deepEqual(played, {
    kind: 'track',
    uri: `spotify:track:${manualId}`,
    title: 'Dawn (Spotify Version)',
    artist: 'Spotify Artist',
    albumId: null,
    albumUri: `spotify:album:${albumId}`,
    albumTitle: 'Spotify Release',
    artworkUrl: 'https://example.test/spotify.jpg',
    trackCount: 1,
    credits: [{ id: null, name: 'Spotify Artist' }],
  })
})

test('Multiple matches keeps only unresolved ties and combines with existing search', () => {
  const recommendations = similarBrowseRows([
    { ...catalog, matchReview: unreviewed },
    providerOnly,
    {
      ...lastfm('synthetic/dawn', 'Dawn', 0.9, 'catalog-track'),
      matchReview: {
        ...unreviewed,
        decision: {
          targetId: 'catalog-track',
          trackIds: ['catalog-track'],
          changeId: 'reviewed',
        },
      },
    },
  ])
  const params = new URLSearchParams({ multipleMatches: 'true' })
  assert.deepEqual(
    filterSimilarBrowseRows(recommendations, params).map(({ item }) => item),
    [{ ...catalog, matchReview: unreviewed }],
  )
  params.set('q', 'Signal')
  assert.deepEqual(filterSimilarBrowseRows(recommendations, params), [])
})

test('a track carries its exact Similar provider and recommendation key through its detail URL', () => {
  for (const [item, provider, key] of [
    [{ ...catalog, matchReview: unreviewed }, 'tidal', '189'],
    [
      {
        ...lastfm('synthetic/dawn+after%2Fmix', 'Dawn', 0.9),
        matchReview: unreviewed,
      },
      'lastfm',
      'synthetic/dawn+after%2Fmix',
    ],
  ] satisfies readonly [
    Parameters<typeof similarMatchOriginView>[1],
    string,
    string,
  ][]) {
    const view = similarMatchOriginView('seed-track', item)
    const params = new URLSearchParams(new URLSearchParams(view).toString())
    assert.deepEqual(readSimilarMatchOrigin(params), {
      similarMatchSeed: 'seed-track',
      similarMatchSource: provider,
      similarMatchKey: key,
    })
  }
  assert.equal(similarMatchOriginView('seed-track', catalog), undefined)
  assert.equal(
    readSimilarMatchOrigin(
      new URLSearchParams({ similarMatchSeed: 'seed-track' }),
    ),
    undefined,
  )
})

test('Explore rows filter by the sources that name them and sort by Evidence and Links', () => {
  const tidalOnly = TidalSimilarItemSchema.parse({
    ...providerOnly,
    tidalId: '190',
    title: 'Harbour',
    version: null,
    url: 'https://tidal.com/browse/track/190',
  })
  const shared = TidalSimilarItemSchema.parse({
    ...providerOnly,
    tidalId: '191',
    title: 'Kiln',
    version: null,
    url: 'https://tidal.com/browse/track/191',
  })
  const guest = LastfmSimilarItemSchema.parse({
    ...lastfm('guest artist/moss', 'Moss', 0.3),
    artists: ['Guest artist'],
  })
  const entries = exploreSimilarEntries(
    [tidalOnly, shared],
    [lastfm('synthetic duo/kiln', 'Kiln', 0.8), guest],
  )
  const evidence = exploreEvidenceByKey(entries)
  const exploreRows = similarBrowseRows(entries.map(({ item }) => item)).map(
    (row) => {
      const placed = evidence.get(similarItemKey(row.item))
      return placed ? { ...row, explore: placed } : row
    },
  )
  const order = (params: Record<string, string>) =>
    filterSimilarBrowseRows(exploreRows, new URLSearchParams(params)).map(
      ({ track }) => track.title,
    )
  assert.deepEqual(order({}), ['Kiln', 'Harbour', 'Moss'])
  assert.deepEqual(order({ similarSources: 'tidal' }), ['Kiln', 'Harbour'])
  assert.deepEqual(order({ similarSources: 'lastfm' }), ['Kiln', 'Moss'])
  assert.deepEqual(order({ multipleSources: 'true' }), ['Kiln'])
  assert.deepEqual(
    order({ similarSources: 'lastfm', multipleSources: 'true' }),
    ['Kiln'],
  )
  const [kiln] = exploreRows
  assert.ok(kiln)
  const values = getSimilarBrowseValues(kiln)
  assert.equal(values[similarEvidenceField.key], 2)
  assert.equal(values[similarLinksField.key], 2)
  assert.deepEqual(
    order({ sortBy: similarEvidenceField.key, direction: 'asc' }).at(-1),
    'Kiln',
  )
  assert.deepEqual(order({ sortBy: similarLinksField.key }).at(0), 'Kiln')
  // Hiding the seed's artist is an Exclude filter on Artist.
  assert.deepEqual(
    order({
      filters: JSON.stringify([
        { field: 'artist', value: 'Synthetic duo', mode: 'exclude' },
      ]),
    }),
    ['Moss'],
  )
  // Rows of the other sources have no Evidence or Links value.
  assert.equal(
    rows[0] && getSimilarBrowseValues(rows[0])[similarEvidenceField.key],
    undefined,
  )
})

test('Evidence pills start-align while other number columns end-align', () => {
  assert.equal(browseColumnAlign(similarEvidenceField), undefined)
  assert.equal(browseColumnAlign(similarLinksField), 'end')
})

test('Add to playlist on a Similar row sends the recording its Play uses and the row it came from', () => {
  const lookupId = '0000000000000000000101'
  const lookup = {
    spotifyId: lookupId,
    url: `https://open.spotify.com/track/${lookupId}`,
    title: 'Dawn',
    artists: ['Synthetic duo'],
    albumName: 'Horizon',
    spotifyAlbumId: '0000000000000000000102',
    artworkUrl: null,
    durationSec: 241,
    trackCount: null,
  }
  // The library track has no Spotify ID and plays the list's lookup.
  const tidal = similarBrowseRow(
    TidalSimilarItemSchema.parse({ ...catalog, spotify: lookup }),
  )
  assert.equal(tidal.track.spotifyTrackId, lookupId)
  assert.equal(
    libraryTrackPlayable(similarPlaybackTrack(tidal))?.uri,
    `spotify:track:${lookupId}`,
  )
  assert.deepEqual(similarTrackPlayback('seed-track', tidal), {
    spotifyTrackId: lookupId,
    similar: { source: 'tidal', seedId: 'seed-track', key: '189' },
  })

  const mapped = similarBrowseRow(
    lastfm('synthetic duo/high', 'High', 0.9, 'library-high'),
  )
  assert.deepEqual(similarTrackPlayback('seed-track', mapped), {
    spotifyTrackId: '0000000000000000000042',
    similar: {
      source: 'lastfm',
      seedId: 'seed-track',
      key: 'synthetic duo/high',
    },
  })

  // A manual choice plays the chosen recording, not the catalog track's own.
  const chosenId = '0000000000000000000103'
  const manual = similarBrowseRow(
    LastfmSimilarItemSchema.parse({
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
        spotifyTrackId: '0000000000000000000104',
        spotifyAlbumId: null,
      },
      spotify: { ...lookup, spotifyId: chosenId, title: 'Chosen' },
      spotifySource: 'manual',
    }),
  )
  assert.equal(manual.detailId, 'catalog-chosen')
  assert.deepEqual(similarTrackPlayback('seed-track', manual), {
    spotifyTrackId: chosenId,
    similar: {
      source: 'lastfm',
      seedId: 'seed-track',
      key: 'synthetic duo/chosen',
    },
  })

  // A suggestion with no Spotify recording still names its row.
  assert.deepEqual(
    similarTrackPlayback(
      'seed-track',
      similarBrowseRow(lastfm('synthetic duo/missing', 'Missing', 0.4)),
    ),
    {
      similar: {
        source: 'lastfm',
        seedId: 'seed-track',
        key: 'synthetic duo/missing',
      },
    },
  )
})
