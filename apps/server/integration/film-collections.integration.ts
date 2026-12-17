import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { z } from 'zod'
import {
  MediaPluginManifestSchema,
  type JsonValue,
} from '@repo/media-plugin-sdk'
import { drizzle } from 'drizzle-orm/node-postgres'
import { eq, inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  AlbumCollectionBrowseQuerySchema,
  AlbumCollectionQuerySchema,
  AlbumCollectionSortSchema,
} from '@repo/schemas/album-collections'
import {
  FilmCollectionBrowseQuerySchema,
  FilmCollectionQuerySchema,
  FilmCollectionSortSchema,
} from '@repo/schemas/film-collections'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { AlbumQuerySchema } from '@repo/schemas/media'
import { PlaylistBrowseQuerySchema } from '@repo/schemas/tracks'

const database = `film_collections_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const logQuery = vi.fn<(query: string, params: unknown[]) => void>()
const databaseClient = drizzle(pool, { schema, logger: { logQuery } })
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
const manifest = MediaPluginManifestSchema.parse({
  id: 'fixture',
  displayName: 'Fixture',
  description: '',
  mediaTypes: ['film'],
  secrets: [],
  rateLimit: { maxConcurrent: 1, minTimeMs: 1000 },
  sourceNavigation: {
    collectionUrlTemplate: 'https://example.test/collections/{id}',
  },
})
const readStoredCollections = vi.fn(
  (payload: JsonValue) =>
    z
      .object({
        collections: z.array(z.object({ id: z.string(), name: z.string() })),
      })
      .parse(payload).collections,
)
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [
    {
      manifest,
      readStoredCollections,
    },
    {
      manifest: {
        ...manifest,
        id: 'fixture-second',
        displayName: 'Second fixture',
        sourceNavigation: {
          collectionUrlTemplate: 'https://example.test/second/{id}',
        },
      },
    },
    {
      manifest: {
        ...manifest,
        id: 'fixture-album',
        displayName: 'Album fixture',
        mediaTypes: ['album'],
        sourceNavigation: {
          collectionUrlTemplate: 'https://example.test/albums/{id}',
        },
      },
      readStoredCollections,
    },
  ],
}))
import {
  countAlbumCollections,
  countFilmCollections,
  getAlbumCollection,
  getFilmCollection,
  listAlbumCollectionBrowsePage,
  listFilmCollectionBrowsePage,
} from '@/services/collections'

const browseQuery = FilmCollectionBrowseQuerySchema.parse

async function listFilmCollections() {
  return (
    await listFilmCollectionBrowsePage(browseQuery({ includeSources: 'true' }))
  ).items
}

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Network forbidden in collection tests')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  const collectionRows: Array<{
    id: string
    name: string
    kind: 'collection' | 'playlist'
  }> = [
    { id: 'collection', name: 'Fixture collection', kind: 'collection' },
    { id: 'music-only', name: 'Music collection', kind: 'collection' },
    { id: 'playlist', name: 'Music playlist', kind: 'playlist' },
    { id: 'empty', name: 'Empty collection', kind: 'collection' },
    { id: 'hidden-only', name: 'Hidden collection', kind: 'collection' },
  ]
  await databaseClient.insert(schema.playlist).values(collectionRows)
  await databaseClient.insert(schema.mediaItem).values([
    {
      id: 'alpha',
      slug: 'alpha',
      title: 'Alpha film',
      mediaType: 'film',
      releaseDate: new Date('2001-01-01'),
      sourceLabel: 'A source',
      metadata: {
        'plugin.fixture.details': {
          collections: [
            { id: 17, name: 'Fixture collection' },
            { name: 'Fixture collection', url: 'javascript:invalid' },
            { id: 99, name: 'Different collection' },
          ],
        },
      },
    },
    {
      id: 'beta',
      slug: 'beta',
      title: 'Beta film',
      mediaType: 'film',
      releaseDate: new Date('2002-01-01'),
      sourceLabel: 'B source',
    },
    {
      id: 'gamma',
      slug: 'gamma',
      title: 'Gamma film',
      mediaType: 'film',
      releaseDate: null,
      sourceLabel: null,
    },
    {
      id: 'outside-film',
      slug: 'outside-film',
      title: 'Outside film',
      mediaType: 'film',
      inLibrary: false,
    },
    {
      id: 'other-outside-film',
      slug: 'other-outside-film',
      title: 'Other outside film',
      mediaType: 'film',
      inLibrary: false,
    },
    { id: 'album', slug: 'album', title: 'Album', mediaType: 'album' },
    {
      id: 'album-beta',
      slug: 'album-beta',
      title: 'Beta',
      mediaType: 'album',
      releaseDate: new Date('2020-01-01'),
      sourceLabel: 'A source',
    },
    {
      id: 'album-gamma',
      slug: 'album-gamma',
      title: 'Gamma',
      mediaType: 'album',
      releaseDate: new Date('2019-01-01'),
      sourceLabel: 'B source',
    },
    {
      id: 'album-hidden',
      slug: 'album-hidden',
      title: 'Hidden album',
      mediaType: 'album',
      metadata: { legacyHidden: true },
    },
    {
      id: 'hidden',
      slug: 'hidden',
      title: 'Hidden film',
      mediaType: 'film',
      metadata: { legacyHidden: true },
    },
  ])
  await databaseClient.insert(schema.film).values([
    {
      mediaItemId: 'alpha',
      runtimeMinutes: 100,
      watched: false,
      dateAdded: new Date('2020-01-01'),
    },
    {
      mediaItemId: 'beta',
      runtimeMinutes: 200,
      watched: true,
      dateAdded: new Date('2021-01-01'),
    },
    {
      mediaItemId: 'gamma',
      runtimeMinutes: null,
      watched: false,
      dateAdded: new Date('2022-01-01'),
    },
    { mediaItemId: 'hidden' },
    { mediaItemId: 'outside-film' },
    { mediaItemId: 'other-outside-film' },
  ])
  await databaseClient.insert(schema.providerCurrentState).values({
    id: 'stored-collection-source',
    checksum: 'fixture',
    status: 'success',
    mediaItemId: 'beta',
    provider: 'legacy-record',
    payload: {
      collections: [
        { id: '17', name: 'Fixture collection' },
        { id: '18', name: 'Fixture collection' },
      ],
    },
  })
  await databaseClient.insert(schema.album).values([
    {
      mediaItemId: 'album',
      metadata: {
        'plugin.fixture-album.details': {
          collections: [{ id: 'mixed', name: 'Fixture collection' }],
        },
        'plugin.fixture.details': {
          collections: [{ id: 'wrong', name: 'Fixture collection' }],
        },
      },
    },
    {
      mediaItemId: 'album-beta',
      durationSec: 2400,
      dateAdded: new Date('2024-01-01'),
    },
    {
      mediaItemId: 'album-gamma',
      durationSec: 1800,
      dateAdded: new Date('2023-01-01'),
    },
    { mediaItemId: 'album-hidden' },
  ])
  await databaseClient.insert(schema.artist).values([
    { id: 'first-artist', name: 'First artist' },
    { id: 'second-artist', name: 'Second artist' },
  ])
  await databaseClient.insert(schema.mediaCredit).values([
    { mediaItemId: 'album-beta', artistId: 'first-artist', role: 'artist' },
    {
      mediaItemId: 'album-beta',
      artistId: 'second-artist',
      role: 'artist',
      billingOrder: 1,
    },
    { mediaItemId: 'album-gamma', artistId: 'second-artist', role: 'artist' },
  ])
  await databaseClient.insert(schema.playlistItem).values([
    { playlistId: 'collection', mediaItemId: 'alpha', position: 8 },
    { playlistId: 'collection', mediaItemId: 'beta', position: 2 },
    { playlistId: 'collection', mediaItemId: 'gamma', position: 8 },
    { playlistId: 'collection', mediaItemId: 'outside-film', position: 3 },
    {
      playlistId: 'collection',
      mediaItemId: 'other-outside-film',
      position: 5,
    },
    { playlistId: 'collection', mediaItemId: 'album', position: 0 },
    { playlistId: 'music-only', mediaItemId: 'album', position: 0 },
    { playlistId: 'music-only', mediaItemId: 'album-beta', position: 8 },
    { playlistId: 'music-only', mediaItemId: 'album-gamma', position: 8 },
    { playlistId: 'music-only', mediaItemId: 'album-hidden', position: 1 },
    { playlistId: 'playlist', mediaItemId: 'alpha', position: 1 },
    { playlistId: 'collection', mediaItemId: 'hidden', position: 1 },
    { playlistId: 'hidden-only', mediaItemId: 'hidden', position: 1 },
  ])
  await databaseClient.insert(schema.catalogObservation).values([
    {
      id: 'outside-source',
      targetKind: 'film',
      targetId: 'outside-film',
      mediaItemId: 'outside-film',
      provider: 'fixture',
      operation: 'provider-result',
    },
    {
      id: 'outside-search',
      targetKind: 'film',
      targetId: 'outside-film',
      mediaItemId: 'outside-film',
      provider: 'fixture',
      operation: 'catalog-search',
    },
    {
      id: 'other-outside-source',
      targetKind: 'film',
      targetId: 'other-outside-film',
      mediaItemId: 'other-outside-film',
      provider: 'fixture',
      operation: 'catalog-search',
    },
  ])
})
afterAll(async () => {
  expect(fetch).not.toHaveBeenCalled()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('film collections', () => {
  it('uses the selected catalogue scope for rows, positions and counts', async () => {
    const combined = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({
        libraryScope: 'all',
        discoverySources: 'provider-result,catalog-search',
        discoverySourceMode: 'all',
        includeSources: 'false',
      }),
    )
    expect(combined.filmCount).toBe(4)
    expect(combined.items.totalCount).toBe(4)
    expect(combined.items.items.map(({ id }) => id)).toEqual([
      'beta',
      'outside-film',
      'alpha',
      'gamma',
    ])
    expect(combined.items.items[1]).toMatchObject({
      position: 3,
      dateAdded: null,
    })
    // Each member carries its Films Browse item for the shared card and cells.
    expect(
      combined.items.items.map(({ browseItem }) => [
        browseItem?.id,
        browseItem?.mediaType,
      ]),
    ).toEqual([
      ['beta', 'film'],
      ['outside-film', 'film'],
      ['alpha', 'film'],
      ['gamma', 'film'],
    ])

    const outside = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({
        libraryScope: 'outside',
        discoverySources: 'provider-result,catalog-search',
        includeSources: 'false',
        page: 2,
        size: 1,
      }),
    )
    expect(outside.filmCount).toBe(2)
    expect(outside.items).toMatchObject({
      totalCount: 2,
      items: [{ id: 'other-outside-film', position: 5 }],
    })
  })

  it('uses only validated matching stored source links in lists and details', async () => {
    const expected = [
      'https://example.test/collections/17',
      'https://example.test/collections/18',
    ]
    expect(
      (await listFilmCollections())[0]?.sourceLinks.map((link) => link.url),
    ).toEqual(expected)
    expect(
      (
        await getFilmCollection(
          'collection',
          FilmCollectionQuerySchema.parse({ size: 1 }),
        )
      ).sourceLinks.map((link) => link.url),
    ).toEqual(expected)
  })

  it('can page collection films without reading collection source payloads', async () => {
    readStoredCollections.mockClear()
    const detail = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({
        size: 1,
        page: 2,
        includeSources: 'false',
      }),
    )
    expect(detail.sourceLinks).toEqual([])
    expect(detail.items).toMatchObject({
      totalCount: 3,
      items: [{ id: 'alpha' }],
    })
    expect(readStoredCollections).not.toHaveBeenCalled()
  })

  it('filters multiple watched values before pagination', async () => {
    const both = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({
        watchedStates: JSON.stringify(['watched', 'unwatched']),
        size: 1,
        page: 3,
      }),
    )
    expect(both.items).toMatchObject({ totalCount: 3, pageCount: 3 })
    expect(both.items.items.map((row) => row.id)).toEqual(['gamma'])
    const one = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({
        watchedStates: ['unwatched'],
        size: 1,
        page: 2,
      }),
    )
    expect(one.items).toMatchObject({ totalCount: 2, pageCount: 2 })
    expect(one.items.items.map((row) => row.id)).toEqual(['gamma'])
  })

  it('filters title and watched status before pagination while preserving stored positions', async () => {
    const filtered = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({
        q: 'FILM',
        watched: 'unwatched',
        size: 1,
        page: 2,
      }),
    )
    expect(filtered.filmCount).toBe(3)
    expect(filtered.items).toMatchObject({ totalCount: 2, pageCount: 2 })
    expect(filtered.items.items.map((row) => [row.id, row.position])).toEqual([
      ['gamma', 8],
    ])
    const watched = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({ watched: 'watched' }),
    )
    expect(watched.items.items.map((row) => row.id)).toEqual(['beta'])
    const literal = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({ q: '%' }),
    )
    expect(literal.items).toMatchObject({
      totalCount: 0,
      pageCount: 0,
      items: [],
    })
  })

  it('excludes legacy-hidden films from collection counts, members and discovery', async () => {
    const detail = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({}),
    )
    expect(detail.filmCount).toBe(3)
    expect(detail.items.totalCount).toBe(3)
    expect(detail.items.items.map((row) => row.id)).toEqual([
      'beta',
      'alpha',
      'gamma',
    ])
    expect((await listFilmCollections()).map((row) => row.id)).toEqual([
      'collection',
    ])
    await expect(
      getFilmCollection('hidden-only', FilmCollectionQuerySchema.parse({})),
    ).rejects.toMatchObject({ response: { statusCode: 404 } })
  })

  it('lists only collections containing films and counts only their films', async () => {
    const rows = await listFilmCollections()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'collection',
      name: 'Fixture collection',
      filmCount: 3,
    })
    expect(await countFilmCollections(browseQuery({}))).toEqual({
      totalCount: 1,
    })
  })

  it('uses film-indexed memberships and returns exact totals with filtered pages', async () => {
    const query = browseQuery({
      libraryScope: 'all',
      sources: 'fixture,fixture-second',
      size: 1,
      sortBy: 'filmCount',
      direction: 'desc',
    })
    logQuery.mockClear()
    const page = await listFilmCollectionBrowsePage(query)
    expect(page).toMatchObject({
      totalCount: 1,
      hasMore: false,
      items: [{ id: 'collection', filmCount: 5, inLibrary: true }],
    })
    expect(await countFilmCollections(query)).toEqual({ totalCount: 1 })
    const statements = logQuery.mock.calls.map(([statement]) => statement)
    expect(
      statements.filter(
        (statement) =>
          statement === 'set local jit = off' ||
          statement.includes('film_directory_members'),
      ),
    ).toEqual([
      'set local jit = off',
      expect.stringContaining('film_directory_members'),
      'set local jit = off',
      expect.stringContaining('film_directory_members'),
    ])
    const filmReads = logQuery.mock.calls.filter(([statement]) =>
      statement.includes('film_directory_members'),
    )
    expect(filmReads).toHaveLength(2)
    for (const [statement, parameters] of filmReads) {
      const client = await pool.connect()
      try {
        await client.query('begin read only')
        await client.query('set local jit = off')
        const result = await client.query(
          `explain (analyze, timing off, format json) ${statement}`,
          parameters,
        )
        const plan = collectionPlanRowsSchema.parse(result.rows)[0]?.[
          'QUERY PLAN'
        ][0]?.Plan
        const membershipNodes = [...collectionPlanNodes(plan)].filter(
          (node) => node['Relation Name'] === 'playlist_item',
        )
        expect(membershipNodes.length).toBeGreaterThan(0)
        expect(
          membershipNodes.every((node) =>
            ['Index Scan', 'Index Only Scan', 'Bitmap Heap Scan'].includes(
              node['Node Type'],
            ),
          ),
        ).toBe(true)
      } finally {
        await client.query('rollback')
        client.release()
      }
    }
  })

  it('loads source payloads only for returned rows when requested', async () => {
    const id = 'a-collection'
    await databaseClient.insert(schema.playlist).values({
      id,
      name: 'fixture collection',
      kind: 'collection',
    })
    try {
      await databaseClient.insert(schema.playlistItem).values({
        playlistId: id,
        mediaItemId: 'gamma',
      })
      readStoredCollections.mockClear()
      const first = await listFilmCollectionBrowsePage(
        browseQuery({ q: 'FIXTURE', size: 1, includeSources: 'true' }),
      )
      expect(first).toMatchObject({
        hasMore: true,
        items: [{ id, sourceLinks: [] }],
      })
      expect(readStoredCollections).not.toHaveBeenCalled()

      const query = browseQuery({ q: 'FIXTURE', size: 1, page: 2 })
      const second = await listFilmCollectionBrowsePage(query)
      expect(second).toMatchObject({
        hasMore: false,
        items: [{ id: 'collection', sourceLinks: [] }],
      })
      expect(await countFilmCollections(query)).toEqual({ totalCount: 2 })
      expect(readStoredCollections).not.toHaveBeenCalled()

      const withSources = await listFilmCollectionBrowsePage({
        ...query,
        includeSources: 'true',
      })
      expect(withSources.items[0]?.sourceLinks).toHaveLength(2)
      expect(readStoredCollections).toHaveBeenCalledOnce()
      expect(await countFilmCollections(browseQuery({ q: '%' }))).toEqual({
        totalCount: 0,
      })
    } finally {
      await databaseClient
        .delete(schema.playlist)
        .where(inArray(schema.playlist.id, [id]))
    }
  })

  it('defaults to stored positions before pagination, keeping gaps and stable ties', async () => {
    const first = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({ size: 1 }),
    )
    expect(first.items).toMatchObject({
      page: 1,
      size: 1,
      totalCount: 3,
      pageCount: 3,
    })
    expect(first.items.items.map((row) => [row.id, row.position])).toEqual([
      ['beta', 2],
    ])
    const second = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({ page: 2, size: 1 }),
    )
    expect(second.items.items.map((row) => [row.id, row.position])).toEqual([
      ['alpha', 8],
    ])
    const third = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({ page: 3, size: 1 }),
    )
    expect(third.items.items.map((row) => [row.id, row.position])).toEqual([
      ['gamma', 8],
    ])
    const empty = await getFilmCollection(
      'collection',
      FilmCollectionQuerySchema.parse({ page: 4, size: 1 }),
    )
    expect(empty.items.items).toEqual([])
    expect(empty.items.totalCount).toBe(3)
  })

  it('sorts every data column across all members, with nulls last in either direction', async () => {
    for (const sortBy of FilmCollectionSortSchema.options) {
      for (const direction of ['asc', 'desc']) {
        const query = FilmCollectionQuerySchema.parse({
          sortBy,
          direction,
          size: 1,
        })
        const page = await getFilmCollection('collection', query)
        const expected =
          sortBy === 'position'
            ? direction === 'asc'
              ? 'beta'
              : 'alpha'
            : sortBy === 'dateAdded' || sortBy === 'title'
              ? direction === 'asc'
                ? 'alpha'
                : 'gamma'
              : direction === 'asc'
                ? 'alpha'
                : 'beta'
        expect(page.items.items[0]?.id, `${sortBy} ${direction}`).toBe(expected)
      }
    }
    for (const sortBy of ['releaseDate', 'runtimeMinutes', 'source']) {
      for (const direction of ['asc', 'desc']) {
        const result = await getFilmCollection(
          'collection',
          FilmCollectionQuerySchema.parse({ sortBy, direction }),
        )
        expect(result.items.items.at(-1)?.id).toBe('gamma')
      }
    }
  })

  it('refuses music playlists, collections without films and missing IDs', async () => {
    for (const id of ['playlist', 'music-only', 'empty', 'missing'])
      await expect(
        getFilmCollection(id, FilmCollectionQuerySchema.parse({})),
      ).rejects.toMatchObject({ response: { statusCode: 404 } })
  })

  it('retains every source across overlapping collections and multiple read batches', async () => {
    const collections: Array<typeof schema.playlist.$inferInsert> = Array.from(
      { length: 105 },
      (_, index) => ({
        id: `batch-collection-${index}`,
        name: `Batch collection ${index}`,
        kind: 'collection',
        createdAt: new Date(Date.UTC(2020, 0, index + 1)),
      }),
    )
    const sourceNames = ['Batch collection 0', 'Batch collection 1']
    const boundaryMembers = [499, 500, 1_999, 2_000]
    const items: Array<typeof schema.mediaItem.$inferInsert> = Array.from(
      { length: 2_005 },
      (_, index) => ({
        id: `batch-film-${String(index).padStart(4, '0')}`,
        slug: `batch-film-${index}`,
        title: `Batch film ${index}`,
        mediaType: 'film',
        metadata:
          index === 2_004
            ? {
                unrelated: {
                  content:
                    'Unrelated metadata must not affect collection provenance',
                },
                'plugin.fixture.details': {
                  collections: sourceNames.map((name) => ({
                    id: 'saved',
                    name,
                  })),
                  unrelated: { details: 'Not collection data' },
                },
                'plugin.fixture-second.details': {
                  collections: sourceNames.map((name) => ({
                    id: 'second',
                    name,
                  })),
                },
              }
            : {
                'plugin.fixture.details': {
                  collections: sourceNames.map((name) => ({
                    id: boundaryMembers.includes(index)
                      ? String(index)
                      : 'shared',
                    name,
                  })),
                },
              },
      }),
    )
    try {
      await databaseClient.insert(schema.playlist).values(collections)
      await databaseClient.insert(schema.mediaItem).values(items)
      await databaseClient
        .insert(schema.film)
        .values(items.map((item) => ({ mediaItemId: item.id })))
      await databaseClient.insert(schema.playlistItem).values(
        collections.flatMap((collection, index) =>
          (index < 2 ? items : items.slice(0, 1)).map((item, position) => ({
            playlistId: collection.id,
            mediaItemId: item.id,
            position,
          })),
        ),
      )
      await databaseClient.insert(schema.providerCurrentState).values({
        id: 'batch-source',
        checksum: 'fixture',
        status: 'success',
        mediaItemId: 'batch-film-2003',
        provider: 'legacy-record',
        payload: {
          collections: sourceNames.map((name) => ({ id: 'legacy', name })),
        },
      })
      logQuery.mockClear()
      const listed = await listFilmCollections()
      expect(listed).toHaveLength(100)
      // Directory, source labels, two member batches and one payload page.
      expect(logQuery.mock.calls.length).toBeLessThanOrEqual(5)
      const lastPage = await listFilmCollectionBrowsePage(
        browseQuery({ page: 2 }),
      )
      expect(lastPage).toMatchObject({ page: 2, size: 100, hasMore: false })
      expect(lastPage.items).toHaveLength(6)
      expect(
        new Set([...listed, ...lastPage.items].map((row) => row.id)).size,
      ).toBe(106)

      const filtered = browseQuery({
        q: ' batch collection 10 ',
        sortBy: 'createdAt',
        direction: 'desc',
        page: 2,
        size: 2,
      })
      expect(await countFilmCollections(filtered)).toEqual({ totalCount: 6 })
      const filteredPage = await listFilmCollectionBrowsePage(filtered)
      expect(filteredPage.items.map((row) => row.id)).toEqual([
        'batch-collection-102',
        'batch-collection-101',
      ])
      expect(filteredPage.hasMore).toBe(true)

      const byCount = await listFilmCollectionBrowsePage(
        browseQuery({
          sortBy: 'filmCount',
          direction: 'desc',
          page: 2,
          size: 1,
        }),
      )
      expect(byCount.items.map((row) => row.id)).toEqual(['batch-collection-1'])
      const { listPlaylistBrowsePage, countPlaylists } =
        await import('@/services/playlist-directory')
      const directory = PlaylistBrowseQuerySchema.parse({
        library: 'films',
        includeCollections: 'true',
        includeSources: 'true',
        ids: ['batch-collection-0', 'batch-collection-1'],
        sortBy: 'name',
        direction: 'asc',
      })
      logQuery.mockClear()
      const page = await listPlaylistBrowsePage(directory)
      expect(logQuery.mock.calls.length).toBeLessThanOrEqual(5)
      expect(page.items.map((row) => row.name)).toEqual(sourceNames)
      expect(page).not.toHaveProperty('totalCount')
      expect(await countPlaylists(directory)).toEqual({ totalCount: 2 })
      const expected = [
        'https://example.test/collections/shared',
        ...boundaryMembers.map(
          (index) => `https://example.test/collections/${index}`,
        ),
        'https://example.test/collections/legacy',
        'https://example.test/collections/saved',
        'https://example.test/second/second',
      ]
      for (const id of ['batch-collection-0', 'batch-collection-1']) {
        expect(
          page.items
            .find((row) => row.id === id)
            ?.collection?.sourceLinks.map((link) => link.url),
        ).toEqual(expected)
        expect(
          listed
            .find((row) => row.id === id)
            ?.sourceLinks.map((link) => link.url),
        ).toEqual(expected)
        const detail = await getFilmCollection(
          id,
          FilmCollectionQuerySchema.parse({ size: 1 }),
        )
        expect(detail.sourceLinks.map((link) => link.url)).toEqual(expected)
        expect(detail.items.totalCount).toBe(2_005)
      }
      expect(
        listed.find((row) => row.id === 'batch-collection-104')?.sourceLinks,
      ).toEqual([])
    } finally {
      await databaseClient.delete(schema.playlist).where(
        inArray(
          schema.playlist.id,
          collections.map((collection) => collection.id),
        ),
      )
      await databaseClient.delete(schema.mediaItem).where(
        inArray(
          schema.mediaItem.id,
          items.map((item) => item.id),
        ),
      )
    }
  })
})

describe('album collection memberships', () => {
  const query = AlbumCollectionQuerySchema.parse
  const browseQuery = AlbumCollectionBrowseQuerySchema.parse

  it('includes canonical membership IDs in album Browse and detail', async () => {
    const { getAlbumDetail, listAlbumBrowsePage } =
      await import('@/services/media')
    const detail = await getAlbumDetail('album')
    const browse = await listAlbumBrowsePage(AlbumQuerySchema.parse({}))
    const memberships = [
      { id: 'collection', name: 'Fixture collection', kind: 'collection' },
      { id: 'music-only', name: 'Music collection', kind: 'collection' },
    ]
    for (const media of [
      detail,
      browse.items.find((row) => row.id === 'album'),
    ])
      expect(media?.playlists).toMatchObject(memberships)
  })

  it('uses only visible albums for directory pages, counts and mixed collections', async () => {
    expect(
      await listAlbumCollectionBrowsePage(
        browseQuery({ size: 1, sortBy: 'albumCount', direction: 'desc' }),
      ),
    ).toMatchObject({
      items: [{ id: 'music-only', albumCount: 3, sourceLinks: [] }],
      hasMore: true,
    })
    expect(
      await listAlbumCollectionBrowsePage(
        browseQuery({
          size: 1,
          page: 2,
          sortBy: 'albumCount',
          direction: 'desc',
        }),
      ),
    ).toMatchObject({
      items: [{ id: 'collection', albumCount: 1, sourceLinks: [] }],
      hasMore: false,
    })
    expect(await countAlbumCollections(browseQuery({}))).toEqual({
      totalCount: 2,
    })
    expect(await countAlbumCollections(browseQuery({ q: 'MUSIC' }))).toEqual({
      totalCount: 1,
    })
    expect(await countAlbumCollections(browseQuery({ q: '_' }))).toEqual({
      totalCount: 0,
    })
    const mixed = await getAlbumCollection('collection', query({}))
    expect(mixed).toMatchObject({
      albumCount: 1,
      items: {
        totalCount: 1,
        items: [
          { id: 'album', browseItem: { id: 'album', mediaType: 'album' } },
        ],
      },
    })
    expect(mixed.sourceLinks.map((link) => link.url)).toEqual([
      'https://example.test/albums/mixed',
    ])
    for (const id of ['playlist', 'hidden-only', 'empty', 'missing'])
      await expect(getAlbumCollection(id, query({}))).rejects.toMatchObject({
        response: { statusCode: 404 },
      })
  })

  it('retains stored positions, ranks album-only fields globally and searches credited artists', async () => {
    const stored = await getAlbumCollection(
      'music-only',
      query({ includeSources: 'false' }),
    )
    expect(stored.items.items.map((row) => [row.id, row.position])).toEqual([
      ['album', 0],
      ['album-beta', 8],
      ['album-gamma', 8],
    ])
    const search = await getAlbumCollection(
      'music-only',
      query({ q: 'second artist', page: 2, size: 1, includeSources: 'false' }),
    )
    expect(search.items).toMatchObject({
      totalCount: 2,
      pageCount: 2,
      items: [{ id: 'album-gamma', artists: ['Second artist'] }],
    })
    for (const sortBy of AlbumCollectionSortSchema.options) {
      const detail = await getAlbumCollection(
        'music-only',
        query({ sortBy, direction: 'desc', size: 1, includeSources: 'false' }),
      )
      expect(detail.items.items).toHaveLength(1)
      expect(detail.items.items[0]?.id, sortBy).toBe(
        [
          'position',
          'sourceNumber',
          'releaseDate',
          'durationSec',
          'dateAdded',
        ].includes(sortBy)
          ? 'album-beta'
          : 'album-gamma',
      )
    }
  })

  it('resolves historical album source IDs and ignores unrelated normalized payloads', async () => {
    const snapshots = ['album-source-history', 'album-source-unrelated']
    await databaseClient.insert(schema.providerSnapshot).values([
      {
        id: 'album-source-history',
        checksum: 'history',
        mediaItemId: 'album-beta',
        provider: 'legacy-browser',
        source: 'legacy-clean-import',
        payload: { collections: [{ id: 'history', name: 'MUSIC COLLECTION' }] },
        normalizedData: {
          playlists: [{ kind: 'collection', name: 'Music collection' }],
        },
      },
      {
        id: 'album-source-unrelated',
        checksum: 'unrelated',
        mediaItemId: 'album-beta',
        provider: 'fixture-album',
        source: 'fixture',
        payload: {
          collections: [{ id: 'other', name: 'Different collection' }],
        },
        normalizedData: {
          playlists: [{ kind: 'collection', name: 'Different collection' }],
        },
      },
    ])
    try {
      readStoredCollections.mockClear()
      const result = await getAlbumCollection(
        'music-only',
        query({ size: 1, includeSources: 'true' }),
      )
      expect(result.sourceLinks.map((link) => link.url)).toEqual([
        'https://example.test/albums/history',
      ])
      expect(readStoredCollections).toHaveBeenCalledOnce()
    } finally {
      await databaseClient
        .delete(schema.providerSnapshot)
        .where(inArray(schema.providerSnapshot.id, snapshots))
    }
  })
})

describe('album collection directory paging', () => {
  const browseQuery = AlbumCollectionBrowseQuerySchema.parse
  const search = { q: 'test directory', size: 2 }

  it('bounds source reads on a large album page while preserving collection-specific provenance', async () => {
    const firstName = 'Source batch A Étude'
    const secondName = 'Source batch B'
    const virtualName = 'Source batch 0'
    const virtualSeries = '10000000-0000-4000-8000-000000000001'
    const collections = [
      { id: 'source-batch-a', name: firstName },
      { id: 'source-batch-b', name: secondName },
      { id: 'source-batch-c', name: 'Source batch C' },
    ]
    const provider = 'fixture-album'
    const currentAlbumId = 'source-batch-album-302'
    const historyAlbumId = 'source-batch-album-303'
    const metadataAlbumId = 'source-batch-album-304'
    const unrelatedName = 'Unrelated source collection'
    const unrelated = {
      playlists: [{ kind: 'collection', name: unrelatedName }],
    }
    const unrelatedPayload = {
      collections: [{ id: 'unrelated', name: unrelatedName }],
    }
    const currentPayload = { collections: [{ id: 'current', name: firstName }] }
    const historyPayload = { collections: [{ id: 'history', name: firstName }] }
    const currentPayloads = new Map([
      [currentAlbumId, currentPayload],
      [historyAlbumId, historyPayload],
    ])
    const items: Array<typeof schema.mediaItem.$inferInsert> = Array.from(
      { length: 305 },
      (_, index) => {
        const id = `source-batch-album-${String(index).padStart(3, '0')}`
        return {
          id,
          slug: id,
          title: `Source batch album ${index}`,
          mediaType: 'album',
          ...(id === metadataAlbumId
            ? {}
            : {
                metadata: { 'plugin.fixture-album.details': unrelatedPayload },
              }),
        }
      },
    )
    const albumIds = items.map(({ id }) => id)
    try {
      await databaseClient
        .insert(schema.playlist)
        .values(collections.map((row) => ({ ...row, kind: 'collection' })))
      await databaseClient.insert(schema.mediaItem).values(items)
      await databaseClient.insert(schema.album).values(
        albumIds.map((mediaItemId) => ({
          mediaItemId,
          ...(mediaItemId === metadataAlbumId
            ? {
                metadata: {
                  'plugin.fixture-album.details': {
                    collections: [
                      { id: 'saved', name: firstName.toUpperCase() },
                      { id: 'saved', name: secondName },
                    ],
                  },
                },
              }
            : {}),
        })),
      )
      await databaseClient.insert(schema.playlistItem).values(
        [
          { playlistId: 'source-batch-a', members: albumIds },
          {
            playlistId: 'source-batch-b',
            members: [historyAlbumId, metadataAlbumId],
          },
          { playlistId: 'source-batch-c', members: albumIds.slice(0, 1) },
        ].flatMap(({ playlistId, members }) =>
          members.map((mediaItemId, position) => ({
            playlistId,
            mediaItemId,
            position,
          })),
        ),
      )
      await databaseClient.insert(schema.providerCurrentState).values(
        albumIds.map((mediaItemId) => ({
          id: `${mediaItemId}-current`,
          mediaItemId,
          provider,
          checksum: 'fixture',
          status: 'success',
          normalizedData:
            mediaItemId === currentAlbumId
              ? { playlists: [{ kind: 'collection', name: firstName }] }
              : unrelated,
          payload: currentPayloads.get(mediaItemId) ?? unrelatedPayload,
        })),
      )
      await databaseClient.insert(schema.providerSnapshot).values([
        ...albumIds.map((mediaItemId) => ({
          id: `${mediaItemId}-history`,
          mediaItemId,
          provider,
          source: 'fixture',
          checksum: 'fixture',
          normalizedData: unrelated,
          payload:
            mediaItemId === historyAlbumId
              ? { collections: [{ id: 'wrong', name: firstName }] }
              : unrelatedPayload,
        })),
        {
          id: 'source-batch-identical-current',
          mediaItemId: currentAlbumId,
          provider,
          source: 'fixture',
          checksum: 'different-receipt',
          payload: currentPayload,
        },
        ...Array.from({ length: 103 }, (_, index) => ({
          id: `source-batch-legacy-${String(index).padStart(3, '0')}`,
          mediaItemId: historyAlbumId,
          provider: index === 0 ? provider : 'legacy-browser',
          source: 'legacy-clean-import',
          checksum: String(index),
          payload: {
            collections: [
              {
                id: index === 102 ? 'history-last' : 'history',
                name: firstName,
              },
            ],
          },
        })),
      ])

      const pageQuery = browseQuery({
        q: 'source batch',
        size: 2,
        sortBy: 'name',
        direction: 'asc',
      })
      const rows = [
        { id: 'source-batch-a', albumCount: 305 },
        { id: 'source-batch-b', albumCount: 2 },
      ]
      const withoutSources = await listAlbumCollectionBrowsePage(pageQuery)
      expect(withoutSources).toMatchObject({ items: rows, hasMore: true })
      expect(withoutSources).not.toHaveProperty('totalCount')
      expect(await countAlbumCollections(pageQuery)).toEqual({ totalCount: 3 })

      logQuery.mockClear()
      readStoredCollections.mockClear()
      const withSources = await listAlbumCollectionBrowsePage({
        ...pageQuery,
        includeSources: 'true',
      })
      const statementCount = logQuery.mock.calls.length
      expect(withSources).toMatchObject({ items: rows, hasMore: true })
      expect(withSources).not.toHaveProperty('totalCount')
      expect(
        withSources.items.map(({ sourceLinks }) =>
          sourceLinks.map(({ url }) => url).sort(),
        ),
      ).toEqual([
        ['current', 'history', 'history-last', 'saved'].map(
          (id) => `https://example.test/albums/${id}`,
        ),
        ['https://example.test/albums/saved'],
      ])
      // Directory, source labels, member projection and one combined payload page.
      expect(statementCount).toBeLessThanOrEqual(4)
      expect(readStoredCollections).toHaveBeenCalledTimes(104)

      await databaseClient.insert(schema.musicBrainzSeries).values({
        id: virtualSeries,
        name: virtualName,
        type: 'Release group series',
        typeId: 'fixture',
        entityType: 'release_group',
        ordering: 'automatic',
        disambiguation: '',
        aliases: [],
        revision: 'fixture',
        snapshotDate: '2026-01-01',
      })
      await databaseClient.insert(schema.providerSnapshot).values({
        id: 'source-batch-mixed-page-history',
        mediaItemId: historyAlbumId,
        provider,
        source: 'fixture',
        checksum: 'mixed-page',
        normalizedData: {
          playlists: [{ kind: 'collection', name: virtualName }],
        },
        payload: { collections: [{ id: 'mixed-page', name: firstName }] },
      })
      const mixed = await listAlbumCollectionBrowsePage({
        ...pageQuery,
        libraryScope: 'all',
        includeSources: 'true',
      })
      expect(mixed.items.map(({ id }) => id)).toEqual([
        `musicbrainz-series:${virtualSeries}`,
        'source-batch-a',
      ])
      expect(mixed.items[1]?.sourceLinks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            url: 'https://example.test/albums/mixed-page',
          }),
        ]),
      )
    } finally {
      await databaseClient
        .delete(schema.musicBrainzSeries)
        .where(eq(schema.musicBrainzSeries.id, virtualSeries))
      await databaseClient.delete(schema.playlist).where(
        inArray(
          schema.playlist.id,
          collections.map(({ id }) => id),
        ),
      )
      await databaseClient
        .delete(schema.mediaItem)
        .where(inArray(schema.mediaItem.id, albumIds))
    }
  })

  it('bounds payload pages by bytes and rows while retaining ordered history', async () => {
    const name = 'Payload paging fixture'
    const collectionId = 'payload-paging-collection'
    const payloads = [
      { link: 'first', bytes: 600_000 },
      { link: 'oversized', bytes: 1_100_000 },
      { link: 'after-oversized', bytes: 600_000 },
      ...Array.from({ length: 1_001 }, (_, index) => ({
        link: index === 1_000 ? 'last' : 'repeated',
        bytes: 0,
      })),
    ]
    const snapshots = payloads.map(({ link, bytes }, index) => ({
      id: `payload-paging-${String(index).padStart(4, '0')}`,
      mediaItemId: 'album-beta',
      provider: 'fixture-album',
      source: 'fixture',
      checksum: `fixture-${index}`,
      payload: { collections: [{ id: link, name }], body: 'x'.repeat(bytes) },
    }))
    try {
      await databaseClient.insert(schema.playlist).values({
        id: collectionId,
        name,
        kind: 'collection',
      })
      await databaseClient.insert(schema.playlistItem).values({
        playlistId: collectionId,
        mediaItemId: 'album-beta',
        position: 0,
      })
      await databaseClient.insert(schema.providerSnapshot).values(snapshots)
      const query = browseQuery({ q: name, includeSources: 'true' })
      logQuery.mockClear()
      readStoredCollections.mockClear()
      const page = await listAlbumCollectionBrowsePage(query)
      expect(page.items.map(({ id }) => id)).toEqual([collectionId])
      expect(page.items[0]?.sourceLinks.map(({ url }) => url)).toEqual(
        ['first', 'oversized', 'after-oversized', 'repeated', 'last'].map(
          (id) => `https://example.test/albums/${id}`,
        ),
      )
      expect(readStoredCollections).toHaveBeenCalledTimes(payloads.length)

      const reads = logQuery.mock.calls.filter(([statement]) =>
        statement.includes('payload_window'),
      )
      expect(reads).toHaveLength(4)
      const returned = []
      for (const [statement, values] of reads) {
        const result = await pool.query<{ count: number; bytes: number }>(
          `select count(*)::int as count, sum(octet_length(payload::text))::int as bytes
             from (${statement}) result`,
          values,
        )
        returned.push(result.rows[0])
      }
      expect(returned.map((row) => row?.count)).toEqual([1, 1, 1_000, 2])
      expect(returned.map((row) => (row?.bytes ?? 0) > 1_048_576)).toEqual([
        false,
        true,
        false,
        false,
      ])
      expect(page).not.toHaveProperty('totalCount')
      expect(await countAlbumCollections(query)).toEqual({ totalCount: 1 })
    } finally {
      await databaseClient.delete(schema.providerSnapshot).where(
        inArray(
          schema.providerSnapshot.id,
          snapshots.map(({ id }) => id),
        ),
      )
      await databaseClient
        .delete(schema.playlist)
        .where(eq(schema.playlist.id, collectionId))
    }
  })

  it('filters and searches by the saved collection source before pagination', async () => {
    const collections: Array<typeof schema.playlist.$inferInsert> = [
      {
        id: 'directory-source-core',
        name: 'Source fixture A',
        catalogProvider: 'musicbrainz',
        catalogExternalId: '11111111-1111-4111-8111-111111111101',
      },
      {
        id: 'directory-source-live',
        name: 'Source fixture B',
        catalogProvider: 'musicbrainz',
        catalogExternalId: '11111111-1111-4111-8111-111111111102',
      },
      {
        id: 'directory-source-both',
        name: 'Source fixture C',
        catalogProvider: 'musicbrainz',
        catalogExternalId: '11111111-1111-4111-8111-111111111103',
      },
      {
        id: 'directory-source-discogs',
        name: 'Source fixture D',
        catalogProvider: 'discogs',
        catalogExternalId: '12345',
      },
    ]
    const ids = collections.map(({ id }) => id)
    const references = collections.flatMap((row, index) =>
      row.catalogProvider === 'musicbrainz' && row.catalogExternalId
        ? [
            {
              id: row.catalogExternalId,
              name: row.name,
              type:
                index === 0 ? 'Release group series' : 'Release group award',
              typeId: '11111111-1111-4111-8111-111111111100',
              entityType: 'release_group',
              ordering: 'Automatic',
              disambiguation: '',
              aliases: [],
              revision: 'fixture',
              snapshotDate: '2026-01-01',
            },
          ]
        : [],
    )
    const observations: Array<typeof schema.catalogObservation.$inferInsert> = [
      {
        id: 'core-source-import',
        targetKind: 'collection',
        targetId: 'directory-source-core',
        subjectKind: 'collection',
        subjectId: 'directory-source-core',
        provider: 'musicbrainz',
        operation: 'musicbrainz-core-series-import',
        relationshipRole: 'series-import',
        importId: 'test-pinned-revision',
      },
      {
        id: 'core-source-recovery',
        targetKind: 'album',
        targetId: 'album',
        subjectKind: 'collection',
        subjectId: 'directory-source-both',
        provider: 'musicbrainz',
        operation: 'musicbrainz-core-series-credit-recovery',
        relationshipRole: 'collection-member',
        importId: 'test-pinned-revision',
      },
      ...['directory-source-live', 'directory-source-both'].map((id) => ({
        id: `${id}-scan`,
        targetKind: 'collection',
        targetId: id,
        provider: 'musicbrainz',
        operation: 'album-collection-scan',
        relationshipRole: 'published-scan',
      })),
    ]
    try {
      await databaseClient.insert(schema.playlist).values(
        collections.map((row) => ({
          ...row,
          kind: 'collection',
          checkedAt: new Date('2026-01-01'),
          addedToLibrary: row.id !== 'directory-source-core',
        })),
      )
      await databaseClient.insert(schema.musicBrainzSeries).values(references)
      await databaseClient
        .insert(schema.catalogObservation)
        .values(observations)
      const core = browseQuery({
        sources: 'musicbrainz-core',
        libraryScope: 'all',
        size: 1,
      })
      await expect(countAlbumCollections(core)).resolves.toEqual({
        totalCount: 2,
      })
      await expect(
        listAlbumCollectionBrowsePage({ ...core, page: 2 }),
      ).resolves.toMatchObject({
        items: [{ id: 'directory-source-both' }],
        hasMore: false,
      })
      await expect(
        listAlbumCollectionBrowsePage({
          ...core,
          seriesType: ['Release group award'],
        }),
      ).resolves.toMatchObject({
        items: [
          {
            id: 'directory-source-both',
            series: {
              id: '11111111-1111-4111-8111-111111111103',
              type: 'Release group award',
            },
          },
        ],
        hasMore: false,
      })
      await expect(
        countAlbumCollections({ ...core, seriesType: ['Release group award'] }),
      ).resolves.toEqual({ totalCount: 1 })
      await expect(
        getAlbumCollection(
          'directory-source-both',
          AlbumCollectionQuerySchema.parse({}),
        ),
      ).resolves.toMatchObject({
        series: { type: 'Release group award' },
        sources: [
          { id: 'musicbrainz-core', label: 'MusicBrainz Core' },
          { id: 'musicbrainz', label: 'MusicBrainz live' },
        ],
      })
      await expect(
        listAlbumCollectionBrowsePage({
          ...core,
          libraryScope: 'outside',
        }),
      ).resolves.toMatchObject({ items: [{ id: 'directory-source-core' }] })
      await expect(
        listAlbumCollectionBrowsePage(
          browseQuery({ q: 'MusicBrainz live', libraryScope: 'all' }),
        ),
      ).resolves.toMatchObject({
        items: [
          { id: 'directory-source-live' },
          { id: 'directory-source-both' },
        ],
      })
      await expect(
        listAlbumCollectionBrowsePage(
          browseQuery({ q: 'Source fixture', sources: 'discogs' }),
        ),
      ).resolves.toMatchObject({ items: [{ id: 'directory-source-discogs' }] })
    } finally {
      await databaseClient.delete(schema.catalogObservation).where(
        inArray(
          schema.catalogObservation.id,
          observations.map(({ id }) => id),
        ),
      )
      await databaseClient
        .delete(schema.playlist)
        .where(inArray(schema.playlist.id, ids))
      await databaseClient.delete(schema.musicBrainzSeries).where(
        inArray(
          schema.musicBrainzSeries.id,
          references.map(({ id }) => id),
        ),
      )
    }
  })

  beforeAll(async () => {
    const imported: Omit<typeof schema.playlist.$inferInsert, 'id' | 'name'> = {
      kind: 'collection',
      addedToLibrary: true,
      catalogProvider: 'discogs',
      checkedAt: new Date('2026-01-01'),
    }
    const skipped = Array.from({ length: 128 }, (_, index) => {
      const rank = String(index).padStart(3, '0')
      return {
        ...imported,
        id: `directory-${rank}`,
        name: `Test directory ${rank}`,
        createdAt: new Date('2025-01-01'),
      }
    })
    await databaseClient.insert(schema.playlist).values([
      ...skipped,
      {
        ...imported,
        id: 'directory-zero',
        name: 'Test directory Anchor',
        createdAt: new Date('2024-06-01'),
      },
      {
        ...imported,
        id: 'directory-tie-b',
        name: 'Test directory ECHO',
        createdAt: new Date('2024-01-01'),
      },
      {
        ...imported,
        id: 'directory-tie-a',
        name: 'Test directory Echo',
        createdAt: new Date('2024-01-01'),
      },
      {
        ...imported,
        id: 'directory-larger',
        name: 'Test directory Foxtrot',
        createdAt: new Date('2023-01-01'),
      },
      {
        ...imported,
        id: 'directory-discovered-match',
        name: 'Test directory Discovery match',
        addedToLibrary: false,
      },
      {
        ...imported,
        id: 'directory-discovered-other',
        name: 'Test directory Discovery other',
        addedToLibrary: false,
      },
    ])

    const outside = ['directory-found-album', 'directory-other-album']
    await databaseClient.insert(schema.mediaItem).values(
      outside.map((id) => ({
        id,
        slug: id,
        title: id,
        mediaType: 'album',
        inLibrary: false,
      })),
    )
    await databaseClient
      .insert(schema.album)
      .values(outside.map((mediaItemId) => ({ mediaItemId })))
    await databaseClient.insert(schema.playlistItem).values([
      ...skipped.map(({ id }) => ({ playlistId: id, mediaItemId: 'album' })),
      { playlistId: 'directory-tie-a', mediaItemId: 'album' },
      { playlistId: 'directory-tie-b', mediaItemId: 'album' },
      { playlistId: 'directory-larger', mediaItemId: 'album' },
      { playlistId: 'directory-larger', mediaItemId: 'album-beta' },
      { playlistId: 'directory-larger', mediaItemId: 'album-hidden' },
      {
        playlistId: 'directory-discovered-match',
        mediaItemId: 'directory-found-album',
      },
      {
        playlistId: 'directory-discovered-match',
        mediaItemId: 'directory-other-album',
      },
      {
        playlistId: 'directory-discovered-other',
        mediaItemId: 'directory-other-album',
      },
    ])
    const observations = [
      { targetKind: 'collection', targetId: 'directory-discovered-match' },
      {
        targetKind: 'album',
        targetId: 'directory-found-album',
        mediaItemId: 'directory-found-album',
      },
    ]
    await databaseClient.insert(schema.catalogObservation).values([
      ...observations.flatMap((target) =>
        ['provider-result', 'catalog-search'].map((operation) => ({
          ...target,
          id: `${target.targetId}-${operation}`,
          provider: 'fixture',
          operation,
        })),
      ),
      ...[
        { targetKind: 'collection', targetId: 'directory-discovered-other' },
        {
          targetKind: 'album',
          targetId: 'directory-other-album',
          mediaItemId: 'directory-other-album',
        },
      ].map((target) => ({
        ...target,
        id: `${target.targetId}-catalog-search`,
        provider: 'fixture',
        operation: 'catalog-search',
      })),
    ])
    await pool.query('analyze playlist, playlist_item, media_item, album')
  })

  it.each(['all', 'library', 'outside'])(
    'returns the exact %s directory extent and preserves ordered member counts across pages',
    async (libraryScope) => {
      const query = browseQuery({
        libraryScope,
        size: 100,
        sortBy: 'albumCount',
        direction: 'desc',
      })
      const first = await listAlbumCollectionBrowsePage(query)
      const second = await listAlbumCollectionBrowsePage({ ...query, page: 2 })
      const rows = [...first.items, ...second.items]
      expect(first.totalCount).toBe(rows.length)
      expect(await countAlbumCollections(query)).toEqual({
        totalCount: rows.length,
      })
      const filtered = { ...query, q: 'Test directory' }
      const expected = [
        ...(await listAlbumCollectionBrowsePage(filtered)).items,
        ...(await listAlbumCollectionBrowsePage({ ...filtered, page: 2 }))
          .items,
      ]
      expect(
        rows.filter(({ name }) => name.startsWith('Test directory')),
      ).toEqual(expected)
    },
  )

  it.each([
    ['name', 'asc'],
    ['createdAt', 'desc'],
    ['albumCount', 'asc'],
  ])(
    'preserves deep pages, ties and zero counts sorted by %s %s',
    async (sortBy, direction) => {
      const query = browseQuery({ ...search, sortBy, direction, page: 65 })
      logQuery.mockClear()
      const first = await listAlbumCollectionBrowsePage(query)
      expect(logQuery).toHaveBeenCalledOnce()
      expect(first).toMatchObject({
        page: 65,
        size: 2,
        hasMore: true,
        items: [
          sortBy === 'albumCount'
            ? { id: 'directory-127', albumCount: 1, inLibrary: true }
            : { id: 'directory-zero', albumCount: 0, inLibrary: true },
          { id: 'directory-tie-a', albumCount: 1 },
        ],
      })
      expect(first).not.toHaveProperty('totalCount')
      if (sortBy !== 'albumCount') {
        const statement = logQuery.mock.calls[0]
        if (!statement) throw new Error('Missing album collection page query')
        await expectPageSizedCountWork(query.size, ...statement)
      }
      expect(
        await listAlbumCollectionBrowsePage({ ...query, page: 66 }),
      ).toMatchObject({
        hasMore: false,
        items: [
          { id: 'directory-tie-b', albumCount: 1 },
          { id: 'directory-larger', albumCount: 2 },
        ],
      })
      const beyondEnd = { ...query, page: 67 }
      expect(await listAlbumCollectionBrowsePage(beyondEnd)).toMatchObject({
        page: 67,
        hasMore: false,
        items: [],
      })
      expect(await countAlbumCollections(beyondEnd)).toEqual({
        totalCount: 132,
      })
    },
  )

  it('keeps scope, origin predicates and member counts consistent across the directory and totals', async () => {
    const all = browseQuery({
      q: 'DIRECTORY DISCOVERY',
      libraryScope: 'all',
      sortBy: 'albumCount',
      direction: 'desc',
    })
    expect(await listAlbumCollectionBrowsePage(all)).toMatchObject({
      hasMore: false,
      items: [
        { id: 'directory-discovered-match', albumCount: 2, inLibrary: false },
        { id: 'directory-discovered-other', albumCount: 1, inLibrary: false },
      ],
    })
    expect(await countAlbumCollections(all)).toEqual({ totalCount: 2 })
    const outside = browseQuery({
      ...all,
      libraryScope: 'outside',
      discoverySources: 'provider-result,catalog-search',
      discoverySourceMode: 'all',
      size: 1,
    })
    expect(await listAlbumCollectionBrowsePage(outside)).toMatchObject({
      hasMore: false,
      items: [{ id: 'directory-discovered-match', albumCount: 1 }],
    })
    expect(await countAlbumCollections(outside)).toEqual({ totalCount: 1 })
  })
})

const collectionPlanRowsSchema = z.array(
  z.object({
    'QUERY PLAN': z.array(z.object({ Plan: z.unknown() })),
  }),
)
const collectionPlanNodeSchema = z.object({
  'Node Type': z.string(),
  'Relation Name': z.string().optional(),
  'Actual Rows': z.number(),
  'Actual Loops': z.number(),
  Output: z.array(z.string()).default([]),
  Plans: z.array(z.unknown()).default([]),
})

function* collectionPlanNodes(
  plan: unknown,
): Generator<z.infer<typeof collectionPlanNodeSchema>> {
  const node = collectionPlanNodeSchema.parse(plan)
  yield node
  for (const child of node.Plans) yield* collectionPlanNodes(child)
}

function memberCountResults(plan: unknown): number[] {
  const node = collectionPlanNodeSchema.parse(plan)
  const counts =
    node['Node Type'] === 'Aggregate' && node.Output.includes('count(*)')
      ? [Math.max(node['Actual Rows'], node['Actual Loops'])]
      : []
  return [...counts, ...node.Plans.flatMap(memberCountResults)]
}

async function expectPageSizedCountWork(
  size: number,
  statement: string,
  parameters: unknown[],
) {
  const result = await pool.query(
    `explain (analyze, verbose, timing off, format json) ${statement}`,
    parameters,
  )
  const plan = collectionPlanRowsSchema.parse(result.rows)[0]?.['QUERY PLAN'][0]
    ?.Plan
  const countResults = memberCountResults(plan)
  expect(countResults).not.toHaveLength(0)
  // An inner aggregate can replay its page-sized groups for each outer row.
  // Neither the groups per pass nor the passes may grow with the skipped rows.
  expect(Math.max(...countResults)).toBeLessThanOrEqual(size + 1)
}
