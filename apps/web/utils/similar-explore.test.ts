import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  LastfmSimilarItemSchema,
  TidalSimilarItemSchema,
  similarItemKey,
  type LastfmSimilarItem,
  type TidalSimilarItem,
} from '@repo/schemas/tidal'
import type { BrowseFilter } from '@repo/schemas/browse'
import {
  exploreEvidenceByKey,
  exploreEvidenceMatches,
  exploreReadAt,
  exploreSimilarEntries,
  hidesArtists,
  readExploreProviders,
  withArtistsHidden,
  type ExploreEvidence,
} from './similar-explore'

const at = '2026-01-01T00:00:00.000Z'

function library(id: string, title: string) {
  return {
    id,
    title,
    artworkUrl: null,
    spotifyId: null,
    album: null,
    albumName: null,
    trackCount: null,
  }
}

function tidalItem(
  tidalId: string,
  title: string,
  values: {
    artist?: string
    code?: string | null
    libraryId?: string
    state?: TidalSimilarItem['state']
    catalogPosition?: number
  } = {},
): TidalSimilarItem {
  const state = values.state ?? (values.libraryId ? 'library' : 'none')
  return TidalSimilarItemSchema.parse({
    tidalId,
    title,
    version: null,
    artists: [values.artist ?? 'Example artist'],
    code: values.code ?? null,
    durationSec: 200,
    releaseDate: null,
    url: `https://tidal.com/browse/track/${tidalId}`,
    state,
    library: values.libraryId ? library(values.libraryId, title) : null,
    spotify: null,
    libraryMatch: null,
    ...(values.catalogPosition === undefined
      ? {}
      : { catalogPosition: values.catalogPosition }),
  })
}

function lastfmItem(
  title: string,
  match: number,
  values: {
    artist?: string
    isrc?: string
    libraryId?: string
    state?: LastfmSimilarItem['state']
  } = {},
): LastfmSimilarItem {
  const artist = values.artist ?? 'Example artist'
  const state = values.state ?? (values.libraryId ? 'library' : 'unsearched')
  return LastfmSimilarItemSchema.parse({
    provider: 'lastfm',
    lastfmPath: `${artist}/${title}`.toLowerCase(),
    title,
    artists: [artist],
    durationSec: 200,
    url: `https://www.last.fm/music/x/_/${encodeURIComponent(title)}`,
    match,
    state,
    library: values.libraryId ? library(values.libraryId, title) : null,
    libraryMatch: null,
    ...(values.isrc
      ? {
          musicbrainz: {
            status: 'matched',
            at,
            recordingMbid: '00000000-0000-4000-8000-000000000001',
            method: 'name',
            lengthMs: null,
            isrc: values.isrc,
            spotifyTrackId: null,
          },
        }
      : {}),
  })
}

test('a track both lists name by library track is one row', () => {
  const entries = exploreSimilarEntries(
    [tidalItem('1', 'Harbour Lights', { libraryId: 'lib-1' })],
    [lastfmItem('Harbour Lights (Remaster)', 0.8, { libraryId: 'lib-1' })],
  )
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.evidence.sources, 2)
  assert.equal(entries[0]?.evidence.links, 2)
})

test('ISRC joins TIDAL’s code to Last.fm’s matched recording', () => {
  const entries = exploreSimilarEntries(
    [tidalItem('1', 'Sodium Glow', { code: 'qzaaa2600001' })],
    [lastfmItem('Sodium Glow (Live)', 0.5, { isrc: 'QZAAA2600001' })],
  )
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.evidence.sources, 2)
})

test('artist and title join ignoring case, accents and punctuation', () => {
  const entries = exploreSimilarEntries(
    [tidalItem('1', 'Café, Night-Service!', { artist: 'Moss & Wire' })],
    [lastfmItem('cafe night service', 0.5, { artist: 'MOSS WIRE' })],
  )
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.evidence.sources, 2)
})

test('different library tracks stay apart even with equal names', () => {
  const entries = exploreSimilarEntries(
    [tidalItem('1', 'Kiln', { libraryId: 'lib-1' })],
    [lastfmItem('Kiln', 0.5, { libraryId: 'lib-2' })],
  )
  assert.equal(entries.length, 2)
  assert.ok(entries.every((entry) => entry.evidence.sources === 1))
})

test('a stronger key both sides have decides alone', () => {
  // Different ISRCs: equal names do not join them.
  const isrcs = exploreSimilarEntries(
    [tidalItem('1', 'Longwave', { code: 'QZAAA2600001' })],
    [lastfmItem('Longwave', 0.5, { isrc: 'QZAAA2600002' })],
  )
  assert.equal(isrcs.length, 2)
  // Same library track: different ISRCs do not keep them apart.
  const mapped = exploreSimilarEntries(
    [tidalItem('1', 'Longwave', { code: 'QZAAA2600001', libraryId: 'lib-1' })],
    [
      lastfmItem('Longwave', 0.5, {
        isrc: 'QZAAA2600002',
        libraryId: 'lib-1',
      }),
    ],
  )
  assert.equal(mapped.length, 1)
})

test('rows both sources name come first, then TIDAL’s order, then Last.fm’s', () => {
  const tidal = [
    tidalItem('1', 'Alpha', { catalogPosition: 1 }),
    tidalItem('2', 'Bravo', { catalogPosition: 5 }),
    tidalItem('3', 'Charlie', { catalogPosition: 9 }),
  ]
  const lastfm = [
    lastfmItem('Delta', 0.99),
    lastfmItem('Charlie', 0.4),
    lastfmItem('Echo', 0.2),
  ]
  const entries = exploreSimilarEntries(tidal, lastfm)
  assert.deepEqual(
    entries.map((entry) => entry.item.title),
    ['Charlie', 'Alpha', 'Bravo', 'Delta', 'Echo'],
  )
  const [charlie, alpha, bravo, delta] = entries
  // TIDAL's position across its pages, with gaps, of the stored list.
  assert.deepEqual(charlie?.evidence.tidal, { position: 9, of: 9 })
  assert.deepEqual(charlie?.evidence.lastfm, { position: 2, of: 3, match: 0.4 })
  assert.deepEqual(alpha?.evidence.tidal, { position: 1, of: 9 })
  assert.equal(alpha?.evidence.lastfm, null)
  assert.deepEqual(bravo?.evidence.tidal, { position: 5, of: 9 })
  assert.equal(delta?.evidence.tidal, null)
  assert.deepEqual(delta?.evidence.lastfm, { position: 1, of: 3, match: 0.99 })
})

test('a TIDAL item without a catalog position is placed by its index', () => {
  const [first, second] = exploreSimilarEntries(
    [tidalItem('1', 'Alpha'), tidalItem('2', 'Bravo')],
    [],
  )
  assert.equal(first?.evidence.tidal?.position, 1)
  assert.equal(second?.evidence.tidal?.position, 2)
})

test('a merged row plays the library suggestion, then the Spotify one, then TIDAL’s', () => {
  const inLibrary = lastfmItem('Isobar', 0.5, { libraryId: 'lib-1' })
  const [library] = exploreSimilarEntries(
    [tidalItem('1', 'Isobar', { state: 'none' })],
    [inLibrary],
  )
  assert.equal(library?.item, inLibrary)
  const onSpotify = tidalItem('1', 'Isobar', { state: 'spotify' })
  const [spotify] = exploreSimilarEntries(
    [onSpotify],
    [lastfmItem('Isobar', 0.5, { state: 'none' })],
  )
  assert.equal(spotify?.item, onSpotify)
  const tidal = tidalItem('1', 'Isobar', { state: 'none' })
  const [neither] = exploreSimilarEntries(
    [tidal],
    [lastfmItem('Isobar', 0.5, { state: 'unsearched' })],
  )
  assert.equal(neither?.item, tidal)
})

test('evidence is found by the key of the row’s suggestion', () => {
  const entries = exploreSimilarEntries(
    [tidalItem('1', 'Alpha')],
    [lastfmItem('Bravo', 0.5)],
  )
  const evidence = exploreEvidenceByKey(entries)
  for (const entry of entries)
    assert.equal(evidence.get(similarItemKey(entry.item)), entry.evidence)
})

test('both reads name the Browse values; neither read is null', () => {
  assert.equal(exploreReadAt(null, null), null)
  assert.equal(exploreReadAt(at, null), `${at}|`)
  assert.equal(exploreReadAt(null, at), `|${at}`)
})

const both: ExploreEvidence = {
  tidal: { position: 1, of: 2 },
  lastfm: { position: 1, of: 2, match: 0.5 },
  sources: 2,
  links: 2,
}
const tidalOnly: ExploreEvidence = {
  tidal: { position: 2, of: 2 },
  lastfm: null,
  sources: 1,
  links: 1,
}
const lastfmOnly: ExploreEvidence = {
  tidal: null,
  lastfm: { position: 2, of: 2, match: 0.2 },
  sources: 1,
  links: 1,
}

test('the source filters keep rows a chosen source names, and at least two', () => {
  const keep = (query: string) =>
    [both, tidalOnly, lastfmOnly].filter((evidence) =>
      exploreEvidenceMatches(evidence, new URLSearchParams(query)),
    )
  assert.deepEqual(keep(''), [both, tidalOnly, lastfmOnly])
  assert.deepEqual(keep('similarSources=tidal'), [both, tidalOnly])
  assert.deepEqual(keep('similarSources=lastfm'), [both, lastfmOnly])
  assert.deepEqual(keep('similarSources=tidal,lastfm'), [
    both,
    tidalOnly,
    lastfmOnly,
  ])
  assert.deepEqual(keep('multipleSources=true'), [both])
  assert.deepEqual(
    readExploreProviders(new URLSearchParams('similarSources=lastfm,other')),
    ['lastfm'],
  )
})

test('hiding the seed’s artists is an Exclude filter on Artist for each', () => {
  const artists = ['Example artist', 'Guest']
  const other: BrowseFilter = { field: 'genre', value: 'Ambient' }
  const included: BrowseFilter = {
    field: 'artist',
    value: 'guest',
    mode: 'required',
  }
  const hidden = withArtistsHidden([other, included], artists, true)
  assert.deepEqual(hidden, [
    other,
    { field: 'artist', value: 'Example artist', mode: 'exclude' },
    { field: 'artist', value: 'Guest', mode: 'exclude' },
  ])
  assert.equal(hidesArtists(hidden, artists), true)
  assert.equal(hidesArtists(hidden.slice(0, 2), artists), false)
  assert.equal(hidesArtists([], []), false)
  const shown = withArtistsHidden(hidden, artists, false)
  assert.deepEqual(shown, [other])
  assert.equal(hidesArtists(shown, artists), false)
})
