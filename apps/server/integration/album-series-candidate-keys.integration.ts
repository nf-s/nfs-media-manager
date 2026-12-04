import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { z } from 'zod'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { env } from '@/env'
import { albumSeriesCreditKey } from '@/lib/album-series-candidate-keys'
import { artistNameKey } from '@/lib/lastfm-album-matching'
import * as schema from '@/schemas/db'

const database = `album_series_keys_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const client = drizzle(pool, { schema })

beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database "${database}"`)
  await migrate(client, { migrationsFolder: './drizzle' })
})

afterAll(async () => {
  await pool.end()
  await admin.query(`drop database if exists "${database}"`)
  await admin.end()
})

/** Synthetic names covering every rule of the key. */
const names = [
  'Mø',
  'MØ',
  'Æther Lane',
  'ÆTHER',
  'Œuvre Noire',
  'Straße',
  'STRASSE',
  'STRAẞE',
  'Łona Fields',
  'łódź',
  'Đorđe Vale',
  'Ðoran',
  'Þorn & Ash',
  'Fjørd Æsthetik',
  'Björk Valley',
  'Sigur Rós',
  'Die Ärzte',
  'Beyoncé',
  'Café Tacvba',
  'école',
  'Ǽlfric',
  'The Fixture Quartet',
  'the fixture quartet',
  'THE  FIXTURE   QUARTET',
  'Theory of Things',
  'The',
  "Guns N' Roses",
  'Rock ’n’ Roll',
  '‘Quoted’ Band',
  'Back`tick´s',
  'Simon & Garfunkel',
  'AC/DC',
  'P!nk',
  'Mr. Fixture-Name (Live)',
  '  Leading, trailing.  ',
  'ＦＵＬＬＷＩＤＴＨ',
  'Ⅻ Twelve',
  'Track ²',
  'Вежливый Отказ',
  'Ελληνικά',
  '日本語 バンド',
  '!!!',
  '???  ...',
  '+/-',
  '',
  'İstanbul',
  'MiXeD cAsE',
  '123 Numbers 4u',
]

it('computes the same key as artistNameKey for every synthetic name', async () => {
  const result = await client.execute(sql`
    select r.ord, ${albumSeriesCreditKey(sql`r.name`)} as key
    from unnest(${sql.param(names)}::text[]) with ordinality as r(name, ord)
    order by r.ord`)
  const keys = z
    .array(z.object({ key: z.string() }))
    .parse(result.rows)
    .map((row) => row.key)
  expect(names.map((name, index) => [name, keys[index]])).toEqual(
    names.map((name) => [name, artistNameKey(name)]),
  )
})

it('finds an artist and a credited name through their indexes', async () => {
  await client.insert(schema.artist).values({ id: 'key-artist', name: 'Mø' })
  await client.insert(schema.mediaItem).values({
    id: 'key-album',
    title: 'Key album',
    slug: 'key-album',
    mediaType: 'album',
  })
  await client.insert(schema.mediaCredit).values({
    mediaItemId: 'key-album',
    artistId: 'key-artist',
    role: 'artist',
    creditedAs: 'Łona Fields',
  })
  await client.execute(sql`analyze artist`)
  await client.execute(sql`analyze media_credit`)
  const plan = async (statement: ReturnType<typeof sql>) => {
    await client.execute(sql`set enable_seqscan = off`)
    try {
      const rows = z
        .array(z.object({ 'QUERY PLAN': z.string() }))
        .parse((await client.execute(sql`explain ${statement}`)).rows)
      return rows.map((row) => row['QUERY PLAN']).join('\n')
    } finally {
      await client.execute(sql`reset enable_seqscan`)
    }
  }
  const byName = sql`select id from artist where ${albumSeriesCreditKey(sql`name`)} = ${'mo'}`
  expect(await plan(byName)).toContain('artist_name_key_idx')
  expect((await client.execute(byName)).rows).toEqual([{ id: 'key-artist' }])
  const byCredit = sql`select media_item_id from media_credit
    where role = 'artist' and credited_as is not null
      and ${albumSeriesCreditKey(sql`credited_as`)} = ${'lona fields'}`
  expect(await plan(byCredit)).toContain('media_credit_credited_as_key_idx')
  expect((await client.execute(byCredit)).rows).toEqual([
    { media_item_id: 'key-album' },
  ])
})
