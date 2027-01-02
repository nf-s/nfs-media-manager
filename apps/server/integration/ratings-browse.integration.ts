import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { AlbumQuerySchema, FilmQuerySchema } from '@repo/schemas/media'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { queryBrowseCounts, queryListeningHistogram } from '@/services/browse'
import {
  matchBrowseSelection,
  resolveBrowseSelection,
} from '@/services/browse-selection'
import { resolveLibraryPlaylistSelection } from '@/services/library-playlist-selection'
import { musicPlaylistMembers } from '@/services/library-playlist-members'
import { listAlbumBrowsePage, listFilmBrowsePage } from '@/services/media'

const name = 'ratings_browse_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database: name })
const database = drizzle(pool, { schema })
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Unexpected network access')
    }),
  )
  await admin.connect()
  await admin.query('create database ' + name)
  created = true
  await migrate(database, { migrationsFolder: './drizzle' })
  await database.insert(schema.mediaItem).values([
    {
      id: 'film-a',
      slug: 'film-a',
      mediaType: 'film',
      title: 'Quiet comet',
      metadata: { browse: { ratingImdbValue: 5, ratingImdbVotes: 100 } },
    },
    {
      id: 'film-b',
      slug: 'film-b',
      mediaType: 'film',
      title: 'Bright comet',
      metadata: { browse: { ratingImdbValue: 8, ratingImdbVotes: 100 } },
    },
    { id: 'film-c', slug: 'film-c', mediaType: 'film', title: 'Quiet orbit' },
    {
      id: 'film-d',
      slug: 'film-d',
      mediaType: 'film',
      title: 'Outside comet',
      inLibrary: false,
      metadata: { browse: { ratingImdbValue: 9, ratingImdbVotes: 100 } },
    },
    {
      id: 'album-a',
      slug: 'album-a',
      mediaType: 'album',
      title: 'Little Branches',
      metadata: { browse: { ratingRymValue: 2, ratingRymVotes: 100 } },
    },
    {
      id: 'album-b',
      slug: 'album-b',
      mediaType: 'album',
      title: 'Green Branches',
      metadata: { browse: { ratingRymValue: 4, ratingRymVotes: 100 } },
    },
    {
      id: 'album-c',
      slug: 'album-c',
      mediaType: 'album',
      title: 'Little Branches edition',
      metadata: { browse: { ratingRymValue: 5, ratingRymVotes: 100 } },
    },
    {
      id: 'album-d',
      slug: 'album-d',
      mediaType: 'album',
      title: 'Archived Branches',
      metadata: {
        legacyHidden: 'true',
        browse: { ratingRymValue: 5, ratingRymVotes: 100 },
      },
    },
  ])
  await database.insert(schema.film).values([
    { mediaItemId: 'film-a', runtimeMinutes: 120, watched: false },
    { mediaItemId: 'film-b', runtimeMinutes: 90, watched: true },
    { mediaItemId: 'film-c', runtimeMinutes: 60, watched: false },
    { mediaItemId: 'film-d', runtimeMinutes: 150, watched: true },
  ])
  await database
    .insert(schema.album)
    .values([
      { mediaItemId: 'album-a' },
      { mediaItemId: 'album-b' },
      { mediaItemId: 'album-c', editionOfId: 'album-a' },
      { mediaItemId: 'album-d' },
    ])
  await database.insert(schema.providerReference).values({
    id: 'fixture-spotify-ref',
    mediaItemId: 'album-b',
    provider: 'spotify',
    referenceType: 'spotify',
    externalId: 'fixture-spotify-id',
    metadata: { fixture: 'outer-reference-only' },
  })
  await database.insert(schema.externalLink).values({
    id: 'fixture-spotify-link',
    mediaItemId: 'album-b',
    provider: 'spotify',
    label: 'Fixture link',
    url: 'https://open.spotify.com/album/fixture-spotify-id',
  })
  await database.insert(schema.lastfmScrobble).values(
    ['album-a', 'album-b', 'album-b'].map((albumMediaItemId, index) => ({
      id: `play-${index}`,
      username: 'fixture-listener',
      listenedAt: new Date('2026-01-01T00:00:00Z'),
      artistName: 'Fixture artist',
      artistKey: 'fixture artist',
      trackName: `Fixture track ${index}`,
      trackKey: `fixture track ${index}`,
      albumMediaItemId,
    })),
  )
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query('drop database ' + name)
  await admin.end()
  vi.unstubAllGlobals()
})

const ratings = JSON.stringify({ settings: { minSources: 1 } })

it('uses the same Film filters and ordinary sort for ranked pages, counts and position selections', async () => {
  const first = await listFilmBrowsePage(
    FilmQuerySchema.parse({ ratings, sortBy: 'score' }),
  )
  expect(first.items.map(({ id }) => id)).toEqual(['film-b', 'film-a'])
  const view = {
    ratings,
    q: 'comet',
    filters: JSON.stringify([
      { field: 'watched', value: 'Yes', mode: 'required' },
    ]),
    ranges: JSON.stringify([{ field: 'runtimeMinutes', min: 85, max: 110 }]),
    sortBy: 'runtimeMinutes',
    direction: 'asc',
  }
  const query = FilmQuerySchema.parse(view)
  const filtered = await listFilmBrowsePage(query)
  expect(filtered.items).toMatchObject([
    {
      id: 'film-b',
      runtimeMinutes: 90,
      ratings: { score: first.items[0]?.ratings?.score },
    },
  ])
  expect(first.items[0]?.ratings?.score).toEqual(expect.any(Number))
  expect(await queryBrowseCounts('film', query)).toEqual({
    totalCount: 1,
    unfilteredCount: 3,
    unscored: 0,
  })
  expect(
    await resolveBrowseSelection({
      table: 'films',
      query: view,
      ranges: [[0, 0]],
      witnesses: [{ id: 'film-b', position: 0 }],
    }),
  ).toEqual({ ids: ['film-b'] })
  const second = await listFilmBrowsePage(
    FilmQuerySchema.parse({
      ratings,
      sortBy: 'runtimeMinutes',
      direction: 'asc',
      page: 2,
      size: 1,
    }),
  )
  expect(second.items.map(({ id }) => id)).toEqual(['film-a'])
  expect(second.hasMore).toBe(false)
  const showUnscored = FilmQuerySchema.parse({
    ratings: JSON.stringify({
      settings: { minSources: 1 },
      scoredOnly: false,
      adjustedSort: true,
    }),
    sortBy: 'ratingImdbValue',
  })
  expect(await queryBrowseCounts('film', showUnscored)).toEqual({
    totalCount: 3,
    unfilteredCount: 3,
    unscored: 1,
  })
})

it('matches only selected IDs against the arriving Browse or Ratings scope and order', async () => {
  const candidates = ['film-a', 'film-c', 'film-d', 'film-b', 'album-a']
  expect(
    await matchBrowseSelection({
      table: 'films',
      query: { q: 'quiet', sortBy: 'title' },
      ids: candidates,
    }),
  ).toEqual({ ids: ['film-a', 'film-c'] })
  expect(
    await matchBrowseSelection({
      table: 'films',
      query: { q: 'quiet', ratings, sortBy: 'score' },
      ids: candidates,
    }),
  ).toEqual({ ids: ['film-a'] })
  expect(
    await matchBrowseSelection({
      table: 'films',
      query: { ratings, sortBy: 'score', limitResults: '1' },
      ids: candidates,
    }),
  ).toEqual({ ids: ['film-b'] })
  expect(
    await matchBrowseSelection({
      table: 'albums',
      query: {
        q: 'branches',
        sortBy: 'title',
        limitResults: '1',
        direction: 'asc',
      },
      ids: ['album-a', 'album-b', 'album-c', 'album-d'],
    }),
  ).toEqual({ ids: ['album-b'] })
})

it('keeps outside rows in the ranked population and caps matching playlist selection in displayed order', async () => {
  const view = {
    ratings,
    sortBy: 'score',
    libraryScope: 'all',
    limitResults: '2',
  }
  const page = await listFilmBrowsePage(FilmQuerySchema.parse(view))
  expect(page.items.map(({ id }) => id)).toEqual(['film-d', 'film-b'])
  expect(
    await resolveLibraryPlaylistSelection('films', {
      query: view,
      excludeIds: [],
    }),
  ).toEqual(['film-b'])
  expect(
    await resolveLibraryPlaylistSelection('films', {
      query: { ...view, limitResults: '1' },
      excludeIds: [],
    }),
  ).toEqual([])
  const one = FilmQuerySchema.parse({ ...view, limitResults: '1' })
  expect((await queryBrowseCounts('film', one, true)).totalCount).toBe(0)
  expect(
    (
      await queryBrowseCounts(
        'film',
        { ...one, sortBy: 'title', direction: 'asc' },
        true,
      )
    ).totalCount,
  ).toBe(1)
})

it('preserves Album scores and reference rank while narrowing by listening and hydrates period counts', async () => {
  const view = {
    ratings,
    sortBy: 'listeningScrobbles',
    listeningSort: JSON.stringify({ kind: 'all' }),
  }
  const defaultPage = await listAlbumBrowsePage(AlbumQuerySchema.parse(view))
  await database.insert(schema.libraryPlaylist).values({
    id: 'rated',
    name: 'Rated',
    library: 'albums',
    type: 'smart',
    view: { ...view, limitResults: '1' },
  })
  const { members } = await musicPlaylistMembers('rated', true)
  const ranked = await database.execute(
    sql`select id, position::int from (${members}) albums`,
  )
  expect(ranked.rows).toEqual([{ id: 'album-b', position: 1 }])
  const listed = await musicPlaylistMembers('rated')
  expect((await database.execute(listed.members)).rows).toEqual([
    { id: 'album-b' },
  ])
  expect(defaultPage.items[0]?.ratings?.album).toEqual({
    trackCount: 0,
    spotifyUrl: null,
    links: [{ url: 'https://open.spotify.com/album/fixture-spotify-id' }],
    providerReferences: [
      { referenceType: 'spotify', externalId: 'fixture-spotify-id' },
    ],
  })
  expect(
    defaultPage.items.map(({ id, listeningScrobbles }) => [
      id,
      listeningScrobbles,
    ]),
  ).toEqual([
    ['album-b', 2],
    ['album-a', 1],
  ])
  const listening = JSON.stringify({
    match: 'all',
    rules: [{ period: { kind: 'all' }, min: 2 }],
  })
  const query = AlbumQuerySchema.parse({ ...view, listening })
  const filtered = await listAlbumBrowsePage(query)
  expect(filtered.items).toEqual(defaultPage.items.slice(0, 1))
  expect(await queryBrowseCounts('album', query)).toEqual({
    totalCount: 1,
    unfilteredCount: 2,
    unscored: 0,
  })
  expect(
    (await queryListeningHistogram('album', query, { kind: 'all' })).counts,
  ).toEqual([0, 2, 0, 0, 0, 0, 0, 0])
  const expanded = await listAlbumBrowsePage(
    AlbumQuerySchema.parse({
      ...view,
      includeArchived: 'true',
      editions: 'true',
    }),
  )
  expect(expanded.items.map(({ id }) => id)).toEqual([
    'album-b',
    'album-a',
    'album-c',
    'album-d',
  ])
  expect(expanded.items[0]?.ratings?.score).not.toBe(
    defaultPage.items[0]?.ratings?.score,
  )
})

it('matches an ID beyond 10,000 Browse results without requesting their positions', async () => {
  await database.execute(sql`insert into media_item (id, slug, media_type, title)
    select 'wide-film-' || n, 'wide-film-' || n, 'film', 'Wide fixture ' || lpad(n::text, 5, '0')
    from generate_series(1, 10001) n`)
  await database.execute(sql`analyze media_item`)
  const query = { q: 'Wide fixture', sortBy: 'title', direction: 'asc' }
  const count = await queryBrowseCounts('film', FilmQuerySchema.parse(query))
  expect(count.totalCount).toBe(10_001)
  const matched = await matchBrowseSelection({
    table: 'films',
    query,
    ids: ['wide-film-10001', 'missing-film'],
  })
  expect(matched).toEqual({ ids: ['wide-film-10001'] })
})
