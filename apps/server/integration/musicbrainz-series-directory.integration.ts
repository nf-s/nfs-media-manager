import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import {
  browseMusicBrainzSeries,
  getMusicBrainzSeries,
} from '@/services/musicbrainz-series-directory'
const database = 'series_directory_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const client = drizzle(pool, { schema })
vi.mock('@/lib/db', () => ({
  get db() {
    return client
  },
}))
const parent = randomUUID(),
  child = randomUUID(),
  award = randomUUID()
beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database "${database}"`)
  await migrate(client, { migrationsFolder: './drizzle' })
  await client.insert(schema.musicBrainzSeries).values(
    [
      {
        id: parent,
        name: 'Gala archive',
        type: 'Series series',
        aliases: ['Gala%'],
      },
      { id: child, name: 'Harbour', type: 'Tour', aliases: [] },
      { id: award, name: 'Lunar', type: 'Artist award', aliases: [] },
    ].map((row) => ({
      ...row,
      typeId: randomUUID(),
      entityType: 'series',
      ordering: 'Manual',
      disambiguation: '',
      revision: 'fixture',
      snapshotDate: '2026-01-01',
    })),
  )
  await client.insert(schema.musicBrainzSeriesRelationship).values(
    [
      {
        id: 1,
        source: parent,
        target: child,
        type: 'subseries',
        typeId: 'a3af4c16-de83-4d63-b9b8-77e074c9babe',
        forward: 'subseries',
        reverse: 'subseries of',
      },
      {
        id: 2,
        source: award,
        target: parent,
        type: 'part of',
        typeId: '8fe04b66-fe39-40ce-a28f-76b816d3f55a',
        forward: 'part of',
        reverse: 'has parts',
      },
      {
        id: 3,
        source: award,
        target: child,
        type: 'award ceremony',
        typeId: randomUUID(),
        forward: 'award ceremony',
        reverse: 'award ceremony for',
      },
    ].map((row) => ({ ...row, ended: false, linkOrder: 0 })),
  )
})
afterAll(async () => {
  await pool.end()
  await admin.query(`drop database if exists "${database}"`)
  await admin.end()
})
it('browses unimported series by exact type, alias, literal wildcard, MBID and stable page', async () => {
  const options = { q: '', type: '', page: 1, size: 1 }
  const first = await browseMusicBrainzSeries(options)
  expect(first).toMatchObject({
    total: 3,
    items: [{ id: parent, collectionId: null }],
    types: expect.arrayContaining([{ name: 'Tour', count: 1 }]),
  })
  expect(
    (await browseMusicBrainzSeries({ ...options, page: 2 })).items[0]?.id,
  ).toBe(child)
  for (const filter of [{ q: '%' }, { q: parent }, { q: 'Gala%' }])
    expect(
      (await browseMusicBrainzSeries({ ...options, ...filter })).total,
    ).toBe(1)
  expect(
    (await browseMusicBrainzSeries({ ...options, type: 'Tour' })).items[0]?.id,
  ).toBe(child)
  expect(await client.select().from(schema.playlist)).toEqual([])
  expect(await client.select().from(schema.mediaItem)).toEqual([])
})
it('reads both structural directions and preserves unrelated typed links independently', async () => {
  const children = (await getMusicBrainzSeries(parent)).relationships
  expect(children.map((r) => [r.relatedId, r.relativeRole, r.label])).toEqual(
    expect.arrayContaining([
      [child, 'child', 'subseries'],
      [award, 'child', 'has parts'],
    ]),
  )
  const related = (await getMusicBrainzSeries(child)).relationships
  expect(related).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relatedId: parent,
        relativeRole: 'parent',
        label: 'subseries of',
      }),
      expect.objectContaining({
        relatedId: award,
        relativeRole: null,
        label: 'award ceremony for',
      }),
    ]),
  )
})
