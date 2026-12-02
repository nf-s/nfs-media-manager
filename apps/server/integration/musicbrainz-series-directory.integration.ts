import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import app from '@/app'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import {
  browseMusicBrainzSeries,
  getMusicBrainzSeries,
} from '@/services/musicbrainz-series-directory'
import { withAlbumCatalogue } from '@/services/album-catalogue'
import {
  AlbumCollectionBrowseQuerySchema,
  AlbumCollectionQuerySchema,
} from '@repo/schemas/album-collections'
import {
  listAlbumCollectionBrowsePage,
  countAlbumCollections,
  getAlbumCollection,
} from '@/services/collections'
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
const logQuery = vi.fn<(query: string, params: unknown[]) => void>()
const client = drizzle(pool, { schema, logger: { logQuery } })
const session = vi.hoisted(() => vi.fn())
vi.mock('@/env', async (load) => {
  const { env } = await load<typeof import('@/env')>()
  return {
    env: {
      ...env,
      OWNER_EMAIL: 'fixture@example.invalid',
      OWNER_USER_ID: undefined,
    },
  }
})
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: session } } }))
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
  return seriesRecords([[key, roster]], options)
}

function seriesRecords(
  records: [string, unknown][],
  options: { complete?: boolean; revision?: string; missing?: boolean } = {},
) {
  const shards: Record<string, (string | number)[]> = {}
  const packs = new Map<string, Buffer>()
  const buckets = new Map<string, { hash: string; bytes: Buffer }[]>()
  for (const [key, value] of records) {
    const hash = createHash('sha256').update(key).digest('hex')
    const shard = hash.slice(0, 3)
    buckets.set(shard, [
      ...(buckets.get(shard) ?? []),
      { hash, bytes: gzipSync(JSON.stringify(value)) },
    ])
  }
  for (const [shard, entries] of buckets) {
    const rows = entries.sort((a, b) => a.hash.localeCompare(b.hash))
    let offset = 0
    const index = Buffer.from(
      rows
        .map(({ hash, bytes }) => {
          const line = `${hash}\t${offset}\t${bytes.length}\n`
          offset += bytes.length
          return line
        })
        .join(''),
    )
    const pack = Buffer.concat([index, ...rows.map((entry) => entry.bytes)])
    const digest = createHash('sha256').update(pack).digest('hex')
    packs.set('series-members/packs/' + digest, pack)
    shards[shard] = [digest, 0, index.length, index.length, offset]
  }
  const manifest = Buffer.from(
    JSON.stringify({
      format: 1,
      complete: options.complete ?? true,
      lane: 'series-members',
      snapshotDate,
      revision:
        options.revision ??
        `core-series-members-${snapshotDate}-${directoryRevision.slice(0, 12)}-v2`,
      shards: options.missing ? {} : shards,
    }),
  )
  return vi.fn<Parameters<typeof withAlbumCatalogue>[0]>(
    async (key, _limit, range) => {
      if (key === 'series-members/current.json') return manifest
      if (!range) return null
      return (
        packs.get(key)?.subarray(range.offset, range.offset + range.length) ??
        null
      )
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

it('serves the pinned album roster in the saved collection without changing library records', async () => {
  const collectionId = 'saved-series-fixture'
  const seriesId = randomUUID()
  const verifiedAlbum = 'roster-owned-fixture'
  const shadowAlbum = 'roster-shadow-fixture'
  const releaseDate = new Date('2022-04-05T00:00:00.000Z')
  const members: Roster['members'] = [
    {
      title: 'White Harbor',
      artist: 'Chamber Choir feat. Guest',
      number: '2a',
    },
    { title: 'A Quiet Room', artist: 'Glass Quartet', number: null },
    { title: 'Paper Moon', artist: 'North Quartet', number: '40' },
  ].map((row, index) => ({
    ...row,
    id: randomUUID(),
    entityType: 'release_group',
    relationId: index + 1,
    sourceOrder: index,
    ended: false,
  }))
  await client.insert(schema.musicBrainzSeries).values({
    id: seriesId,
    name: 'Fixture album series',
    type: 'Release group series',
    typeId: randomUUID(),
    entityType: 'release_group',
    ordering: 'Manual',
    disambiguation: '',
    aliases: [],
    revision: directoryRevision,
    snapshotDate,
  })
  await client.insert(schema.playlist).values([
    {
      id: collectionId,
      name: 'Fixture album series',
      kind: 'collection',
      catalogProvider: 'musicbrainz',
      catalogExternalId: seriesId,
      checkedAt: new Date(),
    },
    {
      id: 'wrong-provider-fixture',
      name: 'Fixture list',
      kind: 'collection',
      catalogProvider: 'discogs',
      catalogExternalId: seriesId,
    },
    {
      id: 'not-album-fixture',
      name: 'Fixture series collection',
      kind: 'collection',
      catalogProvider: 'musicbrainz',
      catalogExternalId: award,
      checkedAt: new Date(),
    },
  ])
  await client.insert(schema.mediaItem).values(
    [verifiedAlbum, shadowAlbum].map((id) => ({
      id,
      slug: id,
      title: `Local title for ${id}`,
      mediaType: 'album',
      inLibrary: id === verifiedAlbum,
      artworkUrl: 'https://example.invalid/artwork.jpg',
      releaseDate,
      sourceLabel: 'Fixture import',
    })),
  )
  await client.insert(schema.album).values(
    [verifiedAlbum, shadowAlbum].map((mediaItemId) => ({
      mediaItemId,
      durationSec: 2400,
    })),
  )
  await client.insert(schema.playlistItem).values({
    playlistId: collectionId,
    mediaItemId: verifiedAlbum,
    position: 10,
  })
  const first = members[0]
  const shadow = members[2]
  if (!first || !shadow) throw new Error('Expected fixture ranks')
  await client.insert(schema.providerReference).values(
    [
      { albumId: verifiedAlbum, groupId: first.id },
      { albumId: shadowAlbum, groupId: shadow.id },
    ].map(({ albumId, groupId }) => ({
      id: randomUUID(),
      mediaItemId: albumId,
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId: groupId,
      metadata: { verified: true },
    })),
  )
  await client.insert(schema.catalogObservation).values({
    id: randomUUID(),
    mediaItemId: shadowAlbum,
    targetKind: 'album',
    targetId: shadowAlbum,
    provider: 'musicbrainz-core',
    operation: 'musicbrainz-core-series-import',
  })

  const roster: Roster = {
    seriesId,
    total: members.length,
    page: 1,
    pageSize: 50,
    members,
  }
  const read = rosterPack(roster)
  const get = (query = '', id = collectionId) =>
    withAlbumCatalogue(read, () =>
      app.request(`/api/v1/album-collections/${id}/series-members${query}`),
    )
  session.mockResolvedValue(null)
  expect((await get()).status).toBe(401)
  expect(read).not.toHaveBeenCalled()
  session.mockResolvedValue({
    user: { id: 'owner', email: 'fixture@example.invalid', role: 'admin' },
    session: { id: 'session', userId: 'owner' },
  })
  for (const id of ['missing', 'wrong-provider-fixture', 'not-album-fixture'])
    expect((await get('', id)).status).toBe(404)
  expect((await get('?page=0')).status).toBe(422)
  expect(read).not.toHaveBeenCalled()

  const { readSeriesRankMatches: resolve } = await vi.importActual<
    typeof import('@/services/musicbrainz-series-rank-matches')
  >('@/services/musicbrainz-series-rank-matches')
  const currentAlbums = await client.$count(schema.mediaItem)
  const currentMemberships = await client.$count(schema.playlistItem)
  const currentReferences = await client.$count(schema.providerReference)
  const currentObservations = await client.$count(schema.catalogObservation)
  await vi
    .mocked(readSeriesRankMatches)
    .withImplementation(resolve, async () => {
      const response = await get()
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        data: {
          page: 1,
          pageSize: 50,
          total: 3,
          sourceTotal: 3,
          items: [
            {
              position: 1,
              title: first.title,
              artists: [first.artist],
              artworkUrl: 'https://example.invalid/artwork.jpg',
              releaseDate: releaseDate.toISOString(),
              durationSec: 2400,
              source: 'Fixture import',
              seriesMember: {
                ...first,
                savedAlbumId: verifiedAlbum,
                matchId: null,
              },
            },
            {
              position: 2,
              title: 'A Quiet Room',
              artists: ['Glass Quartet'],
              durationSec: null,
              seriesMember: { number: null, savedAlbumId: null, matchId: null },
            },
            {
              position: 3,
              seriesMember: {
                ...shadow,
                savedAlbumId: shadowAlbum,
                matchId: expect.any(String),
                matchReason: expect.stringContaining('release-group ID'),
              },
            },
          ],
        },
      })
      const scopes = [
        ['?libraryScope=library', [1]],
        ['?libraryScope=outside', [2, 3]],
        [
          '?libraryScope=outside&discoverySources=musicbrainz-core-series-import&discoverySourceScope=selection',
          [3],
        ],
        [
          '?libraryScope=outside&discoverySources=musicbrainz-core-series-import&discoverySourceScope=selection&discoverySourceMode=exclude',
          [2],
        ],
        ['?q=feat.%20guest', [1]],
        ['?sortBy=title', [2, 3, 1]],
        ['?sortBy=sourceNumber&direction=asc', [3, 1, 2]],
        ['?sortBy=sourceNumber&direction=desc', [1, 3, 2]],
        ['?page=2', []],
      ] satisfies [string, number[]][]
      for (const [query, positions] of scopes)
        expect(await (await get(query)).json()).toMatchObject({
          data: {
            total: query === '?page=2' ? 3 : positions.length,
            sourceTotal: 3,
            items: positions.map((position) => ({ position })),
          },
        })
    })
  expect(await client.$count(schema.mediaItem)).toBe(currentAlbums)
  expect(await client.$count(schema.playlistItem)).toBe(currentMemberships)
  expect(await client.$count(schema.providerReference)).toBe(currentReferences)
  expect(await client.$count(schema.catalogObservation)).toBe(
    currentObservations,
  )

  const detail = await app.request(
    `/api/v1/album-collections/${collectionId}?includeSources=false`,
  )
  expect(await detail.json()).toMatchObject({
    data: { series: { id: seriesId, entityType: 'release_group' } },
  })
  for (const [options, status] of [
    [{ complete: false }, 503],
    [{ revision: 'fixture-drift' }, 409],
  ] satisfies [Parameters<typeof rosterPack>[1], number][])
    expect(
      (
        await withAlbumCatalogue(rosterPack(roster, options), () =>
          app.request(
            `/api/v1/album-collections/${collectionId}/series-members`,
          ),
        )
      ).status,
    ).toBe(status)
})

it('reads a pinned edition in both directions without creating a match or changing library membership', async () => {
  const albumId = 'exact-edition-owner'
  const edition = randomUUID()
  const group = randomUUID()
  const revision = `core-series-members-${snapshotDate}-${directoryRevision.slice(0, 12)}-v4`
  const member = {
    entityType: 'release',
    groupId: group,
    id: edition,
    number: '11.5',
    sourcePosition: 1,
    title: 'Fixture edition',
    artist: 'Fixture credit',
    relationId: 411,
    sourceOrder: 9,
    ended: false,
    releaseDate: '1998-04',
    coverArtReleaseId: edition,
  }
  const relation = {
    seriesId: child,
    seriesName: 'Harbour',
    number: '11.5',
    sourcePosition: 1,
    sourceOrder: 9,
    ended: false,
    relationId: 411,
    rosterPage: 1,
  }
  const inverse = {
    entityType: 'release',
    id: edition,
    groupId: group,
    page: 1,
    pageSize: 50,
    total: 2,
    memberships: [
      relation,
      {
        ...relation,
        relationId: 413,
        number: '2013 winner',
        sourcePosition: 2,
      },
    ],
  }
  const read = seriesRecords(
    [
      [
        `series:${child}:1`,
        {
          seriesId: child,
          page: 1,
          pageSize: 50,
          total: 2,
          members: [
            member,
            {
              ...member,
              relationId: 413,
              number: '2013 winner',
              sourcePosition: 2,
            },
          ],
        },
      ],
      [`album-series:release:${edition}:1`, inverse],
      [
        `album-series:release_group:${group}:1`,
        {
          ...inverse,
          entityType: 'release_group',
          total: 1,
          id: group,
          memberships: [
            {
              ...relation,
              seriesId: award,
              seriesName: 'Lunar',
              relationId: 412,
            },
          ],
        },
      ],
    ],
    { revision },
  )
  session.mockResolvedValue({
    user: { id: 'owner', email: 'fixture@example.invalid', role: 'admin' },
    session: { id: 'session', userId: 'owner' },
  })
  const readAlbum = () =>
    withAlbumCatalogue(read, () =>
      app.request(
        `/api/v1/musicbrainz-core/series/${child}/members/411?page=1`,
      ),
    )
  const source = await readAlbum()
  expect(source.status).toBe(200)
  expect(await source.json()).toMatchObject({
    data: {
      member: { ...member, savedAlbumId: null },
      albumPin: { groupId: group, releaseId: edition, revision },
      artworkUrl: `https://coverartarchive.org/release/${edition}/front-500`,
    },
  })
  await client.insert(schema.mediaItem).values({
    id: albumId,
    slug: albumId,
    mediaType: 'album',
    title: 'Fixture edition',
    inLibrary: false,
  })
  await client.insert(schema.album).values({ mediaItemId: albumId })
  await client.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: albumId,
    provider: 'musicbrainz',
    referenceType: 'release',
    externalId: edition,
    isPrimary: true,
  })
  expect(await (await readAlbum()).json()).toMatchObject({
    data: { member: { savedAlbumId: albumId } },
  })
  const badges = () =>
    withAlbumCatalogue(read, () =>
      app.request(`/api/v1/albums/${albumId}/collection-memberships`),
    )
  expect(await (await badges()).json()).toMatchObject({
    data: {
      items: [
        {
          seriesId: child,
          evidence: [
            {
              entityType: 'release',
              entityId: edition,
              rank: '11.5',
              sourcePosition: 1,
              relationId: 411,
              revision,
            },
            {
              relationId: 413,
              rank: '2013 winner',
              sourcePosition: 2,
              sourceOrder: 9,
            },
          ],
        },
        {
          seriesId: award,
          evidence: [
            { entityType: 'release_group', entityId: group, relationId: 412 },
          ],
        },
      ],
      nextPage: null,
    },
  })
  await client.insert(schema.providerReferenceOverride).values({
    id: randomUUID(),
    mediaItemId: albumId,
    provider: 'musicbrainz',
    referenceType: 'release',
    externalId: randomUUID(),
  })
  expect(await (await badges()).json()).toMatchObject({ data: { items: [] } })
  expect(await (await readAlbum()).json()).toMatchObject({
    data: { member: { savedAlbumId: null } },
  })
  expect(
    await client.query.mediaItem.findFirst({
      where: (m, { eq }) => eq(m.id, albumId),
      columns: { inLibrary: true },
    }),
  ).toEqual({ inLibrary: false })
  expect(
    await client.query.playlistItem.findMany({
      where: (m, { eq }) => eq(m.mediaItemId, albumId),
    }),
  ).toEqual([])
})

it('includes individual release series in the saved collection roster', async () => {
  const seriesId = randomUUID()
  const collectionId = 'saved-release-series-fixture'
  await client.insert(schema.musicBrainzSeries).values({
    id: seriesId,
    name: 'Fixture release series',
    type: 'Release series',
    typeId: randomUUID(),
    entityType: 'release',
    ordering: 'Manual',
    disambiguation: '',
    aliases: [],
    revision: directoryRevision,
    snapshotDate,
  })
  await client.insert(schema.playlist).values({
    id: collectionId,
    name: 'Fixture release series',
    kind: 'collection',
    catalogProvider: 'musicbrainz',
    catalogExternalId: seriesId,
    checkedAt: new Date(),
  })
  const member = {
    id: randomUUID(),
    title: 'Harbor Bells',
    releaseDate: '1981-03',
    artist: 'Dusk Choir',
    number: '5b',
    entityType: 'release',
    relationId: 1,
    sourceOrder: 1,
    ended: false,
  } satisfies Roster['members'][number]
  const read = rosterPack({
    seriesId,
    total: 1,
    page: 1,
    pageSize: 50,
    members: [member],
  })
  session.mockResolvedValue({
    user: { id: 'owner', email: 'fixture@example.invalid', role: 'admin' },
    session: { id: 'session', userId: 'owner' },
  })
  const response = await withAlbumCatalogue(read, () =>
    app.request(`/api/v1/album-collections/${collectionId}/series-members`),
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    data: {
      items: [
        {
          title: member.title,
          partialReleaseDate: member.releaseDate,
          seriesMember: { ...member, savedAlbumId: null, matchId: null },
        },
      ],
    },
  })
})

it('pages approved source series and native collections together and opens typed members without importing', async () => {
  const prefix = 'Scoped catalogue fixture '
  const ids = Array.from({ length: 5 }, () => randomUUID())
  const kinds = ['release', 'release_group', 'work', 'artist', 'release_group']
  for (const [i, id] of ids.entries()) {
    const entityType = kinds[i] ?? 'release'
    await client.insert(schema.musicBrainzSeries).values({
      id,
      name: prefix + i,
      type: entityType + ' series',
      typeId: randomUUID(),
      entityType,
      ordering: 'Manual',
      disambiguation: '',
      aliases: [],
      revision: directoryRevision,
      snapshotDate,
    })
    await client.insert(schema.seriesCollectionScope).values({
      seriesId: id,
      entityType,
      eligible: i !== 3,
      reason: i === 3 ? 'Personal list' : 'Published series',
      mirrorCommit: directoryRevision,
      sourceCount: i + 1,
      ...(i === 2
        ? { importedAt: new Date(), importedRevision: 'fixture-v4' }
        : {}),
    })
  }
  const [release, group, work, excluded, saved] = ids
  if (!release || !group || !work || !excluded || !saved)
    throw Error('Incomplete fixture')
  const savedId = randomUUID()
  await client.insert(schema.playlist).values([
    {
      id: savedId,
      name: prefix + 4,
      kind: 'collection',
      catalogProvider: 'musicbrainz',
      catalogExternalId: saved,
      checkedAt: new Date(),
    },
    {
      id: randomUUID(),
      name: prefix + 3,
      kind: 'collection',
      catalogProvider: 'musicbrainz',
      catalogExternalId: excluded,
      checkedAt: new Date(),
      addedToLibrary: true,
    },
  ])
  const list = (params: Record<string, unknown>) =>
    AlbumCollectionBrowseQuerySchema.parse({
      libraryScope: 'all',
      q: prefix,
      ...params,
    })
  const first = await listAlbumCollectionBrowsePage(
    list({ sources: 'musicbrainz-core', size: 2 }),
  )
  expect(first).toMatchObject({
    totalCount: 4,
    hasMore: true,
    items: [
      {
        id: 'core-series:' + release,
        albumCount: 1,
        seriesImportState: 'available',
      },
      { id: 'core-series:' + group, albumCount: 2 },
    ],
  })
  expect(
    await listAlbumCollectionBrowsePage(list({ page: 2, size: 2 })),
  ).toMatchObject({
    items: [
      {
        id: 'core-series:' + work,
        series: { entityType: 'work' },
        seriesImportState: 'imported',
      },
      { id: savedId, albumCount: 5, seriesImportState: 'imported' },
    ],
  })
  expect(await countAlbumCollections(list({}))).toEqual({ totalCount: 4 })
  expect(
    (await listAlbumCollectionBrowsePage(list({ libraryScope: 'library' })))
      .items,
  ).toHaveLength(0)
  expect(
    (
      await listAlbumCollectionBrowsePage(
        list({
          libraryScope: 'outside',
          sortBy: 'albumCount',
          direction: 'desc',
        }),
      )
    ).items[0]?.id,
  ).toBe(savedId)
  expect(
    (await listAlbumCollectionBrowsePage(list({ sources: 'musicbrainz' })))
      .items,
  ).toHaveLength(0)
  expect(
    await getAlbumCollection(
      'core-series:' + release,
      AlbumCollectionQuerySchema.parse({}),
    ),
  ).toMatchObject({
    albumCount: 1,
    series: { id: release, entityType: 'release' },
    seriesImportState: 'available',
  })
  const records = Array.from({ length: 3 }, (_, i) => ({
    seriesId: work,
    relationId: 123 + i,
    ordinal: i + 1,
    entityType: 'work',
    entityId: randomUUID(),
    title: 'Work ' + i,
    linkOrder: 0,
    number: i === 2 ? null : '2024',
    ended: false,
  }))
  await client.insert(schema.typedSeriesMember).values(records)
  const typed = await readPinnedSeriesMembers(work, 1)
  expect(
    typed.members.map((m) => [m.number, m.sourcePosition, m.entityType]),
  ).toEqual([
    ['2024', 1, 'work'],
    ['2024', 2, 'work'],
    [null, 3, 'work'],
  ])
})

it('removes a typed series from Library when its stored artist gains a competing current owner', async () => {
  const seriesId = randomUUID()
  const externalId = randomUUID()
  const artistId = randomUUID()
  const albumId = randomUUID()
  const name = 'Typed artist ownership fixture'
  await client.insert(schema.musicBrainzSeries).values({
    id: seriesId,
    name,
    type: 'Artist series',
    typeId: randomUUID(),
    entityType: 'artist',
    ordering: 'Manual',
    disambiguation: '',
    aliases: [],
    revision: directoryRevision,
    snapshotDate,
  })
  await client.insert(schema.seriesCollectionScope).values({
    seriesId,
    entityType: 'artist',
    eligible: true,
    reason: 'Published series',
    mirrorCommit: directoryRevision,
    sourceCount: 1,
    importedAt: new Date(),
    importedRevision: 'typed-fixture-v4',
  })
  await client.insert(schema.artist).values({
    id: artistId,
    name: 'Fixture musician',
    catalogProvider: 'musicbrainz',
    catalogExternalId: externalId,
  })
  await client.insert(schema.mediaItem).values({
    id: albumId,
    slug: albumId,
    title: 'Owned album for artist fixture',
    mediaType: 'album',
    inLibrary: true,
  })
  await client.insert(schema.album).values({ mediaItemId: albumId })
  await client.insert(schema.mediaCredit).values({
    mediaItemId: albumId,
    artistId,
    role: 'artist',
  })
  await client.insert(schema.typedSeriesMember).values({
    seriesId,
    relationId: 437,
    ordinal: 1,
    entityType: 'artist',
    entityId: externalId,
    title: 'Fixture musician',
    linkOrder: 0,
    ended: false,
    localArtistId: artistId,
  })
  const collectionId = 'core-series:' + seriesId
  const browse = (libraryScope: 'library' | 'all' | 'outside') =>
    AlbumCollectionBrowseQuerySchema.parse({ q: name, libraryScope })
  expect(
    (await readPinnedSeriesMembers(seriesId, 1)).members[0]?.localArtistId,
  ).toBe(artistId)
  expect(
    (await listAlbumCollectionBrowsePage(browse('library'))).items,
  ).toMatchObject([{ id: collectionId, inLibrary: true, albumCount: 1 }])
  await client.insert(schema.artist).values({
    id: randomUUID(),
    name: 'Competing fixture musician',
    catalogProvider: 'lastfm',
    catalogExternalId: externalId,
  })
  expect(
    (await readPinnedSeriesMembers(seriesId, 1)).members[0]?.localArtistId,
  ).toBeUndefined()
  expect(await countAlbumCollections(browse('library'))).toEqual({
    totalCount: 0,
  })
  expect(
    (await listAlbumCollectionBrowsePage(browse('library'))).items,
  ).toEqual([])
  const scopes: ('all' | 'outside')[] = ['all', 'outside']
  for (const scope of scopes) {
    expect(
      (await listAlbumCollectionBrowsePage(browse(scope))).items,
    ).toMatchObject([{ id: collectionId, inLibrary: false, albumCount: 1 }])
  }
})

it('counts owned source occurrences, pending exact matches and occurrence-specific vetoes', async () => {
  const prefix = 'Scoped occurrence fixture '
  const packsRevision = `core-series-members-${snapshotDate}-${directoryRevision.slice(0, 12)}-v4`
  const repeated = randomUUID(),
    pending = randomUUID(),
    unrelated = randomUUID(),
    empty = randomUUID()
  const repeatedGroup = randomUUID(),
    pendingGroup = randomUUID(),
    unrelatedGroup = randomUUID()
  const repeatedAlbum = randomUUID(),
    pendingAlbum = randomUUID()
  const directCollection = randomUUID(),
    wrongCollection = randomUUID()
  const entries = [
    { id: repeated, group: repeatedGroup, count: 2 },
    { id: pending, group: pendingGroup, count: 1 },
    { id: unrelated, group: unrelatedGroup, count: 1 },
    { id: empty, group: null, count: 0 },
  ]
  await client.insert(schema.musicBrainzSeries).values(
    entries.map(({ id }, i) => ({
      id,
      name: prefix + i,
      type: 'Release group series',
      typeId: randomUUID(),
      entityType: 'release_group',
      ordering: 'Manual',
      disambiguation: '',
      aliases: [],
      revision: directoryRevision,
      snapshotDate,
    })),
  )
  await client.insert(schema.seriesCollectionScope).values(
    entries.map(({ id, count }) => ({
      seriesId: id,
      entityType: 'release_group',
      eligible: true,
      reason: 'Published series',
      mirrorCommit: directoryRevision,
      sourceCount: count,
      occurrenceRevision: packsRevision,
    })),
  )
  await client.insert(schema.seriesAlbumIdentity).values(
    [repeatedGroup, pendingGroup, unrelatedGroup].map((group) => ({
      mirrorCommit: directoryRevision,
      entityType: 'release_group',
      entityId: group,
      nativeAlbumId: 'native-' + group,
    })),
  )
  await client.insert(schema.seriesAlbumOccurrence).values(
    entries.flatMap(({ id, group, count }, i) =>
      group
        ? Array.from({ length: count }, (_, j) => ({
            seriesId: id,
            entityId: group,
            relationId: 100 + i * 10 + j,
            ordinal: j + 1,
          }))
        : [],
    ),
  )
  await client.insert(schema.mediaItem).values(
    [repeatedAlbum, pendingAlbum].map((id) => ({
      id,
      slug: id,
      title: 'A local album',
      mediaType: 'album',
      inLibrary: true,
    })),
  )
  await client
    .insert(schema.album)
    .values(
      [repeatedAlbum, pendingAlbum].map((mediaItemId) => ({ mediaItemId })),
    )
  await client.insert(schema.providerReference).values(
    [
      { mediaItemId: repeatedAlbum, externalId: repeatedGroup },
      { mediaItemId: pendingAlbum, externalId: pendingGroup },
    ].map((source) => ({
      id: randomUUID(),
      ...source,
      provider: 'musicbrainz',
      referenceType: 'release-group',
      metadata: { verified: true },
    })),
  )
  await client.insert(schema.playlist).values(
    [
      { id: directCollection, series: repeated, index: 0 },
      { id: wrongCollection, series: unrelated, index: 2 },
    ].map(({ id, series, index }) => ({
      id,
      name: prefix + index,
      kind: 'collection',
      catalogProvider: 'musicbrainz',
      catalogExternalId: series,
      checkedAt: new Date(),
    })),
  )
  await client.insert(schema.playlistItem).values([
    { playlistId: directCollection, mediaItemId: repeatedAlbum, position: 1 },
    { playlistId: wrongCollection, mediaItemId: pendingAlbum, position: 1 },
  ])
  const storedMembers = await client.$count(schema.playlistItem)
  const listing = (libraryScope: 'library' | 'outside' | 'all') =>
    AlbumCollectionBrowseQuerySchema.parse({
      q: prefix,
      libraryScope,
      sortBy: 'albumCount',
      direction: 'desc',
    })
  expect(
    (await listAlbumCollectionBrowsePage(listing('library'))).items.map(
      ({ id, albumCount, seriesImportState }) => [
        id,
        albumCount,
        seriesImportState,
      ],
    ),
  ).toEqual([
    [directCollection, 2, 'imported'],
    [`core-series:${pending}`, 1, 'available'],
  ])
  expect(await countAlbumCollections(listing('library'))).toEqual({
    totalCount: 2,
  })
  expect(
    (await listAlbumCollectionBrowsePage(listing('all'))).items.map(
      ({ id, inLibrary, albumCount }) => [id, inLibrary, albumCount],
    ),
  ).toEqual([
    [directCollection, true, 2],
    [`core-series:${pending}`, true, 1],
    [wrongCollection, false, 1],
    [`core-series:${empty}`, false, 0],
  ])
  const compact = await listAlbumCollectionBrowsePage({
    ...listing('all'),
    includeLibraryMembership: 'false',
    includeSources: 'true',
  })
  expect(
    compact.items.map(({ inLibrary, albumCount }) => [inLibrary, albumCount]),
  ).toEqual([
    [undefined, 2],
    [undefined, 1],
    [undefined, 1],
    [undefined, 0],
  ])
  expect(compact.items[0]?.sources).toContainEqual({
    id: 'musicbrainz-core',
    label: 'MusicBrainz Core',
  })
  const shadow = randomUUID()
  await client.insert(schema.mediaItem).values({
    id: shadow,
    slug: shadow,
    title: 'Outside-library reference fixture',
    mediaType: 'album',
    inLibrary: false,
  })
  await client.insert(schema.album).values({ mediaItemId: shadow })
  await pool.query(
    `insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
     select 'unrelated-reference-' || n, $1, 'musicbrainz', 'release-group', md5(n::text)
     from generate_series(1, 8000) n`,
    [shadow],
  )
  await pool.query('analyze provider_reference')
  session.mockResolvedValue({
    user: { id: 'owner', email: 'fixture@example.invalid', role: 'admin' },
    session: { id: 'session', userId: 'owner' },
  })
  const params = new URLSearchParams({
    q: prefix,
    sources: 'musicbrainz-core',
    libraryScope: 'library',
    sortBy: 'albumCount',
    direction: 'desc',
    size: '1',
    includeSources: 'true',
  })
  logQuery.mockClear()
  const firstPage = await app.request(
    `/api/v1/album-collections/browse-page?${params}`,
  )
  expect(firstPage.status).toBe(200)
  expect(await firstPage.json()).toMatchObject({
    data: {
      totalCount: 2,
      hasMore: true,
      items: [
        {
          id: directCollection,
          albumCount: 2,
          seriesImportState: 'imported',
          sources: expect.arrayContaining([
            { id: 'musicbrainz-core', label: 'MusicBrainz Core' },
          ]),
        },
      ],
    },
  })
  const [occurrenceQuery] = logQuery.mock.calls.filter(([query]) =>
    query.includes('claims as materialized'),
  )
  if (!occurrenceQuery) throw new Error('Expected occurrence ownership proof')
  const [statement, bindings] = occurrenceQuery
  const connection = await pool.connect()
  try {
    await connection.query('begin read only')
    await connection.query('set local jit = off')
    await connection.query("set local work_mem = '16MB'")
    const explain = await connection.query<{ 'QUERY PLAN': string }>(
      `explain (analyze, timing off, costs off) ${statement}`,
      bindings,
    )
    expect(explain.rows.map((row) => row['QUERY PLAN']).join('\n')).toMatch(
      /using provider_reference_mbid_idx on provider_reference[^\n]*\n[^\n]*Index Cond:.*w\.entity_id/,
    )
  } finally {
    await connection.query('rollback')
    connection.release()
  }
  params.set('page', '2')
  const secondPage = await app.request(
    `/api/v1/album-collections/browse-page?${params}`,
  )
  expect(secondPage.status).toBe(200)
  expect(await secondPage.json()).toMatchObject({
    data: {
      totalCount: 2,
      hasMore: false,
      items: [
        {
          id: `core-series:${pending}`,
          albumCount: 1,
          seriesImportState: 'available',
        },
      ],
    },
  })
  const total = await app.request(
    `/api/v1/album-collections/browse-count?${params}`,
  )
  expect(total.status).toBe(200)
  expect(await total.json()).toMatchObject({ data: { totalCount: 2 } })
  const statements = logQuery.mock.calls.map(([query]) => query)
  const directoryReads = statements.flatMap((query, index) =>
    query.includes('from collections where') ? [index] : [],
  )
  expect(directoryReads).toHaveLength(3)
  for (const index of directoryReads)
    expect(statements.slice(index - 1, index)).toEqual(['set local jit = off'])
  for (const relationId of [100, 101]) {
    await client.insert(schema.musicBrainzSeriesMatchVeto).values({
      seriesId: repeated,
      relationId,
      groupId: repeatedGroup,
      albumId: repeatedAlbum,
    })
    const owned = await listAlbumCollectionBrowsePage(listing('library'))
    if (relationId === 100)
      expect(
        owned.items.find(({ id }) => id === directCollection)?.albumCount,
      ).toBe(1)
    else
      expect(owned.items.some(({ id }) => id === directCollection)).toBe(false)
  }
  expect(
    (await listAlbumCollectionBrowsePage(listing('outside'))).items[0],
  ).toMatchObject({ id: directCollection, albumCount: 2, inLibrary: false })
  const competitor = randomUUID()
  await client.insert(schema.providerReference).values({
    id: competitor,
    mediaItemId: repeatedAlbum,
    provider: 'musicbrainz',
    referenceType: 'release-group',
    externalId: pendingGroup,
    metadata: { verified: true },
  })
  expect(await countAlbumCollections(listing('library'))).toEqual({
    totalCount: 0,
  })
  await client
    .delete(schema.providerReference)
    .where(eq(schema.providerReference.id, competitor))
  expect(await countAlbumCollections(listing('library'))).toEqual({
    totalCount: 1,
  })
  await client.insert(schema.providerReferenceOverride).values({
    id: randomUUID(),
    mediaItemId: pendingAlbum,
    provider: 'musicbrainz',
    referenceType: 'release-group',
    externalId: unrelatedGroup,
  })
  expect(
    (await listAlbumCollectionBrowsePage(listing('library'))).items,
  ).toEqual([])
  expect(await client.$count(schema.playlistItem)).toBe(storedMembers)
})
