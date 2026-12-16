import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  LastfmSimilarItemSchema,
  SimilarHopsSchema,
  TidalSimilarItemSchema,
  TidalSimilarTrackSchema,
  similarItemKey,
  type LastfmSimilarItem,
  type SimilarHops,
  type SimilarLookupState,
  type TidalSimilarItem,
} from '@repo/schemas/tidal'
import type { BrowseFilter } from '@repo/schemas/browse'
import {
  exploreEvidenceByKey,
  exploreEvidenceMatches,
  exploreHopRequests,
  exploreLookupCost,
  exploreLookupRow,
  exploreLookupState,
  exploreReadAt,
  exploreSimilarEntries,
  hidesArtists,
  isDirectEntry,
  readExploreDepth,
  readExploreProviders,
  sameExploreTrack,
  withArtistsHidden,
  type ExploreEntry,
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

/** A first result's list: the keys it names, at positions 1, 2, … */
function branch(
  key: string,
  rows: readonly string[],
  readAt: string | null = at,
) {
  return {
    key,
    title: `Branch ${key}`,
    artists: ['Branch artist'],
    position: 1,
    readAt,
    rows: rows.map((row, index) => ({ key: row, position: index + 1 })),
  }
}

const from = (key: string) => `Branch artist – Branch ${key}`

const noLookups: SimilarLookupState = {
  job: null,
  pending: { isrcs: [], paths: [] },
  failed: { isrcs: [], paths: [], error: null },
}

function hopsOf(
  values: {
    itemId?: string
    tidal?: ReturnType<typeof branch>[]
    lastfm?: ReturnType<typeof branch>[]
    tidalItems?: TidalSimilarItem[]
    lastfmItems?: LastfmSimilarItem[]
    versionGroups?: Record<string, string>
    lookups?: SimilarLookupState
  } = {},
): SimilarHops {
  return SimilarHopsSchema.parse({
    itemId: values.itemId ?? 'lib-seed',
    tidal: { branches: values.tidal ?? [], job: null },
    lastfm: { branches: values.lastfm ?? [], job: null },
    tidalItems: values.tidalItems ?? [],
    lastfmItems: values.lastfmItems ?? [],
    versionGroups: values.versionGroups ?? {},
    lookups: values.lookups ?? noLookups,
  })
}

const titles = (entries: readonly ExploreEntry[]) =>
  entries.map((entry) => entry.item.title)
const titled = (entries: readonly ExploreEntry[], title: string) =>
  entries.find((entry) => entry.item.title === title)

/** Alpha on the seed's TIDAL list, Bravo on its Last.fm list, two branches. */
function twoHops() {
  const alpha = tidalItem('1', 'Alpha')
  const kilo = tidalItem('10', 'Kilo')
  const lima = tidalItem('11', 'Lima')
  return exploreSimilarEntries(
    [alpha],
    [lastfmItem('Bravo', 0.5)],
    hopsOf({
      tidal: [branch('t1', ['1', '10']), branch('t2', ['10', '11'])],
      tidalItems: [alpha, kilo, lima],
    }),
  )
}

test('Two hops: every track a TIDAL branch list names is a row, one link per list', () => {
  const entries = twoHops()
  assert.deepEqual(titles(entries), ['Alpha', 'Kilo', 'Bravo', 'Lima'])
  assert.deepEqual(titled(entries, 'Alpha')?.evidence, {
    tidal: { position: 1, of: 1 },
    lastfm: null,
    tidalLists: { links: [{ from: from('t1'), position: 1 }], of: 2 },
    sources: 1,
    links: 2,
  })
  const kilo = titled(entries, 'Kilo')
  assert.equal(kilo?.tidal, null)
  assert.equal(kilo?.lastfm, null)
  assert.deepEqual(kilo?.evidence, {
    tidal: null,
    lastfm: null,
    tidalLists: {
      links: [
        { from: from('t1'), position: 2 },
        { from: from('t2'), position: 1 },
      ],
      of: 2,
    },
    sources: 1,
    links: 2,
  })
  assert.equal(titled(entries, 'Lima')?.evidence.links, 1)
})

test('a Last.fm branch row adds a Last.fm link to the row it matches, by each key', () => {
  const tidal = [
    tidalItem('20', 'Mike', { libraryId: 'lib-20' }),
    tidalItem('21', 'November', { libraryId: 'lib-21' }),
    tidalItem('22', 'Oscar', { code: 'QZAAA2600022' }),
    tidalItem('23', 'Papa'),
  ]
  const named = [
    // The same library track.
    lastfmItem('Mike (Live)', 0.5, { libraryId: 'lib-20' }),
    // Another library track in the same version group.
    lastfmItem('November (Remix)', 0.5, { libraryId: 'lib-31' }),
    // The same ISRC.
    lastfmItem('Oscar (Edit)', 0.5, { isrc: 'QZAAA2600022' }),
    // The same normalised first artist and title.
    lastfmItem('PAPA!', 0.5),
  ]
  const entries = exploreSimilarEntries(
    [],
    [],
    hopsOf({
      tidal: [
        branch(
          't1',
          tidal.map((item) => item.tidalId),
        ),
      ],
      tidalItems: tidal,
      // One Last.fm list alone would not make a row: these join TIDAL's.
      lastfm: [
        branch(
          'l1',
          named.map((item) => item.lastfmPath),
        ),
      ],
      lastfmItems: named,
      versionGroups: { 'lib-21': 'group-1', 'lib-31': 'group-1' },
    }),
  )
  assert.deepEqual(titles(entries), ['Mike', 'November', 'Oscar', 'Papa'])
  for (const [index, entry] of entries.entries()) {
    assert.deepEqual(entry.keys, {
      tidal: tidal[index]?.tidalId,
      lastfm: named[index]?.lastfmPath,
    })
    assert.equal(entry.evidence.sources, 2)
    assert.equal(entry.evidence.links, 2)
    assert.deepEqual(entry.evidence.lastfmLists, {
      links: [{ from: from('l1'), position: index + 1 }],
      of: 1,
    })
  }
})

test('a track only Last.fm branch lists name is a row once three of them do', () => {
  const quebec = lastfmItem('Quebec', 0.5)
  const romeo = lastfmItem('Romeo', 0.5)
  const entries = exploreSimilarEntries(
    [],
    [],
    hopsOf({
      lastfm: [
        branch('l1', [quebec.lastfmPath, romeo.lastfmPath]),
        branch('l2', [romeo.lastfmPath, quebec.lastfmPath]),
        branch('l3', [quebec.lastfmPath]),
      ],
      lastfmItems: [quebec, romeo],
    }),
  )
  // Romeo is on two lists: not a row.
  assert.deepEqual(titles(entries), ['Quebec'])
  assert.equal(entries[0]?.keys.lastfm, quebec.lastfmPath)
  assert.deepEqual(entries[0]?.evidence, {
    tidal: null,
    lastfm: null,
    lastfmLists: {
      links: [
        { from: from('l1'), position: 1 },
        { from: from('l2'), position: 2 },
        { from: from('l3'), position: 1 },
      ],
      of: 3,
    },
    sources: 1,
    links: 3,
  })
})

test('Two hops orders by sources, then links, then TIDAL’s position, then Last.fm’s', () => {
  const bravo = tidalItem('2', 'Bravo', { catalogPosition: 2 })
  const kilo = tidalItem('30', 'Kilo')
  const entries = exploreSimilarEntries(
    [
      tidalItem('1', 'Alpha', { catalogPosition: 1 }),
      bravo,
      tidalItem('4', 'Delta', { catalogPosition: 3 }),
    ],
    [lastfmItem('Charlie', 0.9), lastfmItem('Delta', 0.4)],
    hopsOf({
      tidal: [
        branch('t1', ['30', '2']),
        branch('t2', ['30']),
        branch('t3', ['30']),
      ],
      tidalItems: [kilo, bravo],
    }),
  )
  assert.deepEqual(titles(entries), [
    'Delta',
    'Kilo',
    'Bravo',
    'Alpha',
    'Charlie',
  ])
  assert.deepEqual(
    entries.map((entry) => [entry.evidence.sources, entry.evidence.links]),
    [
      [2, 2],
      [1, 3],
      [1, 2],
      [1, 1],
      [1, 1],
    ],
  )
})

test('one recording is one row: an ISRC, a version group, a list naming it twice', () => {
  const first = tidalItem('1', 'Alpha', {
    code: 'QZAAA2600001',
    catalogPosition: 1,
  })
  const second = tidalItem('2', 'Alpha (2019 Remaster)', {
    code: 'QZAAA2600001',
    catalogPosition: 2,
  })
  const bravo = tidalItem('3', 'Bravo', {
    libraryId: 'lib-3',
    catalogPosition: 3,
  })
  const bravoLive = tidalItem('4', 'Bravo (Live)', {
    libraryId: 'lib-4',
    catalogPosition: 4,
  })
  const kilo = tidalItem('10', 'Kilo')
  const romeo = lastfmItem('Romeo', 0.5)
  const entries = exploreSimilarEntries(
    [first, second, bravo, bravoLive],
    [],
    hopsOf({
      tidal: [branch('t1', ['2', '10', '10'])],
      tidalItems: [second, kilo],
      // Two lists name Romeo, one of them twice: still two lists.
      lastfm: [
        branch('l1', [romeo.lastfmPath, romeo.lastfmPath]),
        branch('l2', [romeo.lastfmPath]),
      ],
      lastfmItems: [romeo],
      versionGroups: { 'lib-3': 'group-3', 'lib-4': 'group-3' },
    }),
  )
  assert.deepEqual(titles(entries), ['Alpha', 'Bravo', 'Kilo'])
  const [alpha, version, hop] = entries
  // The second TIDAL ID keeps the first's place, and its branch link joins.
  assert.equal(alpha?.item, first)
  assert.deepEqual(alpha?.evidence.tidal, { position: 1, of: 4 })
  assert.deepEqual(alpha?.evidence.tidalLists, {
    links: [{ from: from('t1'), position: 1 }],
    of: 1,
  })
  assert.equal(alpha?.evidence.links, 2)
  assert.equal(version?.item, bravo)
  assert.deepEqual(version?.evidence.tidal, { position: 3, of: 4 })
  assert.equal(hop?.evidence.links, 1)
  assert.deepEqual(hop?.evidence.tidalLists, {
    links: [{ from: from('t1'), position: 2 }],
    of: 1,
  })
})

test('the seed is never a row, in its own lists or a branch list', () => {
  const seedTidal = tidalItem('9', 'Seed song', { libraryId: 'lib-seed' })
  const seedLastfm = lastfmItem('Seed song', 0.9, { libraryId: 'lib-seed' })
  const entries = exploreSimilarEntries(
    [seedTidal, tidalItem('1', 'Alpha')],
    [seedLastfm],
    hopsOf({
      itemId: 'lib-seed',
      tidal: [branch('t1', ['9'])],
      tidalItems: [seedTidal],
      lastfm: ['l1', 'l2', 'l3'].map((key) =>
        branch(key, [seedLastfm.lastfmPath]),
      ),
      lastfmItems: [seedLastfm],
    }),
  )
  assert.deepEqual(titles(entries), ['Alpha'])
  assert.deepEqual(entries[0]?.evidence.tidal, { position: 2, of: 2 })
})

test('another library version of the seed is never a row', () => {
  const remaster = tidalItem('8', 'Seed song (Remaster)', {
    libraryId: 'lib-remaster',
  })
  const entries = exploreSimilarEntries(
    [remaster, tidalItem('1', 'Alpha')],
    [],
    hopsOf({
      itemId: 'lib-seed',
      tidal: [branch('t1', ['8'])],
      tidalItems: [remaster],
      versionGroups: { 'lib-seed': 'group-seed', 'lib-remaster': 'group-seed' },
    }),
  )
  assert.deepEqual(titles(entries), ['Alpha'])
})

test('saved direct Browse rows combine versions without loading branch lists', () => {
  const track = (id: string, title: string, versionGroupId: string) =>
    TidalSimilarTrackSchema.parse({
      id,
      title,
      versionGroupId,
      inLibrary: true,
      artistCredits: [],
      album: null,
      albumName: null,
      artworkUrl: null,
      spotifyTrackId: null,
      spotifyAlbumId: null,
    })
  const original = {
    ...tidalItem('1', 'Alpha', { libraryId: 'lib-original' }),
    track: track('lib-original', 'Alpha', 'group-alpha'),
  }
  const release = {
    ...lastfmItem('Alpha (Remaster)', 0.8, { libraryId: 'lib-edition' }),
    track: track('lib-edition', 'Alpha (Remaster)', 'group-alpha'),
  }
  const seedEdition = {
    ...tidalItem('2', 'Seed (Remaster)', { libraryId: 'lib-seed-edition' }),
    track: track('lib-seed-edition', 'Seed (Remaster)', 'group-seed'),
  }
  const entries = exploreSimilarEntries(
    [original, seedEdition],
    [release],
    undefined,
    { id: 'lib-seed', versionGroupId: 'group-seed' },
  )
  assert.deepEqual(titles(entries), ['Alpha'])
  assert.equal(entries[0]?.evidence.sources, 2)
})

test('a branch not read adds nothing, and lists count only those read', () => {
  const quebec = lastfmItem('Quebec', 0.5)
  const entries = exploreSimilarEntries(
    [],
    [],
    hopsOf({
      tidal: [branch('t1', ['10']), branch('t2', ['11'], null)],
      tidalItems: [tidalItem('10', 'Kilo'), tidalItem('11', 'Lima')],
      lastfm: ['l1', 'l2', 'l3'].map((key) =>
        branch(key, [quebec.lastfmPath], null),
      ),
      lastfmItems: [quebec],
    }),
  )
  assert.deepEqual(titles(entries), ['Kilo'])
  assert.equal(entries[0]?.evidence.tidalLists?.of, 1)
})

test('Direct keeps the rows of the seed’s own lists; Two hops is the default', () => {
  assert.deepEqual(titles(twoHops().filter(isDirectEntry)), ['Alpha', 'Bravo'])
  const depth = (query: string) => readExploreDepth(new URLSearchParams(query))
  assert.equal(depth(''), 'two')
  assert.equal(depth('similarDepth=two'), 'two')
  assert.equal(depth('similarDepth=other'), 'two')
  assert.equal(depth('similarDepth=direct'), 'direct')
})

test('Two hops would request each branch list not read, per provider', () => {
  const hops = hopsOf({
    tidal: [branch('t1', []), branch('t2', [], null), branch('t3', [], null)],
    lastfm: [branch('l1', [], null)],
  })
  assert.deepEqual(exploreHopRequests(hops), { tidal: 2, lastfm: 1 })
  assert.deepEqual(exploreHopRequests(hopsOf()), { tidal: 0, lastfm: 0 })
})

test('the source filters keep rows only branch lists name', () => {
  const quebec = lastfmItem('Quebec', 0.5)
  const entries = exploreSimilarEntries(
    [],
    [],
    hopsOf({
      tidal: [branch('t1', ['10'])],
      tidalItems: [tidalItem('10', 'Kilo')],
      lastfm: ['l1', 'l2', 'l3'].map((key) => branch(key, [quebec.lastfmPath])),
      lastfmItems: [quebec],
    }),
  )
  const keep = (query: string) =>
    titles(
      entries.filter((entry) =>
        exploreEvidenceMatches(entry.evidence, new URLSearchParams(query)),
      ),
    )
  assert.deepEqual(keep('similarSources=tidal'), ['Kilo'])
  assert.deepEqual(keep('similarSources=lastfm'), ['Quebec'])
  assert.deepEqual(keep('multipleSources=true'), [])
})

test('a version group both library tracks have decides alone', () => {
  const identity = (
    values: Partial<{
      library: string
      group: string
      isrc: string
      name: string
    }>,
  ) => ({
    library: values.library ?? null,
    group: values.group ?? null,
    isrc: values.isrc ?? null,
    name: values.name ?? null,
  })
  // Different library tracks of one group are one recording.
  assert.equal(
    sameExploreTrack(
      identity({ library: 'lib-1', group: 'group-1' }),
      identity({ library: 'lib-2', group: 'group-1' }),
    ),
    true,
  )
  // Different groups stay apart even with one ISRC.
  assert.equal(
    sameExploreTrack(
      identity({ library: 'lib-1', group: 'group-1', isrc: 'QZAAA2600001' }),
      identity({ library: 'lib-2', group: 'group-2', isrc: 'QZAAA2600001' }),
    ),
    false,
  )
  // Different library tracks without groups stay apart.
  assert.equal(
    sameExploreTrack(
      identity({ library: 'lib-1', isrc: 'QZAAA2600001' }),
      identity({ library: 'lib-2', isrc: 'QZAAA2600001' }),
    ),
    false,
  )
  // A library track and an unmapped one join by ISRC.
  assert.equal(
    sameExploreTrack(
      identity({ library: 'lib-1', isrc: 'QZAAA2600001' }),
      identity({ isrc: 'QZAAA2600001' }),
    ),
    true,
  )
})

/** `size` items of `pool` from `start`, wrapping round. */
function window<Item>(pool: readonly Item[], start: number, size: number) {
  const from = start % pool.length
  return [...pool.slice(from), ...pool.slice(0, from)].slice(0, size)
}

test('merging 20 TIDAL lists of 20 and 20 Last.fm lists of 100 stays fast', () => {
  const tidalPool = Array.from({ length: 200 }, (_, n) =>
    tidalItem(`${1000 + n}`, `Hop track ${n}`, {
      code: n % 2 ? `QZAAA26${String(n).padStart(5, '0')}` : null,
      ...(n % 5 === 0 ? { libraryId: `lib-${n}` } : {}),
    }),
  )
  // The first 200 share TIDAL's names; the rest are Last.fm's own.
  const lastfmPool = Array.from({ length: 600 }, (_, n) =>
    lastfmItem(`Hop track ${n}`, 0.5, {
      ...(n % 5 === 0 && n < 200 ? { libraryId: `lib-${n}` } : {}),
    }),
  )
  const hops = hopsOf({
    tidal: Array.from({ length: 20 }, (_, b) =>
      branch(
        `t${b}`,
        window(tidalPool, b * 7, 20).map((item) => item.tidalId),
      ),
    ),
    tidalItems: tidalPool,
    lastfm: Array.from({ length: 20 }, (_, b) =>
      branch(
        `l${b}`,
        window(lastfmPool, b * 25, 100).map((item) => item.lastfmPath),
      ),
    ),
    lastfmItems: lastfmPool,
  })
  const tidal = tidalPool.slice(0, 20)
  const lastfm = lastfmPool.slice(0, 100)
  const started = performance.now()
  const entries = exploreSimilarEntries(tidal, lastfm, hops)
  const elapsed = performance.now() - started
  assert.ok(entries.length > tidal.length)
  assert.ok(elapsed < 500, `The merge took ${elapsed.toFixed(0)} ms`)
})

test('Match is offered only on rows that cannot play and were never looked up', () => {
  const unsearched = tidalItem('901', 'One', {
    code: 'usaaa2600001',
    state: 'unsearched',
  })
  assert.equal(exploreLookupState(unsearched, noLookups), 'ready')
  assert.deepEqual(exploreLookupRow(unsearched), {
    provider: 'tidal',
    key: '901',
  })
  // A TIDAL suggestion is looked up by its ISRC only.
  assert.equal(
    exploreLookupState(
      tidalItem('902', 'Two', { state: 'unsearched' }),
      noLookups,
    ),
    null,
  )
  assert.equal(
    exploreLookupState(
      tidalItem('903', 'Three', { libraryId: 'l3' }),
      noLookups,
    ),
    null,
  )
  // Searched and not found: nothing to match until the lookup is due.
  assert.equal(
    exploreLookupState(
      tidalItem('904', 'Four', { code: 'USAAA2600004', state: 'none' }),
      noLookups,
    ),
    null,
  )
  const byName = lastfmItem('Five', 0.5)
  assert.equal(exploreLookupState(byName, noLookups), 'ready')
  assert.deepEqual(exploreLookupRow(byName), {
    provider: 'lastfm',
    key: 'example artist/five',
  })
})

test('Match is not offered where the plan would look nothing up', () => {
  // An ISRC that is not valid, and a suggestion Core matched.
  assert.equal(
    exploreLookupState(
      tidalItem('905', 'Five', { code: 'not-an-isrc', state: 'unsearched' }),
      noLookups,
    ),
    null,
  )
  const coreMatched = TidalSimilarItemSchema.parse({
    ...tidalItem('906', 'Six', { code: 'USAAA2600006', state: 'unsearched' }),
    catalogCoreMatched: true,
  })
  assert.equal(exploreLookupState(coreMatched, noLookups), null)
  // A Last.fm suggestion with no ISRC and no title to search Spotify by.
  assert.equal(exploreLookupState(lastfmItem(':', 0.5), noLookups), null)
  // With an ISRC it goes to Sonovault whatever its title.
  assert.equal(
    exploreLookupState(
      lastfmItem('"', 0.5, { isrc: 'USAAA2600007' }),
      noLookups,
    ),
    'ready',
  )
  // A hyphenated ISRC is held in its stored form.
  const hyphenated = tidalItem('908', 'Eight', {
    code: 'us-aaa-26-00008',
    state: 'unsearched',
  })
  assert.equal(exploreLookupState(hyphenated, noLookups), 'ready')
  assert.equal(
    exploreLookupState(hyphenated, {
      ...noLookups,
      pending: { isrcs: ['USAAA2600008'], paths: [] },
    }),
    'pending',
  )
})

test('a row is pending while any lookup holds its ISRC or path, failed after', () => {
  const tidal = tidalItem('901', 'One', {
    code: 'USAAA2600001',
    state: 'unsearched',
  })
  const lastfm = lastfmItem('Two', 0.5, { isrc: 'USAAA2600002' })
  const byName = lastfmItem('Three', 0.4)
  const pending: SimilarLookupState = {
    ...noLookups,
    pending: { isrcs: ['USAAA2600001', 'USAAA2600002'], paths: [] },
    failed: {
      isrcs: [],
      paths: ['example artist/three'],
      error: 'Spotify is cooling down.',
    },
  }
  assert.equal(exploreLookupState(tidal, pending), 'pending')
  assert.equal(exploreLookupState(lastfm, pending), 'pending')
  assert.equal(exploreLookupState(byName, pending), 'failed')
})

test('the cost line counts credits and searches, with the most Sonovault misses add', () => {
  assert.equal(
    exploreLookupCost({
      rows: 12,
      skipped: 3,
      sonovault: 8,
      spotify: 4,
      spotifyMax: 12,
    }),
    'Sonovault 8 credits · Spotify 4 to 12 searches',
  )
  assert.equal(
    exploreLookupCost({
      rows: 1,
      skipped: 0,
      sonovault: 0,
      spotify: 1,
      spotifyMax: 1,
    }),
    'Spotify 1 search',
  )
  assert.equal(
    exploreLookupCost({
      rows: 0,
      skipped: 2,
      sonovault: 0,
      spotify: 0,
      spotifyMax: 0,
    }),
    'Nothing to look up',
  )
})
