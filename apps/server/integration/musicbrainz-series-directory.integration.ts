import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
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
import { withAlbumCatalogue } from '@/services/album-catalogue'
import {
  readPinnedSeriesMemberCount,
  readPinnedSeriesMembers,
} from '@/services/pinned-series-members'
import { readSeriesRankMatches } from '@/services/musicbrainz-series-rank-matches'
import type { z } from 'zod'
import type { SeriesMemberRosterPageSchema } from '@repo/schemas/musicbrainz-series-directory'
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
vi.mock('@/services/musicbrainz-series-rank-matches', async (load) => ({
  ...(await load<
    typeof import('@/services/musicbrainz-series-rank-matches')
  >()),
  readSeriesRankMatches: vi.fn(async () => new Map()),
}))
const directoryRevision = 'f'.repeat(40)
const snapshotDate = '2026-01-01'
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
      revision: directoryRevision,
      snapshotDate,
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

type Roster = z.infer<typeof SeriesMemberRosterPageSchema>
function rosterPack(
  roster: Roster,
  options: { complete?: boolean; revision?: string; missing?: boolean } = {},
) {
  const key = `series:${roster.seriesId}:${roster.page}`
  const hash = createHash('sha256').update(key).digest('hex')
  const compressed = gzipSync(JSON.stringify(roster))
  const index = Buffer.from(`${hash}\t0\t${compressed.length}\n`)
  const packHash = 'a'.repeat(64)
  const pack = Buffer.concat([index, compressed])
  const manifest = Buffer.from(
    JSON.stringify({
      format: 1,
      complete: options.complete ?? true,
      lane: 'series-members',
      snapshotDate,
      revision:
        options.revision ??
        `core-series-members-${snapshotDate}-${directoryRevision.slice(0, 12)}-v2`,
      shards: options.missing
        ? {}
        : {
            [hash.slice(0, 3)]: [
              packHash,
              0,
              index.length,
              index.length,
              compressed.length,
            ],
          },
    }),
  )
  return vi.fn<Parameters<typeof withAlbumCatalogue>[0]>(
    async (key, _limit, range) => {
      if (key === 'series-members/current.json') return manifest
      if (key !== `series-members/packs/${packHash}` || !range) return null
      return pack.subarray(range.offset, range.offset + range.length)
    },
  )
}

it('returns the pinned source ranks, credits and entities even when their app matches are open', async () => {
  const collectionId = 'fixture-roster-collection'
  const existingGroup = randomUUID()
  const rejectedGroup = randomUUID()
  const outsideGroup = randomUUID()
  const releaseId = randomUUID()
  const members: Pick<
    Roster['members'][number],
    'entityType' | 'id' | 'number'
  >[] = [
    { entityType: 'release_group', id: existingGroup, number: '2a' },
    { entityType: 'release_group', id: rejectedGroup, number: '3' },
    { entityType: 'release_group', id: outsideGroup, number: '04' },
    { entityType: 'release', id: releaseId, number: null },
    { entityType: 'recording', id: randomUUID(), number: null },
    { entityType: 'artist', id: randomUUID(), number: null },
    { entityType: 'work', id: randomUUID(), number: null },
    { entityType: 'event', id: randomUUID(), number: null },
    { entityType: 'series', id: child, number: null },
  ]
  const rows: Roster['members'] = members.map((row, index) => ({
    ...row,
    relationId: index + 1,
    sourceOrder: index + 1,
    title: `Synthetic title ${index + 1}`,
    artist: index < 5 ? 'Original credit feat. Guest' : null,
    ended: index === 8,
  }))
  await client.insert(schema.playlist).values({
    id: collectionId,
    name: 'Roster collection',
    kind: 'collection',
    catalogProvider: 'musicbrainz',
    catalogExternalId: child,
  })
  const albums = [
    {
      id: 'correct-album',
      groupId: existingGroup,
      saved: true,
      verified: true,
    },
    {
      id: 'rejected-album',
      groupId: rejectedGroup,
      saved: true,
      verified: false,
    },
    {
      id: 'nonmember-album',
      groupId: outsideGroup,
      saved: false,
      verified: true,
    },
    {
      id: 'wrong-namespace-album',
      groupId: outsideGroup,
      saved: true,
      verified: true,
    },
  ]
  await client
    .insert(schema.mediaItem)
    .values(
      albums.map(({ id }) => ({ id, title: id, slug: id, mediaType: 'album' })),
    )
  await client
    .insert(schema.album)
    .values(albums.map(({ id }) => ({ mediaItemId: id })))
  await client
    .insert(schema.playlistItem)
    .values(
      albums
        .filter(({ saved }) => saved)
        .map(({ id }) => ({ playlistId: collectionId, mediaItemId: id })),
    )
  await client.insert(schema.providerReference).values(
    albums.map(({ id, groupId, verified }) => ({
      id: 'ref-' + id,
      mediaItemId: id,
      provider: 'musicbrainz',
      referenceType:
        id === 'wrong-namespace-album' ? 'release' : 'release-group',
      externalId: ' ' + groupId.toUpperCase() + ' ',
      metadata: { verified },
    })),
  )
  const roster = {
    seriesId: child,
    total: rows.length,
    page: 1,
    pageSize: 50,
    members: rows,
  } satisfies Roster
  const read = rosterPack(roster)
  await expect(
    withAlbumCatalogue(read, () => readPinnedSeriesMemberCount(child)),
  ).resolves.toEqual({ total: rows.length })
  expect(readSeriesRankMatches).not.toHaveBeenCalled()
  read.mockClear()
  const result = await withAlbumCatalogue(read, () =>
    readPinnedSeriesMembers(child, 1),
  )
  expect(read).toHaveBeenCalledTimes(3)
  expect(result.total).toBe(9)
  expect(result.members).toEqual(
    rows.map((row, index) => ({
      ...row,
      matchId: null,
      savedAlbumId: index === 0 ? 'correct-album' : null,
    })),
  )
  expect(vi.mocked(readSeriesRankMatches).mock.lastCall).toEqual([
    child,
    [rows[1], rows[2]],
    1,
    collectionId,
  ])
  expect(await client.select().from(schema.mediaItem)).toHaveLength(
    albums.length,
  )
  await client.insert(schema.providerCurrentState).values({
    id: 'conflicting-album-source',
    mediaItemId: 'correct-album',
    provider: 'musicbrainz',
    status: 'ready',
    checksum: 'conflicting-album-source',
    payload: { releaseGroup: { id: outsideGroup } },
  })
  expect(
    (await withAlbumCatalogue(read, () => readPinnedSeriesMembers(child, 1)))
      .members[0]?.savedAlbumId,
  ).toBeNull()
  await client.delete(schema.providerCurrentState)
  await client.insert(schema.musicBrainzCoreMatch).values({
    id: 'conflicting-manual-core',
    mediaItemId: 'correct-album',
    status: 'manual',
    evidence: {
      revision: directoryRevision,
      snapshotDate,
      matchedBy: 'manual',
      identities: [
        {
          provider: 'musicbrainz',
          referenceType: 'release-group',
          externalId: outsideGroup,
        },
      ],
    },
  })
  expect(
    (await withAlbumCatalogue(read, () => readPinnedSeriesMembers(child, 1)))
      .members[0]?.savedAlbumId,
  ).toBeNull()
})

it('distinguishes a published empty roster from an unavailable or mismatched pack', async () => {
  const empty = {
    seriesId: award,
    total: 0,
    page: 1,
    pageSize: 50,
    members: [],
  } satisfies Roster
  await expect(
    withAlbumCatalogue(rosterPack(empty), () =>
      readPinnedSeriesMembers(award, 1),
    ),
  ).resolves.toMatchObject({ total: 0, members: [] })
  for (const options of [{ complete: false }, { missing: true }])
    await expect(
      withAlbumCatalogue(rosterPack(empty, options), () =>
        readPinnedSeriesMembers(award, 1),
      ),
    ).rejects.toMatchObject({ status: 503 })
  await expect(
    withAlbumCatalogue(rosterPack(empty, { revision: 'fixture-drift' }), () =>
      readPinnedSeriesMembers(award, 1),
    ),
  ).rejects.toMatchObject({ status: 409 })
})
