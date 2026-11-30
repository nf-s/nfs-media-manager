import { randomUUID } from 'node:crypto'
import { and, asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import { nativeCollectionId } from '@/lib/media-utils'
import { discogsPlugin } from '@/plugins/builtin/discogs'
import * as schema from '@/schemas/db'
import { lockLibraryTrackWrites } from '@/services/album-library-tracks'
import { publishAlbumCollectionScan } from '@/services/album-collection-publish'
import { refreshStoredDiscogsAlbumMemberships } from '@/services/stored-discogs-list-memberships'

const database = `discogs_list_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const db = drizzle(pool, { schema })
const provider = 'discogs'

beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database "${database}"`)
  await migrate(db, { migrationsFolder: './drizzle' })
})

afterAll(async () => {
  await pool.end()
  await admin.query(`drop database if exists "${database}"`)
  await admin.end()
})

function reference(
  mediaItemId: string,
  referenceType: 'master' | 'release',
  externalId: string,
) {
  return {
    id: [mediaItemId, referenceType, externalId].join(':'),
    mediaItemId,
    provider,
    referenceType,
    externalId,
    isPrimary: true,
  }
}

async function publish(
  externalId: string,
  entries: { externalId: string; position: number }[],
) {
  const collectionId = nativeCollectionId(provider, externalId)
  const jobId = `fixture-list-job-${externalId}`
  const responseId = `fixture-list-receipt-${externalId}`
  const page = {
    externalId,
    referenceType: 'discogs-list-item',
    name: `Fixture list ${externalId}`,
    page: 1,
    pages: 1,
    totalGroups: entries.length,
    groupIds: entries.map((entry) => entry.externalId),
    groups: entries.map((entry) => ({
      ...entry,
      title: 'Fixture entry',
      artists: [],
      torrents: [],
    })),
  }
  await db.transaction(async (tx) => {
    await tx
      .insert(schema.scrapeJob)
      .values({ id: jobId, provider, scope: {}, options: {} })
    await tx.insert(schema.providerResponse).values({
      id: responseId,
      jobId,
      provider,
      attempt: 1,
      ordinal: 1,
      phase: 'task',
      method: 'GET',
      bodyState: 'captured',
      retainedBytes: 0,
      body: { state: 'captured', text: '{}' },
    })
    await tx
      .insert(schema.albumCollectionScanPage)
      .values({ scanId: jobId, page: 1, responseId, payload: page })
    await publishAlbumCollectionScan(tx, {
      collectionId,
      scanId: jobId,
      jobId,
      externalId,
      provider,
      pages: [{ page, responseId }],
      plugin: discogsPlugin,
    })
  })
  return { collectionId, jobId, responseId }
}

function members(playlistId: string) {
  return db
    .select({
      albumId: schema.playlistItem.mediaItemId,
      position: schema.playlistItem.position,
    })
    .from(schema.playlistItem)
    .where(eq(schema.playlistItem.playlistId, playlistId))
    .orderBy(asc(schema.playlistItem.position))
}

it('rechecks published Discogs memberships and links changes to the stored capture', async () => {
  const fetch = vi.fn(() => {
    throw new Error('Unexpected provider request')
  })
  vi.stubGlobal('fetch', fetch)
  const first = 'fixture-first-album'
  const second = 'fixture-second-album'
  try {
    await db.insert(schema.mediaItem).values(
      [first, second].map((id) => ({
        id,
        slug: id,
        title: id,
        mediaType: 'album',
        inLibrary: true,
      })),
    )
    await db
      .insert(schema.providerReference)
      .values([
        reference(first, 'master', '700'),
        reference(first, 'release', '10'),
      ])
    const mixed = await publish('1', [
      { externalId: 'master:700', position: 2 },
      { externalId: 'release:10', position: 7 },
      { externalId: 'release:20', position: 12 },
    ])
    const master = await publish('2', [
      { externalId: 'master:700', position: 4 },
    ])
    const other = await publish('3', [
      { externalId: 'release:700', position: 6 },
    ])
    expect(await members(mixed.collectionId)).toEqual([
      { albumId: first, position: 2 },
    ])
    expect(await members(master.collectionId)).toEqual([
      { albumId: first, position: 4 },
    ])
    expect(await members(other.collectionId)).toEqual([])

    await db.transaction(async (tx) => {
      await lockLibraryTrackWrites(tx)
      await tx
        .insert(schema.providerReference)
        .values(reference(second, 'release', '20'))
      await tx.insert(schema.providerCurrentState).values({
        id: 'fixture-second-discogs-state',
        mediaItemId: second,
        provider,
        checksum: 'fixture',
        payload: { release: { id: 20, master_id: 700 } },
        status: 'success',
      })
      await refreshStoredDiscogsAlbumMemberships(tx, second, [
        'release:20',
        'master:700',
      ])
    })
    expect(await members(mixed.collectionId)).toEqual([
      { albumId: first, position: 7 },
      { albumId: second, position: 12 },
    ])
    expect(await members(master.collectionId)).toEqual([])
    expect(await members(other.collectionId)).toEqual([])
    const evidence = await db
      .select()
      .from(schema.catalogObservation)
      .where(
        and(
          eq(schema.catalogObservation.subjectId, mixed.collectionId),
          eq(schema.catalogObservation.mediaItemId, second),
        ),
      )
    expect(evidence).toMatchObject([
      {
        jobId: mixed.jobId,
        responseId: mixed.responseId,
        page: 1,
        position: 12,
        relationshipRole: 'collection-member',
        details: { sourceItem: 'release:20' },
      },
    ])

    await db.transaction(async (tx) => {
      await lockLibraryTrackWrites(tx)
      await tx
        .delete(schema.providerReference)
        .where(eq(schema.providerReference.mediaItemId, first))
      await refreshStoredDiscogsAlbumMemberships(tx, first, [])
      await refreshStoredDiscogsAlbumMemberships(tx, second, [
        'release:20',
        'master:700',
      ])
    })
    expect(await members(mixed.collectionId)).toEqual([
      { albumId: second, position: 2 },
    ])
    expect(await members(master.collectionId)).toEqual([
      { albumId: second, position: 4 },
    ])
    expect(await members(other.collectionId)).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})
