import { randomUUID } from 'node:crypto'
import { asc } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { env } from '@/env'
import {
  album,
  film,
  mediaItem,
  playlist,
  playlistItem,
  providerCurrentState,
  providerSnapshot,
} from '@/schemas/db'
import { memberCollectionSource } from '@/services/collection-source-filters'

const database = `collection_sources_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const db = drizzle(pool)
let created = false

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '::1'].includes(connection.host))
    throw new Error('This suite requires disposable local PostgreSQL')
  await admin.connect()
  await admin.query(`create database "${database}"`)
  created = true
  await migrate(db, { migrationsFolder: './drizzle' })
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database if exists "${database}"`)
  await admin.end()
})

const provider = 'fixture-provider'
const detailKey = `plugin.${provider}.details`

it('joins saved claims to visible collection members using each evidence type’s title and ID rules', async () => {
  const cases = [
    { id: 'metadata', name: 'Quiet Patterns' },
    { id: 'overridden', name: 'Earlier Notes' },
    { id: 'native-metadata', name: 'Blue Glass', externalId: 'blue' },
    { id: 'wrong-meta-title', name: 'Long Road', externalId: 'road' },
    { id: 'wrong-meta-id', name: 'Long Rain', externalId: 'rain' },
    { id: 'renamed-history', name: 'Golden Bell', externalId: 'bell' },
    { id: 'history-without-id', name: 'Midnight Train', externalId: 'train' },
    { id: 'wrong-history-id', name: 'After the Show', externalId: 'show' },
    { id: 'wrong-kind', name: 'Broken Strings' },
    { id: 'hidden', name: 'Hidden Moor' },
    { id: 'not-a-member', name: 'Separate Hill' },
    { id: 'film-scope', name: 'Bright Sun' },
  ]
  await db.insert(playlist).values(
    cases.map(({ id, name, externalId }) => ({
      id,
      name,
      kind: 'collection',
      catalogProvider: externalId ? provider : null,
      catalogExternalId: externalId,
    })),
  )
  const titles = [
    {
      id: 'metadata',
      collections: [{ name: 'QUIET patterns', id: 'ignored' }],
    },
    { id: 'overridden', collections: [{ name: 'Current Notes' }] },
    {
      id: 'native-metadata',
      collections: [{ name: 'Blue Glass', id: 'blue' }],
    },
    {
      id: 'wrong-meta-title',
      collections: [{ name: 'Other Road', id: 'road' }],
    },
    { id: 'wrong-meta-id', collections: [{ name: 'Long Rain', id: 'other' }] },
    { id: 'hidden', collections: [{ name: 'Hidden Moor' }] },
    { id: 'not-a-member', collections: [{ name: 'Separate Hill' }] },
    { id: 'film-scope', collections: [{ name: 'Bright Sun' }] },
  ]
  await db.insert(mediaItem).values(
    cases.map(({ id, name }) => ({
      id: `item:${id}`,
      slug: id,
      title: name,
      mediaType: id === 'film-scope' ? 'film' : 'album',
      metadata: {
        legacyHidden: id === 'hidden',
        [detailKey]: titles.find((row) => row.id === id) ?? null,
      },
    })),
  )
  await db.insert(album).values(
    cases
      .filter(({ id }) => id !== 'film-scope')
      .map(({ id }) => ({
        mediaItemId: `item:${id}`,
        metadata:
          id === 'overridden'
            ? { [detailKey]: { collections: [{ name: 'Earlier Notes' }] } }
            : null,
      })),
  )
  await db.insert(film).values({ mediaItemId: 'item:film-scope' })
  await db.insert(playlistItem).values(
    cases.map(({ id }) => ({
      playlistId: id,
      mediaItemId: id === 'not-a-member' ? 'item:metadata' : `item:${id}`,
    })),
  )
  await db.insert(providerCurrentState).values(
    [
      {
        id: 'history-without-id',
        entry: { kind: 'collection', name: 'MIDNIGHT train' },
      },
      {
        id: 'wrong-history-id',
        entry: {
          kind: 'collection',
          name: 'After the Show',
          externalId: 'other',
        },
      },
      { id: 'wrong-kind', entry: { kind: 'playlist', name: 'Broken Strings' } },
    ].map(({ id, entry }) => ({
      id,
      mediaItemId: `item:${id}`,
      checksum: id,
      provider,
      status: 'ready',
      payload: {},
      normalizedData: { playlists: [entry] },
    })),
  )
  await db.insert(providerSnapshot).values({
    id: 'renamed-history',
    mediaItemId: 'item:renamed-history',
    checksum: 'fixture',
    source: 'fixture',
    provider,
    payload: {},
    normalizedData: {
      playlists: [
        { kind: 'collection', name: 'Silver Bell', externalId: 'bell' },
      ],
    },
  })

  async function ids(kind: 'album' | 'film', selected?: string[]) {
    return (
      await db
        .select({ id: playlist.id })
        .from(playlist)
        .where(memberCollectionSource(kind, provider, selected))
        .orderBy(asc(playlist.id))
    ).map(({ id }) => id)
  }
  expect(await ids('album')).toEqual([
    'history-without-id',
    'metadata',
    'native-metadata',
    'renamed-history',
  ])
  expect(await ids('film')).toEqual(['film-scope'])
  expect(
    await ids('album', ['metadata', 'renamed-history', 'wrong-history-id']),
  ).toEqual(['metadata', 'renamed-history'])
})
