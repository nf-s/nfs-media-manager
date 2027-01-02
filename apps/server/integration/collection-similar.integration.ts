import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { z } from 'zod'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import app from '@/app'
import {
  COLLECTION_SIMILARITY_LISTS_TASK,
  CollectionSimilarityPassCountsSchema,
  CollectionSimilarSchema,
  collectionListWeight,
} from '@repo/schemas/collection-similar'
import { ManualMediaAddResultSchema } from '@repo/schemas/manual-add'
import { PlaylistAlbumsSchema } from '@repo/schemas/playlist-albums'
import { PlaylistListsPageSchema } from '@repo/schemas/playlist-lists'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { createTaskJob } from '@/services/jobs'

const database = `collection_similar_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })

const mocks = vi.hoisted(() => ({ session: vi.fn() }))
vi.mock('@/env', async (load) => {
  const { env } = await load<typeof import('@/env')>()
  return {
    env: {
      ...env,
      OWNER_EMAIL: 'fixture@example.invalid',
      OWNER_USER_ID: undefined,
      TRUSTED_ORIGINS: ['http://localhost:3001'],
    },
  }
})
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: mocks.session } } }))
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

const ownerId = 'fixture-owner'
const origin = 'http://localhost:3001'
const seriesId = '00000000-0000-4000-8000-000000000071'

/** W(6): the edition family's weight; W(4): the mixed list's. */
const family = collectionListWeight(6)
const mixed = collectionListWeight(4)

async function putAlbum(
  id: string,
  artist: string,
  options: { inLibrary?: boolean; hidden?: boolean } = {},
) {
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: id,
    title: `Fixture ${id}`,
    mediaType: 'album',
    inLibrary: options.inLibrary ?? true,
    ...(options.hidden ? { metadata: { legacyHidden: true } } : {}),
  })
  await fixture.insert(schema.album).values({ mediaItemId: id })
  const artistId = `artist:${artist}`
  await fixture
    .insert(schema.artist)
    .values({ id: artistId, name: artist })
    .onConflictDoNothing()
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId: id, artistId, role: 'artist' })
}

async function putList(
  id: string,
  members: string[],
  options: {
    kind?: 'collection' | 'playlist'
    catalog?: { provider: string; externalId: string }
  } = {},
) {
  await fixture.insert(schema.playlist).values({
    id,
    name: `Fixture ${id}`,
    kind: options.kind ?? 'collection',
    catalogProvider: options.catalog?.provider ?? null,
    catalogExternalId: options.catalog?.externalId ?? null,
  })
  await fixture.insert(schema.playlistItem).values(
    members.map((mediaItemId, position) => ({
      playlistId: id,
      mediaItemId,
      position,
    })),
  )
}

const PassOptionsSchema = z.object({
  counts: CollectionSimilarityPassCountsSchema,
})

async function listPass() {
  const job = await createTaskJob(COLLECTION_SIMILARITY_LISTS_TASK, null)
  expect(job.status).toBe('succeeded')
  return PassOptionsSchema.parse(job.options).counts
}

const RunAtSchema = z.array(z.object({ run_at: z.string().nullable() }))
async function latestRunAt() {
  const { rows } = await pool.query(
    'select max(run_at)::text as run_at from collection_similarity_list',
  )
  return RunAtSchema.parse(rows)[0]?.run_at ?? null
}

const CountSchema = z.array(z.object({ n: z.coerce.number() }))
async function jobCount() {
  const { rows } = await pool.query('select count(*) as n from scrape_job')
  return CountSchema.parse(rows)[0]?.n ?? 0
}

const ResponseSchema = z.object({ data: CollectionSimilarSchema })
async function similar(id: string, method: 'GET' | 'POST' = 'GET') {
  const response = await app.request(
    `/api/v1/albums/${encodeURIComponent(id)}/similar-lists`,
    { method, headers: { origin } },
  )
  return response
}
async function similarData(id: string, method: 'GET' | 'POST' = 'GET') {
  const response = await similar(id, method)
  expect(response.status).toBe(200)
  return ResponseSchema.parse(await response.json()).data
}

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '::1'].includes(connection.host))
    throw new Error('This suite requires disposable local PostgreSQL')
  await admin.connect()
  await admin.query(`create database "${database}"`)
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values({
    id: ownerId,
    name: 'Fixture Owner',
    email: 'fixture@example.invalid',
  })
  mocks.session.mockResolvedValue({
    user: { id: ownerId, email: 'fixture@example.invalid', role: 'admin' },
    session: { id: 'session', userId: ownerId },
  })

  await putAlbum('album-seed', 'Halcyon Grid')
  await putAlbum('album-same', 'Halcyon Grid')
  await putAlbum('album-a', 'Ochre Tide')
  for (const n of [2, 3, 4]) await putAlbum(`album-a${n}`, 'Ochre Tide')
  await putAlbum('album-b', 'Pale Engine')
  await putAlbum('album-c', 'Velvet Static', { inLibrary: false })
  await putAlbum('album-d', 'Marrow Choir')
  await putAlbum('album-hidden', 'Glass Quartet', { hidden: true })
  await putAlbum('album-press', 'Dusk Choir')
  await putAlbum('album-lone', 'Lantern Field')
  await putAlbum('album-extra', 'Copper Wells')
  for (const n of [1, 2, 3]) await putAlbum(`comp-${n}`, 'Various Artists')

  // Two editions of one list: five of six albums shared.
  await putList('list-best-a', [
    'album-seed',
    'album-a',
    'album-b',
    'album-c',
    'album-same',
    'album-hidden',
  ])
  await putList('list-best-b', [
    'album-seed',
    'album-a',
    'album-b',
    'album-c',
    'album-same',
    'album-d',
  ])
  await putList('list-mixed', ['album-seed', 'album-d', 'comp-1', 'album-a'])
  // A compilation line: every album credited to Various Artists still counts.
  await putList('list-compilation', ['comp-1', 'comp-2', 'comp-3'])
  // Four of five albums by one artist.
  await putList('list-one-artist', [
    'album-a',
    'album-a2',
    'album-a3',
    'album-a4',
    'album-seed',
  ])
  await putList('list-one-member', ['album-lone'])
  await fixture.insert(schema.musicBrainzSeries).values({
    id: seriesId,
    name: 'Fixture Pressing Line',
    type: 'Release series',
    typeId: '00000000-0000-4000-8000-000000000072',
    entityType: 'release',
    ordering: 'automatic',
    disambiguation: '',
    aliases: [],
    revision: '1',
    snapshotDate: '2026-11-28',
  })
  await putList('list-series', ['album-seed', 'album-press', 'album-lone'], {
    catalog: { provider: 'musicbrainz', externalId: seriesId },
  })
  // Not an album collection.
  await putList('playlist-spotify', ['album-seed', 'album-lone'], {
    kind: 'playlist',
  })
})

afterAll(async () => {
  await pool.end()
  await admin.query(`drop database if exists "${database}"`)
  await admin.end()
})

describe('similar albums from shared lists', () => {
  it('weighs each album collection, leaves out series, one-artist and one-album lists, and joins editions', async () => {
    expect(await listPass()).toEqual({
      lists: 7,
      counted: 4,
      excluded: { 'release-series': 1, 'one-artist': 1, 'one-member': 1 },
      families: 1,
      listsInFamilies: 2,
      inserted: 7,
      updated: 0,
      deleted: 0,
    })
    const rows = await fixture
      .select({
        playlistId: schema.collectionSimilarityList.playlistId,
        memberCount: schema.collectionSimilarityList.memberCount,
        topCreditShare: schema.collectionSimilarityList.topCreditShare,
        familyId: schema.collectionSimilarityList.familyId,
        weight: schema.collectionSimilarityList.weight,
        excluded: schema.collectionSimilarityList.excluded,
      })
      .from(schema.collectionSimilarityList)
      .orderBy(schema.collectionSimilarityList.playlistId)
    expect(rows).toEqual([
      {
        playlistId: 'list-best-a',
        memberCount: 6,
        topCreditShare: 2 / 6,
        familyId: 'list-best-a',
        weight: family,
        excluded: null,
      },
      {
        playlistId: 'list-best-b',
        memberCount: 6,
        topCreditShare: 2 / 6,
        familyId: 'list-best-a',
        weight: family,
        excluded: null,
      },
      {
        playlistId: 'list-compilation',
        memberCount: 3,
        topCreditShare: 0,
        familyId: 'list-compilation',
        weight: collectionListWeight(3),
        excluded: null,
      },
      {
        playlistId: 'list-mixed',
        memberCount: 4,
        topCreditShare: 0.25,
        familyId: 'list-mixed',
        weight: mixed,
        excluded: null,
      },
      {
        playlistId: 'list-one-artist',
        memberCount: 5,
        topCreditShare: 0.8,
        familyId: 'list-one-artist',
        weight: collectionListWeight(5),
        excluded: 'one-artist',
      },
      {
        playlistId: 'list-one-member',
        memberCount: 1,
        topCreditShare: 1,
        familyId: 'list-one-member',
        weight: 1,
        excluded: 'one-member',
      },
      {
        playlistId: 'list-series',
        memberCount: 3,
        topCreditShare: 1 / 3,
        familyId: 'list-series',
        weight: collectionListWeight(3),
        excluded: 'release-series',
      },
    ])
  })

  it('writes nothing when the pass runs again', async () => {
    const before = await latestRunAt()
    expect(before).not.toBeNull()
    expect(await listPass()).toMatchObject({
      inserted: 0,
      updated: 0,
      deleted: 0,
    })
    expect(await latestRunAt()).toBe(before)
  })

  it('combines collections across a playlist, excluding every member and counting each family once', async () => {
    await fixture.insert(schema.libraryPlaylist).values([
      { id: 'saved', library: 'albums', type: 'playlist', name: 'Saved' },
      {
        id: 'smart',
        library: 'albums',
        type: 'smart',
        name: 'Smart',
        view: {
          q: 'Fixture',
          sortBy: 'title',
          direction: 'asc',
          limitResults: '1',
        },
      },
    ])
    await fixture.insert(schema.libraryPlaylistEntry).values(
      ['album-seed', 'album-a', 'album-seed', 'comp-1'].map(
        (mediaItemId, position) => ({
          id: 'saved-' + position,
          mediaItemId,
          playlistId: 'saved',
          position,
          batchId: 'batch',
        }),
      ),
    )
    const jobs = await jobCount()
    const read = async (path: string) => {
      const response = await app.request(
        '/api/v1/playlist-explore/library-playlist/' + path,
      )
      expect(response.status).toBe(200)
      return z
        .object({ data: PlaylistAlbumsSchema })
        .parse(await response.json()).data
    }
    const result = await read('saved/albums')
    if (result.source !== 'lists') throw new Error('Expected lists')
    const ids = result.items.map((item) => item.id)
    expect(ids).toContain('comp-2')
    for (const id of ['album-seed', 'album-a', 'album-hidden', 'comp-1'])
      expect(ids).not.toContain(id)
    const d = result.items.find((item) => item.id === 'album-d')
    expect(d?.shared).toBeCloseTo(family + mixed, 12)
    expect(d?.listCount).toBe(2)
    const b = result.items.find((item) => item.id === 'album-b')
    expect(b?.shared).toBeCloseTo(family, 12)
    expect(b?.lists.filter((list) => list.counted)).toHaveLength(1)
    const lists = await app.request(
      '/api/v1/playlist-explore/library-playlist/saved/lists',
    )
    expect(
      z.object({ data: PlaylistListsPageSchema }).parse(await lists.json()).data
        .items[0],
    ).toMatchObject({ id: 'list-mixed', shared: 3 })
    const smart = await read('smart/albums')
    if (smart.source !== 'lists') throw new Error('Expected smart lists')
    expect(smart.items.map((item) => item.id)).toContain('album-seed')
    expect(smart.items.map((item) => item.id)).not.toContain('album-a')
    const suggestion = (tidalId: string) => ({
      title: 'Suggestion ' + tidalId,
      tidalId,
      artists: ['Synthetic'],
      code: null,
      releaseDate: null,
      durationSec: null,
      version: null,
      url: 'https://tidal.com/browse/album/' + tidalId,
    })
    await fixture.insert(schema.tidalSimilar).values([
      {
        mediaItemId: 'album-seed',
        kind: 'album',
        readAt: new Date(),
        items: [suggestion('1'), suggestion('2'), suggestion('2')],
      },
      {
        mediaItemId: 'album-a',
        kind: 'album',
        readAt: new Date(),
        items: [
          suggestion('2'),
          { ...suggestion('3'), catalogMediaItemId: 'comp-1' },
        ],
      },
      { mediaItemId: 'comp-1', kind: 'album', readAt: new Date(), items: [] },
    ])
    const tidal = await read('saved/albums?source=tidal')
    expect(tidal).toMatchObject({
      source: 'tidal',
      read: 3,
      albums: 3,
      items: [
        {
          item: { tidalId: '2' },
          links: 2,
          evidence: [
            { id: 'album-a', position: 1 },
            { id: 'album-seed', position: 2 },
          ],
        },
        { item: { tidalId: '1' }, links: 1 },
      ],
    })
    expect(await jobCount()).toBe(jobs)
  })

  it('ranks and stores the album’s similar albums with their shared lists and calculation', async () => {
    const result = await similarData('album-seed', 'POST')
    expect(result).toMatchObject({
      itemId: 'album-seed',
      lists: 2,
      stale: false,
      job: { status: 'succeeded' },
    })
    expect(result.computedAt).not.toBeNull()
    // album-same has the seed's artist credit; album-hidden is hidden;
    // series, one-artist and Spotify playlist members are not followed.
    expect(result.items.map((item) => item.id)).toEqual([
      'album-d',
      'album-a',
      'album-b',
      'album-c',
      'comp-1',
    ])
    const [d, a, b, c, compilation] = result.items
    expect(a).toMatchObject({
      title: 'Fixture album-a',
      artists: ['Ochre Tide'],
      inLibrary: true,
      spotifyId: null,
    })
    expect(a?.shared).toBeCloseTo(family + mixed, 12)
    expect(a?.norm).toBeCloseTo(family + mixed, 12)
    expect(a?.score).toBeCloseTo(Math.sqrt(family + mixed), 12)
    expect(a?.listCount).toBe(3)
    expect(d?.score).toBeCloseTo(Math.sqrt(family + mixed), 12)
    expect(a?.lists).toEqual([
      {
        collectionId: 'list-mixed',
        name: 'Fixture list-mixed',
        provider: null,
        memberCount: 4,
        weight: mixed,
        counted: true,
      },
      {
        collectionId: 'list-best-a',
        name: 'Fixture list-best-a',
        provider: null,
        memberCount: 6,
        weight: family,
        counted: true,
      },
      {
        collectionId: 'list-best-b',
        name: 'Fixture list-best-b',
        provider: null,
        memberCount: 6,
        weight: family,
        counted: false,
      },
    ])
    expect(b?.score).toBeCloseTo(Math.sqrt(family), 12)
    expect(c).toMatchObject({ inLibrary: false })
    expect(c?.score).toBeCloseTo(Math.sqrt(family), 12)
    expect(compilation?.score).toBeCloseTo(
      mixed / Math.sqrt(mixed + collectionListWeight(3)),
      12,
    )
    const [stored] = await fixture
      .select()
      .from(schema.collectionSimilar)
      .where(eq(schema.collectionSimilar.mediaItemId, 'album-seed'))
    expect(stored?.scrapeJobId).toBe(result.job?.jobId)
  })

  it('reads the stored ranking without a job', async () => {
    const jobs = await jobCount()
    const result = await similarData('album-seed')
    expect(await jobCount()).toBe(jobs)
    expect(result).toMatchObject({ lists: 2, stale: false })
    expect(result.items.map((item) => item.id)).toEqual([
      'album-d',
      'album-a',
      'album-b',
      'album-c',
      'comp-1',
    ])
  })

  it('adds a suggestion outside the library through the catalog add route', async () => {
    const response = await app.request('/api/v1/catalog/media/album-c/add', {
      method: 'POST',
      headers: { origin },
    })
    expect(response.status).toBe(200)
    expect(
      z
        .object({ data: ManualMediaAddResultSchema })
        .parse(await response.json()).data,
    ).toEqual({ mediaItemId: 'album-c', created: true })
    const result = await similarData('album-seed')
    expect(result.items.find((item) => item.id === 'album-c')).toMatchObject({
      inLibrary: true,
    })
  })

  it('flags the stored ranking stale after a list pass changes a weight', async () => {
    await fixture.insert(schema.playlistItem).values({
      playlistId: 'list-mixed',
      mediaItemId: 'album-extra',
      position: 4,
    })
    const before = await latestRunAt()
    expect(await listPass()).toMatchObject({
      inserted: 0,
      updated: 1,
      deleted: 0,
    })
    expect(await latestRunAt()).not.toBe(before)
    const result = await similarData('album-seed')
    expect(result.stale).toBe(true)
    expect(result.items).toHaveLength(5)
    const ranked = await similarData('album-seed', 'POST')
    expect(ranked.stale).toBe(false)
    expect(ranked.items.map((item) => item.id)).toContain('album-extra')
  })

  it('answers an album on no counted list without a job', async () => {
    const jobs = await jobCount()
    expect(await similarData('album-lone', 'POST')).toEqual({
      itemId: 'album-lone',
      lists: 0,
      computedAt: null,
      stale: false,
      job: null,
      items: [],
    })
    expect(await jobCount()).toBe(jobs)
  })

  it('follows only the lists the album is on, not the rest of their family', async () => {
    await putAlbum('fam-seed', 'Cinder Atlas')
    await putAlbum('fam-a', 'Harbour Lights')
    await putAlbum('fam-b', 'Quiet Meridian')
    await putAlbum('fam-c', 'Static Orchard')
    await putAlbum('fam-d', 'Northern Kiln')
    // Jaccard 3/5: one family, and the seed is on only the first.
    await putList('list-fam-1', ['fam-seed', 'fam-a', 'fam-b', 'fam-c'])
    await putList('list-fam-2', ['fam-a', 'fam-b', 'fam-c', 'fam-d'])
    expect(await listPass()).toMatchObject({ inserted: 2, deleted: 0 })
    const rows = await fixture
      .select({
        playlistId: schema.collectionSimilarityList.playlistId,
        familyId: schema.collectionSimilarityList.familyId,
      })
      .from(schema.collectionSimilarityList)
      .where(eq(schema.collectionSimilarityList.familyId, 'list-fam-1'))
      .orderBy(schema.collectionSimilarityList.playlistId)
    expect(rows).toEqual([
      { playlistId: 'list-fam-1', familyId: 'list-fam-1' },
      { playlistId: 'list-fam-2', familyId: 'list-fam-1' },
    ])
    const result = await similarData('fam-seed', 'POST')
    expect(result).toMatchObject({ lists: 1, stale: false })
    expect(result.items.map((item) => item.id).sort()).toEqual([
      'fam-a',
      'fam-b',
      'fam-c',
    ])
    for (const item of result.items) {
      expect(item.listCount).toBe(1)
      expect(item.lists).toEqual([
        {
          collectionId: 'list-fam-1',
          name: 'Fixture list-fam-1',
          provider: null,
          memberCount: 4,
          weight: collectionListWeight(4),
          counted: true,
        },
      ])
    }
  })

  it('flags the stored ranking stale when a list it used is deleted', async () => {
    await putAlbum('gone-seed', 'Amber Relay')
    await putAlbum('gone-a', 'Hollow Pier')
    await putAlbum('gone-b', 'Signal Moss')
    await putAlbum('gone-c', 'Tin Lantern')
    await putAlbum('gone-d', 'Wren Circuit')
    await putList('list-keep', ['gone-seed', 'gone-a', 'gone-b'])
    await putList('list-gone', ['gone-seed', 'gone-c', 'gone-d'])
    expect(await listPass()).toMatchObject({ inserted: 2, deleted: 0 })
    const ranked = await similarData('gone-seed', 'POST')
    expect(ranked).toMatchObject({ lists: 2, stale: false })
    expect(ranked.items.map((item) => item.id)).toContain('gone-c')
    const before = await latestRunAt()
    await fixture
      .delete(schema.playlist)
      .where(eq(schema.playlist.id, 'list-gone'))
    expect(await latestRunAt()).toBe(before)
    const result = await similarData('gone-seed')
    expect(result.stale).toBe(true)
    const fresh = await similarData('gone-seed', 'POST')
    expect(fresh).toMatchObject({ lists: 1, stale: false })
    expect(fresh.items.map((item) => item.id).sort()).toEqual([
      'gone-a',
      'gone-b',
    ])
  })

  it('keeps the 20 heaviest lists a suggestion shares and counts them all', async () => {
    await putAlbum('cap-seed', 'Slate Harbour')
    await putAlbum('cap-a', 'Gilded Fern')
    // 25 lists of equal weight, none an edition of another: the seed, cap-a
    // and two albums of their own.
    const ids = Array.from(
      { length: 25 },
      (_, index) => `list-cap-${String(index).padStart(2, '0')}`,
    )
    for (const [index, id] of ids.entries()) {
      const own = [`cap-${index}-1`, `cap-${index}-2`]
      for (const album of own) await putAlbum(album, `Artist ${album}`)
      await putList(id, ['cap-seed', 'cap-a', ...own])
    }
    expect(await listPass()).toMatchObject({ inserted: 25, deleted: 0 })
    await similarData('cap-seed', 'POST')
    const result = await similarData('cap-seed')
    expect(result).toMatchObject({ lists: 25, stale: false })
    const [top] = result.items
    const weight = collectionListWeight(4)
    expect(top?.id).toBe('cap-a')
    expect(top?.listCount).toBe(25)
    expect(top?.shared).toBeCloseTo(25 * weight, 12)
    expect(top?.score).toBeCloseTo((25 * weight) / Math.sqrt(25 * weight), 12)
    expect(top?.lists.map((list) => list.collectionId)).toEqual(
      ids.slice(0, 20),
    )
  })

  it.each([
    { state: 'halted', halted: true, cooldownUntil: null },
    {
      state: 'cooling down',
      halted: false,
      cooldownUntil: new Date(Date.now() + 3600000),
    },
  ])(
    'ranks and runs the list pass while MusicBrainz is $state',
    async ({ halted, cooldownUntil }) => {
      await fixture.insert(schema.providerRequestState).values({
        provider: 'musicbrainz',
        halted,
        cooldownUntil,
      })
      try {
        await listPass()
        const result = await similarData('album-seed', 'POST')
        expect(result.job).toMatchObject({ status: 'succeeded' })
        expect(result.items.length).toBeGreaterThan(0)
      } finally {
        await fixture
          .delete(schema.providerRequestState)
          .where(eq(schema.providerRequestState.provider, 'musicbrainz'))
      }
    },
  )

  it('answers 404 for a missing album', async () => {
    expect((await similar('album-missing')).status).toBe(404)
    expect((await similar('album-missing', 'POST')).status).toBe(404)
  })
})
