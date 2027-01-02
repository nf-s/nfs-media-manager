import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowseFilter } from '@repo/schemas/browse'
import type { TagCount, TagCounts } from '@repo/schemas/tag-counts'
import { formatShare } from '@repo/ui/lib/format'
import {
  libraryTagCountParams,
  narrowFilters,
  readTagPanelState,
  removeTagFilter,
  tagCellFilter,
  tagCellQuery,
  tagEvidenceFrom,
  tagEvidenceHeading,
  tagEvidenceMatchedLabel,
  tagEvidenceOtherLocations,
  tagEvidenceSentence,
  tagNumberLabel,
  tagPanelRows,
  tagPanelSortUpdates,
  tagTreeStep,
  toggleAllTags,
  toggleTagFilter,
  toggleTagRow,
  unscoredRatingsConfig,
  type TagExpansion,
  type TagPanelRow,
} from './browse-tags'

function tag(
  key: string,
  parents: string[],
  counts: { count: number; album?: number; artist?: number },
  placed = true,
  subtags = 0,
): TagCount {
  return {
    key,
    name: key.charAt(0).toUpperCase() + key.slice(1),
    parents,
    placed,
    subtags,
    count: counts.count,
    album: counts.album ?? 0,
    artist: counts.artist ?? 0,
  }
}

// Synthetic albums: electronic > ambient > drone, electronic > techno;
// disco under both electronic and dance; lo-fi and vaporwave are loose.
const counts: TagCounts = {
  total: 96,
  locations: ['album', 'artist'],
  withTags: { count: 90, album: 88, artist: 60 },
  outside: { count: 7, album: 5, artist: 3 },
  tags: [
    tag('electronic', [], { count: 61, album: 58 }, true, 4),
    tag('dance', [], { count: 20, album: 18 }, true, 1),
    tag('ambient', ['electronic'], { count: 30, album: 30 }, true, 1),
    tag('drone', ['ambient'], { count: 9, album: 9 }),
    tag('techno', ['electronic'], { count: 30, album: 12 }),
    tag('disco', ['electronic', 'dance'], { count: 5, album: 5 }),
    tag('jazz', [], { count: 0, album: 4 }),
    tag('lo-fi', [], { count: 4 }, false),
    tag('vaporwave', [], { count: 3 }, false),
  ],
}

const collapsed: TagExpansion = { all: false, toggled: new Set() }
const ids = (rows: { id: string }[]) => rows.map((row) => row.id)

function rows(
  options: Partial<Parameters<typeof tagPanelRows>[0]> = {},
): ReturnType<typeof tagPanelRows> {
  return tagPanelRows({
    counts,
    filters: [],
    sort: 'count',
    direction: 'desc',
    expansion: collapsed,
    ...options,
  })
}

test('rows start collapsed: summaries, roots by count, then the loose group', () => {
  const list = rows()
  assert.deepEqual(ids(list), [
    'with',
    'without',
    '/electronic',
    '/dance',
    '/jazz',
    '/~outside',
  ])
  assert.equal(list[1]?.cells.count, 6)
  assert.equal(list[1]?.cells.artist, 36)
  const electronic = list[2]
  assert.equal(electronic?.subtags, 3)
  assert.equal(electronic?.expanded, false)
  const outside = list.at(-1)
  assert.equal(outside?.kind, 'outside')
  assert.equal(outside?.subtags, 2)
  assert.equal(outside?.cells.count, 7)
})

test('a tag under two parents opens under each on its own', () => {
  const opened = toggleTagRow(toggleTagRow(collapsed, '/electronic'), '/dance')
  const list = rows({ expansion: opened })
  assert.deepEqual(ids(list), [
    'with',
    'without',
    '/electronic',
    '/electronic/ambient',
    '/electronic/techno',
    '/electronic/disco',
    '/dance',
    '/dance/disco',
    '/jazz',
    '/~outside',
  ])
  assert.equal(list[3]?.depth, 1)
  assert.equal(list[3]?.subtags, 1)
})

test('expand all opens every row; a row toggled then closes', () => {
  const all = toggleAllTags(collapsed)
  const list = rows({ expansion: all })
  assert.ok(ids(list).includes('/electronic/ambient/drone'))
  assert.ok(ids(list).includes('/~outside/lo-fi'))
  const closed = rows({ expansion: toggleTagRow(all, '/electronic/ambient') })
  assert.ok(!ids(closed).includes('/electronic/ambient/drone'))
  assert.ok(ids(closed).includes('/dance/disco'))
  assert.deepEqual(toggleAllTags(all), collapsed)
})

test('sorting applies within each list of siblings', () => {
  const opened = toggleTagRow(collapsed, '/electronic')
  const byName = rows({ sort: 'name', direction: 'asc', expansion: opened })
  assert.deepEqual(ids(byName).slice(2, 7), [
    '/dance',
    '/electronic',
    '/electronic/ambient',
    '/electronic/disco',
    '/electronic/techno',
  ])
  // Ties on a count sort are A to Z in either direction.
  const byCount = rows({ sort: 'count', direction: 'asc', expansion: opened })
  assert.deepEqual(ids(byCount).slice(2, 8), [
    '/jazz',
    '/dance',
    '/electronic',
    '/electronic/disco',
    '/electronic/ambient',
    '/electronic/techno',
  ])
  const byAlbum = rows({ sort: 'album', direction: 'desc', expansion: opened })
  assert.deepEqual(ids(byAlbum).slice(3, 6), [
    '/electronic/ambient',
    '/electronic/techno',
    '/electronic/disco',
  ])
  assert.equal(byAlbum.at(-1)?.id, '/~outside')
})

test('a filter tag that matches nothing opens its parents down to it', () => {
  const zero: TagCounts = {
    ...counts,
    tags: [
      ...counts.tags.filter((item) => item.key !== 'drone'),
      tag('drone', ['ambient'], { count: 0 }),
    ],
  }
  const list = rows({
    counts: zero,
    filters: [{ field: 'genre', value: 'Drone', mode: 'exclude' }],
  })
  // Ambient has results, so it is not forced open, and Electronic stays shut.
  assert.ok(!ids(list).includes('/electronic/ambient/drone'))
  const empty: TagCounts = {
    ...zero,
    tags: zero.tags.map((item) =>
      item.key === 'ambient' ? { ...item, count: 0 } : item,
    ),
  }
  const opened = rows({
    counts: empty,
    filters: [{ field: 'genre', value: 'drone', mode: 'exclude' }],
  })
  const drone = opened.find((row) => row.id === '/electronic/ambient/drone')
  assert.equal(drone?.mode, 'exclude')
  assert.equal(drone?.cells.count, 0)
})

test('rows carry the filter mode and the library count', () => {
  const library: TagCounts = {
    ...counts,
    total: 1352,
    withTags: { count: 1204, album: 1100, artist: 700 },
    outside: { count: 61 },
    tags: [tag('electronic', [], { count: 512 }, true, 4)],
  }
  const list = rows({
    library,
    filters: [
      { field: 'genre', value: 'Electronic' },
      { field: 'albumTag', value: 'Dance', mode: 'required' },
    ],
  })
  assert.equal(list[0]?.cells.library, 1204)
  assert.equal(list[1]?.cells.library, 148)
  assert.equal(list[2]?.mode, 'any')
  assert.equal(list[2]?.cells.library, 512)
  assert.equal(list[3]?.mode, undefined)
  assert.equal(list[3]?.cells.library, 0)
  assert.equal(list.at(-1)?.cells.library, 61)
  assert.equal(rows()[2]?.cells.library, undefined)
})

test('name, plus and minus follow the filter table', () => {
  const ambient = { key: 'ambient', name: 'Ambient' }
  assert.deepEqual(toggleTagFilter([], ambient, 'any'), [
    { field: 'genre', value: 'Ambient' },
  ])
  assert.deepEqual(toggleTagFilter([], ambient, 'required'), [
    { field: 'genre', value: 'Ambient', mode: 'required' },
  ])
  const any = [
    { field: 'genre', value: 'ambient' },
    { field: 'artist', value: 'Someone' },
  ]
  assert.deepEqual(toggleTagFilter(any, ambient, 'exclude'), [
    { field: 'artist', value: 'Someone' },
    { field: 'genre', value: 'Ambient', mode: 'exclude' },
  ])
  const required: BrowseFilter[] = [
    { field: 'genre', value: 'Ambient', mode: 'required' },
  ]
  assert.deepEqual(toggleTagFilter(required, ambient, 'required'), [])
  assert.deepEqual(toggleTagFilter(required, ambient, 'exclude'), [
    { field: 'genre', value: 'Ambient', mode: 'exclude' },
  ])
  const excluded: BrowseFilter[] = [
    { field: 'genre', value: 'Ambient', mode: 'exclude' },
  ]
  assert.deepEqual(toggleTagFilter(excluded, ambient, 'required'), [
    { field: 'genre', value: 'Ambient', mode: 'required' },
  ])
  assert.deepEqual(toggleTagFilter(excluded, ambient, 'exclude'), [])
  // An Album tags filter on the same name is another filter.
  assert.deepEqual(
    toggleTagFilter([{ field: 'albumTag', value: 'Ambient' }], ambient, 'any'),
    [
      { field: 'albumTag', value: 'Ambient' },
      { field: 'genre', value: 'Ambient' },
    ],
  )
  assert.deepEqual(removeTagFilter(any, 'ambient'), [
    { field: 'artist', value: 'Someone' },
  ])
})

test('each number has one filter, and Narrow replaces the same filter', () => {
  const techno: Pick<TagPanelRow, 'kind' | 'name' | 'key'> = {
    kind: 'tag',
    name: 'Techno',
    key: 'techno',
  }
  assert.deepEqual(tagCellFilter(techno, 'count'), {
    field: 'genre',
    value: 'Techno',
    mode: 'required',
  })
  assert.equal(tagCellFilter(techno, 'album')?.field, 'albumTag')
  assert.equal(tagCellFilter(techno, 'library')?.field, 'genre')
  assert.deepEqual(tagCellFilter({ kind: 'without', name: '' }, 'artist'), {
    field: 'hasArtistTags',
    value: 'No',
    mode: 'required',
  })
  assert.equal(
    tagCellFilter({ kind: 'with', name: '' }, 'library')?.field,
    'hasTags',
  )
  assert.equal(tagCellFilter({ kind: 'outside', name: '' }, 'count'), undefined)
  assert.deepEqual(
    narrowFilters(
      [
        { field: 'genre', value: 'techno', mode: 'exclude' },
        { field: 'artist', value: 'Someone' },
      ],
      { field: 'genre', value: 'Techno', mode: 'required' },
    ),
    [
      { field: 'artist', value: 'Someone' },
      { field: 'genre', value: 'Techno', mode: 'required' },
    ],
  )
  assert.deepEqual(tagCellQuery(techno, 'library'), {
    row: 'tag',
    tag: 'techno',
    column: 'count',
  })
  assert.deepEqual(tagCellQuery({ kind: 'with', key: 'with' }, 'track'), {
    row: 'with',
    column: 'track',
  })
})

test('the panel state reads and writes its URL parameters', () => {
  assert.deepEqual(readTagPanelState(new URLSearchParams()), {
    open: false,
    wide: false,
    sort: 'count',
    direction: 'desc',
  })
  const state = readTagPanelState(
    new URLSearchParams(
      'tagPanel=true&tagPanelWide=true&tagSort=name&tagDir=asc',
    ),
  )
  assert.deepEqual(state, {
    open: true,
    wide: true,
    sort: 'name',
    direction: 'asc',
  })
  assert.equal(
    readTagPanelState(new URLSearchParams('tagSort=nonsense')).sort,
    'count',
  )
  assert.deepEqual(tagPanelSortUpdates(state, 'name'), {
    tagSort: 'name',
    tagDir: null,
  })
  assert.deepEqual(tagPanelSortUpdates(state, 'album'), {
    tagSort: 'album',
    tagDir: null,
  })
  assert.deepEqual(
    tagPanelSortUpdates({ sort: 'album', direction: 'desc' }, 'name'),
    { tagSort: 'name', tagDir: 'asc' },
  )
  assert.deepEqual(
    tagPanelSortUpdates({ sort: 'count', direction: 'desc' }, 'count'),
    { tagSort: null, tagDir: 'asc' },
  )
})

test('the share is a whole percentage except near 0% and 100%', () => {
  assert.equal(formatShare(0, 96), '0%')
  assert.equal(formatShare(0, 0), '0%')
  assert.equal(formatShare(3, 1000), '0.3%')
  assert.equal(formatShare(997, 1000), '99.7%')
  assert.equal(formatShare(96, 96), '100%')
  assert.equal(formatShare(25, 96), '26%')
  assert.equal(formatShare(5, 1000), '1%')
})

test('labels name the row, the column and the count', () => {
  const techno: Pick<TagPanelRow, 'kind' | 'name' | 'descendants'> = {
    kind: 'tag',
    name: 'Techno',
    descendants: 3,
  }
  assert.equal(
    tagNumberLabel(1204, 'tracks', techno, 'album'),
    '1,204 tracks with Techno · album tags. Show them.',
  )
  assert.equal(
    tagNumberLabel(25, 'albums', { kind: 'without', name: '' }, 'library'),
    '25 albums without tags · the library. Show them.',
  )
  assert.equal(tagEvidenceHeading(techno, 'count'), 'Techno · Tags')
  assert.equal(tagEvidenceHeading(techno, 'artist'), 'Techno · Artist tags')
  assert.equal(
    tagEvidenceHeading({ kind: 'without', name: '' }, 'album'),
    'Without album tags',
  )
  assert.equal(
    tagEvidenceHeading({ kind: 'with', name: '' }, 'library'),
    'With tags',
  )
  assert.equal(
    tagEvidenceSentence({
      row: { kind: 'tag', name: 'Ambient', descendants: 3 },
      column: 'count',
      matches: 10,
      pool: 25,
      plural: 'albums',
    }),
    '10 of 25 albums in the current results carry Ambient or one of its 3 subtags.',
  )
  assert.equal(
    tagEvidenceSentence({
      row: { kind: 'tag', name: 'Drone', descendants: 0 },
      column: 'album',
      matches: 2,
      pool: 25,
      plural: 'tracks',
    }),
    '2 of 25 tracks in the current results carry Drone as an album tag.',
  )
  assert.equal(
    tagEvidenceSentence({
      row: { kind: 'without', name: '', descendants: 0 },
      column: 'track',
      matches: 4,
      pool: 1204,
      plural: 'tracks',
    }),
    '4 of 1,204 tracks in the current results have no track tags.',
  )
  assert.equal(
    tagEvidenceSentence({
      row: { kind: 'outside', name: '', descendants: 0 },
      column: 'library',
      matches: 61,
      pool: 1352,
      plural: 'albums',
    }),
    '61 of 1,352 albums in the library carry a tag that has no parent or subtag.',
  )
  assert.equal(tagEvidenceMatchedLabel({ kind: 'with' }, 'count'), 'Tags')
  assert.equal(tagEvidenceMatchedLabel({ kind: 'with' }, 'album'), 'Album tags')
  assert.equal(tagEvidenceMatchedLabel({ kind: 'tag' }, 'album'), 'Matched tag')
  assert.deepEqual(tagEvidenceOtherLocations('tracks', 'album'), [
    'track',
    'artist',
  ])
  assert.deepEqual(tagEvidenceOtherLocations('films', 'count'), [])
  assert.equal(
    tagEvidenceFrom([
      { name: 'Techno', location: 'track', providers: ['Sonovault'] },
      { name: 'Techno', location: 'album', providers: ['Discogs'] },
      { name: 'House', location: 'album', providers: ['Discogs', 'Last.fm'] },
    ]),
    'Track · Sonovault; Album · Discogs, Last.fm',
  )
  assert.equal(
    tagEvidenceFrom([{ name: 'Drama', location: null, providers: [] }]),
    '',
  )
})

test('chart views count unscored items; the library keeps only the scope', () => {
  assert.equal(
    unscoredRatingsConfig('{"scoredOnly":true,"ranges":[]}'),
    '{"scoredOnly":false,"ranges":[]}',
  )
  assert.equal(unscoredRatingsConfig('not json'), 'not json')
  const params = new URLSearchParams({
    q: 'night',
    filters: '[]',
    libraryScope: 'all',
    includeArchived: 'true',
    tagLevels: 'album',
    sortBy: 'title',
  })
  assert.equal(
    libraryTagCountParams(params).toString(),
    'libraryScope=all&includeArchived=true&tagLevels=album',
  )
})

test('Find a tag lists matches with the tags above them, opened down to each', () => {
  const list = rows({ find: 'DRÖN' })
  assert.deepEqual(ids(list), [
    '/electronic',
    '/electronic/ambient',
    '/electronic/ambient/drone',
  ])
  assert.deepEqual(
    list.map((row) => [row.expanded, row.context]),
    [
      [true, true],
      [true, true],
      [false, false],
    ],
  )
  // Under two parents it is found under each.
  assert.deepEqual(ids(rows({ find: 'disco' })), [
    '/electronic',
    '/electronic/disco',
    '/dance',
    '/dance/disco',
  ])
  assert.deepEqual(ids(rows({ find: 'lo-' })), ['/~outside', '/~outside/lo-fi'])
  assert.deepEqual(rows({ find: 'zither' }), [])
  // Spaces alone find nothing and hide nothing.
  assert.deepEqual(ids(rows({ find: '  ' })), ids(rows()))
})

test('while finding, a toggle closes a match’s parent or opens a match', () => {
  const closed = rows({
    find: 'drone',
    expansion: toggleTagRow(collapsed, '/electronic/ambient'),
  })
  assert.deepEqual(ids(closed), ['/electronic', '/electronic/ambient'])
  // A match with no match beneath it starts closed and opens to every subtag.
  assert.deepEqual(ids(rows({ find: 'electronic' })), ['/electronic'])
  const opened = rows({
    find: 'electronic',
    expansion: toggleTagRow(collapsed, '/electronic'),
  })
  assert.equal(opened.length, 4)
})

test('the indent of a level follows the width of the Tag column', () => {
  assert.equal(tagTreeStep(400), 12)
  assert.equal(tagTreeStep(267), 10)
  assert.equal(tagTreeStep(214), 4)
  assert.equal(tagTreeStep(0), 4)
})
