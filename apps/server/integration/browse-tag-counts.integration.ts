import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { AlbumQuerySchema, FilmQuerySchema } from '@repo/schemas/media'
import {
  AlbumTagCountItemIdsQuerySchema,
  AlbumTagCountItemsQuerySchema,
  AlbumTagCountsQuerySchema,
  FilmTagCountItemIdsQuerySchema,
  FilmTagCountItemsQuerySchema,
  FilmTagCountsQuerySchema,
  TrackTagCountItemIdsQuerySchema,
  TrackTagCountItemsQuerySchema,
  TrackTagCountsQuerySchema,
  type TagCountColumn,
  type TagCountEvidence,
  type TagCountRow,
  type TagCounts,
} from '@repo/schemas/tag-counts'
import { TrackQuerySchema } from '@repo/schemas/tracks'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const database = `browse_tag_counts_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...actual.env,
      APP_URL: 'https://web.example.test',
      AUTH_BASE_URL: 'https://api.example.test',
      TRUSTED_ORIGINS: ['https://web.example.test', 'https://api.example.test'],
    },
  }
})
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        if (!headers.has('cookie')) return null
        return {
          user: { id: 'fixture-owner', email: 'owner@example.test' },
          session: { userId: 'fixture-owner' },
        }
      },
    },
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

// Invented album-library tags. Deep Current, the hidden Hidden Current and
// Glass Pop sit beneath Current; Glass Pop also beneath Pop; Under Veil
// beneath the hidden Veiled, beneath Pop. Silent Wave beneath Wave and Quiet
// Tide on an album without tracks carry no track. Harbour Bass, Microhouse
// and Quiet Tide are outside the hierarchy.
const albumTags = [
  ['tag-current', 'Current', false],
  ['tag-deep-current', 'Deep Current', false],
  ['tag-hidden-current', 'Hidden Current', true],
  ['tag-pop', 'Pop', false],
  ['tag-glass-pop', 'Glass Pop', false],
  ['tag-veiled', 'Veiled', true],
  ['tag-under-veil', 'Under Veil', false],
  ['tag-harbour-bass', 'Harbour Bass', false],
  ['tag-microhouse', 'Microhouse', false],
  ['tag-quiet', 'Quiet Tide', false],
  ['tag-wave', 'Wave', false],
  ['tag-silent-wave', 'Silent Wave', false],
] as const
const parents = [
  ['deep current', 'current'],
  ['hidden current', 'current'],
  ['glass pop', 'current'],
  ['glass pop', 'pop'],
  ['veiled', 'pop'],
  ['under veil', 'veiled'],
  ['silent wave', 'wave'],
] as const

// Albums with release-score ratings: Dense (Deep Current, Microhouse; artist
// B), Sparse (Harbour Bass, the hidden Hidden Current; artist A), Glass
// (Glass Pop, Current, Under Veil) and Quiet (Quiet Tide, no rating).
const albums = [
  ['album-dense', 'Dense album', ['tag-deep-current', 'tag-microhouse'], 4],
  [
    'album-sparse',
    'Sparse album',
    ['tag-harbour-bass', 'tag-hidden-current'],
    2,
  ],
  [
    'album-glass',
    'Glass album',
    ['tag-glass-pop', 'tag-current', 'tag-under-veil'],
    5,
  ],
  ['album-quiet', 'Quiet album', ['tag-quiet'], null],
] as const

// Tracks, with durations of 100 s × their number. Own tags: t1 and t6
// Sonovault's Harbour Bass, t2 Sonovault's Deep Current, t5 the owner's
// Glass Pop, t7 an unverified Deep Current and a Current the owner removed,
// t9 Sonovault's hidden Hidden Current. t3 and t4 are credited to artist A,
// t8 to B and t10 to C, whose only label has no tag. t11 has nothing.
const tracks = [
  ['t1', 'Alpha fixture', 'album-dense'],
  ['t2', 'Bravo fixture', 'album-dense'],
  ['t3', 'Charlie fixture', 'album-dense'],
  ['t4', 'Delta fixture', 'album-sparse'],
  ['t5', 'Echo fixture', 'album-dense'],
  ['t6', 'Foxtrot fixture', 'album-glass'],
  ['t7', 'Golf fixture', 'album-glass'],
  ['t8', 'Hotel fixture', null],
  ['t9', 'India fixture', 'album-sparse'],
  ['t10', 'Juliet fixture', null],
  ['t11', 'Kilo fixture', null],
] as const

// Film tags: Neo Noir beneath Noir, Heist outside, Secret hidden.
const filmTags = [
  ['film-noir', 'Noir', false],
  ['film-neo-noir', 'Neo Noir', false],
  ['film-heist', 'Heist', false],
  ['film-secret', 'Secret', true],
] as const
const films = [
  ['f1', 'Night film', ['film-neo-noir', 'film-heist'], 8],
  ['f2', 'Day film', ['film-noir'], 6],
  ['f3', 'Dusk film', ['film-secret'], null],
  ['f4', 'Dawn film', [], 7],
] as const

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Network forbidden')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  for (const [mediaType, rows] of [
    ['album', albumTags],
    ['film', filmTags],
  ] as const)
    for (const [id, name, hidden] of rows) {
      await fixture
        .insert(schema.tag)
        .values({ id, mediaType, name, kind: 'genre', hidden })
      await fixture.insert(schema.tagIdentity).values({
        mediaType,
        normalizedName: name.toLowerCase(),
        kind: 'genre',
        tagId: id,
      })
    }
  await fixture.insert(schema.tagParent).values([
    ...parents.map(([childKey, parentKey]) => ({
      mediaType: 'album' as const,
      childKey,
      parentKey,
    })),
    { mediaType: 'film', childKey: 'neo noir', parentKey: 'noir' },
  ])
  const { rebuildTagAncestors } = await import('@/services/tag-hierarchy')
  await rebuildTagAncestors(fixture, 'album')
  await rebuildTagAncestors(fixture, 'film')

  await fixture.insert(schema.artist).values([
    { id: 'artist-a', name: 'Fixture artist A' },
    { id: 'artist-b', name: 'Fixture artist B' },
    { id: 'artist-c', name: 'Fixture artist C' },
  ])
  await fixture.insert(schema.artistProviderSnapshot).values([
    {
      id: 'profile-a',
      artistId: 'artist-a',
      provider: 'lastfm',
      payload: {},
      normalizedData: { tags: ['Glass Pop', 'Deep Current'] },
    },
    {
      id: 'profile-b',
      artistId: 'artist-b',
      provider: 'lastfm',
      payload: {},
      normalizedData: { tags: ['Harbour Bass'] },
    },
    {
      id: 'profile-c',
      artistId: 'artist-c',
      provider: 'discogs',
      payload: {},
      normalizedData: { tags: ['Static Drift'] },
    },
  ])
  await fixture.insert(schema.artistProviderCurrentState).values([
    { artistId: 'artist-a', provider: 'lastfm', latestSnapshotId: 'profile-a' },
    { artistId: 'artist-b', provider: 'lastfm', latestSnapshotId: 'profile-b' },
    {
      artistId: 'artist-c',
      provider: 'discogs',
      latestSnapshotId: 'profile-c',
    },
  ])

  for (const [id, title, tagIds, rating] of albums) {
    await fixture.insert(schema.mediaItem).values({
      id,
      slug: id,
      title,
      mediaType: 'album',
      metadata:
        rating === null
          ? {}
          : { browse: { ratingRymValue: rating, ratingRymVotes: 100 } },
    })
    await fixture.insert(schema.album).values({ mediaItemId: id })
    await fixture
      .insert(schema.mediaItemTag)
      .values(tagIds.map((tagId) => ({ mediaItemId: id, tagId })))
  }
  await fixture.insert(schema.mediaCredit).values([
    { mediaItemId: 'album-dense', artistId: 'artist-b', role: 'artist' },
    { mediaItemId: 'album-sparse', artistId: 'artist-a', role: 'artist' },
  ])
  await fixture.insert(schema.tagOccurrence).values([
    {
      id: 'occurrence-discogs',
      mediaItemId: 'album-dense',
      tagId: 'tag-deep-current',
      provider: 'discogs',
      rawName: 'Deep Current',
      kind: 'genre',
    },
    {
      id: 'occurrence-lastfm',
      mediaItemId: 'album-dense',
      tagId: 'tag-deep-current',
      provider: 'lastfm',
      rawName: 'deep current',
      kind: 'tag',
    },
  ])

  for (const [index, [id, title, albumId]] of tracks.entries()) {
    await fixture.insert(schema.mediaItem).values({
      id,
      slug: id,
      title,
      mediaType: 'track',
      sourceLabel: 'spotify',
    })
    await fixture.insert(schema.libraryTrack).values({
      mediaItemId: id,
      durationSec: (index + 1) * 100,
      albumMediaItemId: albumId,
      dateAdded: new Date(Date.UTC(2026, 0, index + 1)),
      spotifyTrackId: id === 't3' ? '0FixtureCharlieTrack0' : null,
    })
  }
  await fixture.insert(schema.mediaCredit).values([
    { mediaItemId: 't3', artistId: 'artist-a', role: 'artist' },
    { mediaItemId: 't4', artistId: 'artist-a', role: 'artist' },
    { mediaItemId: 't8', artistId: 'artist-b', role: 'artist' },
    { mediaItemId: 't10', artistId: 'artist-c', role: 'artist' },
  ])
  await fixture.insert(schema.sonovaultTrackLookup).values({
    mediaItemId: 't4',
    inputType: 'isrc',
    input: 'ZZFIX2600004',
    status: 'not_found',
    lookedUpAt: new Date('2026-11-01T00:00:00Z'),
  })
  const sonovault = { sonovault: true, verified: true } as const
  await fixture.insert(schema.trackTag).values([
    { mediaItemId: 't1', tagId: 'tag-harbour-bass', ...sonovault },
    { mediaItemId: 't2', tagId: 'tag-deep-current', ...sonovault },
    {
      mediaItemId: 't5',
      tagId: 'tag-glass-pop',
      owner: 'added',
      ownerChangedAt: new Date('2026-11-01T00:00:00Z'),
    },
    { mediaItemId: 't6', tagId: 'tag-harbour-bass', ...sonovault },
    {
      mediaItemId: 't7',
      tagId: 'tag-deep-current',
      sonovault: true,
      verified: false,
    },
    {
      mediaItemId: 't7',
      tagId: 'tag-current',
      ...sonovault,
      owner: 'removed',
      ownerChangedAt: new Date('2026-11-02T00:00:00Z'),
    },
    { mediaItemId: 't9', tagId: 'tag-hidden-current', ...sonovault },
  ])

  for (const [id, title, tagIds, rating] of films) {
    await fixture.insert(schema.mediaItem).values({
      id,
      slug: id,
      title,
      mediaType: 'film',
      metadata:
        rating === null
          ? {}
          : { browse: { ratingImdbValue: rating, ratingImdbVotes: 100 } },
    })
    await fixture.insert(schema.film).values({ mediaItemId: id })
    if (tagIds.length)
      await fixture
        .insert(schema.mediaItemTag)
        .values(tagIds.map((tagId) => ({ mediaItemId: id, tagId })))
  }
  await fixture.insert(schema.tagOccurrence).values({
    id: 'occurrence-heist',
    mediaItemId: 'f1',
    tagId: 'film-heist',
    provider: 'tmdb',
    rawName: 'heist',
    kind: 'keyword',
  })
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

type Library = 'track' | 'album' | 'film'
type Input = Record<string, unknown>
const json = (value: unknown) => JSON.stringify(value)
const fieldOf: Record<TagCountColumn, string> = {
  count: 'genre',
  track: 'trackTag',
  album: 'albumTag',
  artist: 'artistTag',
}

async function counts(library: Library, input: Input): Promise<TagCounts> {
  const service = await import('@/services/browse-tag-counts')
  if (library === 'track')
    return service.queryTrackTagCounts(TrackTagCountsQuerySchema.parse(input))
  if (library === 'album')
    return service.queryAlbumTagCounts(AlbumTagCountsQuerySchema.parse(input))
  return service.queryFilmTagCounts(FilmTagCountsQuerySchema.parse(input))
}

function browseQuery(library: Library, input: Input) {
  const page = { size: 100, ...input }
  if (library === 'track') return TrackQuerySchema.parse(page)
  if (library === 'album') return AlbumQuerySchema.parse(page)
  return FilmQuerySchema.parse(page)
}

async function browseCount(library: Library, input: Input) {
  const { queryBrowseCount } = await import('@/services/browse')
  return (await queryBrowseCount(library, browseQuery(library, input)))
    .totalCount
}

async function browseIds(library: Library, input: Input) {
  const { queryBrowsePageIds } = await import('@/services/browse')
  return (await queryBrowsePageIds(library, browseQuery(library, input))).ids
}

function withFilter(input: Input, filter: Input) {
  const filters =
    typeof input.filters === 'string' ? JSON.parse(input.filters) : []
  return { ...input, filters: json([...filters, filter]) }
}

/**
 * The contract's oracle: every listed tag's number in every column equals
 * the Browse count of the query with that tag's filter as Required.
 */
async function expectOracle(library: Library, input: Input) {
  const result = await counts(library, input)
  expect(result.total, 'total').toBe(await browseCount(library, input))
  const columns: TagCountColumn[] = ['count', ...result.locations]
  for (const tag of result.tags)
    for (const column of columns) {
      const expected = await browseCount(
        library,
        withFilter(input, {
          field: fieldOf[column],
          value: tag.name,
          mode: 'required',
        }),
      )
      expect(tag[column], `${tag.name} ${column}`).toBe(expected)
    }
  return result
}

const byKey = (result: TagCounts) =>
  new Map(result.tags.map((tag) => [tag.key, tag]))

const trackFilters = {
  q: 'fixture',
  filters: json([
    { field: 'albumTag', value: 'Current', mode: 'required' },
    { field: 'genre', value: 'Microhouse' },
    { field: 'genre', value: 'Glass Pop' },
    { field: 'artistTag', value: 'Harbour Bass', mode: 'exclude' },
  ]),
  ranges: json([{ field: 'durationSec', min: 100, max: 1_000 }]),
}

describe('tag counts of the results shown (TAGP-10 to TAGP-12)', () => {
  it('counts Tracks under Auto, levels and location columns', async () => {
    const auto = byKey(await expectOracle('track', {}))
    expect(auto.get('current')).toMatchObject({
      count: 5,
      track: 2,
      album: 6,
      artist: 2,
      parents: [],
      placed: true,
      subtags: 2,
    })
    // Glass Pop is listed once, with both parents.
    expect(auto.get('glass pop')).toMatchObject({
      name: 'Glass Pop',
      parents: ['current', 'pop'],
      placed: true,
      subtags: 0,
    })
    // Under Veil's parent is hidden: the nearest visible tag above it is Pop.
    expect(auto.get('under veil')?.parents).toEqual(['pop'])
    expect(auto.get('pop')).toMatchObject({ count: 4, subtags: 2 })
    // Hidden tags are not listed and left out of their parents' counts:
    // t9's own Hidden Current and Sparse album's do not count for Current.
    expect(auto.has('hidden current')).toBe(false)
    expect(auto.has('veiled')).toBe(false)
    // An artist label with no tag row is listed by its name, outside.
    expect(auto.get('static drift')).toMatchObject({
      name: 'Static Drift',
      count: 1,
      artist: 1,
      placed: false,
    })
    expect(auto.get('harbour bass')?.placed).toBe(false)
    // tag_ancestor has no self rows: a tag's own items count.
    expect(auto.get('deep current')).toMatchObject({ count: 3, track: 1 })
    for (const tagLevels of ['album', 'track,artist', 'track,album,artist'])
      await expectOracle('track', { tagLevels })
    for (const tagLevels of [undefined, 'artist', 'track,album'])
      await expectOracle('track', { ...trackFilters, tagLevels })
  })

  it('counts Tracks With tags and Outside the hierarchy per column', async () => {
    const result = await counts('track', {})
    expect(result.total).toBe(11)
    expect(result.locations).toEqual(['track', 'album', 'artist'])
    expect(result.withTags).toEqual({
      count: 10,
      track: 4,
      album: 8,
      artist: 4,
    })
    // Outside: Harbour Bass, Microhouse and Static Drift.
    expect(result.outside).toEqual({ count: 9, track: 2, album: 6, artist: 2 })

    const rows: TagCountRow[] = ['with', 'outside']
    for (const tagLevels of [
      undefined,
      'track',
      'album',
      'artist',
      'track,album',
      'track,artist',
      'album,artist',
      'track,album,artist',
    ]) {
      const input = { tagLevels }
      const coverage = await counts('track', input)
      const columns: TagCountColumn[] = ['count', ...coverage.locations]
      for (const row of rows)
        for (const column of columns) {
          const cell = { row, column }
          expect(
            (await itemIds('track', input, cell)).total,
            `${tagLevels ?? 'Auto'} ${row} ${column}`,
          ).toBe(cellCount(coverage, cell))
        }
    }
  })

  it('lists a filter tag that matches nothing with the tags above it', async () => {
    const result = await counts('track', {
      filters: json([
        { field: 'genre', value: 'silent wave', mode: 'required' },
      ]),
    })
    expect(result.total).toBe(0)
    expect(result.tags).toEqual([
      expect.objectContaining({
        key: 'silent wave',
        name: 'Silent Wave',
        count: 0,
        parents: ['wave'],
        placed: true,
      }),
      expect.objectContaining({ key: 'wave', count: 0, subtags: 1 }),
    ])
    // A filter on a hidden tag is not listed.
    const hidden = await counts('track', {
      filters: json([{ field: 'genre', value: 'Hidden Current' }]),
    })
    expect(hidden.tags.map(({ key }) => key)).not.toContain('hidden current')
  })

  it('counts the ordered first results under a results limit', async () => {
    const input = { sortBy: 'title', direction: 'asc', limitResults: '3' }
    const result = byKey(await counts('track', input))
    // Alpha, Bravo and Charlie; Current matches five tracks in all.
    expect(await browseIds('track', input)).toEqual(['t1', 't2', 't3'])
    expect(result.get('current')?.count).toBe(2)
    expect(result.get('microhouse')?.count).toBe(3)
    expect(result.get('harbour bass')).toMatchObject({ count: 1, track: 1 })
    // Charlie's artist carries Glass Pop, which Pop's first column does not
    // read on a dense album.
    expect(result.get('pop')).toMatchObject({ count: 0, artist: 1 })
  })

  it('counts Albums under Auto and levels', async () => {
    const auto = byKey(await expectOracle('album', {}))
    expect(auto.get('current')).toMatchObject({ count: 3, album: 2, artist: 1 })
    expect(auto.get('quiet tide')).toMatchObject({ count: 1, placed: false })
    for (const tagLevels of ['track', 'album,artist', 'track,album,artist'])
      await expectOracle('album', { tagLevels })
    const albumFilters = {
      q: 'album',
      filters: json([
        { field: 'genre', value: 'Current', mode: 'required' },
        { field: 'genre', value: 'Deep Current' },
        { field: 'genre', value: 'Glass Pop' },
        { field: 'genre', value: 'Microhouse', mode: 'exclude' },
      ]),
      ranges: json([
        { field: 'ratingRymValue', min: 1, max: 5, includeMissing: true },
      ]),
    }
    for (const tagLevels of [undefined, 'track,album'])
      await expectOracle('album', { ...albumFilters, tagLevels })
  })

  it('counts Films', async () => {
    const result = await expectOracle('film', {})
    expect(result.locations).toEqual([])
    expect(result.withTags).toEqual({ count: 2 })
    expect(result.outside).toEqual({ count: 1 })
    expect(byKey(result).get('noir')).toMatchObject({ count: 2, subtags: 1 })
    expect(byKey(result).has('secret')).toBe(false)
    await expectOracle('film', {
      q: 'film',
      filters: json([
        { field: 'genre', value: 'Noir' },
        { field: 'genre', value: 'Heist', mode: 'exclude' },
      ]),
      ranges: json([
        { field: 'ratingImdbValue', min: 1, max: 10, includeMissing: true },
      ]),
    })
  })

  it('counts the Ratings results', async () => {
    const scored = json({ settings: { minSources: 1 } })
    const unscored = json({ settings: { minSources: 1 }, scoredOnly: false })
    for (const ratings of [scored, unscored]) {
      await expectOracle('film', { ratings, sortBy: 'score' })
      await expectOracle('album', { ratings, sortBy: 'score' })
    }
    // Dusk film has no score: hidden without a score, counted without it.
    expect((await counts('film', { ratings: scored })).total).toBe(3)
    expect((await counts('film', { ratings: unscored })).total).toBe(4)
    // The two best scores: Night film and Dawn film; Glass and Dense album.
    const films = await counts('film', {
      ratings: scored,
      sortBy: 'score',
      limitResults: '2',
    })
    expect(films.total).toBe(2)
    expect(byKey(films).get('noir')?.count).toBe(1)
    const top = await counts('album', {
      ratings: unscored,
      sortBy: 'score',
      limitResults: '2',
    })
    expect(top.total).toBe(2)
    expect(byKey(top).get('current')).toMatchObject({ count: 2, album: 2 })
    expect(byKey(top).get('harbour bass')).toMatchObject({
      count: 0,
      artist: 1,
    })
  })
})

type Cell = { row: TagCountRow; column: TagCountColumn; tag?: string }

async function items(library: Library, input: Input, cell: Cell, page = 1) {
  const service = await import('@/services/browse-tag-counts')
  const query = { ...input, ...cell, page, size: 2 }
  if (library === 'track')
    return service.queryTrackTagCountItems(
      TrackTagCountItemsQuerySchema.parse(query),
    )
  if (library === 'album')
    return service.queryAlbumTagCountItems(
      AlbumTagCountItemsQuerySchema.parse(query),
    )
  return service.queryFilmTagCountItems(
    FilmTagCountItemsQuerySchema.parse(query),
  )
}

async function itemIds(library: Library, input: Input, cell: Cell) {
  const service = await import('@/services/browse-tag-counts')
  const query = { ...input, ...cell }
  if (library === 'track')
    return service.queryTrackTagCountItemIds(
      TrackTagCountItemIdsQuerySchema.parse(query),
    )
  if (library === 'album')
    return service.queryAlbumTagCountItemIds(
      AlbumTagCountItemIdsQuerySchema.parse(query),
    )
  return service.queryFilmTagCountItemIds(
    FilmTagCountItemIdsQuerySchema.parse(query),
  )
}

/** The panel's number for a cell. */
function cellCount(result: TagCounts, cell: Cell) {
  const key = (cell.tag ?? '').toLowerCase()
  const cells =
    cell.row === 'tag'
      ? result.tags.find((tag) => tag.key === key)
      : cell.row === 'outside'
        ? result.outside
        : result.withTags
  const value = cells?.[cell.column] ?? 0
  return cell.row === 'without' ? result.total - value : value
}

/**
 * Items and item IDs equal the panel's number, list the results in their
 * order, and page through the same IDs.
 */
async function expectCell(library: Library, input: Input, cell: Cell) {
  const label = `${library} ${cell.row} ${cell.tag ?? ''} ${cell.column} ${json(input)}`
  const panel = cellCount(await counts(library, input), cell)
  const ids = await itemIds(library, input, cell)
  expect(ids.total, label).toBe(panel)
  expect(ids.ids, label).toHaveLength(panel)
  const order = await browseIds(library, input)
  expect(ids.ids, label).toEqual(order.filter((id) => ids.ids.includes(id)))
  const pages = []
  for (let page = 1; page <= Math.ceil(panel / 2); page += 1) {
    const result = await items(library, input, cell, page)
    expect(result.total, label).toBe(panel)
    expect(
      result.evidence.map(({ id }) => id),
      label,
    ).toEqual(result.rows.map(({ id }) => id))
    pages.push(...result.rows.map(({ id }) => id))
  }
  expect(pages, label).toEqual(ids.ids)
  return ids.ids
}

describe('the items behind a count (TAGP-17)', () => {
  const cells: Cell[] = [
    { row: 'tag', tag: 'Current', column: 'count' },
    { row: 'tag', tag: 'Current', column: 'album' },
    { row: 'tag', tag: 'harbour bass', column: 'track' },
    { row: 'tag', tag: 'Glass Pop', column: 'artist' },
    { row: 'with', column: 'count' },
    { row: 'with', column: 'artist' },
    { row: 'without', column: 'count' },
    { row: 'without', column: 'track' },
    { row: 'outside', column: 'count' },
    { row: 'outside', column: 'album' },
  ]

  it('lists Tracks behind each kind of cell, with and without a limit', async () => {
    for (const input of [
      { sortBy: 'title', direction: 'asc' },
      { sortBy: 'title', direction: 'asc', limitResults: '5' },
      { ...trackFilters, tagLevels: 'track,album' },
    ])
      for (const cell of cells) await expectCell('track', input, cell)
  })

  it('lists Albums and Films, including Ratings results', async () => {
    const scored = json({ settings: { minSources: 1 } })
    for (const input of [
      {},
      { sortBy: 'title', direction: 'asc', limitResults: '2' },
      { ratings: scored, sortBy: 'score' },
    ]) {
      for (const cell of cells.filter(({ column }) => column !== 'track'))
        await expectCell('album', input, cell)
      for (const cell of [
        { row: 'tag', tag: 'Noir', column: 'count' },
        { row: 'with', column: 'count' },
        { row: 'without', column: 'count' },
        { row: 'outside', column: 'count' },
      ] as const)
        await expectCell('film', input, cell)
    }
  })

  it('shows the tags behind each item and where they came from (TAGP-18)', async () => {
    const evidence = async (library: Library, cell: Cell, size = 20) => {
      const service = await import('@/services/browse-tag-counts')
      const query = { sortBy: 'title', direction: 'asc', ...cell, size }
      const result =
        library === 'track'
          ? await service.queryTrackTagCountItems(
              TrackTagCountItemsQuerySchema.parse(query),
            )
          : library === 'album'
            ? await service.queryAlbumTagCountItems(
                AlbumTagCountItemsQuerySchema.parse(query),
              )
            : await service.queryFilmTagCountItems(
                FilmTagCountItemsQuerySchema.parse(query),
              )
      return new Map<string, TagCountEvidence>(
        result.evidence.map((item) => [item.id, item]),
      )
    }
    const albumCurrent = await evidence('track', {
      row: 'tag',
      tag: 'Current',
      column: 'album',
    })
    expect(albumCurrent.get('t1')?.matched).toEqual([
      {
        name: 'Deep Current',
        location: 'album',
        providers: ['Discogs', 'Last.fm'],
      },
    ])
    const own = await evidence('track', {
      row: 'tag',
      tag: 'Harbour Bass',
      column: 'track',
    })
    expect(own.get('t1')?.matched).toEqual([
      { name: 'Harbour Bass', location: 'track', providers: ['Sonovault'] },
    ])
    const artist = await evidence('track', {
      row: 'tag',
      tag: 'Current',
      column: 'artist',
    })
    expect(
      artist
        .get('t3')
        ?.matched?.map(({ name }) => name)
        .sort(),
    ).toEqual(['Deep Current', 'Glass Pop'])
    expect(artist.get('t3')?.matched?.[0]).toMatchObject({
      location: 'artist',
      providers: ['Last.fm'],
    })
    // Under Auto, t2's own Deep Current matches Current; the album's Current
    // tags are Sonovault's names, so it does not inherit them.
    const first = await evidence('track', {
      row: 'tag',
      tag: 'Current',
      column: 'count',
    })
    expect(first.get('t2')?.matched).toEqual([
      { name: 'Deep Current', location: 'track', providers: ['Sonovault'] },
    ])
    const outside = await evidence('track', { row: 'outside', column: 'count' })
    expect(outside.get('t2')?.matched).toEqual([
      { name: 'Microhouse', location: 'album', providers: [] },
    ])
    expect(outside.get('t10')?.matched).toEqual([
      { name: 'Static Drift', location: 'artist', providers: ['Discogs'] },
    ])
    const noAlbumTags = await evidence('track', {
      row: 'without',
      column: 'album',
    })
    expect(noAlbumTags.get('t8')).toEqual({
      id: 't8',
      others: { track: [], artist: ['Harbour Bass'] },
      reason: 'albumNotInLibrary',
    })
    expect(noAlbumTags.get('t11')?.reason).toBe('albumNotInLibrary')
    const noOwnTags = await evidence('track', {
      row: 'without',
      column: 'track',
    })
    // t3 has a Spotify match and was not looked up; t4 was looked up and got
    // nothing, which gives no reason; t8 has no Spotify match.
    expect(noOwnTags.get('t3')).toMatchObject({
      reason: 'notLookedUp',
      others: { album: ['Deep Current', 'Microhouse'] },
    })
    expect(noOwnTags.get('t4')?.reason).toBeUndefined()
    expect(noOwnTags.get('t8')?.reason).toBe('noSpotifyMatch')
    const noArtistTags = await evidence('track', {
      row: 'without',
      column: 'artist',
    })
    expect(noArtistTags.get('t1')?.reason).toBe('artistNoTags')
    const film = await evidence('film', { row: 'with', column: 'count' })
    expect(film.get('f1')?.matched).toEqual([
      { name: 'Heist', location: null, providers: ['TMDb'] },
      { name: 'Neo Noir', location: null, providers: [] },
    ])
  })
})

describe('tag count routes', () => {
  const cookie = { cookie: 'session=fixture' }
  async function get(path: string, headers: Record<string, string> = cookie) {
    const { default: app } = await import('@/app')
    return app.request(`/api/v1${path}`, { headers })
  }

  it('authorises and validates each read', async () => {
    expect((await get('/tracks/tag-counts', {})).status).toBe(401)
    expect((await get('/albums/tag-counts/items?row=with', {})).status).toBe(
      401,
    )
    expect((await get('/tracks/tag-counts?tagLevels=disc')).status).toBe(422)
    expect((await get('/tracks/tag-counts/items?row=tag')).status).toBe(422)
    expect(
      (await get('/albums/tag-counts/items?row=with&column=track')).status,
    ).toBe(422)
    expect(
      (await get('/films/tag-counts/item-ids?row=with&column=album')).status,
    ).toBe(422)
    const tracks = await get('/tracks/tag-counts')
    expect(tracks.status).toBe(200)
    expect((await tracks.json()).data).toMatchObject({ total: 11 })
    const ids = await get('/albums/tag-counts/item-ids?row=without')
    expect(ids.status).toBe(200)
    expect((await ids.json()).data).toEqual({ ids: [], total: 0 })
    const film = await get('/films/tag-counts/items?row=tag&tag=Noir&size=1')
    expect(film.status).toBe(200)
    expect((await film.json()).data).toMatchObject({ total: 2, size: 1 })
  })
})

const presenceFieldOf: Record<TagCountColumn, string> = {
  count: 'hasTags',
  track: 'hasTrackTags',
  album: 'hasAlbumTags',
  artist: 'hasArtistTags',
}

function withTagsOf(result: TagCounts, column: TagCountColumn) {
  const count = result.withTags[column]
  if (count === undefined) throw new Error(`No With tags for ${column}`)
  return count
}

/**
 * TAGP-16 and the contract's oracle: With tags in each column equals the
 * Browse count with its Has field Yes, and Without tags with it No, as
 * Required and Excluded, and as Any where no other filter is Any.
 */
async function expectPresenceOracle(library: Library, input: Input) {
  const result = await counts(library, input)
  for (const column of ['count', ...result.locations] as const) {
    const field = presenceFieldOf[column]
    const withTags = withTagsOf(result, column)
    const without = result.total - withTags
    const count = (value: string, mode: string) =>
      browseCount(library, withFilter(input, { field, value, mode }))
    const label = `${library} ${field} ${json(input)}`
    expect(await count('Yes', 'required'), label).toBe(withTags)
    expect(await count('No', 'required'), label).toBe(without)
    expect(await count('Yes', 'exclude'), label).toBe(without)
    expect(await count('No', 'exclude'), label).toBe(withTags)
    if (input.filters === undefined)
      expect(await count('Yes', 'any'), label).toBe(withTags)
  }
  return result
}

async function presenceIds(library: Library, input: Input, field: string) {
  return {
    yes: await browseIds(
      library,
      withFilter(input, { field, value: 'Yes', mode: 'required' }),
    ),
    no: await browseIds(
      library,
      withFilter(input, { field, value: 'No', mode: 'required' }),
    ),
  }
}

async function facetCounts(
  library: Library,
  input: Input,
): Promise<[string, number][]> {
  const { listBrowseFacets } = await import('@/services/browse')
  return (await listBrowseFacets(library, input))
    .filter((row) => row.field.startsWith('has'))
    .map((row): [string, number] => [row.label, row.count])
    .sort(([a], [b]) => a.localeCompare(b))
}

describe('the Has tags fields (TAGP-16)', () => {
  it('matches the With and Without tags counts in every library', async () => {
    for (const tagLevels of [
      undefined,
      'track',
      'album,artist',
      'track,album,artist',
    ])
      await expectPresenceOracle('track', { tagLevels })
    for (const tagLevels of [undefined, 'artist', 'track,album'])
      await expectPresenceOracle('track', { ...trackFilters, tagLevels })
    const albumFilters = {
      q: 'album',
      filters: json([
        { field: 'genre', value: 'Current' },
        { field: 'genre', value: 'Quiet Tide' },
        { field: 'artistTag', value: 'Glass Pop', mode: 'exclude' },
      ]),
      ranges: json([
        { field: 'ratingRymValue', min: 1, max: 5, includeMissing: true },
      ]),
    }
    for (const tagLevels of [undefined, 'track', 'album,artist'])
      await expectPresenceOracle('album', { tagLevels })
    for (const tagLevels of [undefined, 'track,album'])
      await expectPresenceOracle('album', { ...albumFilters, tagLevels })
    await expectPresenceOracle('film', {})
    await expectPresenceOracle('film', {
      q: 'film',
      filters: json([{ field: 'genre', value: 'Heist', mode: 'exclude' }]),
      ranges: json([
        { field: 'ratingImdbValue', min: 1, max: 10, includeMissing: true },
      ]),
    })
  })

  it('reads the fixture as intended', async () => {
    const title = { sortBy: 'title', direction: 'asc' }
    // Auto: t11 alone has no tag anywhere.
    expect((await presenceIds('track', title, 'hasTags')).no).toEqual(['t11'])
    // Track: the four tracks with visible tags of their own.
    expect(
      await presenceIds('track', { ...title, tagLevels: 'track' }, 'hasTags'),
    ).toMatchObject({ yes: ['t1', 't2', 't5', 't6'] })
    // No library album: Hotel, Juliet and Kilo.
    expect((await presenceIds('track', title, 'hasAlbumTags')).no).toEqual([
      't8',
      't10',
      't11',
    ])
    // Static Drift has no tag row and still counts as an artist tag.
    expect((await presenceIds('track', title, 'hasArtistTags')).yes).toEqual([
      't3',
      't4',
      't8',
      't10',
    ])
    // Sparse album's only own track tag is hidden; Quiet album has no tracks.
    expect(
      await presenceIds('album', { ...title, tagLevels: 'track' }, 'hasTags'),
    ).toEqual({
      yes: ['album-dense', 'album-glass'],
      no: ['album-quiet', 'album-sparse'],
    })
    expect(await presenceIds('album', title, 'hasArtistTags')).toEqual({
      yes: ['album-dense', 'album-sparse'],
      no: ['album-glass', 'album-quiet'],
    })
    // Dusk film's only tag is hidden.
    expect(await presenceIds('film', title, 'hasTags')).toEqual({
      yes: ['f2', 'f1'],
      no: ['f4', 'f3'],
    })
  })

  it('pages Tracks by Title and from the first Added page with each field', async () => {
    for (const [sortBy, direction] of [
      ['title', 'asc'],
      ['dateAdded', 'desc'],
    ] as const) {
      const order = { sortBy, direction }
      const all = await browseIds('track', order)
      for (const column of ['count', 'track', 'album', 'artist'] as const)
        for (const tagLevels of column === 'count'
          ? [undefined, 'track', 'album,artist']
          : [undefined]) {
          const input = { ...order, tagLevels }
          const members = new Set(
            (await itemIds('track', input, { row: 'with', column })).ids,
          )
          for (const value of ['Yes', 'No']) {
            const expected = all.filter(
              (id) => members.has(id) === (value === 'Yes'),
            )
            const filter = {
              field: presenceFieldOf[column],
              value,
              mode: 'required',
            }
            const label = `${sortBy} ${filter.field} ${value} ${tagLevels}`
            expect(
              await browseIds('track', withFilter(input, filter)),
              label,
            ).toEqual(expected)
            expect(
              await browseIds(
                'track',
                withFilter({ ...input, size: 2 }, filter),
              ),
              label,
            ).toEqual(expected.slice(0, 2))
          }
        }
    }
  })

  it('sorts by each field, Yes after No', async () => {
    const cases: [Library, string, string | undefined][] = [
      ['track', 'hasTags', undefined],
      ['track', 'hasTags', 'track'],
      ['track', 'hasAlbumTags', undefined],
      ['track', 'hasArtistTags', undefined],
      ['album', 'hasTags', 'track'],
      ['album', 'hasAlbumTags', undefined],
      ['album', 'hasArtistTags', undefined],
      ['film', 'hasTags', undefined],
    ]
    for (const [library, field, tagLevels] of cases) {
      const { yes, no } = await presenceIds(library, { tagLevels }, field)
      const sorted = await browseIds(library, {
        sortBy: field,
        direction: 'asc',
        tagLevels,
      })
      const label = `${library} ${field} ${tagLevels}`
      expect(new Set(sorted.slice(0, no.length)), label).toEqual(new Set(no))
      expect(new Set(sorted.slice(no.length)), label).toEqual(new Set(yes))
    }
  })

  it('is not matched by the ordinary words of a free-text search', async () => {
    for (const library of ['track', 'album', 'film'] as const)
      expect(await browseCount(library, { q: 'yes' }), library).toBe(0)
  })

  it('suggests both values once the text names the field, at the Tag location', async () => {
    await pool.query('delete from track_facet_state')
    const tracks = [
      ['Has album tags: No', 3],
      ['Has album tags: Yes', 8],
      ['Has artist tags: No', 7],
      ['Has artist tags: Yes', 4],
      ['Has tags: No', 1],
      ['Has tags: Yes', 10],
      ['Has track tags: No', 7],
      ['Has track tags: Yes', 4],
    ]
    // A selective request reads live rows.
    expect(await facetCounts('track', { q: 'has' })).toEqual(tracks)
    // Text that does not name them lists none: a broad request, which
    // builds the vocabulary, and the values typed alone.
    const trackTagsOnly = tracks.filter(([label]) =>
      String(label).startsWith('Has track tags'),
    )
    expect(await facetCounts('track', {})).toEqual(trackTagsOnly)
    expect(await facetCounts('track', { q: 'yes' })).toEqual(
      trackTagsOnly.filter(([label]) => String(label).endsWith('Yes')),
    )
    expect(
      (await pool.query('select 1 from track_facet_state where ready'))
        .rowCount,
    ).toBe(1)
    // The vocabulary holds them, Has tags at every location.
    expect(await facetCounts('track', { q: 'has' })).toEqual(tracks)
    expect(await facetCounts('track', { q: 'has tags no' })).toEqual([
      ['Has album tags: No', 3],
      ['Has artist tags: No', 7],
      ['Has tags: No', 1],
      ['Has track tags: No', 7],
    ])
    expect(
      await facetCounts('track', { q: 'has', tagLevels: 'track' }),
    ).toEqual(
      tracks.map(([label, count]) =>
        label === 'Has tags: No'
          ? [label, 7]
          : label === 'Has tags: Yes'
            ? [label, 4]
            : [label, count],
      ),
    )
    // Album or artist: every track but Kilo, as at Auto.
    expect(
      await facetCounts('track', { q: 'has tags', tagLevels: 'album,artist' }),
    ).toEqual(tracks)
    const albums = [
      ['Has album tags: Yes', 4],
      ['Has artist tags: No', 2],
      ['Has artist tags: Yes', 2],
    ]
    expect(await facetCounts('album', { q: 'has' })).toEqual([
      ...albums,
      ['Has tags: Yes', 4],
    ])
    expect(await facetCounts('album', {})).toEqual([])
    expect(
      await facetCounts('album', { q: 'has', tagLevels: 'track' }),
    ).toEqual([...albums, ['Has tags: No', 2], ['Has tags: Yes', 2]])
    expect(await facetCounts('film', { q: 'has tags' })).toEqual([
      ['Has tags: No', 2],
      ['Has tags: Yes', 2],
    ])
    expect(await facetCounts('film', {})).toEqual([])
  })

  it('reads artist labels as Browse resolves them', async () => {
    const { albumsWithTags } = await import('@/services/music-tags')
    const { rebuildTagAncestors } = await import('@/services/tag-hierarchy')
    // Each edge artist's current labels, and whether they give it a visible
    // tag and a visible tag outside the hierarchy.
    const cases: [unknown, boolean, boolean][] = [
      [['Edge Alias Hidden'], false, false],
      [['   '], false, false],
      [[null], false, false],
      [['Hidden Current'], false, false],
      [['Edge Identity'], false, false],
      [['Veiled'], false, false],
      [[], false, false],
      [undefined, false, false],
      [['Edge Alias Visible'], true, false],
      [['Under Veil'], true, false],
      [['Brand New Label'], true, true],
      [['Hidden Current', 'brand  new label'], true, true],
      [['Edge Orphan'], true, true],
      [['Edge Identity Visible'], true, true],
    ]
    const edge = (n: number) => `edge-${String(n).padStart(2, '0')}`
    await pool.query(`
      insert into tag (id, media_type, name, kind, hidden) values
        ('edge-hidden', 'album', 'Edge Hidden', 'genre', true),
        ('edge-alias-hidden', 'album', 'Edge Alias Hidden', 'genre', false),
        ('edge-alias-visible', 'album', 'Edge Alias Visible', 'genre', false),
        ('edge-secret', 'album', 'Edge Secret', 'genre', true),
        ('edge-orphan', 'album', 'Edge Orphan', 'genre', false);
      insert into tag_alias (source_tag_id, target_tag_id) values
        ('edge-alias-hidden', 'edge-hidden'),
        ('edge-alias-visible', 'tag-current');
      insert into tag_identity (media_type, normalized_name, kind, tag_id) values
        ('album', 'edge identity', 'genre', 'tag-hidden-current'),
        ('album', 'edge identity visible', 'genre', 'tag-microhouse');
      insert into tag_parent (media_type, child_key, parent_key) values
        ('album', 'edge orphan', 'edge secret');
    `)
    await rebuildTagAncestors(fixture, 'album')
    // A hidden label on one provider and a visible one on another; a stale
    // snapshot that is not current.
    const twoProviders = edge(cases.length)
    const stale = edge(cases.length + 1)
    const ids = [...cases.keys()].map(edge).concat(twoProviders, stale)
    await pool.query(
      `insert into artist (id, name) select id, id from unnest($1::text[]) id`,
      [ids],
    )
    await pool.query(
      `insert into media_item (id, slug, title, media_type)
      select id, id, id, 'album' from unnest($1::text[]) id`,
      [ids],
    )
    await pool.query(
      `insert into media_credit (media_item_id, artist_id, role)
      select id, id, 'artist' from unnest($1::text[]) id`,
      [ids],
    )
    for (const [index, [tags]] of cases.entries()) {
      await pool.query(
        `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
        values ($1, $1, 'lastfm', '{}', $2)`,
        [edge(index), tags === undefined ? {} : { tags }],
      )
      await pool.query(
        `insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
        values ($1, 'lastfm', $1)`,
        [edge(index)],
      )
    }
    await pool.query(
      `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data) values
        ('${twoProviders}-a', '${twoProviders}', 'lastfm', '{}', '{"tags":["Veiled"]}'),
        ('${twoProviders}-b', '${twoProviders}', 'discogs', '{}', '{"tags":["Deep Current"]}'),
        ('${stale}-old', '${stale}', 'lastfm', '{}', '{"tags":["Brand New Label"]}'),
        ('${stale}-new', '${stale}', 'lastfm', '{}', '{"tags":["Veiled"]}');
      insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id) values
        ('${twoProviders}', 'lastfm', '${twoProviders}-a'),
        ('${twoProviders}', 'discogs', '${twoProviders}-b'),
        ('${stale}', 'lastfm', '${stale}-new');`,
    )
    try {
      for (const [selection, expected] of [
        [
          'visible',
          [
            ...cases.flatMap(([, visible], index) =>
              visible ? [edge(index)] : [],
            ),
            twoProviders,
          ],
        ],
        [
          'unplaced',
          cases.flatMap(([, , unplaced], index) =>
            unplaced ? [edge(index)] : [],
          ),
        ],
      ] as const) {
        const { rows } = await fixture.execute(
          sql`select distinct media_item_id as id from (${albumsWithTags('artist', undefined, selection)}) items
            where media_item_id like 'edge-%' order by 1`,
        )
        expect(
          rows.map(({ id }) => id),
          selection,
        ).toEqual([...expected].sort())
      }
    } finally {
      await pool.query(`
        delete from artist_provider_current_state where artist_id like 'edge-%';
        delete from artist_provider_snapshot where artist_id like 'edge-%';
        delete from media_credit where artist_id like 'edge-%';
        delete from media_item where id like 'edge-%';
        delete from artist where id like 'edge-%';
        delete from tag_parent where child_key = 'edge orphan';
        delete from tag_identity where normalized_name like 'edge %';
        delete from tag_alias where source_tag_id like 'edge-%';
        delete from tag where id like 'edge-%';
      `)
      await rebuildTagAncestors(fixture, 'album')
    }
  })
})

it('refreshes Tracks tag counts after edits and a merge', async () => {
  const { addTrackTag, removeTrackTag } = await import('@/services/track-tags')
  const { mergeTags } = await import('@/services/tags')
  const input = { q: 'Kilo fixture', tagLevels: 'track,album,artist' }
  const read = () => counts('track', input)

  const initial = await read()
  expect(initial.total).toBe(1)
  expect(initial.tags).toEqual([])
  expect(await read()).toEqual(initial)

  await addTrackTag('t11', 'tag-silent-wave')
  const placed = await read()
  expect(placed.withTags).toEqual({ count: 1, track: 1, album: 0, artist: 0 })
  expect(placed.outside).toEqual({ count: 0, track: 0, album: 0, artist: 0 })
  expect(byKey(placed).get('wave')).toMatchObject({ count: 1, track: 1 })
  expect(byKey(placed).get('silent wave')?.parents).toEqual(['wave'])

  await removeTrackTag('t11', 'tag-silent-wave')
  expect(await read()).toEqual(initial)

  await addTrackTag('t11', 'tag-quiet')
  await addTrackTag('t11', 'tag-harbour-bass')
  expect((await read()).tags.map(({ key }) => key)).toEqual([
    'harbour bass',
    'quiet tide',
  ])
  await mergeTags(
    {
      mediaType: 'album',
      sourceIds: ['tag-quiet'],
      targetId: 'tag-harbour-bass',
    },
    null,
  )
  const merged = await read()
  expect(merged.tags).toEqual([
    expect.objectContaining({ key: 'harbour bass', count: 1, track: 1 }),
  ])
  expect(merged.outside).toEqual({ count: 1, track: 1, album: 0, artist: 0 })
  expect(
    await itemIds('track', input, {
      row: 'tag',
      column: 'count',
      tag: 'Harbour Bass',
    }),
  ).toEqual({ ids: ['t11'], total: 1 })
})
