import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { z } from 'zod'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { env } from '@/env'
import {
  albumSeriesCreditKey,
  nameKeyFunction,
} from '@/lib/album-series-candidate-keys'
import { artistNameKey } from '@/lib/lastfm-album-matching'
import {
  COMBINING_MARKS,
  LOWERCASE,
  WHITE_SPACE,
  codePointRanges,
  lowercasePairs,
} from '@/lib/name-key-unicode'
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
  'हिन्दी',
  'สวัสดี',
  'עִבְרִית',
  ' !!!',
  'العربية',
  'கமல்',
  '\tTab Band',
  'ISTANBUL',
  'ıstanbul',
  'Iı İi',
  'İstanbul',
  'ß',
  'ẞ',
  'STRAẞE',
  'Ǿrn',
  'ǽ',
  'Café',
  'Café',
  'Å',
  'Å',
  'Å',
  '한국 밴드',
  '한국',
  'ﬁne ﬂow',
  'ΟΔΟΣ',
  'ΣΑΣ',
  'Σ',
  'ΣΣ',
  'ΑΣ.Β',
  "ΑΣ'Β",
  'ΑΣ:Β',
  'ΑΣ1',
  'ΑΣ Β',
  'Α.Σ',
  'ᵃΣ',
  'ΑΣᵃ',
  'ΑΣ̈',
  'ΑΣ̈Β',
  'ΑΣ­Β',
  'the',
  'the ',
  'The Band',
  'THE BAND',
  'The The',
  'The The Band',
  'Theband',
  ' The Band',
  '!The Band',
  'The!Band',
  '.',
  '&',
  ' & ',
  "'",
  '’’',
  '´',
  '́',
  '́̂',
  '!́?',
  '​',
  '﻿',
  ' Line ',
]

/** A name for the first and last code point of each range in a list. */
function rangeNames<T>(text: string, name: (point: string) => T) {
  return codePointRanges(text).flatMap(([first, last]) =>
    [first, last].map((point) => name(String.fromCodePoint(point))),
  )
}

/** A deterministic pseudo-random generator (mulberry32). */
function random(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Strings of one to twelve code points, half of them drawn from the
 * characters each step of the key treats specially and half from every
 * code point PostgreSQL can store.
 */
function randomNames(count: number) {
  const next = random(20261206)
  const special = Array.from(
    "  \t\n 　﻿AaZz09İIıiÆæŒœØøẞßĐđÐðŁłÞþΣσςΑα'’‘`´&.!-_ᵃ́̈ͅ­​ﬁ①Ⅻ²가가",
  )
  const point = () => {
    if (next() < 0.5) return special[Math.floor(next() * special.length)] ?? ''
    const value = 1 + Math.floor(next() * 0x10ffff)
    return value >= 0xd800 && value <= 0xdfff ? '' : String.fromCodePoint(value)
  }
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + Math.floor(next() * 12) }, point).join(''),
  )
}

async function sqlKeys(values: readonly string[]) {
  const result = await client.execute(sql`
    select r.ord, ${albumSeriesCreditKey(sql`r.name`)} as key
    from unnest(${sql.param([...values])}::text[]) with ordinality as r(name, ord)
    order by r.ord`)
  return z
    .array(z.object({ key: z.string() }))
    .parse(result.rows)
    .map((row) => row.key)
}

/** The names whose SQL key differs from `artistNameKey`, with both keys. */
async function mismatches(values: readonly string[]) {
  const keys = await sqlKeys(values)
  return values.flatMap((name, index) => {
    const expected = artistNameKey(name)
    return keys[index] === expected
      ? []
      : [{ name, sql: keys[index], expected }]
  })
}

it('creates name_key in the latest migration that defines it from the lists and steps in the source', () => {
  // A change to the key needs a new migration that replaces the function and
  // rebuilds both indexes.
  const journal = z
    .object({ entries: z.array(z.object({ tag: z.string() })) })
    .parse(JSON.parse(readFileSync('./drizzle/meta/_journal.json', 'utf8')))
  const definitions = journal.entries.flatMap(({ tag }) =>
    readFileSync(`./drizzle/${tag}.sql`, 'utf8')
      .split('--> statement-breakpoint\n')
      .filter((statement) =>
        statement.startsWith('CREATE OR REPLACE FUNCTION name_key('),
      ),
  )
  expect(definitions.at(-1)).toBe(`${nameKeyFunction()};`)
})

it('computes the same key as artistNameKey for every synthetic name', async () => {
  expect(await mismatches(names)).toEqual([])
})

it('computes the same key for a name with a mark from each mark range', async () => {
  expect(
    await mismatches(rangeNames(COMBINING_MARKS, (mark) => `Ka${mark}b Ä`)),
  ).toEqual([])
})

it('computes the same key for each folded and each uppercase letter', async () => {
  const folded = Array.from('æœøßđðłþÆŒØẞĐÐŁÞ').map((letter) => `X${letter}y`)
  const uppercase = lowercasePairs(LOWERCASE).map(
    ([upper]) => `Σ${String.fromCodePoint(upper)}Σ`,
  )
  expect(await mismatches([...folded, ...uppercase])).toEqual([])
})

it('computes the same key with each white space character around and inside a name', async () => {
  expect(
    await mismatches(
      rangeNames(WHITE_SPACE, (space) => [
        `${space}The${space}Band${space}`,
        `${space}${space}!!!${space}?${space}${space}`,
        `${space}`,
      ]).flat(),
    ),
  ).toEqual([])
})

it('computes the same key for pseudo-random names', async () => {
  expect(await mismatches(randomNames(4000))).toEqual([])
})

it('computes the same key for each single code point', async () => {
  const points: string[] = []
  for (let point = 1; point <= 0x10ffff; point++) {
    if (point < 0xd800 || point > 0xdfff) {
      points.push(String.fromCodePoint(point))
    }
  }
  const found: Awaited<ReturnType<typeof mismatches>> = []
  for (let start = 0; start < points.length; start += 100_000) {
    found.push(...(await mismatches(points.slice(start, start + 100_000))))
  }
  expect(found).toEqual([])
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
