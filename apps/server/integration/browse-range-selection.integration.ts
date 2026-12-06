import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  BrowseSelectionTableSchema,
  type BrowseSelectionTable,
} from '@repo/schemas/browse-selection'
import { AlbumCollectionBrowseQuerySchema } from '@repo/schemas/album-collections'
import { SubscriptionSourceBrowseQuerySchema } from '@repo/schemas/subscriptions'
import { PlaylistBrowseQuerySchema } from '@repo/schemas/tracks'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import {
  browseRangeSelectionFixtureSql,
  idAt,
} from './fixtures/browse-range-selection'

const database = `media_range_test_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const db = drizzle(pool, { schema })
vi.mock('@/lib/db', () => ({
  get db() {
    return db
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))
let created = false

const queryFor = (table: BrowseSelectionTable): Record<string, string> => {
  const direction = 'asc'
  if (table.endsWith('/playlists'))
    return { q: 'Range fixture', sortBy: 'name', direction }
  if (table.endsWith('/tags')) return { sortBy: 'name', direction }
  if (table.endsWith('/collections')) return { sortBy: 'name', direction }
  if (table === 'films/people' || table === 'artists')
    return { sortBy: 'name', direction }
  return { sortBy: 'title', direction, libraryScope: 'library' }
}

beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Network requests are forbidden in integration tests')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(db, { migrationsFolder: './drizzle' })
  await pool.query(browseRangeSelectionFixtureSql)
}, 45_000)

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('Browse selection', () => {
  it.each(BrowseSelectionTableSchema.options)(
    'resolves 1,001 ordered %s IDs across a hole and reversed range',
    async (table) => {
      const { resolveBrowseSelection, listBrowseSelectionIdentities } =
        await import('@/services/browse-selection')
      const omitted = 495
      const expected = Array.from({ length: 1002 }, (_, index) => index)
        .filter((index) => index !== omitted)
        .map((index) => idAt(table, index))
      const selected = await resolveBrowseSelection({
        table,
        query: queryFor(table),
        ranges: [
          [1001, omitted + 1],
          [11, 48],
          [0, omitted - 1],
        ],
        witnesses: [0, omitted, 1001].map((position) => ({
          position,
          id: idAt(table, position),
        })),
      })
      expect(selected.ids).toEqual(expected)
      const inspect = [idAt(table, 1001), idAt(table, 0)]
      const { items } = await listBrowseSelectionIdentities({
        table,
        ids: inspect,
      })
      expect(items.map(({ id }) => id)).toEqual(inspect)
      expect(items.every(({ title }) => /range fixture/i.test(title))).toBe(
        true,
      )
    },
  )

  it('uses the same filtered, paged source order as range selection', async () => {
    const { listSubscriptionSourceBrowsePage } =
      await import('@/services/subscription-library')
    const { resolveBrowseSelection } =
      await import('@/services/browse-selection')
    const query = {
      q: 'fixture',
      types: '["youtube"]',
      history: '["complete"]',
      direction: 'desc',
      sortBy: 'latestItemAt',
    }
    const page = await listSubscriptionSourceBrowsePage(
      SubscriptionSourceBrowseQuerySchema.parse({
        ...query,
        page: '17',
        size: '25',
      }),
    )
    expect(page.totalCount).toBe(501)
    expect(page.items.map(({ id }) => id)).toEqual(
      Array.from({ length: 25 }, (_, i) =>
        idAt('subscriptions/channels', (400 + i) * 2),
      ),
    )
    const result = await resolveBrowseSelection({
      table: 'subscriptions/channels',
      query,
      ranges: [[400, 424]],
    })
    expect(result.ids).toEqual(page.items.map(({ id }) => id))
  })

  it('rejects a stale witness and a range outside the result cap', async () => {
    const { resolveBrowseSelection } =
      await import('@/services/browse-selection')
    const table = 'tracks'
    const query = queryFor(table)
    await expect(
      resolveBrowseSelection({
        table,
        query,
        ranges: [[1001, 1001]],
        witnesses: [{ position: 1, id: idAt(table, 0) }],
      }),
    ).rejects.toHaveProperty('response.statusCode', 409)
    await expect(
      resolveBrowseSelection({
        table,
        query: { ...query, limitResults: '1000' },
        ranges: [[999, 1000]],
      }),
    ).rejects.toHaveProperty('response.statusCode', 409)
  })

  it('keeps saved, smart and imported playlists in the directory order', async () => {
    const { listPlaylistBrowsePage } =
      await import('@/services/playlist-directory')
    const { resolveBrowseSelection, listBrowseSelectionIdentities } =
      await import('@/services/browse-selection')
    await db.insert(schema.playlist).values({
      id: 'imported-range',
      name: 'Synthetic list A',
      kind: 'playlist',
      source: 'spotify',
      addedToLibrary: true,
    })
    await db.insert(schema.libraryPlaylist).values([
      {
        id: 'smart-range',
        name: 'Synthetic list B',
        library: 'tracks',
        type: 'smart',
        view: {},
      },
      {
        id: 'saved-range',
        name: 'Synthetic list C',
        library: 'tracks',
        type: 'playlist',
      },
    ])
    const query = {
      q: 'Synthetic list',
      sortBy: 'name',
      direction: 'desc',
      libraryScope: 'all',
    }
    const actual = await listPlaylistBrowsePage(
      PlaylistBrowseQuerySchema.parse({ ...query, library: 'tracks' }),
    )
    const result = await resolveBrowseSelection({
      table: 'tracks/playlists',
      query,
      ranges: [[2, 0]],
    })
    const expected = ['saved-range', 'smart-range', 'imported-range']
    expect(actual.items.map((item) => item.id)).toEqual(expected)
    expect(result.ids).toEqual(expected)
    expect(
      await listBrowseSelectionIdentities({
        table: 'tracks/playlists',
        ids: expected,
      }),
    ).toEqual({
      items: expected.map((id, index) => ({
        id,
        title: `Synthetic list ${['C', 'B', 'A'][index]}`,
      })),
    })
  })

  it('reads IDs and titles from the combined album collection and series order', async () => {
    const { listAlbumCollectionBrowsePage } =
      await import('@/services/collections')
    const { resolveBrowseSelection, listBrowseSelectionIdentities } =
      await import('@/services/browse-selection')
    const seriesId = 'bd29b265-1618-4d38-b09e-b2935e0abcc1'
    const name = 'Range fixture album 0000 series'
    await db.insert(schema.musicBrainzSeries).values({
      id: seriesId,
      name,
      type: 'Catalog list',
      typeId: 'list',
      entityType: 'release_group',
      ordering: 'automatic',
      disambiguation: '',
      aliases: [],
      revision: 'synthetic',
      snapshotDate: '2026-01-01',
    })
    const query = {
      q: 'Range fixture album',
      libraryScope: 'all',
      includeLibraryMembership: 'false',
      size: '3',
    }
    const actual = await listAlbumCollectionBrowsePage(
      AlbumCollectionBrowseQuerySchema.parse(query),
    )
    const table = 'albums/collections'
    const result = await resolveBrowseSelection({
      table,
      query,
      ranges: [[2, 0]],
    })
    const seriesRow = `musicbrainz-series:${seriesId}`
    const expected = [idAt(table, 0), seriesRow, idAt(table, 1)]
    expect(actual.items.map((item) => item.id)).toEqual(expected)
    expect(result.ids).toEqual(expected)
    expect(
      await listBrowseSelectionIdentities({ table, ids: [seriesRow] }),
    ).toEqual({ items: [{ id: seriesRow, title: name }] })
    // Selections saved before the series pass name the series `core-series:<MBID>`.
    const olderRow = `core-series:${seriesId}`
    expect(
      await listBrowseSelectionIdentities({ table, ids: [olderRow] }),
    ).toEqual({ items: [{ id: olderRow, title: name }] })
  })
})
