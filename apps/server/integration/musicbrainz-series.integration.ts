import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { and, asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { PluginNormalizedResultSchema } from '@repo/media-plugin-sdk'
import { AlbumCollectionQuerySchema } from '@repo/schemas/album-collections'
import { env } from '@/env'
import { albumProviderDetailsMetadata } from '@/lib/album-provider-details'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import * as schema from '@/schemas/db'
import {
  albumCollectionScanProviders,
  queueAlbumCollectionScan,
} from '@/services/album-collection-scan'
import { getAlbumCollection } from '@/services/collections'
import {
  createJob,
  createRescrapeJob,
  processQueuedJobById,
} from '@/services/jobs'
import {
  musicBrainzCatalogueLookup,
  withAlbumCatalogue,
} from '@/services/album-catalogue'
import { readProviderResponseAttempt } from '@/services/provider-response-history'
import { applyProviderResult } from '@/services/provider-state'

const database = `musicbrainz_series_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
let created = false

const provider = 'musicbrainz'
const artistId = '11111111-1111-4111-8111-111111111111'
const albumGroupId = '22222222-2222-4222-8222-222222222222'
const scanAlbumGroupId = '33333333-3333-4333-8333-333333333333'
const firstSeriesId = '44444444-4444-4444-8444-444444444444'
const secondSeriesId = '55555555-5555-4555-8555-555555555555'
const scanSeriesId = '66666666-6666-4666-8666-666666666666'
const firstOutsideGroupId = '77777777-7777-4777-8777-777777777777'
const secondOutsideGroupId = '88888888-8888-4888-8888-888888888888'
const unrankedGroupId = '99999999-9999-4999-8999-999999999999'
const collectionName = 'Fixture Album Picks'
const membershipTypeId = '01018437-91d8-36b9-bf89-3f885d53b5bd'
const credentials = {
  appName: 'Fixture Album Test',
  appVersion: '1.0',
  contact: 'integration@example.test',
}
const fakeFetch = vi.fn<(input: URL | Request | string) => Promise<Response>>()

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/plugins/registry', async (original) => ({
  ...(await original<typeof import('@/plugins/registry')>()),
  listLoadedScrapePlugins: async () => [musicbrainzPlugin],
}))

beforeAll(async () => {
  vi.stubEnv('MB_APP_NAME', credentials.appName)
  vi.stubEnv('MB_APP_VERSION', credentials.appVersion)
  vi.stubEnv('MB_CONTACT', credentials.contact)
  vi.stubGlobal('fetch', fakeFetch)
  fakeFetch.mockImplementation(async () => {
    throw new Error('Live requests are disabled in this fixture')
  })
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.artist).values({
    id: 'fixture-artist',
    name: 'Fixture Ensemble',
  })
})

afterAll(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

function seriesRelationship(id: string, name: string, rank?: string) {
  return {
    type: 'part of',
    'type-id': membershipTypeId,
    direction: 'forward',
    'target-type': 'series',
    'attribute-values': rank === undefined ? {} : { number: rank },
    series: { id, name, type: 'Release group series' },
  }
}

function albumRelationship(id: string, title: string, rank?: string) {
  return {
    type: 'part of',
    'type-id': membershipTypeId,
    direction: 'backward',
    'target-type': 'release_group',
    'attribute-values': rank === undefined ? {} : { number: rank },
    'ordering-key': 13,
    release_group: { id, title },
  }
}

async function seedAlbum(id: string, title: string) {
  await fixture.insert(schema.mediaItem).values({
    id,
    title,
    slug: id,
    mediaType: 'album',
    inLibrary: true,
  })
  await fixture.insert(schema.album).values({ mediaItemId: id })
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: id,
    artistId: 'fixture-artist',
    role: 'artist',
  })
}

async function saveAlbumLookup(
  mediaItemId: string,
  groupId: string,
  relations: ReturnType<typeof seriesRelationship>[],
) {
  const scrape = musicbrainzPlugin.scrapeMediaItem
  if (!scrape) throw new Error('Missing MusicBrainz album scraper')
  let requests = 0
  const result = await scrape({
    mediaItemId,
    mediaType: 'album',
    existingReferences: [
      {
        referenceType: 'release-group',
        externalId: groupId,
        isPrimary: true,
        metadata: { sourceProvider: provider },
      },
    ],
    secrets: credentials,
    request: async (input) => {
      requests++
      const url = new URL(input)
      expect(url.pathname).toBe(`/ws/2/release-group/${groupId}`)
      return Response.json({
        id: groupId,
        title: 'Title from MusicBrainz',
        'artist-credit': [
          { artist: { id: artistId, name: 'Fixture Ensemble' } },
        ],
        relations,
      })
    },
    log: async () => {},
  })
  expect(requests).toBe(1)
  await applyProviderResult({
    mediaItemId,
    mediaType: 'album',
    provider,
    source: 'scrape-job',
    ...result,
  })
}

function memberships(albumId: string) {
  return fixture
    .select({
      id: schema.playlist.id,
      externalId: schema.playlist.catalogExternalId,
      name: schema.playlist.name,
      position: schema.playlistItem.position,
    })
    .from(schema.playlistItem)
    .innerJoin(
      schema.playlist,
      eq(schema.playlist.id, schema.playlistItem.playlistId),
    )
    .where(eq(schema.playlistItem.mediaItemId, albumId))
    .orderBy(asc(schema.playlist.catalogExternalId))
}

async function seedUnrelatedMemberships(mediaItemId: string) {
  const legacy = {
    id: `legacy-${mediaItemId}`,
    externalId: null,
    name: `Fixture legacy collection ${mediaItemId}`,
    position: 13,
  }
  const discogs = {
    id: `discogs-${mediaItemId}`,
    externalId: mediaItemId,
    name: collectionName,
    position: 15,
  }
  await fixture.insert(schema.playlist).values([
    { id: legacy.id, name: legacy.name, kind: 'collection' },
    {
      id: discogs.id,
      name: discogs.name,
      kind: 'collection',
      catalogProvider: 'discogs',
      catalogExternalId: discogs.externalId,
    },
  ])
  await fixture.insert(schema.playlistItem).values(
    [legacy, discogs].map(({ id, position }) => ({
      playlistId: id,
      mediaItemId,
      position,
    })),
  )
  return [discogs, legacy]
}

async function scanSeries(
  collectionId: string,
  seriesId: string,
  relations: ReturnType<typeof albumRelationship>[],
) {
  const payload = {
    id: seriesId,
    name: collectionName,
    type: 'Release group series',
    relations,
  }
  const scanUrl = `https://musicbrainz.org/ws/2/series/${seriesId}`
  fakeFetch.mockImplementationOnce(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input)
    expect(`${url.origin}${url.pathname}`).toBe(scanUrl)
    expect(url.searchParams.get('inc')).toContain('release-group-rels')
    return Response.json(payload)
  })
  const previousRequests = fakeFetch.mock.calls.length
  const { jobId } = await queueAlbumCollectionScan(collectionId, provider, null)
  expect(fakeFetch).toHaveBeenCalledTimes(previousRequests)
  await processQueuedJobById(jobId, provider, {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })
  expect(fakeFetch).toHaveBeenCalledTimes(previousRequests + 1)
  return { jobId, payload, scanUrl }
}

it('applies native series changes from album lookups while leaving legacy memberships intact', async () => {
  const albumId = 'series-discovery-album'
  const legacy = {
    id: 'legacy-name-match',
    externalId: null,
    name: collectionName,
    position: 23,
  }
  await seedAlbum(albumId, 'Fixture discovery album')
  await fixture
    .insert(schema.playlist)
    .values({ id: legacy.id, name: legacy.name, kind: 'collection' })
  await fixture.insert(schema.playlistItem).values({
    playlistId: legacy.id,
    mediaItemId: albumId,
    position: legacy.position,
  })

  await saveAlbumLookup(albumId, albumGroupId, [
    seriesRelationship(firstSeriesId, collectionName, '4'),
    seriesRelationship(secondSeriesId, collectionName, '11'),
  ])
  const firstMembers = await memberships(albumId)
  expect(firstMembers).toMatchObject([
    { externalId: firstSeriesId, name: collectionName, position: 4 },
    { externalId: secondSeriesId, name: collectionName, position: 11 },
    legacy,
  ])
  const [first, second] = firstMembers
  if (!first || !second)
    throw new Error('Expected two native series memberships')
  expect(first.id).not.toBe(second.id)

  await saveAlbumLookup(albumId, albumGroupId, [
    seriesRelationship(firstSeriesId, 'Fixture Album Picks Revised', '7'),
  ])
  const revised = { ...first, name: 'Fixture Album Picks Revised', position: 7 }
  expect(await memberships(albumId)).toEqual([revised, legacy])

  await applyProviderResult({
    mediaItemId: albumId,
    mediaType: 'album',
    provider,
    source: 'archived-replay',
    payload: { releaseGroup: { id: albumGroupId } },
    normalized: PluginNormalizedResultSchema.parse({}),
  })
  expect(await memberships(albumId)).toEqual([revised, legacy])

  await saveAlbumLookup(albumId, albumGroupId, [
    seriesRelationship(firstSeriesId, revised.name),
  ])
  expect(await memberships(albumId)).toEqual([
    { ...revised, position: 0 },
    legacy,
  ])

  await saveAlbumLookup(albumId, albumGroupId, [])
  expect(await memberships(albumId)).toEqual([legacy])
  expect(await fixture.$count(schema.scrapeJob)).toBe(0)
  expect(fakeFetch).not.toHaveBeenCalled()
})

it('publishes only an explicitly scanned series with retained ranks, exact album reuse and a readable response', async () => {
  const albumId = 'series-scan-library-album'
  await seedAlbum(albumId, 'Library title')
  await seedAlbum('series-scan-unrelated-album', 'Title from MusicBrainz')
  await saveAlbumLookup(albumId, scanAlbumGroupId, [
    seriesRelationship(scanSeriesId, collectionName, '2'),
  ])
  const [collection] = await memberships(albumId)
  if (!collection)
    throw new Error('Expected to discover the series before scanning')

  expect(await albumCollectionScanProviders(collection.id)).toEqual({
    providers: [{ id: provider, label: 'MusicBrainz' }],
  })
  const { jobId, payload, scanUrl } = await scanSeries(
    collection.id,
    scanSeriesId,
    [
      albumRelationship(secondOutsideGroupId, 'Second Outside Album', '7'),
      albumRelationship(scanAlbumGroupId, 'Title from MusicBrainz', '2'),
      albumRelationship(unrankedGroupId, 'Unranked Outside Album'),
      albumRelationship(firstOutsideGroupId, 'First Outside Album', '7'),
    ],
  )
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, jobId),
    }),
  ).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: {
        status: 'complete',
        groups: 4,
        matchedLibrary: 1,
        newShadow: 3,
      },
    },
  })
  const query = AlbumCollectionQuerySchema.parse({
    libraryScope: 'all',
    includeSources: 'true',
  })
  const complete = await getAlbumCollection(collection.id, query)
  expect(complete.sourceLinks).toContainEqual({
    provider,
    providerLabel: 'MusicBrainz',
    name: collectionName,
    url: `https://musicbrainz.org/series/${scanSeriesId}`,
  })
  expect(complete.items.items).toHaveLength(4)
  expect(complete.items.items.find(({ id }) => id === albumId)).toMatchObject({
    title: 'Library title',
    position: 2,
  })
  const library = await getAlbumCollection(collection.id, {
    ...query,
    libraryScope: 'library',
  })
  expect(library.items.items.map(({ id }) => id)).toEqual([albumId])
  const outside = await getAlbumCollection(collection.id, {
    ...query,
    libraryScope: 'outside',
  })
  expect(outside.items.items).toHaveLength(3)
  expect(outside.items.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        title: 'First Outside Album',
        position: 7,
      }),
      expect.objectContaining({
        title: 'Second Outside Album',
        position: 7,
      }),
      expect.objectContaining({
        title: 'Unranked Outside Album',
        position: 0,
      }),
    ]),
  )

  const responses = await readProviderResponseAttempt({
    jobId,
    attempt: 1,
    provider,
  })
  expect(responses).toHaveLength(1)
  const capture = responses[0]?.capture
  expect(capture).toMatchObject({
    phase: 'task',
    request: { url: scanUrl },
    response: { status: 200 },
  })
  const body = capture?.response.body
  if (body?.state !== 'captured')
    throw new Error('Expected a readable series response')
  expect(JSON.parse(body.text)).toEqual(payload)

  const evidence = await fixture.query.catalogObservation.findMany({
    where: and(
      eq(schema.catalogObservation.jobId, jobId),
      eq(schema.catalogObservation.relationshipRole, 'collection-member'),
    ),
  })
  expect(evidence).toHaveLength(4)
  expect(
    evidence.find(({ mediaItemId }) => mediaItemId === albumId),
  ).toMatchObject({
    position: 2,
    responseId: expect.any(String),
  })
})

it('removes an album-derived membership when a newer explicit scan is empty', async () => {
  const albumId = 'empty-scan-album'
  const groupId = randomUUID()
  const seriesId = randomUUID()
  await seedAlbum(albumId, 'Fixture album removed from series')
  const unrelated = await seedUnrelatedMemberships(albumId)
  await saveAlbumLookup(albumId, groupId, [
    seriesRelationship(seriesId, collectionName, '5'),
  ])
  const collection = (await memberships(albumId)).find(
    ({ externalId }) => externalId === seriesId,
  )
  if (!collection)
    throw new Error('Expected the album to establish series membership')
  expect(collection.position).toBe(5)

  const { jobId } = await scanSeries(collection.id, seriesId, [])
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, jobId),
    }),
  ).toMatchObject({
    status: 'succeeded',
    options: { collectionScan: { status: 'complete', groups: 0 } },
  })
  expect(await memberships(albumId)).toEqual(unrelated)
})

it('removes a scan-only membership when a newer album lookup omits that series', async () => {
  const anchorId = 'scan-membership-anchor'
  const anchorGroupId = randomUUID()
  const albumId = 'scan-membership-album'
  const groupId = randomUUID()
  const seriesId = randomUUID()
  await seedAlbum(anchorId, 'Fixture album kept in series')
  await seedAlbum(albumId, 'Fixture album removed from series')
  const unrelated = await seedUnrelatedMemberships(albumId)
  await saveAlbumLookup(anchorId, anchorGroupId, [
    seriesRelationship(seriesId, collectionName, '3'),
  ])
  await saveAlbumLookup(albumId, groupId, [])
  const [collection] = await memberships(anchorId)
  if (!collection)
    throw new Error('Expected the first album to establish the series')

  const { jobId } = await scanSeries(collection.id, seriesId, [
    albumRelationship(anchorGroupId, 'Fixture album kept in series', '3'),
    albumRelationship(groupId, 'Fixture album removed from series', '8'),
  ])
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, jobId),
    }),
  ).toMatchObject({
    status: 'succeeded',
    options: { collectionScan: { status: 'complete', groups: 2 } },
  })
  expect(
    await fixture.query.playlistItem.findFirst({
      where: and(
        eq(schema.playlistItem.playlistId, collection.id),
        eq(schema.playlistItem.mediaItemId, albumId),
      ),
    }),
  ).toMatchObject({ position: 8, admitsToLibrary: false })

  await saveAlbumLookup(albumId, groupId, [])
  expect(await memberships(albumId)).toEqual(unrelated)
  expect(await memberships(anchorId)).toEqual([collection])
})

it('reads catalogue evidence for an existing album, then uses live reads for gaps and a requested refresh', async () => {
  const albumId = 'album-catalogue-job'
  const groupId = '99990000-aaaa-4aaa-8aaa-000000000000'
  const group = {
    id: groupId,
    title: 'Catalogue fixture',
    'primary-type': 'Album',
    'first-release-date': '2001-05-03',
    'artist-credit': [{ artist: { id: artistId, name: 'Fixture Ensemble' } }],
    relations: [],
  }
  const liveGroup = {
    ...group,
    tags: [{ name: 'test tag' }],
    genres: [{ name: 'test genre' }],
  }
  await seedAlbum(albumId, group.title)
  await fixture.insert(schema.mediaItem).values({
    id: 'catalogue-shadow',
    slug: 'catalogue-shadow',
    title: 'Shadow fixture',
    mediaType: 'album',
    inLibrary: false,
  })
  await fixture.insert(schema.providerReference).values({
    id: 'catalogue-ref',
    mediaItemId: albumId,
    provider,
    referenceType: 'release-group',
    externalId: groupId,
  })
  const albums = () =>
    fixture
      .select({
        id: schema.mediaItem.id,
        inLibrary: schema.mediaItem.inLibrary,
      })
      .from(schema.mediaItem)
      .orderBy(asc(schema.mediaItem.id))
  const before = await albums()
  const key = `group:${groupId}`
  const hash = createHash('sha256').update(key).digest('hex')
  const member = gzipSync(JSON.stringify({ kind: 'group', group }))
  const sidecar = Buffer.from(`${hash}\t0\t${member.length}\n`)
  const pack = Buffer.concat([sidecar, member])
  const digest = createHash('sha256').update(pack).digest('hex')
  const pointer = Buffer.from(
    JSON.stringify({
      format: 1,
      revision: 'fixture-revision',
      snapshotDate: '2025-01-01',
      shards: {
        [hash.slice(0, 3)]: [
          digest,
          0,
          sidecar.length,
          sidecar.length,
          member.length,
        ],
      },
    }),
  )
  const read = vi.fn<Parameters<typeof withAlbumCatalogue>[0]>(
    async (name, _limit, range) => {
      if (name === 'current.json') return pointer
      if (name === `packs/${digest}` && range)
        return pack.subarray(range.offset, range.offset + range.length)
      return null
    },
  )
  await withAlbumCatalogue(read, async () => {
    expect(await musicBrainzCatalogueLookup()?.(key)).toMatchObject({
      value: { kind: 'group', group },
    })
    expect(await albums()).toEqual(before)
    // A previous response on the same entity supplies the non-core fields.
    await fixture
      .update(schema.mediaItem)
      .set({
        metadata: albumProviderDetailsMetadata(provider, {
          releaseGroup: liveGroup,
        }),
      })
      .where(eq(schema.mediaItem.id, albumId))
    const start = fakeFetch.mock.calls.length
    for (const mode of ['snapshot', 'partial', 'rescrape']) {
      if (mode === 'partial')
        await fixture
          .update(schema.mediaItem)
          .set({ metadata: null })
          .where(eq(schema.mediaItem.id, albumId))
      if (mode !== 'snapshot')
        fakeFetch.mockImplementationOnce(async (input) => {
          const url = new URL(input instanceof Request ? input.url : input)
          expect(url.pathname).toBe(`/ws/2/release-group/${groupId}`)
          return Response.json(liveGroup)
        })
      const job =
        mode === 'rescrape'
          ? await createRescrapeJob(albumId, provider, null)
          : await createJob(
              {
                provider,
                scope: {
                  mediaType: 'album',
                  mediaItemIds: [albumId],
                  limit: 1,
                },
                options: {},
                confirmBroadRun: true,
              },
              null,
            )
      await processQueuedJobById(job.id, provider, {
        canContinue: async () => true,
        recordOutcome: async () => {},
      })
      const item = await fixture.query.scrapeJobItem.findFirst({
        where: eq(schema.scrapeJobItem.jobId, job.id),
      })
      expect(item?.status, item?.message).toBe('succeeded')
      const snapshot = await fixture.query.providerSnapshot.findFirst({
        where: and(
          eq(schema.providerSnapshot.scrapeJobId, job.id),
          eq(schema.providerSnapshot.provider, provider),
        ),
      })
      expect(snapshot?.payload).toEqual(item?.payload)
      const captures = await readProviderResponseAttempt({
        jobId: job.id,
        jobItemId: item?.id,
        attempt: 1,
        provider,
      })
      if (mode === 'snapshot') {
        expect(fakeFetch).toHaveBeenCalledTimes(start)
        expect(snapshot?.payload).toMatchObject({
          catalogue: { mode: 'snapshot', snapshotDate: '2025-01-01' },
        })
        expect(captures).toHaveLength(0)
        expect(
          (
            await fixture.query.providerCurrentState.findFirst({
              where: and(
                eq(schema.providerCurrentState.mediaItemId, albumId),
                eq(schema.providerCurrentState.provider, provider),
              ),
            })
          )?.lastScrapedAt,
        ).toBeNull()
      } else {
        expect(captures).toHaveLength(1)
        expect(captures[0]?.capture.response.body).toMatchObject({
          state: 'captured',
        })
        if (mode === 'partial')
          expect(snapshot?.payload).toMatchObject({
            catalogue: {
              mode: 'mixed',
              missingFields: expect.arrayContaining(['tags']),
            },
          })
        else {
          // A separate Core gap check may read the reference packs after the
          // requested live scrape. The API snapshot must still be entirely live.
          expect(snapshot?.payload).toEqual({ releaseGroup: liveGroup })
          expect(
            await fixture.query.musicBrainzCoreMatch.findFirst({
              where: eq(schema.musicBrainzCoreMatch.mediaItemId, albumId),
            }),
          ).toMatchObject({ status: 'automatic' })
        }
      }
    }
    expect(fakeFetch).toHaveBeenCalledTimes(start + 2)
    expect(await albums()).toEqual(before)
  })
})
