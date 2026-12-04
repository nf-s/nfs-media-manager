import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { and, asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { JsonValue } from '@repo/media-plugin-sdk'
import { env } from '@/env'
import { albumProviderDetailsMetadata } from '@/lib/album-provider-details'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import * as schema from '@/schemas/db'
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
import {
  readProviderReplayJobScope,
  reconstructProviderReplayContext,
} from '@/services/provider-response-context'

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

async function seedAlbum(id: string, title: string, inLibrary = true) {
  await fixture.insert(schema.mediaItem).values({
    id,
    title,
    slug: id,
    mediaType: 'album',
    inLibrary,
  })
  await fixture.insert(schema.album).values({ mediaItemId: id })
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: id,
    artistId: 'fixture-artist',
    role: 'artist',
  })
}

it('uses a foreign ID to address a forced live read and preserves that address for offline replay', async () => {
  const albumId = 'forced-album-address'
  const spotifyId = 'A'.repeat(22)
  const groupId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const editionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const group = {
    id: groupId,
    title: 'Fixture addressed album',
    'artist-credit': [{ artist: { id: artistId, name: 'Fixture Ensemble' } }],
    relations: [],
  }
  await seedAlbum(albumId, group.title)
  await fixture.insert(schema.providerReference).values({
    id: 'forced-address-spotify',
    mediaItemId: albumId,
    provider: 'spotify',
    referenceType: 'album',
    externalId: spotifyId,
  })
  const rows: Record<string, JsonValue> = {
    [`spotify:${spotifyId}`]: {
      kind: 'candidates',
      groupIds: [groupId],
      editionIds: [editionId],
      truncated: false,
    },
    [`group:${groupId}`]: { kind: 'group', group },
    [`edition:${editionId}`]: {
      kind: 'edition',
      groupId,
      edition: {
        ...group,
        id: editionId,
        relations: [
          {
            type: 'free streaming',
            'type-id': '08445ccf-7b99-4438-9f9a-fb9ac18099ee',
            direction: 'forward',
            'target-type': 'url',
            url: { resource: 'https://open.spotify.com/album/' + spotifyId },
          },
        ],
      },
    },
  }
  const files = new Map<string, Buffer>()
  const shards: Record<string, [string, number, number, number, number]> = {}
  for (const [key, row] of Object.entries(rows)) {
    const hash = createHash('sha256').update(key).digest('hex')
    const prefix = hash.slice(0, 3)
    if (shards[prefix]) throw new Error('Fixture keys need distinct shards')
    const body = gzipSync(JSON.stringify(row))
    const index = Buffer.from(`${hash}\t0\t${body.length}\n`)
    const file = Buffer.concat([index, body])
    const fileId = createHash('sha256').update(file).digest('hex')
    files.set(`packs/${fileId}`, file)
    shards[prefix] = [fileId, 0, index.length, index.length, body.length]
  }
  const pointer = Buffer.from(
    JSON.stringify({
      format: 1,
      revision: 'fixture-forced-address',
      snapshotDate: '2026-11-15',
      shards,
    }),
  )
  const read = vi.fn<Parameters<typeof withAlbumCatalogue>[0]>(
    async (name, _limit, range) =>
      name === 'current.json'
        ? pointer
        : range
          ? (files
              .get(name)
              ?.subarray(range.offset, range.offset + range.length) ?? null)
          : null,
  )
  const requests = fakeFetch.mock.calls.length
  fakeFetch.mockImplementationOnce(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input)
    expect(url.pathname).toBe('/ws/2/release-group/' + groupId)
    expect(read.mock.calls.length).toBe(7)
    return Response.json(group)
  })
  const job = await withAlbumCatalogue(read, async () => {
    const live = await createRescrapeJob(albumId, provider, null)
    await processQueuedJobById(live.id, provider, {
      canContinue: async () => true,
      recordOutcome: async () => {},
    })
    return live
  })
  expect(fakeFetch).toHaveBeenCalledTimes(requests + 1)
  // Request addressing is bounded above. Downstream discovery can independently inspect live IDs.
  expect(
    read.mock.calls.filter(([name]) => name === 'current.json').length,
  ).toBeLessThanOrEqual(2)
  const item = await fixture.query.scrapeJobItem.findFirst({
    where: eq(schema.scrapeJobItem.jobId, job.id),
  })
  expect(item?.status, item?.message).toBe('succeeded')
  if (!item) throw new Error('Expected forced album job item')
  expect(item.payload).toMatchObject({
    releaseGroup: group,
    catalogueAttempts: [
      { purpose: 'forced-album-address', externalId: groupId },
    ],
  })
  expect(
    await fixture.query.providerCurrentState.findFirst({
      where: and(
        eq(schema.providerCurrentState.mediaItemId, albumId),
        eq(schema.providerCurrentState.provider, provider),
      ),
    }),
  ).toMatchObject({ lastScrapedAt: expect.any(Date) })
  await fixture
    .update(schema.providerReference)
    .set({ externalId: albumGroupId })
    .where(
      and(
        eq(schema.providerReference.mediaItemId, albumId),
        eq(schema.providerReference.provider, provider),
      ),
    )
  const scope = {
    jobId: job.id,
    jobItemId: item.id,
    artistId: null,
    attempt: item.attemptCount,
  }
  const replay = await readProviderReplayJobScope(scope)
  if (!replay) throw new Error('Missing forced replay context')
  expect(
    await reconstructProviderReplayContext(scope, replay, [
      { phase: 'media', artistId: null },
    ]),
  ).toMatchObject({
    inputs: [
      {
        context: {
          existingReferences: expect.arrayContaining([
            expect.objectContaining({
              referenceType: 'release-group',
              externalId: groupId,
              metadata: {
                sourceProvider: provider,
                identifiedBy: 'musicbrainz-core',
              },
            }),
          ]),
        },
      },
    ],
  })
  expect(fakeFetch).toHaveBeenCalledTimes(requests + 1)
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
