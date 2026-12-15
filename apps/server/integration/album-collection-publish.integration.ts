import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  MediaPluginManifestSchema,
  PluginNormalizedResultSchema,
  type AlbumCollectionGroup,
  type AlbumCollectionProviderPage,
  type JsonValue,
  type MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import { env } from '@/env'
import { AlbumCollectionQuerySchema } from '@repo/schemas/album-collections'
import { baseTitleKey } from '@/lib/lastfm-album-matching'
import { nativeCollectionId } from '@/lib/media-utils'
import * as schema from '@/schemas/db'

const database = `album_collection_publish_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))

import { publishAlbumCollectionScan } from '@/services/album-collection-publish'
import { getAlbumCollection } from '@/services/collections'
import { chooseReviewTarget } from '@/services/match-review-choices'
import { applyProviderResult } from '@/services/provider-state'
import * as catalogue from '@/services/album-catalogue'
import {
  dismissCoreMatch,
  readMusicBrainzCoreStates,
} from '@/services/musicbrainz-core-state'

const provider = 'fixture-source'
const artist = 'Fixture Quartet'
const artistId = 'fixture-artist'
const collectionId = 'fixture-legacy-collection'
const spotifyId = '0123456789ABCDEFGHIJKL'
const verify = vi.fn<
  NonNullable<MediaProviderPlugin['verifyAlbumCollectionMatch']>
>((group, candidate) => {
  const displayMatches =
    group.artists.join() === candidate.artists.join() &&
    group.year === Number(candidate.releaseDate?.slice(0, 4))
  const titleMatches =
    group.title === candidate.title ||
    (baseTitleKey(group.title) === baseTitleKey(candidate.title) &&
      candidate.releaseHints?.some(
        (hint) =>
          hint.source === 'spotify' &&
          hint.title === group.title &&
          hint.year === group.year,
      ))
  return displayMatches && titleMatches
    ? { matched: true, reason: 'Stored release evidence agrees.' }
    : { matched: false, reason: 'Stored release evidence disagrees.' }
})
const plugin: MediaProviderPlugin = {
  manifest: MediaPluginManifestSchema.parse({
    id: provider,
    displayName: 'Fixture source',
    description: '',
    mediaTypes: ['album'],
    secrets: [],
    rateLimit: { maxConcurrent: 1, minTimeMs: 1000 },
    sourceNavigation: {
      collectionUrlTemplate: 'https://example.test/collections/{id}',
    },
  }),
  verifyAlbumCollectionMatch: verify,
}

beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database "${database}"`)
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
})

afterAll(async () => {
  await pool.end()
  await admin.query(`drop database if exists "${database}"`)
  await admin.end()
})

async function seedAlbum(id: string, title: string, inLibrary: boolean) {
  await databaseClient.insert(schema.mediaItem).values({
    id,
    title,
    slug: id,
    mediaType: 'album',
    inLibrary,
    releaseDate: new Date('2010-01-01'),
  })
  await databaseClient.insert(schema.album).values({ mediaItemId: id })
  await databaseClient
    .insert(schema.mediaCredit)
    .values({ mediaItemId: id, artistId, role: 'artist' })
}

function group(
  externalId: string,
  title: string,
  extras?: Partial<AlbumCollectionGroup>,
): AlbumCollectionGroup {
  return {
    externalId,
    title,
    artists: [artist],
    year: 2010,
    torrents: [
      {
        externalId: `${externalId}-edition`,
        media: 'Vinyl',
        edition: 'Fixture edition',
        year: 2010,
      },
    ],
    ...extras,
  }
}

async function scan(
  jobId: string,
  groups: AlbumCollectionGroup[][],
  id = collectionId,
  externalId = 'fixture-list',
  skippedGroupsByPage: NonNullable<
    AlbumCollectionProviderPage['skippedGroups']
  >[] = [],
  source = {
    plugin,
    referenceType: 'group',
  },
) {
  const provider = source.plugin.manifest.id
  await databaseClient
    .insert(schema.scrapeJob)
    .values({ id: jobId, provider, scope: {}, options: {} })
  const totalGroups = groups.flat().length + skippedGroupsByPage.flat().length
  const pages = groups.map((items, index) => ({
    responseId: `${jobId}-receipt-${index + 1}`,
    page: {
      externalId,
      referenceType: source.referenceType,
      totalGroups,
      name: 'Fixture collection',
      page: index + 1,
      pages: groups.length,
      groups: items,
      skippedGroups: skippedGroupsByPage[index],
    },
  }))
  await databaseClient.insert(schema.providerResponse).values(
    pages.map(({ responseId, page }) => ({
      id: responseId,
      jobId,
      provider,
      attempt: 1,
      ordinal: page.page,
      phase: 'task',
      method: 'GET',
      bodyState: 'captured',
      retainedBytes: 0,
      body: { state: 'captured', text: '{}' },
    })),
  )
  return () =>
    databaseClient.transaction((tx) =>
      publishAlbumCollectionScan(tx, {
        collectionId: id,
        provider,
        externalId,
        jobId,
        pages,
        plugin: source.plugin,
      }),
    )
}

const albumAudit = (jobId: string) =>
  databaseClient
    .select()
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.jobId, jobId),
        eq(schema.catalogObservation.relationshipRole, 'collection-member'),
      ),
    )
    .orderBy(asc(schema.catalogObservation.position))

const members = (id: string) =>
  databaseClient
    .select()
    .from(schema.playlistItem)
    .where(eq(schema.playlistItem.playlistId, id))
    .orderBy(asc(schema.playlistItem.position))

describe('publish album collection scan', () => {
  it('uses direct ranks ahead of unranked occurrences of the same typed group', async () => {
    const rankedId = 'ranked-fixture-collection'
    const crossId = 'cross-fixture-collection'
    const knownId = 'ranked-fixture-library-album'
    const otherId = 'ranked-fixture-other-edition'
    const reviewer = 'ranking-fixture-reviewer'
    const groupId = 'ranked-fixture-group'
    const title = 'Ranking Fixture Record'
    const name = 'Fixture rankings'
    await databaseClient
      .insert(schema.artist)
      .values({ id: artistId, name: artist })
      .onConflictDoNothing()
    await seedAlbum(knownId, title, true)
    await seedAlbum(otherId, title, false)
    await databaseClient.insert(schema.user).values({
      id: reviewer,
      email: 'ranking-reviewer@example.test',
      name: 'Rank reviewer fixture',
    })
    await databaseClient.insert(schema.providerReference).values([
      {
        id: knownId,
        mediaItemId: knownId,
        provider,
        referenceType: 'group',
        externalId: groupId,
      },
      {
        id: otherId,
        mediaItemId: otherId,
        provider,
        referenceType: 'edition',
        externalId: groupId,
      },
    ])
    await databaseClient.insert(schema.playlist).values([
      {
        id: rankedId,
        kind: 'collection',
        name,
        catalogProvider: provider,
        catalogExternalId: rankedId,
      },
      {
        id: crossId,
        kind: 'collection',
        name: 'Cross-listed fixture',
        catalogProvider: provider,
        catalogExternalId: crossId,
      },
    ])
    await databaseClient.insert(schema.playlistItem).values([
      {
        playlistId: rankedId,
        mediaItemId: knownId,
        position: 0,
        admitsToLibrary: true,
      },
      {
        playlistId: rankedId,
        mediaItemId: otherId,
        position: 0,
        admitsToLibrary: false,
      },
    ])
    const cross = group(groupId, title, {
      collections: [{ externalId: rankedId, name }],
    })
    await (
      await scan('rank-fixture-before', [[cross]], crossId, crossId)
    )()
    const ranked = {
      ...group(groupId, title, { position: 6 }),
      year: undefined,
    }
    await (
      await scan('rank-fixture-direct', [[ranked]], rankedId, rankedId)
    )()
    const [direct] = await albumAudit('rank-fixture-direct')
    if (!direct?.mediaItemId) throw new Error('Direct position not retained')
    expect(direct.mediaItemId).not.toBe(knownId)
    // Older responses lacked the typed group in their cross-list details.
    await databaseClient
      .update(schema.catalogObservation)
      .set({
        details: sql`${schema.catalogObservation.details} - 'groupId' - 'referenceType'`,
      })
      .where(eq(schema.catalogObservation.jobId, 'rank-fixture-before'))
    const query = AlbumCollectionQuerySchema.parse({ libraryScope: 'all' })
    const visible = async () =>
      (await getAlbumCollection(rankedId, query)).items.items.map(
        ({ id, position }) => [id, position],
      )
    expect(await visible()).toEqual(
      expect.arrayContaining([
        [direct.mediaItemId, 6],
        [otherId, 0],
      ]),
    )
    expect(await visible()).toHaveLength(2)
    await databaseClient
      .update(schema.providerReference)
      .set({ metadata: { rejected: true } })
      .where(eq(schema.providerReference.id, knownId))
    expect(await visible()).toHaveLength(3)
    await databaseClient
      .delete(schema.providerReference)
      .where(eq(schema.providerReference.id, knownId))
    expect(await visible()).toHaveLength(2)
    await databaseClient.insert(schema.providerReference).values({
      id: knownId,
      mediaItemId: knownId,
      provider,
      referenceType: 'group',
      externalId: groupId,
    })
    expect(
      (
        await getAlbumCollection(rankedId, {
          ...query,
          libraryScope: 'library',
        })
      ).items.items.map(({ id }) => id),
    ).toEqual([knownId])
    await (
      await scan('rank-fixture-after', [[cross]], crossId, crossId)
    )()
    expect(await visible()).toHaveLength(2)
    expect(await members(rankedId)).toContainEqual(
      expect.objectContaining({
        mediaItemId: knownId,
        position: 0,
        admitsToLibrary: true,
      }),
    )
    const [review] = await databaseClient
      .select()
      .from(schema.matchReviewItem)
      .where(eq(schema.matchReviewItem.sourceId, rankedId))
    if (!review) throw new Error('Review was not retained')
    await chooseReviewTarget(
      { id: review.id, revision: review.revision, targetId: knownId },
      reviewer,
    )
    expect(await visible()).toEqual(
      expect.arrayContaining([
        [knownId, 6],
        [otherId, 0],
      ]),
    )
    expect(await visible()).toHaveLength(2)
    expect(await members(rankedId)).toContainEqual(
      expect.objectContaining({
        mediaItemId: knownId,
        position: 6,
        admitsToLibrary: true,
      }),
    )
    expect((await albumAudit('rank-fixture-direct'))[0]).toMatchObject({
      mediaItemId: direct.mediaItemId,
      position: 6,
    })
    await (
      await scan('rank-fixture-empty', [[]], rankedId, rankedId)
    )()
    expect(await getAlbumCollection(rankedId, query)).toMatchObject({
      items: { totalCount: 2 },
    })
    expect(await members(rankedId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          mediaItemId: knownId,
          position: 0,
          admitsToLibrary: true,
        }),
        expect.objectContaining({
          mediaItemId: otherId,
          position: 0,
          admitsToLibrary: false,
        }),
      ]),
    )
  })

  it('uses a Core group to resolve a collection member among same-name albums', async () => {
    const id = 'core-series-list'
    const owner = 'core-series-owner'
    const other = 'core-series-same-name'
    const groupId = randomUUID()
    const title = 'Synthetic Series Album'
    await databaseClient.insert(schema.playlist).values({
      id,
      name: 'Synthetic Series',
      kind: 'collection',
    })
    await databaseClient
      .insert(schema.artist)
      .values({ id: artistId, name: artist })
      .onConflictDoNothing()
    await seedAlbum(owner, title, true)
    await seedAlbum(other, title, true)
    await databaseClient.insert(schema.providerReference).values({
      id: 'core-series-group-id',
      mediaItemId: owner,
      provider: 'musicbrainz-core',
      referenceType: 'release-group',
      externalId: groupId,
    })
    const rows = new Map<string, JsonValue>([
      [
        `group:${groupId}`,
        {
          kind: 'group',
          group: {
            id: groupId,
            title,
            'first-release-date': '2010',
            'artist-credit': [{ artist: { id: randomUUID(), name: artist } }],
          },
        },
      ],
      [
        `title:${title.toLowerCase()}\t${artist.toLowerCase()}`,
        {
          kind: 'candidates',
          groupIds: [groupId],
          editionIds: [],
          truncated: false,
        },
      ],
    ])
    const read = vi.fn(async (keys: readonly string[]) => {
      const found = new Map<
        string,
        { revision: string; snapshotDate: string; value: JsonValue }
      >()
      for (const key of keys) {
        const value = rows.get(key)
        if (value)
          found.set(key, {
            revision: 'fixture-core',
            snapshotDate: '2026-11-28',
            value,
          })
      }
      return found
    })
    const core = vi
      .spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
      .mockImplementation((lane = 'albums') =>
        lane === 'albums' ? read : undefined,
      )
    const providerRequest = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error('Unexpected live provider request'))
    vi.stubGlobal('fetch', providerRequest)
    try {
      const jobId = 'scan-core-series'
      const member = group('fixture-member', title, { torrents: [] })
      const publish = await scan(
        jobId,
        [
          [
            group('fixture-unresolved', 'Unresolved Series Album', {
              torrents: [],
            }),
          ],
          [member],
        ],
        id,
        id,
      )
      const expected = {
        groups: 2,
        torrents: 0,
        matchedLibrary: 1,
        newShadow: 1,
        reusedShadow: 0,
        needsReview: 1,
      }
      expect(await publish()).toEqual(expected)
      expect(await publish()).toEqual(expected)
      expect((await albumAudit(jobId))[1]).toMatchObject({
        mediaItemId: owner,
        page: 2,
        position: 2,
        responseId: 'scan-core-series-receipt-2',
        details: {
          musicbrainzCore: {
            revision: 'fixture-core',
            matchedBy: 'title-and-artist',
          },
        },
      })
      expect((await members(id))[1]).toMatchObject({
        mediaItemId: owner,
        position: 2,
        admitsToLibrary: false,
      })
      const state = (
        await readMusicBrainzCoreStates(databaseClient, {
          mediaItemIds: [owner, other],
        })
      ).media.get(owner)
      expect(state?.evidence).toMatchObject({
        revision: 'fixture-core',
        matchedBy: 'title-and-artist',
      })
      if (!state) throw new Error('Missing Core collection match')
      await databaseClient.transaction((tx) =>
        dismissCoreMatch(tx, { kind: 'album', id: owner }, state.updatedAt),
      )
      const refresh = await scan('refresh-core-series', [[member]], id, id)
      expect(await refresh()).toMatchObject({
        matchedLibrary: 0,
        needsReview: 1,
      })
      expect((await members(id)).map((row) => row.mediaItemId)).not.toContain(
        owner,
      )
      expect(
        (
          await readMusicBrainzCoreStates(databaseClient, {
            mediaItemIds: [owner],
          })
        ).media.get(owner)?.status,
      ).toBe('dismissed')
      expect(read).toHaveBeenCalledWith(
        expect.arrayContaining([`group:${groupId}`]),
      )
      expect(providerRequest).not.toHaveBeenCalled()
    } finally {
      core.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('keeps explicit Discogs list matching limited to saved Discogs identifiers', async () => {
    const id = 'core-discogs-list'
    const matched = 'core-discogs-matched'
    const titleOnly = 'core-discogs-name-only'
    await databaseClient.insert(schema.playlist).values({
      id,
      name: 'Synthetic Discogs List',
      kind: 'collection',
    })
    await databaseClient
      .insert(schema.artist)
      .values({ id: artistId, name: artist })
      .onConflictDoNothing()
    await seedAlbum(matched, 'Synthetic Saved Discogs Release', true)
    await seedAlbum(titleOnly, 'Synthetic Discogs Title Only', true)
    await databaseClient.insert(schema.providerReference).values({
      id: 'core-discogs-list-release-id',
      mediaItemId: matched,
      provider: 'discogs',
      referenceType: 'release',
      externalId: '7654321',
    })
    const core = vi.spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
    try {
      const originalMedia = await databaseClient.$count(schema.mediaItem)
      const jobId = 'scan-core-discogs'
      const scanList = (runId: string) =>
        scan(
          runId,
          [
            [
              group('release:7654322', 'Synthetic Discogs Title Only', {
                torrents: [],
              }),
              group('release:7654321', 'Synthetic Saved Discogs Release', {
                torrents: [],
              }),
            ],
          ],
          id,
          id,
          [],
          {
            referenceType: 'discogs-list-item',
            plugin: { manifest: { ...plugin.manifest, id: 'discogs' } },
          },
        )
      const publish = await scanList(jobId)
      const expected = {
        groups: 2,
        torrents: 0,
        matchedLibrary: 1,
        newShadow: 0,
        reusedShadow: 0,
        needsReview: 1,
      }
      expect(await publish()).toEqual(expected)
      expect(await publish()).toEqual(expected)
      expect(await members(id)).toMatchObject([
        { mediaItemId: matched, position: 2, admitsToLibrary: false },
      ])
      expect(await albumAudit(jobId)).toMatchObject([
        {
          mediaItemId: matched,
          position: 2,
          details: { sourceItem: 'release:7654321' },
        },
      ])
      const { chooseReviewTarget } =
        await import('@/services/match-review-choices')
      const [pending] = await databaseClient
        .select()
        .from(schema.matchReviewItem)
        .where(eq(schema.matchReviewItem.sourceId, id))
      if (!pending) throw new Error('Missing unresolved list member')
      await databaseClient.insert(schema.user).values({
        id: 'reviewer',
        email: 'reviewer@example.test',
        name: 'Fixture',
      })
      await chooseReviewTarget(
        { id: pending.id, revision: pending.revision, targetId: titleOnly },
        'reviewer',
      )
      // Replaying the first receipt returns its original counts. Only a fresh scan re-evaluates memberships.
      expect(await publish()).toEqual(expected)
      const refresh = await scanList('scan-core-discogs-refresh')
      expect(await refresh()).toMatchObject({
        matchedLibrary: 2,
        needsReview: 0,
      })
      expect(await members(id)).toMatchObject([
        { mediaItemId: titleOnly, position: 1, admitsToLibrary: false },
        { mediaItemId: matched, position: 2, admitsToLibrary: false },
      ])
      expect(await databaseClient.$count(schema.mediaItem)).toBe(originalMedia)
      expect(core).not.toHaveBeenCalled()
    } finally {
      core.mockRestore()
    }
  })

  it('reuses a cross-listed collection when an ordinary scrape verifies its provider ID', async () => {
    const albumId = 'ordinary-scrape-album'
    await databaseClient
      .insert(schema.artist)
      .values({ id: artistId, name: artist })
      .onConflictDoNothing()
    await seedAlbum(albumId, 'Ordinary scrape fixture', true)
    await databaseClient.insert(schema.playlist).values([
      {
        id: 'known-native',
        name: 'Shared name',
        kind: 'collection',
        catalogProvider: provider,
        catalogExternalId: '15',
      },
      {
        id: 'different-provider-native',
        name: 'Shared name',
        kind: 'collection',
        catalogProvider: 'different-provider',
        catalogExternalId: '15',
      },
      {
        id: 'ambiguous-native',
        name: 'Ambiguous name',
        kind: 'collection',
        catalogProvider: provider,
        catalogExternalId: '16',
      },
    ])
    await databaseClient.insert(schema.playlistItem).values({
      playlistId: 'known-native',
      mediaItemId: albumId,
      position: 7,
      admitsToLibrary: false,
    })
    await applyProviderResult({
      mediaItemId: albumId,
      mediaType: 'album',
      provider,
      source: 'scrape-job',
      payload: {},
      normalized: PluginNormalizedResultSchema.parse({
        mediaPatch: {
          metadata: {
            [`plugin.${provider}.details`]: {
              collections: [
                { id: 15, name: 'Shared name' },
                { id: '16', name: 'Ambiguous name' },
                { id: '17', name: 'Ambiguous name' },
              ],
            },
          },
        },
        playlists: [
          { name: 'Shared name', kind: 'collection', position: 3 },
          { name: 'Ambiguous name', kind: 'collection' },
          { name: 'Name-only collection', kind: 'collection' },
        ],
      }),
    })
    expect(
      await databaseClient.$count(
        schema.playlist,
        eq(schema.playlist.name, 'Shared name'),
      ),
    ).toBe(2)
    expect(await members('known-native')).toMatchObject([
      { mediaItemId: albumId, position: 7, admitsToLibrary: true },
    ])
    expect(await members('different-provider-native')).toHaveLength(0)
    expect(
      await databaseClient.$count(
        schema.playlist,
        eq(schema.playlist.name, 'Ambiguous name'),
      ),
    ).toBe(1)
    expect(await members('ambiguous-native')).toHaveLength(0)
    const [fallback] = await databaseClient
      .select()
      .from(schema.playlist)
      .where(eq(schema.playlist.name, 'Name-only collection'))
    if (!fallback) throw new Error('Name-only collection was not retained')
    expect(fallback.catalogExternalId).toBeNull()
    expect(await members(fallback.id)).toMatchObject([
      { mediaItemId: albumId, admitsToLibrary: true },
    ])
    expect(
      await databaseClient.$count(
        schema.providerCurrentState,
        eq(schema.providerCurrentState.mediaItemId, albumId),
      ),
    ).toBe(1)
  })

  it('verifies candidate editions and preserves independent membership and provenance on replay and refresh', async () => {
    const original = {
      library: await databaseClient.$count(
        schema.mediaItem,
        eq(schema.mediaItem.inLibrary, true),
      ),
      freshness: await databaseClient.$count(schema.providerCurrentState),
      snapshots: await databaseClient.$count(schema.providerSnapshot),
    }
    await databaseClient.insert(schema.playlist).values({
      id: collectionId,
      name: 'Original collection name',
      kind: 'collection',
    })
    await databaseClient
      .insert(schema.artist)
      .values({ id: artistId, name: artist })
      .onConflictDoNothing()
    await seedAlbum('library-exact', 'Known Record', true)
    await seedAlbum('library-edition', 'Déluxe Record (Deluxe Edition)', true)
    await seedAlbum('library-mismatch', 'Different Record', true)
    await seedAlbum('library-unverified', 'Unverified Record', true)
    await databaseClient.insert(schema.playlistItem).values({
      playlistId: collectionId,
      mediaItemId: 'library-exact',
      position: 20,
      admitsToLibrary: true,
    })
    await databaseClient.insert(schema.providerReference).values([
      {
        id: 'ref-exact',
        mediaItemId: 'library-exact',
        provider,
        referenceType: 'group',
        externalId: 'g1',
      },
      {
        id: 'ref-mismatch',
        mediaItemId: 'library-mismatch',
        provider,
        referenceType: 'group',
        externalId: 'g3',
      },
      {
        id: 'ref-unverified',
        mediaItemId: 'library-unverified',
        provider,
        referenceType: 'group',
        externalId: 'g5',
        metadata: { verified: false },
      },
      {
        id: 'ref-spotify',
        mediaItemId: 'library-edition',
        provider: 'spotify',
        referenceType: 'album',
        externalId: spotifyId,
      },
    ])
    await databaseClient.insert(schema.providerSnapshot).values([
      {
        id: 'snapshot-spotify',
        mediaItemId: 'library-edition',
        provider: 'spotify',
        checksum: 'fixture',
        source: 'fixture',
        createdAt: new Date('2020-01-01'),
        payload: {
          id: spotifyId,
          name: 'Deluxe Record',
          release_date: '2010',
          album_type: 'album',
          artists: [{ name: artist }],
        },
      },
      {
        id: 'snapshot-spotify-unusable',
        mediaItemId: 'library-edition',
        provider: 'spotify',
        checksum: 'fixture-unusable',
        source: 'fixture',
        createdAt: new Date('2021-01-01'),
        payload: { id: spotifyId },
      },
    ])
    const cross = group('g4', 'New Record', {
      tags: ['Fixture tag'],
      collections: [{ externalId: 'other-list', name: 'Cross-list fixture' }],
    })
    const publish = await scan('scan-one', [
      [group('g1', 'Known Record'), group('g2', 'Deluxe Record')],
      [
        group('g3', 'Conflicting Record'),
        cross,
        group('g5', 'Unverified Record'),
      ],
    ])
    const expected = {
      groups: 5,
      torrents: 5,
      matchedLibrary: 2,
      newShadow: 3,
      reusedShadow: 0,
      needsReview: 3,
    }
    expect(await publish()).toEqual(expected)
    expect(await publish()).toEqual(expected)
    const audit = await albumAudit('scan-one')
    expect(
      audit.map(({ page, position, responseId }) => [
        page,
        position,
        responseId,
      ]),
    ).toEqual([
      [1, 1, 'scan-one-receipt-1'],
      [1, 2, 'scan-one-receipt-1'],
      [2, 3, 'scan-one-receipt-2'],
      [2, 4, 'scan-one-receipt-2'],
      [2, 5, 'scan-one-receipt-2'],
    ])
    expect(audit[1]).toMatchObject({
      mediaItemId: 'library-edition',
      details: { decision: 'matchedLibrary', spotifyAlbumId: spotifyId },
    })
    expect(audit[2]).toMatchObject({
      details: {
        needsReview: true,
        reason: 'Stored release evidence disagrees.',
      },
    })
    expect(audit[4]?.mediaItemId).not.toBe('library-unverified')
    expect(verify).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: 'g3' }),
      expect.objectContaining({ title: 'Different Record' }),
    )
    const checked = audit[3]?.mediaItemId
    expect(checked).toBeTruthy()
    const [untouched] = await databaseClient
      .select()
      .from(schema.playlist)
      .where(eq(schema.playlist.id, collectionId))
    expect(untouched).toMatchObject({
      catalogProvider: provider,
      catalogExternalId: 'fixture-list',
      name: 'Original collection name',
      addedToLibrary: true,
    })
    expect(await databaseClient.$count(schema.providerCurrentState)).toBe(
      original.freshness,
    )
    expect(await databaseClient.$count(schema.providerSnapshot)).toBe(
      original.snapshots + 2,
    )
    expect(
      await databaseClient.$count(
        schema.mediaItem,
        eq(schema.mediaItem.inLibrary, true),
      ),
    ).toBe(original.library + 4)
    expect(await databaseClient.$count(schema.tagOccurrence)).toBe(1)
    const [other] = await databaseClient
      .select()
      .from(schema.playlist)
      .where(eq(schema.playlist.catalogExternalId, 'other-list'))
    expect(other?.id).toBeTruthy()
    if (!other) throw new Error('Cross-listed collection was not created')
    expect(await members(other.id)).toMatchObject([
      { mediaItemId: checked, position: 0, admitsToLibrary: false },
    ])
    expect(await (await scan('scan-two', [[cross]]))()).toEqual({
      groups: 1,
      torrents: 1,
      matchedLibrary: 0,
      newShadow: 0,
      reusedShadow: 1,
      needsReview: 1,
    })
    expect(
      (await members(collectionId)).map(({ mediaItemId, admitsToLibrary }) => [
        mediaItemId,
        admitsToLibrary,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['library-exact', true],
        [checked, false],
      ]),
    )
    expect(await publish()).toEqual(expected)
    expect(await members(collectionId)).toHaveLength(2)

    await databaseClient.insert(schema.playlist).values({
      id: 'legacy-cross-list',
      name: 'Cross-list fixture',
      kind: 'collection',
    })
    expect(
      await (
        await scan(
          'scan-cross-list',
          [[cross]],
          'legacy-cross-list',
          'other-list',
        )
      )(),
    ).toMatchObject({ reusedShadow: 1 })
    expect(
      await databaseClient.$count(
        schema.playlist,
        eq(schema.playlist.catalogExternalId, 'other-list'),
      ),
    ).toBe(1)
    expect(await members('legacy-cross-list')).toMatchObject([
      { mediaItemId: checked, position: 1 },
    ])
  })

  it('publishes only albums from mixed and all-skipped collections and replays skip evidence', async () => {
    const id = 'mixed-list'
    const jobId = 'scan-mixed'
    await databaseClient.insert(schema.playlist).values({
      id,
      name: 'Mixed source fixture',
      kind: 'collection',
    })
    const originalMedia = await databaseClient.$count(schema.mediaItem)
    const publish = await scan(
      jobId,
      [
        [
          group('mixed-a', 'Mixed Record A'),
          group('mixed-b', 'Mixed Record B'),
        ],
        [group('mixed-c', 'Mixed Record C')],
      ],
      id,
      id,
      [
        [
          {
            externalId: 'mixed-skip-a',
            categoryId: '2',
            reason: 'non-music',
            pagePosition: 2,
            torrents: [
              { externalId: 'mixed-skip-a-first' },
              { externalId: 'mixed-skip-a-second' },
            ],
          },
        ],
        [
          {
            externalId: 'mixed-skip-b',
            categoryId: '3',
            reason: 'non-music',
            pagePosition: 1,
            torrents: [{ externalId: 'mixed-skip-b-first' }],
          },
        ],
      ],
    )
    const expected = {
      groups: 5,
      torrents: 6,
      skippedGroups: 2,
      matchedLibrary: 0,
      newShadow: 3,
      reusedShadow: 0,
      needsReview: 3,
    }
    expect(await publish()).toEqual(expected)
    const albumObservations = await albumAudit(jobId)
    expect(albumObservations).toMatchObject([
      { page: 1, position: 1, responseId: 'scan-mixed-receipt-1' },
      { page: 1, position: 3, responseId: 'scan-mixed-receipt-1' },
      { page: 2, position: 5, responseId: 'scan-mixed-receipt-2' },
    ])
    const memberships = await members(id)
    expect(memberships).toMatchObject(
      albumObservations.map(({ mediaItemId, position }) => ({
        mediaItemId,
        position,
        admitsToLibrary: false,
      })),
    )
    const skipAudit = () =>
      databaseClient
        .select()
        .from(schema.catalogObservation)
        .where(
          and(
            eq(schema.catalogObservation.jobId, jobId),
            eq(schema.catalogObservation.relationshipRole, 'skipped-member'),
          ),
        )
        .orderBy(asc(schema.catalogObservation.position))
    const skips = await skipAudit()
    expect(skips).toMatchObject([
      {
        targetKind: 'collection',
        targetId: id,
        mediaItemId: null,
        page: 1,
        position: 2,
        responseId: 'scan-mixed-receipt-1',
        details: {
          groupId: 'mixed-skip-a',
          categoryId: '2',
          reason: 'non-music',
        },
      },
      {
        targetKind: 'collection',
        targetId: id,
        mediaItemId: null,
        page: 2,
        position: 4,
        responseId: 'scan-mixed-receipt-2',
        details: {
          groupId: 'mixed-skip-b',
          categoryId: '3',
          reason: 'non-music',
        },
      },
    ])
    expect(await publish()).toEqual(expected)
    expect(await skipAudit()).toEqual(skips)
    expect(await members(id)).toEqual(memberships)

    const publishAllSkipped = await scan('scan-mixed-refresh', [[]], id, id, [
      [
        {
          externalId: 'mixed-skip-a',
          categoryId: '2',
          reason: 'non-music',
          pagePosition: 1,
          torrents: [{ externalId: 'mixed-skip-a-first' }],
        },
      ],
    ])
    expect(await publishAllSkipped()).toEqual({
      groups: 1,
      torrents: 1,
      skippedGroups: 1,
      matchedLibrary: 0,
      newShadow: 0,
      reusedShadow: 0,
      needsReview: 0,
    })
    expect(await members(id)).toEqual([])
    expect(await databaseClient.$count(schema.mediaItem)).toBe(
      originalMedia + 3,
    )
  })

  it('publishes a large collection and reuses the same group in a concurrent collection', async () => {
    await databaseClient.insert(schema.playlist).values([
      { id: 'large-list', name: 'Large list', kind: 'collection' },
      { id: 'large-overlap', name: 'Overlap', kind: 'collection' },
    ])
    const crossLists = Array.from({ length: 501 }, (_, index) => ({
      externalId: `bulk-cross-${index}`,
      name: `Fixture cross-list ${index}`,
      position: 2,
    }))
    const groups = Array.from({ length: 1077 }, (_, index) =>
      group(`bulk-${index}`, `Fixture release ${index}`, {
        artists: [],
        collections: crossLists.slice(index, index + 1),
        torrents: Array.from(
          { length: index < 307 ? 10 : 9 },
          (_, edition) => ({ externalId: `bulk-${index}-${edition}` }),
        ),
      }),
    )
    const pages = Array.from({ length: 22 }, (_, index) =>
      groups.slice(index * 50, (index + 1) * 50),
    )
    const publishLarge = await scan(
      'scan-large',
      pages,
      'large-list',
      'large-list',
    )
    const publishOverlap = await scan(
      'scan-overlap',
      [[group('bulk-0', 'Fixture release 0', { artists: [] })]],
      'large-overlap',
      'large-overlap',
    )
    const [large, overlap] = await Promise.all([
      publishLarge(),
      publishOverlap(),
    ])
    expect(large).toMatchObject({
      groups: 1077,
      torrents: 10000,
      matchedLibrary: 0,
      needsReview: 1077,
    })
    expect(large.newShadow + overlap.newShadow).toBe(1077)
    expect(large.reusedShadow + overlap.reusedShadow).toBe(1)
    const largeAudit = await albumAudit('scan-large')
    const [other] = await albumAudit('scan-overlap')
    expect(largeAudit[0]?.mediaItemId).toBe(other?.mediaItemId)
    expect(await members('large-list')).toHaveLength(1077)
    const crossIds = crossLists.map(({ externalId }) =>
      nativeCollectionId(provider, externalId),
    )
    expect(
      await databaseClient.$count(
        schema.playlistItem,
        inArray(schema.playlistItem.playlistId, crossIds),
      ),
    ).toBe(crossLists.length)
    const crossAudit = and(
      eq(schema.catalogObservation.jobId, 'scan-large'),
      eq(schema.catalogObservation.relationshipRole, 'cross-listed-album'),
    )
    expect(
      await databaseClient.$count(schema.catalogObservation, crossAudit),
    ).toBe(crossLists.length)
    const lastCrossId = nativeCollectionId(provider, 'bulk-cross-500')
    const [lastCross] = await databaseClient
      .select()
      .from(schema.catalogObservation)
      .where(
        and(crossAudit, eq(schema.catalogObservation.targetId, lastCrossId)),
      )
    expect(lastCross).toMatchObject({
      page: 11,
      position: 2,
      responseId: 'scan-large-receipt-11',
      details: {
        externalId: 'bulk-cross-500',
        albumId: largeAudit[500]?.mediaItemId,
      },
    })
    expect(await members(lastCrossId)).toMatchObject([
      { mediaItemId: largeAudit[500]?.mediaItemId, position: 2 },
    ])
  })
})
