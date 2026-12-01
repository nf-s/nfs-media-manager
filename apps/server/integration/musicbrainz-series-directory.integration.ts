import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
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
  const revision = `core-series-members-${snapshotDate}-${directoryRevision.slice(0, 12)}-v3`
  const member = {
    entityType: 'release',
    groupId: group,
    id: edition,
    number: '2a',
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
    number: '2a',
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
    total: 1,
    memberships: [relation],
  }
  const read = seriesRecords(
    [
      [
        `series:${child}:1`,
        { seriesId: child, page: 1, pageSize: 50, total: 1, members: [member] },
      ],
      [`album-series:release:${edition}:1`, inverse],
      [
        `album-series:release_group:${group}:1`,
        {
          ...inverse,
          entityType: 'release_group',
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
              rank: '2a',
              relationId: 411,
              revision,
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
