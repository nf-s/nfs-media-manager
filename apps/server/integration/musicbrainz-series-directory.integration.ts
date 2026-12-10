import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import app from '@/app'
import { env } from '@/env'
import { nativeCollectionId } from '@/lib/media-utils'
import * as schema from '@/schemas/db'
import { getMusicBrainzSeries } from '@/services/musicbrainz-series-directory'
import {
  AlbumCollectionBrowseQuerySchema,
  AlbumCollectionQuerySchema,
} from '@repo/schemas/album-collections'
import {
  listAlbumCollectionBrowsePage,
  countAlbumCollections,
  getAlbumCollection,
} from '@/services/collections'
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
        relatedCollectionId: null,
      }),
    ]),
  )
})

describe('series pass rows', () => {
  const exportName = 'fixture-export-20261128'
  const albumSeries = randomUUID()
  const workSeries = randomUUID()
  const collectionId = nativeCollectionId('musicbrainz', albumSeries)
  const groups = { first: randomUUID(), second: randomUUID() }
  const release = randomUUID()
  const owned = 'pass-owned-album'
  const shadow = 'pass-shadow-album'
  const runId = 'fixture-pass-run'

  async function addAlbum(id: string, inLibrary: boolean) {
    await client.insert(schema.mediaItem).values({
      id,
      title: id,
      slug: id,
      mediaType: 'album',
      inLibrary,
    })
    await client.insert(schema.album).values({ mediaItemId: id })
  }

  /** What the series pass writes for an album series and a work series. */
  beforeAll(async () => {
    await client.insert(schema.musicBrainzSeries).values(
      [
        {
          id: albumSeries,
          name: 'Pass album fixture',
          type: 'Release group series',
          entityType: 'release_group',
        },
        {
          id: workSeries,
          name: 'Pass work fixture',
          type: 'Work series',
          entityType: 'work',
        },
      ].map((row) => ({
        ...row,
        typeId: randomUUID(),
        ordering: 'Manual',
        disambiguation: '',
        aliases: [],
        revision: exportName,
        snapshotDate,
        exportName,
      })),
    )
    await addAlbum(owned, true)
    await addAlbum(shadow, false)
    const member = {
      seriesId: albumSeries,
      linkOrder: 0,
      ended: false,
      exportName,
      runId,
    }
    await client.insert(schema.typedSeriesMember).values([
      {
        ...member,
        relationId: 11,
        ordinal: 1,
        entityType: 'release_group',
        entityId: groups.first,
        title: 'First pass album',
        artistCredit: 'Fixture Ensemble',
        number: '1',
        albumId: owned,
        linkBasis: 'release-group',
        linkRunId: runId,
      },
      {
        ...member,
        relationId: 12,
        ordinal: 2,
        entityType: 'release_group',
        entityId: groups.second,
        title: 'Second pass album',
        artistCredit: 'Fixture Ensemble',
        number: '2',
        albumId: shadow,
        linkBasis: 'release-group',
        linkRunId: runId,
      },
      {
        ...member,
        relationId: 13,
        ordinal: 3,
        entityType: 'release',
        entityId: release,
        title: 'Unlinked pass edition',
        number: '3',
      },
      {
        ...member,
        relationId: 14,
        ordinal: 4,
        entityType: 'release_group',
        entityId: groups.first,
        title: 'First pass album',
        artistCredit: 'Fixture Ensemble',
        number: '4',
        albumId: owned,
        linkBasis: 'release-group',
        linkRunId: runId,
      },
      ...[1, 2].map((n) => ({
        ...member,
        seriesId: workSeries,
        relationId: 20 + n,
        ordinal: n,
        entityType: 'work',
        entityId: randomUUID(),
        title: 'Pass work ' + n,
      })),
    ])
    await client.insert(schema.playlist).values({
      id: collectionId,
      name: 'Pass album fixture',
      kind: 'collection',
      catalogProvider: 'musicbrainz',
      catalogExternalId: albumSeries,
      checkedAt: new Date(),
      snapshotId: 'fixture-pass-job',
      musicBrainzSeriesRunId: runId,
    })
    await client.insert(schema.playlistItem).values(
      [owned, shadow].map((mediaItemId, index) => ({
        playlistId: collectionId,
        mediaItemId,
        position: index + 1,
        admitsToLibrary: false,
        musicBrainzSeriesRunId: runId,
      })),
    )
    session.mockResolvedValue({
      user: { id: 'owner', email: 'fixture@example.invalid', role: 'admin' },
      session: { id: 'session', userId: 'owner' },
    })
  })

  async function get(path: string) {
    const response = await app.request('/api/v1' + path)
    const body: unknown = await response.json()
    return { status: response.status, body }
  }

  it('serves the roster of a collection the series pass created', async () => {
    const roster = await get(
      `/album-collections/${collectionId}/series-members`,
    )
    expect(roster.status).toBe(200)
    expect(roster.body).toMatchObject({
      data: {
        total: 4,
        sourceTotal: 4,
        items: [
          {
            position: 1,
            title: 'First pass album',
            artists: ['Fixture Ensemble'],
            seriesMember: { relationId: 11, savedAlbumId: owned },
            browseItem: { id: owned, mediaType: 'album' },
          },
          {
            position: 2,
            seriesMember: { relationId: 12, savedAlbumId: shadow },
            browseItem: { id: shadow, mediaType: 'album' },
          },
          {
            position: 3,
            source: 'MusicBrainz',
            seriesMember: { relationId: 13, savedAlbumId: null },
            browseItem: null,
          },
          {
            position: 4,
            seriesMember: { relationId: 14, savedAlbumId: owned },
            browseItem: { id: owned, mediaType: 'album' },
          },
        ],
      },
    })
    const library = await get(
      `/album-collections/${collectionId}/series-members?libraryScope=library`,
    )
    expect(library.body).toMatchObject({
      data: {
        total: 2,
        items: [{ position: 1 }, { position: 4 }],
      },
    })
    expect(
      (
        await get(
          `/album-collections/core-series:${albumSeries}/series-members`,
        )
      ).body,
    ).toMatchObject({ data: { total: 4 } })
    expect(
      (await get(`/album-collections/core-series:${workSeries}/series-members`))
        .status,
    ).toBe(404)
  })

  it('reads members, their count and one album member from the pass rows', async () => {
    const members = await get(`/musicbrainz-core/series/${albumSeries}/members`)
    expect(members.body).toMatchObject({
      data: {
        seriesId: albumSeries,
        total: 4,
        revision: exportName,
        snapshotDate,
        members: [
          {
            relationId: 11,
            id: groups.first,
            sourcePosition: 1,
            savedAlbumId: owned,
            matchId: expect.any(String),
            matchReason: 'Linked by MusicBrainz release group ID.',
          },
          { relationId: 12, savedAlbumId: shadow },
          {
            relationId: 13,
            entityType: 'release',
            savedAlbumId: null,
            matchId: null,
          },
          { relationId: 14, savedAlbumId: owned },
        ],
      },
    })
    expect(
      (await get(`/musicbrainz-core/series/${albumSeries}/members/count`)).body,
    ).toMatchObject({ data: { total: 4 } })
    expect(
      (await get(`/musicbrainz-core/series/${albumSeries}/members?page=2`))
        .status,
    ).toBe(404)
    expect(
      (await get(`/musicbrainz-core/series/${albumSeries}/members/12`)).body,
    ).toMatchObject({
      data: {
        series: { id: albumSeries, collectionId },
        member: { relationId: 12, savedAlbumId: shadow },
        revision: exportName,
        albumPin: null,
      },
    })
    expect(
      (await get(`/musicbrainz-core/series/${albumSeries}/members/99`)).status,
    ).toBe(404)
    expect(
      (await get(`/musicbrainz-core/series/${workSeries}/members`)).body,
    ).toMatchObject({
      data: {
        total: 2,
        members: [
          { relationId: 21, entityType: 'work', sourcePosition: 1 },
          { relationId: 22, entityType: 'work', sourcePosition: 2 },
        ],
      },
    })
  })

  it('searches, sorts and filters members by type before paging, with the matching total', async () => {
    const members = async (query: string) => {
      const { status, body } = await get(
        `/musicbrainz-core/series/${albumSeries}/members?${query}`,
      )
      expect(status).toBe(200)
      return z
        .object({
          data: z.object({
            total: z.number(),
            entityTypes: z.array(z.string()),
            members: z.array(z.object({ relationId: z.number() })),
          }),
        })
        .parse(body).data
    }
    const ids = async (query: string) =>
      (await members(query)).members.map(({ relationId }) => relationId)
    expect(await members('q=second')).toMatchObject({
      total: 1,
      members: [{ relationId: 12 }],
    })
    expect((await members('q=fixture%20ensemble')).total).toBe(3)
    expect((await members('q=%25')).total).toBe(0)
    expect(await ids('sortBy=title&direction=desc')).toEqual([13, 12, 11, 14])
    expect(await ids('sortBy=artist')).toEqual([11, 12, 14, 13])
    expect(await ids('sortBy=artist&direction=desc')).toEqual([11, 12, 14, 13])
    expect(await ids('direction=desc')).toEqual([14, 13, 12, 11])
    expect(await members('entityTypes=release')).toMatchObject({
      total: 1,
      entityTypes: ['release', 'release_group'],
      members: [{ relationId: 13 }],
    })
    expect(
      (await members('entityTypes=release,release_group&q=pass')).total,
    ).toBe(4)
    expect(
      (
        await get(
          `/musicbrainz-core/series/${albumSeries}/members?entityTypes=place`,
        )
      ).status,
    ).toBe(422)
    expect(
      (await get(`/musicbrainz-core/series/${albumSeries}/members?q=x&page=2`))
        .status,
    ).toBe(404)
  })

  it('lists every series without a collection as its own row, with its member count', async () => {
    const list = (params: Record<string, unknown>) =>
      AlbumCollectionBrowseQuerySchema.parse({ libraryScope: 'all', ...params })
    const workRow = {
      id: 'musicbrainz-series:' + workSeries,
      name: 'Pass work fixture',
      albumCount: 2,
      sourceMemberCount: 2,
      createdAt: null,
      inLibrary: false,
      series: { id: workSeries, type: 'Work series', entityType: 'work' },
    }
    const all = await listAlbumCollectionBrowsePage(list({ size: 50 }))
    expect(all.items.map(({ id }) => id)).toEqual([
      'musicbrainz-series:' + parent,
      'musicbrainz-series:' + child,
      'musicbrainz-series:' + award,
      collectionId,
      'musicbrainz-series:' + workSeries,
    ])
    expect(all).toMatchObject({ totalCount: 5, hasMore: false })
    expect(all.items.at(-1)).toMatchObject(workRow)
    expect(all.items.at(-1)?.seriesImportState).toBeUndefined()
    expect(await countAlbumCollections(list({}))).toEqual({ totalCount: 5 })
    // A page between both parts is the same slice of one order.
    expect(
      await listAlbumCollectionBrowsePage(list({ size: 2, page: 2 })),
    ).toMatchObject({
      totalCount: 5,
      hasMore: true,
      items: [{ id: 'musicbrainz-series:' + award }, { id: collectionId }],
    })
    const byCount = await listAlbumCollectionBrowsePage(
      list({ sortBy: 'albumCount', direction: 'desc', size: 2 }),
    )
    expect(byCount.items).toEqual([
      expect.objectContaining({ id: collectionId, albumCount: 2 }),
      expect.objectContaining(workRow),
    ])
    const types = list({ seriesType: 'Work series,Tour' })
    expect(
      (await listAlbumCollectionBrowsePage(types)).items.map(({ id }) => id),
    ).toEqual([
      'musicbrainz-series:' + child,
      'musicbrainz-series:' + workSeries,
    ])
    expect(await countAlbumCollections(types)).toEqual({ totalCount: 2 })
    const cases: Array<[Record<string, string>, string[]]> = [
      [{ q: 'Gala%' }, ['musicbrainz-series:' + parent]],
      [{ q: workSeries.toUpperCase() }, ['musicbrainz-series:' + workSeries]],
      [{ libraryScope: 'library' }, [collectionId]],
      [{ sources: 'discogs' }, []],
    ]
    for (const [params, expected] of cases)
      expect(
        (await listAlbumCollectionBrowsePage(list(params))).items.map(
          ({ id }) => id,
        ),
      ).toEqual(expected)
    const core = await listAlbumCollectionBrowsePage(
      list({ sources: 'musicbrainz-core', includeSources: 'true', size: 50 }),
    )
    expect(core.items).toHaveLength(5)
    expect(core.items.at(-1)?.sources).toEqual([
      { id: 'musicbrainz-core', label: 'MusicBrainz Core' },
    ])
    expect(
      AlbumCollectionBrowseQuerySchema.safeParse({ seriesType: ',' }).success,
    ).toBe(false)
  })

  it('lists the pass collection as an imported album series, also under the MusicBrainz Core source', async () => {
    const list = (params: Record<string, unknown>) =>
      AlbumCollectionBrowseQuerySchema.parse({
        libraryScope: 'all',
        q: 'Pass ',
        ...params,
      })
    const expected = {
      id: collectionId,
      albumCount: 2,
      inLibrary: true,
      seriesImportState: 'imported',
      sourceMemberCount: 4,
      series: expect.objectContaining({
        id: albumSeries,
        entityType: 'release_group',
      }),
    }
    expect(
      (await listAlbumCollectionBrowsePage(list({ q: undefined }))).items,
    ).toContainEqual(expect.objectContaining(expected))
    const core = await listAlbumCollectionBrowsePage(
      list({ sources: 'musicbrainz-core', includeSources: 'true' }),
    )
    expect(core.items).toEqual([
      expect.objectContaining(expected),
      expect.objectContaining({ id: 'musicbrainz-series:' + workSeries }),
    ])
    expect(core.items[0]?.sources).toContainEqual({
      id: 'musicbrainz-core',
      label: 'MusicBrainz Core',
    })
    expect(
      await countAlbumCollections(list({ sources: 'musicbrainz-core' })),
    ).toEqual({ totalCount: 2 })
    expect(
      (await listAlbumCollectionBrowsePage(list({ libraryScope: 'library' })))
        .items,
    ).toEqual([expect.objectContaining({ id: collectionId, albumCount: 1 })])
    expect(
      await getAlbumCollection(
        'core-series:' + albumSeries,
        AlbumCollectionQuerySchema.parse({ libraryScope: 'all' }),
      ),
    ).toMatchObject({ id: collectionId, albumCount: 2 })
  })

  it("lists an album's series relationships from the pass links", async () => {
    const memberships = await get(`/albums/${owned}/collection-memberships`)
    expect(memberships.body).toMatchObject({
      data: {
        nextPage: null,
        items: [
          {
            name: 'Pass album fixture',
            seriesId: albumSeries,
            collectionId,
            evidence: expect.arrayContaining([
              expect.objectContaining({
                provider: 'musicbrainz',
                relationId: 11,
                rosterPage: 1,
                rank: '1',
                revision: exportName,
              }),
              expect.objectContaining({ relationId: 14, rank: '4' }),
            ]),
          },
        ],
      },
    })
    expect(
      (
        await get(
          `/albums/${shadow}/collection-memberships?seriesId=${albumSeries}&seriesRelation=12&seriesPage=1`,
        )
      ).body,
    ).toMatchObject({
      data: {
        items: [
          {
            seriesId: albumSeries,
            evidence: expect.arrayContaining([
              expect.objectContaining({
                relationId: 12,
                entityId: groups.second,
              }),
            ]),
          },
        ],
      },
    })
  })
})
