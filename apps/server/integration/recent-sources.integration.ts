import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import app from '@/app'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const name = `recent_sources_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
  connectionTimeoutMillis: 5000,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database: name })
const logQuery = vi.fn()
const database = drizzle(pool, { schema, logger: { logQuery } })

vi.mock('@/env', async (importOriginal) => {
  const { env } = await importOriginal<typeof import('@/env')>()
  return { env: { ...env, OWNER_EMAIL: undefined, OWNER_USER_ID: undefined } }
})
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) =>
        headers.has('x-test-owner')
          ? {
              user: { id: 'fixture-owner', email: 'owner@example.test' },
              session: { userId: 'fixture-owner' },
            }
          : null,
    },
    handler: vi.fn(),
  },
}))

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockRejectedValue(new Error('Live requests forbidden')),
  )
  await admin.connect()
  await admin.query(`create database ${name}`)
  created = true
  await migrate(database, { migrationsFolder: './drizzle' })
  await pool.query(`
    insert into media_item (id, slug, title, media_type, in_library) values
      ('album', 'fixture-album', 'Fixture album', 'album', false),
      ('album-without-detail', 'album-without-detail', 'Album without detail', 'album', true),
      ('track', 'fixture-track', 'Fixture track', 'track', false);
    insert into album (media_item_id) values ('album');
    insert into library_track (media_item_id) values ('track');
    insert into catalog_media_alias (alias_id, media_item_id) values ('old-track', 'track');
    insert into artist (id, name) values ('artist', 'Fixture artist');
    insert into artist (id, name, merged_into_id) values ('old-artist', 'Former artist', 'artist');
    insert into playlist (id, kind, name, source) values
      ('playlist', 'playlist', 'Imported playlist', 'spotify'),
      ('unlisted', 'playlist', 'Unlisted playlist', null),
      ('collection', 'collection', 'Album collection', null);
    insert into catalog_observation (id, target_kind, target_id, provider, operation, subject_kind, subject_id)
      values ('playlist-alias', 'playlist', 'playlist', 'spotify', 'playlist-identity', 'playlist', 'old-playlist');
    insert into library_playlist (id, library, type, name, deleted_at) values
      ('library-playlist', 'tracks', 'playlist', 'Fixture playlist', null),
      ('deleted', 'tracks', 'playlist', 'Deleted playlist', now());
    insert into subscription_source (id, type, title) values ('nts.show', 'nts', 'Fixture show');
    insert into subscription_item (id, source_id, type, title, published_at, search)
      values ('nts.mix', 'nts.show', 'nts', 'Fixture mix', now(), ''::tsvector);
  `)
  logQuery.mockClear()
})
afterEach(() => {
  logQuery.mockClear()
})
afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${name}`)
  await admin.end()
})

function request(sources?: string, authenticated = true) {
  const params = new URLSearchParams(sources === undefined ? {} : { sources })
  return app.request(`/api/v1/recent-sources/resolve?${params}`, {
    headers: authenticated ? { 'x-test-owner': 'yes' } : {},
  })
}

it('authenticates and validates the bounded batch before querying', async () => {
  expect((await request('[]', false)).status).toBe(401)
  for (const invalid of [
    undefined,
    'not JSON',
    JSON.stringify([{ kind: 'browse', itemId: 'track' }]),
    JSON.stringify([{ kind: 'album', itemId: '' }]),
    JSON.stringify([{ kind: 'album', itemId: '\0' }]),
    JSON.stringify([{ kind: 'mix', itemId: 'unqualified' }]),
    JSON.stringify(
      Array.from({ length: 9 }, () => ({ kind: 'album', itemId: 'album' })),
    ),
  ]) {
    expect((await request(invalid)).status).toBe(422)
  }
  const response = await request('[]')
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ data: { sources: [] } })
  expect(logQuery).not.toHaveBeenCalled()
})

it('checks the seven item kinds and preserves the requested order in one read', async () => {
  const existing = [
    { kind: 'mix', itemId: 'nts.mix' },
    { kind: 'playlist', itemId: 'playlist' },
    { kind: 'similar', itemId: 'old-track' },
    { kind: 'album', itemId: 'album' },
    { kind: 'artist', itemId: 'old-artist' },
    { kind: 'explore', itemId: 'track' },
    { kind: 'library-playlist', itemId: 'library-playlist' },
  ]
  const response = await request(
    JSON.stringify([{ kind: 'album', itemId: 'missing' }, ...existing]),
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ data: { sources: existing } })
  expect(logQuery).toHaveBeenCalledTimes(1)
})

it('keeps an imported playlist alias and excludes sources whose detail cannot open', async () => {
  const alias = { kind: 'playlist', itemId: 'old-playlist' }
  const response = await request(
    JSON.stringify([
      { kind: 'playlist', itemId: 'unlisted' },
      { kind: 'playlist', itemId: 'collection' },
      { kind: 'library-playlist', itemId: 'deleted' },
      alias,
      { kind: 'album', itemId: 'album-without-detail' },
      { kind: 'similar', itemId: 'album' },
      { kind: 'mix', itemId: 'nts.missing' },
    ]),
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ data: { sources: [alias] } })
  expect(logQuery).toHaveBeenCalledTimes(1)
})
