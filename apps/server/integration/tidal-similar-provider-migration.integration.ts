import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { env } from '@/env'

const name = `similar_provider_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const database = new pg.Client({ ...connection, database: name })
let created = false
let connected = false

const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
const JournalSchema = z.object({
  entries: z.array(z.object({ tag: z.string() })),
})

/** The position of a migration in the journal and in `migrations`. */
async function migrationIndex(tag: string) {
  const journal = JournalSchema.parse(
    JSON.parse(await readFile('./drizzle/meta/_journal.json', 'utf8')),
  )
  const index = journal.entries.findIndex((entry) => entry.tag === tag)
  if (index < 0) throw new Error(`Missing migration ${tag}`)
  return index
}

async function apply(selected: ReturnType<typeof readMigrationFiles>) {
  await database.query('begin')
  try {
    for (const migration of selected)
      for (const statement of migration.sql) await database.query(statement)
    await database.query('commit')
  } catch (error) {
    await database.query('rollback')
    throw error
  }
}

/** The upsert of the code released before 0100, which has no provider. */
const releasedUpsert = (id: string, items: string) =>
  database.query(
    `insert into "tidal_similar" ("media_item_id", "kind", "items", "scrape_job_id", "read_at", "created_at", "updated_at")
     values ($1, 'track', $2, null, '2026-02-01', now(), now())
     on conflict ("media_item_id") do update set "kind" = excluded."kind",
       "items" = excluded."items", "read_at" = excluded."read_at",
       "updated_at" = excluded."updated_at"`,
    [id, items],
  )

/** The upsert of the provider-aware code. */
const providerUpsert = (id: string, provider: string, items: string) =>
  database.query(
    `insert into "tidal_similar" ("media_item_id", "provider", "kind", "items", "scrape_job_id", "read_at", "created_at", "updated_at")
     values ($1, $2, 'track', $3, null, '2026-03-01', now(), now())
     on conflict ("media_item_id", "provider") do update set "kind" = excluded."kind",
       "items" = excluded."items", "read_at" = excluded."read_at",
       "updated_at" = excluded."updated_at"`,
    [id, provider, items],
  )

const pages = async () =>
  (
    await database.query(
      `select media_item_id, provider, kind, items, read_at
       from tidal_similar order by media_item_id, provider`,
    )
  ).rows

beforeAll(async () => {
  vi.stubGlobal('fetch', () => {
    throw new Error('Network forbidden')
  })
  await admin.connect()
  await admin.query(`create database ${name}`)
  created = true
  await database.connect()
  connected = true
  const provider = await migrationIndex('0101_lastfm_similar')
  await apply(migrations.slice(0, provider))
  await database.query(`
    insert into media_item (id, slug, title, media_type) values
      ('kept', 'kept', 'Kept', 'track'),
      ('read-again', 'read-again', 'Read again', 'track'),
      ('new', 'new', 'New', 'track');
    insert into tidal_similar (media_item_id, kind, items, read_at) values
      ('kept', 'track', '[{"tidalId":"7"}]', '2026-01-01'),
      ('read-again', 'track', '[{"tidalId":"8"}]', '2026-01-01');
  `)
  await apply(migrations.slice(provider, provider + 1))
})

afterAll(async () => {
  if (connected) await database.end()
  if (created) await admin.query(`drop database ${name}`)
  await admin.end()
  vi.unstubAllGlobals()
})

it('keeps stored Similar pages as they were and gives them to TIDAL', async () => {
  expect(await pages()).toEqual([
    {
      media_item_id: 'kept',
      provider: 'tidal',
      kind: 'track',
      items: [{ tidalId: '7' }],
      read_at: new Date('2026-01-01T00:00:00'),
    },
    {
      media_item_id: 'read-again',
      provider: 'tidal',
      kind: 'track',
      items: [{ tidalId: '8' }],
      read_at: new Date('2026-01-01T00:00:00'),
    },
  ])
})

it('still accepts the released upsert on the item alone', async () => {
  await releasedUpsert('read-again', '[{"tidalId":"9"}]')
  await releasedUpsert('new', '[{"tidalId":"10"}]')
  expect(
    (await pages()).map((row) => [row.media_item_id, row.provider, row.items]),
  ).toEqual([
    ['kept', 'tidal', [{ tidalId: '7' }]],
    ['new', 'tidal', [{ tidalId: '10' }]],
    ['read-again', 'tidal', [{ tidalId: '9' }]],
  ])
})

it('accepts the upsert on the item and provider', async () => {
  await providerUpsert('read-again', 'tidal', '[{"tidalId":"11"}]')
  expect(
    (await pages()).map((row) => [row.media_item_id, row.provider, row.items]),
  ).toEqual([
    ['kept', 'tidal', [{ tidalId: '7' }]],
    ['new', 'tidal', [{ tidalId: '10' }]],
    ['read-again', 'tidal', [{ tidalId: '11' }]],
  ])
})
