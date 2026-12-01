import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { and, asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  PluginNormalizedResultSchema,
  type JsonValue,
} from '@repo/media-plugin-sdk'
import { AlbumCollectionQuerySchema } from '@repo/schemas/album-collections'
import { MusicBrainzCoreEvidenceSchema } from '@repo/schemas/musicbrainz-core'
import {
  coreSeriesAlbumMetadataKey,
  type SeriesMemberRosterPage,
} from '@repo/schemas/musicbrainz-series-directory'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { env } from '@/env'
import { albumProviderDetailsMetadata } from '@/lib/album-provider-details'
import { nativeCollectionId } from '@/lib/media-utils'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import * as schema from '@/schemas/db'
import {
  albumCollectionScanProviders,
  queueAlbumCollectionScan,
  queuePinnedAlbumSeriesImport,
} from '@/services/album-collection-scan'
import {
  queueBulkAlbumSeriesWindow,
  readBulkAlbumSeriesState,
  verifyBulkAlbumSeriesCanary,
  withLocalAlbumSeriesImport,
} from '@/services/bulk-album-series-import'
import type {
  BulkSeriesEntry,
  BulkSeriesPlan,
} from '@/services/bulk-album-series-plan'
import { getAlbumCollection } from '@/services/collections'
import { patchAlbum } from '@/services/media'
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
import { applyProviderResult } from '@/services/provider-state'
import {
  dismissCoreMatch,
  persistManualCoreMatch,
} from '@/services/musicbrainz-core-state'
import { musicBrainzSourceMatches } from '@/services/musicbrainz-source-matches'
import { backfillCoreSeriesPage } from '@/services/musicbrainz-core-series'
import { readPinnedSeriesMembers } from '@/services/pinned-series-members'
import { undoSeriesRankMatch } from '@/services/musicbrainz-series-rank-matches'
import * as seriesMatchGuards from '@/services/musicbrainz-series-rank-matches'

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

function acceptedCoreMatch(
  relations: ReturnType<typeof seriesRelationship>[],
  groupId = albumGroupId,
) {
  return {
    ...MusicBrainzCoreEvidenceSchema.parse({
      revision: 'fixture-core-series',
      snapshotDate: '2026-11-15',
      matchedBy: 'release-group',
      identities: [
        { provider, referenceType: 'release-group', externalId: groupId },
      ],
    }),
    record: {
      group: {
        id: groupId,
        title: 'Core album',
        'artist-credit': [
          { artist: { id: artistId, name: 'Fixture Ensemble' } },
        ],
        relations,
      },
    },
  }
}

function compactAlbumFixture(
  roster: SeriesMemberRosterPage,
  revision: string,
  snapshotDate: string,
) {
  const byShard = new Map<string, Map<string, Buffer>>()
  for (const member of roster.members) {
    if (member.entityType !== 'release_group') continue
    const key = createHash('sha256').update(`group:${member.id}`).digest('hex')
    const prefix = key.slice(0, 3)
    const records = byShard.get(prefix) ?? new Map<string, Buffer>()
    records.set(
      key,
      gzipSync(
        JSON.stringify({
          kind: 'group',
          group: { id: member.id, title: member.title, relations: [] },
        }),
      ),
    )
    byShard.set(prefix, records)
  }
  const shards: Record<string, unknown> = {}
  const packs = new Map<string, Buffer>()
  for (const [prefix, records] of byShard) {
    const bodies: Buffer[] = []
    const lines: string[] = []
    let bytes = 0
    for (const [key, body] of [...records].sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      lines.push(`${key}\t${bytes}\t${body.length}\n`)
      bodies.push(body)
      bytes += body.length
    }
    const index = Buffer.from(lines.join(''))
    const packed = Buffer.concat([index, ...bodies])
    const digest = createHash('sha256').update(packed).digest('hex')
    shards[prefix] = [digest, 0, index.length, index.length, bytes]
    packs.set(`packs/${digest}`, packed)
  }
  const manifest = Buffer.from(
    JSON.stringify({
      format: 1,
      complete: true,
      revision,
      snapshotDate,
      shards,
    }),
  )
  return (path: string, range?: { offset: number; length: number }) => {
    if (path === 'current.json') return manifest
    const packed = packs.get(path)
    return packed && range
      ? packed.subarray(range.offset, range.offset + range.length)
      : null
  }
}

function pinnedCollectionFixture(
  roster: SeriesMemberRosterPage,
  mirrorCommit: string,
  snapshotDate: string,
) {
  const key = createHash('sha256')
    .update(`series:${roster.seriesId}:${roster.page}`)
    .digest('hex')
  const payload = gzipSync(JSON.stringify(roster))
  const sidecar = Buffer.from(`${key}\t0\t${payload.length}\n`)
  const identity = createHash('sha256').update(payload).digest('hex')
  const packed = Buffer.concat([sidecar, payload])
  const revision = `core-series-members-${snapshotDate}-${mirrorCommit.slice(0, 12)}-v3`
  const archive = `${snapshotDate}-${mirrorCommit.slice(0, 12)}`
  const compact = compactAlbumFixture(
    roster,
    `musicbrainz-${archive}-v1`,
    snapshotDate,
  )
  return {
    revision,
    read: vi.fn<Parameters<typeof withAlbumCatalogue>[0]>(
      async (path, _limit, range) =>
        path === 'series-members/current.json'
          ? Buffer.from(
              JSON.stringify({
                format: 1,
                complete: true,
                revision,
                snapshotDate,
                lane: 'series-members',
                shards: {
                  [key.slice(0, 3)]: [
                    identity,
                    0,
                    sidecar.length,
                    sidecar.length,
                    payload.length,
                  ],
                },
              }),
            )
          : path === `album-edition-urls/snapshots/${archive}.json`
            ? Buffer.from(
                JSON.stringify({
                  format: 1,
                  complete: true,
                  snapshotDate,
                  lane: 'album-edition-urls',
                  revision: `core-edition-urls-${archive}-v2`,
                  shards: {},
                }),
              )
            : path === `series-members/packs/${identity}` && range
              ? packed.subarray(range.offset, range.offset + range.length)
              : compact(path, range),
    ),
  }
}

function pinnedEditionSourceFixture(input: {
  releaseId: string
  groupId: string
  snapshotDate: string
  mirrorCommit: string
  discogsId: string
}) {
  const archive = `${input.snapshotDate}-${input.mirrorCommit.slice(0, 12)}`
  const revision = `core-edition-urls-${archive}-v2`
  const key = createHash('sha256')
    .update(`edition:${input.releaseId}`)
    .digest('hex')
  const body = gzipSync(
    JSON.stringify({
      kind: 'edition-urls',
      id: input.releaseId,
      canonicalId: input.releaseId,
      groupId: input.groupId,
      addresses: [
        {
          service: 'discogs',
          referenceType: 'release',
          externalId: input.discogsId,
          url: `https://www.discogs.com/release/${input.discogsId}`,
          relationship: 'discogs',
        },
      ],
    }),
  )
  const sidecar = Buffer.from(`${key}\t0\t${body.length}\n`)
  const packed = Buffer.concat([sidecar, body])
  const digest = createHash('sha256').update(packed).digest('hex')
  return async (
    path: string,
    _limit: number,
    range?: { offset: number; length: number },
  ) => {
    if (path === `album-edition-urls/snapshots/${archive}.json`)
      return Buffer.from(
        JSON.stringify({
          format: 1,
          complete: true,
          revision,
          snapshotDate: input.snapshotDate,
          lane: 'album-edition-urls',
          shards: {
            [key.slice(0, 3)]: [
              digest,
              0,
              sidecar.length,
              sidecar.length,
              body.length,
            ],
          },
        }),
      )
    if (path === `album-edition-urls/packs/${digest}` && range)
      return packed.subarray(range.offset, range.offset + range.length)
    return null
  }
}

async function combinePinnedCollectionFixtures(
  cores: ReturnType<typeof pinnedCollectionFixture>[],
  revision: string,
  snapshotDate: string,
): Promise<Parameters<typeof withAlbumCatalogue>[0]> {
  const shards: Record<string, unknown> = {}
  for (const core of cores) {
    const bytes = await core.read('series-members/current.json', 1024 * 1024)
    if (!bytes) throw new Error('The test catalogue has no manifest')
    Object.assign(shards, JSON.parse(Buffer.from(bytes).toString()).shards)
  }
  if (Object.keys(shards).length !== cores.length)
    throw new Error('Fixture entries must use distinct shards')
  return async (key, limit, range) => {
    if (key === 'series-members/current.json')
      return Buffer.from(
        JSON.stringify({
          format: 1,
          complete: true,
          revision,
          snapshotDate,
          lane: 'series-members',
          shards,
        }),
      )
    for (const core of cores) {
      const bytes = await core.read(key, limit, range)
      if (bytes) return bytes
    }
    return null
  }
}

async function seedPinnedCollection(
  entityType: 'release_group' | 'release' | 'work',
  saved = true,
  id = randomUUID(),
) {
  const collectionId = saved ? `pinned:${id}` : nativeCollectionId(provider, id)
  const revision = 'e'.repeat(40)
  const snapshotDate = '2026-11-28'
  await fixture.insert(schema.musicBrainzSeries).values({
    id,
    name: 'Fixture pinned series',
    typeId: randomUUID(),
    type: entityType === 'release' ? 'Release series' : 'Release group series',
    entityType,
    ordering: 'automatic',
    disambiguation: '',
    aliases: [],
    revision,
    snapshotDate,
  })
  if (saved)
    await fixture.insert(schema.playlist).values({
      id: collectionId,
      name: 'Fixture pinned series',
      kind: 'collection',
      catalogProvider: 'musicbrainz',
      catalogExternalId: id,
    })
  return { id, collectionId, revision, snapshotDate }
}

async function importPinnedFixture(
  collectionId: string,
  read: Parameters<typeof withAlbumCatalogue>[0],
) {
  const { jobId } = await queueAlbumCollectionScan(collectionId, provider, null)
  await withAlbumCatalogue(read, () =>
    processQueuedJobById(jobId, provider, {
      canContinue: async () => true,
      recordOutcome: async () => {},
    }),
  )
  return jobId
}

it('queues an eligible empty series without a shell, retains its receipt and resumes without a second job', async () => {
  const series = await seedPinnedCollection('release_group', false)
  const roster: SeriesMemberRosterPage = {
    seriesId: series.id,
    total: 0,
    page: 1,
    pageSize: 50,
    members: [],
  }
  const core = pinnedCollectionFixture(
    roster,
    series.revision,
    series.snapshotDate,
  )
  const batchId = randomUUID()
  const entry = {
    seriesId: series.id,
    entityType: 'release_group',
    members: 0,
    saved: false,
  } satisfies import('@/services/bulk-album-series-plan').BulkSeriesEntry
  const plan = {
    pin: {
      revision: core.revision,
      mirrorCommit: series.revision,
      snapshotDate: series.snapshotDate,
    },
    eligibilityDigest: 'f'.repeat(64),
    entries: [entry],
  }
  expect(
    await queueBulkAlbumSeriesWindow(plan, plan.entries, batchId, false),
  ).toMatchObject({ queued: 1 })
  const [before] = await readBulkAlbumSeriesState(plan, plan.entries, batchId)
  if (!before?.lastJob) throw new Error('No bulk import job was queued')
  expect(before).toMatchObject({ complete: false, lastStatus: 'queued' })
  expect(
    await fixture.query.playlist.findFirst({
      where: eq(schema.playlist.id, series.collectionId),
    }),
  ).toBeUndefined()
  expect(
    await queueBulkAlbumSeriesWindow(plan, plan.entries, batchId, false),
  ).toMatchObject({ queued: 0, active: 1 })
  await withAlbumCatalogue(core.read, () =>
    processQueuedJobById(before.lastJob ?? '', provider, {
      canContinue: async () => true,
      recordOutcome: async () => {},
    }),
  )
  const [published] = await readBulkAlbumSeriesState(
    plan,
    plan.entries,
    batchId,
  )
  if (!published?.scanId || !published.completeJob)
    throw new Error('The completed import has no scan ID')
  expect(published).toMatchObject({ complete: true, lastStatus: 'succeeded' })
  const { scanId, completeJob, collectionId } = published
  await withAlbumCatalogue(core.read, () =>
    verifyBulkAlbumSeriesCanary(plan, entry, {
      scanId,
      completeJob,
      collectionId,
    }),
  )
  expect(
    await queueBulkAlbumSeriesWindow(plan, plan.entries, batchId, false),
  ).toMatchObject({ queued: 0, complete: 1 })
  expect(
    await fixture.query.playlist.findFirst({
      where: eq(schema.playlist.id, series.collectionId),
    }),
  ).toMatchObject({
    kind: 'collection',
    catalogExternalId: series.id,
    addedToLibrary: false,
    snapshotId: scanId,
  })
  expect(fakeFetch).not.toHaveBeenCalled()
})

it('publishes a group and release empty wave with independent exact receipts', async () => {
  const [group, release] = await Promise.all([
    seedPinnedCollection(
      'release_group',
      false,
      'b0000000-0000-4000-8000-000000000001',
    ),
    seedPinnedCollection(
      'release',
      false,
      'b0000000-0000-4000-8000-000000000002',
    ),
  ])
  const inputs = [group, release].map((series) =>
    pinnedCollectionFixture(
      {
        seriesId: series.id,
        total: 0,
        page: 1,
        pageSize: 50,
        members: [],
      },
      series.revision,
      series.snapshotDate,
    ),
  )
  const revision = `core-series-members-${group.snapshotDate}-${group.revision.slice(0, 12)}-v3`
  const read = await combinePinnedCollectionFixtures(
    inputs,
    revision,
    group.snapshotDate,
  )
  const plan: BulkSeriesPlan = {
    pin: {
      revision,
      mirrorCommit: group.revision,
      snapshotDate: group.snapshotDate,
    },
    eligibilityDigest: 'f'.repeat(64),
    entries: [
      {
        seriesId: group.id,
        entityType: 'release_group',
        members: 0,
        saved: false,
      },
      { seriesId: release.id, entityType: 'release', members: 0, saved: false },
    ],
  }
  const batch = randomUUID()
  const run = () =>
    withAlbumCatalogue(read, () =>
      withLocalAlbumSeriesImport((canContinue) =>
        queueBulkAlbumSeriesWindow(plan, plan.entries, batch, false, {
          canContinue,
          concurrency: 2,
          batchEmpty: true,
        }),
      ),
    )
  expect(await run()).toMatchObject({ processed: 2, active: 0 })
  const state = await readBulkAlbumSeriesState(plan, plan.entries, batch)
  expect(new Set(state.map((row) => row.completeJob)).size).toBe(2)
  for (const { entry, complete, collectionId, completeJob, scanId } of state) {
    if (!complete || !completeJob || !scanId)
      throw new Error('The empty series was not published with a receipt')
    await withAlbumCatalogue(read, () =>
      verifyBulkAlbumSeriesCanary(plan, entry, {
        collectionId,
        completeJob,
        scanId,
      }),
    )
  }
  expect(await run()).toMatchObject({ processed: 0, complete: 2 })
})

it('refuses non-Album bulk imports and a crossed roster revision without leaving a playlist shell', async () => {
  const [series, work] = await Promise.all([
    seedPinnedCollection('release', false),
    seedPinnedCollection('work', false),
  ])
  const revision = `core-series-members-${series.snapshotDate}-${series.revision.slice(0, 12)}-v4`
  const batchId = randomUUID()
  await expect(
    queuePinnedAlbumSeriesImport({
      seriesId: work.id,
      collectionId: work.collectionId,
      revision,
      batchId,
    }),
  ).rejects.toThrow('pinned Album series')
  const { id: jobId } = await queuePinnedAlbumSeriesImport({
    seriesId: series.id,
    collectionId: series.collectionId,
    revision,
    batchId,
  })
  const core = pinnedCollectionFixture(
    { seriesId: series.id, total: 0, page: 1, pageSize: 50, members: [] },
    series.revision,
    series.snapshotDate,
  )
  await withAlbumCatalogue(core.read, () =>
    processQueuedJobById(jobId, provider, {
      canContinue: async () => true,
      recordOutcome: async () => {},
    }),
  )
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, jobId),
    }),
  ).toMatchObject({
    status: 'failed',
    errorMessage: expect.stringContaining(
      'The pinned MusicBrainz series import revision changed.',
    ),
  })
  expect(
    await fixture.query.playlist.findFirst({
      where: eq(schema.playlist.id, series.collectionId),
    }),
  ).toBeUndefined()
  expect(
    await fixture.query.providerResponse.findFirst({
      where: eq(schema.providerResponse.jobId, jobId),
    }),
  ).toBeUndefined()
})

it('claims an interrupted local import on a new lease and resumes the staged job', async () => {
  const series = await seedPinnedCollection('release_group', false)
  const core = pinnedCollectionFixture(
    { seriesId: series.id, total: 0, page: 1, pageSize: 50, members: [] },
    series.revision,
    series.snapshotDate,
  )
  const target = {
    seriesId: series.id,
    collectionId: series.collectionId,
    revision: core.revision,
    batchId: randomUUID(),
  }
  const realLease = vi.fn<() => Promise<boolean>>()
  await expect(
    withAlbumCatalogue(core.read, () =>
      withLocalAlbumSeriesImport(async (canContinue) => {
        realLease
          .mockImplementationOnce(canContinue)
          .mockRejectedValue(new Error('Fixture disconnected runner'))
        return queuePinnedAlbumSeriesImport({
          ...target,
          localLease: realLease,
        })
      }),
    ),
  ).rejects.toThrow('ownership check failed')
  const [abandoned] = await fixture
    .select()
    .from(schema.scrapeJob)
    .where(
      and(
        eq(schema.scrapeJob.status, 'running'),
        eq(schema.scrapeJob.provider, provider),
      ),
    )
  if (!abandoned) throw new Error('The interrupted job should still be running')
  const finished = await withAlbumCatalogue(core.read, () =>
    withLocalAlbumSeriesImport((localLease) =>
      queuePinnedAlbumSeriesImport({
        ...target,
        localLease,
        retryOf: abandoned.id,
      }),
    ),
  )
  expect(finished.status).toBe('succeeded')
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, abandoned.id),
    }),
  ).toMatchObject({
    status: 'failed',
    options: { retryJobId: finished.id, localSeriesInterrupted: true },
  })
  expect(
    await fixture.query.playlist.findFirst({
      where: eq(schema.playlist.id, series.collectionId),
    }),
  ).toMatchObject({
    catalogExternalId: series.id,
    snapshotId: abandoned.id,
  })
})

it('falls back on a source overlap without creating duplicate album shadows', async () => {
  const [left, right] = await Promise.all([
    seedPinnedCollection(
      'release_group',
      false,
      'a0000000-0000-4000-8000-000000000001',
    ),
    seedPinnedCollection(
      'release_group',
      false,
      'a0000000-0000-4000-8000-000000000002',
    ),
  ])
  const group = randomUUID()
  const artistCredit = {
    name: 'Fixture parallel credit',
    musicbrainzId: artistId,
    billingOrder: 0,
    joinPhrase: '',
  }
  const cores = [left, right].map((series, index) =>
    pinnedCollectionFixture(
      {
        seriesId: series.id,
        total: 1,
        page: 1,
        pageSize: 50,
        members: [
          {
            id: group,
            number: 'A',
            entityType: 'release_group',
            relationId: index + 1,
            title: 'Fixture parallel album',
            artist: artistCredit.name,
            artistCredits: [artistCredit],
            sourceOrder: 0,
            ended: false,
          },
        ],
      },
      series.revision,
      series.snapshotDate,
    ),
  )
  const shards: Record<string, unknown> = {}
  for (const core of cores) {
    const bytes = await core.read('series-members/current.json', 1024 * 1024)
    if (!bytes) throw new Error('The test catalogue has no manifest')
    Object.assign(shards, JSON.parse(Buffer.from(bytes).toString()).shards)
  }
  const revision = `core-series-members-${left.snapshotDate}-${left.revision.slice(0, 12)}-v3`
  const read: Parameters<typeof withAlbumCatalogue>[0] = async (
    key,
    limit,
    range,
  ) => {
    if (key === 'series-members/current.json')
      return Buffer.from(
        JSON.stringify({
          format: 1,
          complete: true,
          revision,
          snapshotDate: left.snapshotDate,
          lane: 'series-members',
          shards,
        }),
      )
    for (const core of cores) {
      const bytes = await core.read(key, limit, range)
      if (bytes) return bytes
    }
    return null
  }
  const batchId = randomUUID()
  const plan: BulkSeriesPlan = {
    pin: {
      revision,
      mirrorCommit: left.revision,
      snapshotDate: left.snapshotDate,
    },
    eligibilityDigest: 'f'.repeat(64),
    entries: [left, right].map(
      (series): BulkSeriesEntry => ({
        seriesId: series.id,
        entityType: 'release_group',
        members: 1,
        saved: false,
      }),
    ),
  }
  const outcomes = await withAlbumCatalogue(read, () =>
    withLocalAlbumSeriesImport((canContinue) =>
      queueBulkAlbumSeriesWindow(plan, plan.entries, batchId, false, {
        canContinue,
        concurrency: 2,
        batchNewShadows: true,
      }),
    ),
  )
  expect(outcomes).toMatchObject({
    processed: 2,
    batchedShadows: 1,
    needsRetry: 0,
  })
  const ownership = await fixture.query.providerReference.findMany({
    where: eq(schema.providerReference.externalId, group),
  })
  expect(ownership).toHaveLength(1)
  const [owner] = ownership
  if (!owner) throw new Error('The shared source identity has no owner')
  const linked = await fixture.query.playlistItem.findMany({
    where: eq(schema.playlistItem.mediaItemId, owner.mediaItemId),
  })
  expect(new Set(linked.map((row) => row.playlistId))).toEqual(
    new Set([left.collectionId, right.collectionId]),
  )
  expect(
    (await readBulkAlbumSeriesState(plan, plan.entries, batchId)).every(
      (row) => row.complete,
    ),
  ).toBe(true)
})

it('batches an independent new shadow prefix and retains the regular held and native decisions', async () => {
  const batchId = randomUUID()
  const series = await Promise.all(
    [1, 2, 3, 4].map((number) =>
      seedPinnedCollection(
        'release_group',
        false,
        `c0000000-0000-4000-8000-00000000000${number}`,
      ),
    ),
  )
  const sourceGroups = series.map(() => randomUUID())
  const titles = [
    'Fixture independent first',
    'Fixture independent second',
    'Fixture batch held',
    'Fixture batch native',
  ]
  await seedAlbum('fixture-batch-held-one', titles[2] ?? '')
  await seedAlbum('fixture-batch-held-two', titles[2] ?? '')
  await seedAlbum('fixture-batch-native', titles[3] ?? '')
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: 'fixture-batch-native',
    provider,
    referenceType: 'release-group',
    externalId: sourceGroups[3] ?? '',
  })
  const cores = series.map((item, index) =>
    pinnedCollectionFixture(
      {
        seriesId: item.id,
        page: 1,
        pageSize: 50,
        total: 1,
        members: [
          {
            id: sourceGroups[index] ?? '',
            entityType: 'release_group',
            relationId: 500 + index,
            title: titles[index] ?? '',
            artist: 'Fixture Ensemble',
            number: index === 0 ? 'Side One' : '4',
            sourceOrder: index,
            ended: false,
            uniqueCreditTitle: true,
            releaseDate: '1983-04',
            artistCredits: [
              {
                name: 'Fixture Ensemble',
                musicbrainzId: artistId,
                billingOrder: 0,
                joinPhrase: '',
              },
            ],
          },
        ],
      },
      item.revision,
      item.snapshotDate,
    ),
  )
  const [first] = series
  if (!first) throw new Error('The batch fixture needs a series')
  const revision = `core-series-members-${first.snapshotDate}-${first.revision.slice(0, 12)}-v3`
  const read = await combinePinnedCollectionFixtures(
    cores,
    revision,
    first.snapshotDate,
  )
  const plan: BulkSeriesPlan = {
    pin: {
      revision,
      mirrorCommit: first.revision,
      snapshotDate: first.snapshotDate,
    },
    eligibilityDigest: 'f'.repeat(64),
    entries: series.map((item) => ({
      seriesId: item.id,
      entityType: 'release_group',
      members: 1,
      saved: false,
    })),
  }
  const result = await withAlbumCatalogue(read, () =>
    withLocalAlbumSeriesImport((canContinue) =>
      queueBulkAlbumSeriesWindow(plan, plan.entries, batchId, false, {
        canContinue,
        concurrency: 2,
        batchNewShadows: true,
      }),
    ),
  )
  expect(result).toMatchObject({
    processed: 4,
    batchedShadows: 2,
    needsRetry: 0,
  })
  const published = await readBulkAlbumSeriesState(plan, plan.entries, batchId)
  expect(new Set(published.map((row) => row.completeJob)).size).toBe(4)
  for (const row of published) {
    if (!row.complete || !row.scanId || !row.completeJob)
      throw new Error('A batch publication has no receipt')
    const { scanId, completeJob, collectionId } = row
    await withAlbumCatalogue(read, () =>
      verifyBulkAlbumSeriesCanary(plan, row.entry, {
        scanId,
        completeJob,
        collectionId,
      }),
    )
  }
  const [firstJob, secondJob, held, native] = published
  for (const row of [firstJob, secondJob]) {
    const evidence = await fixture.query.catalogObservation.findFirst({
      where: and(
        eq(schema.catalogObservation.jobId, row?.completeJob ?? ''),
        eq(schema.catalogObservation.relationshipRole, 'collection-member'),
      ),
    })
    expect(evidence).toMatchObject({
      details: {
        decision: 'newShadow',
        createdMembership: true,
        releaseDate: '1983-04',
      },
    })
  }
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, held?.collectionId ?? ''),
    }),
  ).toHaveLength(0)
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, native?.collectionId ?? ''),
    }),
  ).toMatchObject([{ mediaItemId: 'fixture-batch-native' }])
})

async function concurrentSeriesFixture(name: string) {
  const series = await seedPinnedCollection('release_group', false)
  const groupId = randomUUID()
  const albumId = `fixture-concurrent-${randomUUID()}`
  await seedAlbum(albumId, `${name} existing owner`)
  const core = pinnedCollectionFixture(
    {
      seriesId: series.id,
      total: 1,
      page: 1,
      pageSize: 50,
      members: [
        {
          id: groupId,
          entityType: 'release_group',
          relationId: 900,
          title: `${name} source title`,
          artist: 'Fixture Ensemble',
          number: '2',
          sourceOrder: 0,
          ended: false,
          artistCredits: [
            {
              name: 'Fixture Ensemble',
              musicbrainzId: artistId,
              billingOrder: 0,
              joinPhrase: '',
            },
          ],
        },
      ],
    },
    series.revision,
    series.snapshotDate,
  )
  const plan: BulkSeriesPlan = {
    pin: {
      revision: core.revision,
      mirrorCommit: series.revision,
      snapshotDate: series.snapshotDate,
    },
    eligibilityDigest: 'f'.repeat(64),
    entries: [
      {
        seriesId: series.id,
        entityType: 'release_group',
        members: 1,
        saved: false,
      },
    ],
  }
  return { series, albumId, groupId, core, plan, batchId: randomUUID() }
}

it('defers a grouped claim while a separate unreserved writer is assigning the native identity', async () => {
  const { series, albumId, groupId, core, plan, batchId } =
    await concurrentSeriesFixture('Fixture grouped contention')
  const writer = await pool.connect()
  const run = () =>
    withAlbumCatalogue(core.read, () =>
      withLocalAlbumSeriesImport((canContinue) =>
        queueBulkAlbumSeriesWindow(plan, plan.entries, batchId, false, {
          canContinue,
          concurrency: 1,
          batchNewShadows: true,
        }),
      ),
    )
  try {
    await writer.query('begin')
    await writer.query(
      'insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values ($1,$2,$3,$4,$5)',
      [randomUUID(), albumId, provider, 'release-group', groupId],
    )
    expect(await run()).toMatchObject({
      deferred: true,
      advanced: 0,
      processed: 0,
    })
    expect(
      await fixture.query.playlist.findFirst({
        where: eq(schema.playlist.id, series.collectionId),
      }),
    ).toBeUndefined()
    await writer.query('commit')
  } finally {
    await writer.query('rollback')
    writer.release()
  }
  expect(await run()).toMatchObject({
    deferred: false,
    batchedShadows: 0,
    processed: 1,
  })
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, series.collectionId),
    }),
  ).toMatchObject([{ mediaItemId: albumId }])
  expect(
    await fixture.query.providerReference.findMany({
      where: eq(schema.providerReference.externalId, groupId),
    }),
  ).toHaveLength(1)
})

it('keeps a separate writer from changing identity inputs during a grouped decision', async () => {
  const { albumId, groupId, core, plan, batchId } =
    await concurrentSeriesFixture('Fixture grouped reservation')
  const writer = await pool.connect()
  try {
    let checks = 0
    const result = await withAlbumCatalogue(core.read, () =>
      withLocalAlbumSeriesImport((canContinue) =>
        queueBulkAlbumSeriesWindow(plan, plan.entries, batchId, false, {
          concurrency: 1,
          batchNewShadows: true,
          canContinue: async () => {
            if (++checks === 2) {
              await writer.query('begin')
              await writer.query("set local lock_timeout = '100ms'")
              await expect(
                writer.query(
                  'insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values ($1,$2,$3,$4,$5)',
                  [randomUUID(), albumId, provider, 'release-group', groupId],
                ),
              ).rejects.toMatchObject({ code: '55P03' })
              await writer.query('rollback')
            }
            return canContinue()
          },
        }),
      ),
    )
    expect(checks).toBe(2)
    expect(result).toMatchObject({
      deferred: false,
      batchedShadows: 1,
      processed: 1,
    })
    expect(
      await fixture.query.providerReference.findMany({
        where: eq(schema.providerReference.externalId, groupId),
      }),
    ).toHaveLength(1)
  } finally {
    await writer.query('rollback')
    writer.release()
  }
})

it('retries a regular pinned publication if an ordinary Album edit claims its planned native identity', async () => {
  const { series, albumId, groupId, core, plan, batchId } =
    await concurrentSeriesFixture('Fixture regular ownership race')
  const readGuard = seriesMatchGuards.readSeriesGroupMatchGuard
  const race = vi
    .spyOn(seriesMatchGuards, 'readSeriesGroupMatchGuard')
    .mockImplementationOnce(async (...args) => {
      await patchAlbum(
        albumId,
        {
          referenceOverrides: [
            { provider, referenceType: 'release-group', externalId: groupId },
          ],
        },
        null,
      )
      return readGuard(...args)
    })
  try {
    const result = await withAlbumCatalogue(core.read, () =>
      withLocalAlbumSeriesImport((canContinue) =>
        queueBulkAlbumSeriesWindow(plan, plan.entries, batchId, false, {
          canContinue,
          concurrency: 1,
        }),
      ),
    )
    expect(result).toMatchObject({
      processed: 1,
      batchedShadows: 0,
      needsRetry: 0,
    })
  } finally {
    race.mockRestore()
  }
  const [state] = await readBulkAlbumSeriesState(plan, plan.entries, batchId)
  expect(state).toMatchObject({ complete: true })
  const completed = await fixture.query.scrapeJob.findFirst({
    where: eq(schema.scrapeJob.id, state?.completeJob ?? ''),
  })
  const originalId = completed?.options.retryOf
  if (typeof originalId !== 'string')
    throw new Error('The regular publication did not retry its staged scan')
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, originalId),
    }),
  ).toMatchObject({
    status: 'failed',
    errorMessage: expect.stringContaining('PinnedSeriesWriteConflict'),
  })
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, series.collectionId),
    }),
  ).toMatchObject([{ mediaItemId: albumId }])
  expect(
    await fixture.query.providerReference.findMany({
      where: eq(schema.providerReference.externalId, groupId),
    }),
  ).toHaveLength(1)
})

it('imports registered series from pinned pages, holds plausible owners and retains the source receipt', async () => {
  const series = await seedPinnedCollection('release_group')
  const fresh = randomUUID()
  const existing = randomUUID()
  const ambiguous = randomUUID()
  const coverArtReleaseId = randomUUID()
  const artists = [
    {
      name: 'Fixture Ensemble',
      musicbrainzId: artistId,
      billingOrder: 0,
      joinPhrase: '',
    },
  ]
  const names = [
    {
      id: fresh,
      title: 'Fixture new pinned album',
      number: '4',
      releaseDate: '1981-03',
      coverArtReleaseId,
    },
    { id: existing, title: 'Fixture known pinned album', number: '9' },
    { id: ambiguous, title: 'Fixture ambiguous pinned album', number: '15' },
    { id: fresh, title: 'Fixture new pinned album', number: '18' },
  ]
  const roster: SeriesMemberRosterPage = {
    seriesId: series.id,
    total: names.length,
    page: 1,
    pageSize: 50,
    members: names.map((member, index) => ({
      ...member,
      relationId: index + 1,
      entityType: 'release_group',
      sourceOrder: index,
      artist: 'Fixture Ensemble',
      artistCredits: artists,
      ended: false,
      uniqueCreditTitle: true,
    })),
  }
  const core = pinnedCollectionFixture(
    roster,
    series.revision,
    series.snapshotDate,
  )
  await seedAlbum('known-pinned', 'Fixture changed local title')
  await seedAlbum('possible-pinned-one', 'Fixture ambiguous pinned album')
  await seedAlbum(
    'possible-pinned-two',
    'Fixture ambiguous pinned album',
    false,
  )
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: 'known-pinned',
    provider,
    referenceType: 'release-group',
    externalId: existing,
    metadata: { verified: true },
  })
  await fixture.insert(schema.playlistItem).values({
    playlistId: series.collectionId,
    mediaItemId: 'known-pinned',
    position: 99,
    admitsToLibrary: true,
  })
  expect(await albumCollectionScanProviders(series.collectionId)).toMatchObject(
    {
      providers: [{ id: provider, label: 'MusicBrainz Core' }],
    },
  )
  const requests = fakeFetch.mock.calls.length
  const jobId = await importPinnedFixture(series.collectionId, core.read)
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, jobId),
    }),
  ).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: {
        groups: 4,
        matchedLibrary: 1,
        newShadow: 1,
        needsReview: 1,
      },
    },
  })
  const shadowRef = await fixture.query.providerReference.findFirst({
    where: and(
      eq(schema.providerReference.provider, provider),
      eq(schema.providerReference.externalId, fresh),
    ),
  })
  if (!shadowRef) throw new Error('No typed shadow was retained')
  const shadow = await fixture.query.mediaItem.findFirst({
    where: eq(schema.mediaItem.id, shadowRef.mediaItemId),
  })
  expect(shadow).toMatchObject({
    title: names[0]?.title,
    inLibrary: false,
    releaseDate: new Date('1981-03-01T00:00:00.000Z'),
    artworkUrl: `https://coverartarchive.org/release/${coverArtReleaseId}/front-500`,
    metadata: {
      [coreSeriesCreditsMetadataKey]: {
        revision: core.revision,
        credits: artists,
      },
      [coreSeriesAlbumMetadataKey]: {
        groupId: fresh,
        releaseDate: '1981-03',
        coverArtReleaseId,
        revision: core.revision,
        snapshotDate: series.snapshotDate,
        mirrorCommit: series.revision,
        appliedReleaseDate: true,
      },
    },
  })
  const members = await fixture.query.playlistItem.findMany({
    where: eq(schema.playlistItem.playlistId, series.collectionId),
    orderBy: [asc(schema.playlistItem.position)],
  })
  expect(members).toMatchObject([
    { mediaItemId: shadowRef.mediaItemId, position: 4, admitsToLibrary: false },
    { mediaItemId: 'known-pinned', position: 99, admitsToLibrary: true },
  ])
  const observations = await fixture.query.catalogObservation.findMany({
    where: eq(schema.catalogObservation.jobId, jobId),
  })
  expect(observations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        provider: 'musicbrainz-core',
        targetId: shadowRef.mediaItemId,
        responseId: expect.any(String),
        details: expect.objectContaining({
          groupId: fresh,
          releaseDate: '1981-03',
          rank: '4',
          createdMembership: true,
          relationIds: [1, 4],
        }),
      }),
      expect.objectContaining({
        targetId: 'known-pinned',
        details: expect.objectContaining({ createdMembership: false }),
      }),
      expect.objectContaining({
        targetId: series.collectionId,
        relationshipRole: 'held-member',
        details: expect.objectContaining({
          groupId: ambiguous,
          candidateCount: 2,
        }),
      }),
    ]),
  )
  const receipt = await fixture.query.providerResponse.findFirst({
    where: eq(schema.providerResponse.jobId, jobId),
  })
  if (receipt?.body.state !== 'captured')
    throw new Error('No source receipt retained')
  expect(receipt.provider).toBe('musicbrainz-core')
  expect(JSON.parse(receipt.body.text)).toMatchObject({
    revision: core.revision,
    roster,
  })
  const replay = await importPinnedFixture(series.collectionId, core.read)
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, replay),
    }),
  ).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: { newShadow: 0, reusedShadow: 1, needsReview: 1 },
    },
  })

  const failed = await importPinnedFixture(
    series.collectionId,
    async () => null,
  )
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, failed),
    }),
  ).toMatchObject({ status: 'failed' })
  expect(fakeFetch).toHaveBeenCalledTimes(requests)
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, series.collectionId),
      orderBy: [asc(schema.playlistItem.position)],
    }),
  ).toEqual(members)
})

it('requires a specific release identity before linking an edition series', async () => {
  const series = await seedPinnedCollection('release', false)
  const groupId = randomUUID()
  const exactId = randomUUID()
  const differentEditionId = randomUUID()
  const absentEditionId = randomUUID()
  const absentSiblingId = randomUUID()
  const absentGroupId = randomUUID()
  await seedAlbum('known-pinned-edition', 'Fixture saved pressing')
  await seedAlbum('known-pinned-group', 'Fixture album group')
  await fixture.insert(schema.providerReference).values([
    {
      id: randomUUID(),
      mediaItemId: 'known-pinned-edition',
      provider,
      referenceType: 'release',
      externalId: exactId,
    },
    {
      id: randomUUID(),
      mediaItemId: 'known-pinned-group',
      provider,
      referenceType: 'release-group',
      externalId: groupId,
    },
  ])
  const roster: SeriesMemberRosterPage = {
    seriesId: series.id,
    total: 4,
    page: 1,
    pageSize: 50,
    members: [
      exactId,
      differentEditionId,
      absentEditionId,
      absentSiblingId,
    ].map((id, index) => ({
      id,
      groupId: index > 1 ? absentGroupId : groupId,
      relationId: index + 1,
      entityType: 'release',
      title: `Fixture edition ${index + 1}`,
      artist: 'Fixture Ensemble',
      artistCredits: [
        {
          name: 'Fixture Ensemble',
          musicbrainzId: artistId,
          billingOrder: 0,
          joinPhrase: '',
        },
      ],
      number: String(index + 1),
      sourceOrder: index,
      ended: false,
    })),
  }
  const core = pinnedCollectionFixture(
    roster,
    series.revision,
    series.snapshotDate,
  )
  const batchId = randomUUID()
  const { id: jobId } = await withAlbumCatalogue(core.read, () =>
    withLocalAlbumSeriesImport((localLease) =>
      queuePinnedAlbumSeriesImport({
        seriesId: series.id,
        collectionId: series.collectionId,
        revision: core.revision,
        batchId,
        localLease,
      }),
    ),
  )
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, jobId),
    }),
  ).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: { matchedLibrary: 1, newShadow: 2, needsReview: 1 },
    },
  })
  const entry = {
    seriesId: series.id,
    entityType: 'release',
    members: roster.total,
    saved: false,
  } satisfies import('@/services/bulk-album-series-plan').BulkSeriesEntry
  await withAlbumCatalogue(core.read, () =>
    verifyBulkAlbumSeriesCanary(
      {
        pin: {
          revision: core.revision,
          mirrorCommit: series.revision,
          snapshotDate: series.snapshotDate,
        },
        eligibilityDigest: 'f'.repeat(64),
        entries: [entry],
      },
      entry,
      { scanId: jobId, completeJob: jobId, collectionId: series.collectionId },
    ),
  )
  const members = await fixture.query.playlistItem.findMany({
    where: eq(schema.playlistItem.playlistId, series.collectionId),
    orderBy: [asc(schema.playlistItem.position)],
  })
  const shadowRef = await fixture.query.providerReference.findFirst({
    where: and(
      eq(schema.providerReference.externalId, absentEditionId),
      eq(schema.providerReference.referenceType, 'release'),
    ),
  })
  if (!shadowRef) throw new Error('No exact release shadow was saved')
  const siblingRef = await fixture.query.providerReference.findFirst({
    where: and(
      eq(schema.providerReference.externalId, absentSiblingId),
      eq(schema.providerReference.referenceType, 'release'),
    ),
  })
  if (!siblingRef) throw new Error('No exact sibling release shadow was saved')
  expect(members).toMatchObject([
    { mediaItemId: 'known-pinned-edition', position: 1 },
    { mediaItemId: shadowRef.mediaItemId, position: 3, admitsToLibrary: false },
    {
      mediaItemId: siblingRef.mediaItemId,
      position: 4,
      admitsToLibrary: false,
    },
  ])
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, shadowRef.mediaItemId),
    }),
  ).toMatchObject({
    inLibrary: false,
    metadata: {
      [coreSeriesAlbumMetadataKey]: {
        groupId: absentGroupId,
        releaseId: absentEditionId,
        appliedReleaseDate: false,
      },
    },
  })
  expect(
    await fixture.query.catalogObservation.findFirst({
      where: and(
        eq(schema.catalogObservation.jobId, jobId),
        eq(schema.catalogObservation.relationshipRole, 'held-member'),
      ),
    }),
  ).toMatchObject({
    details: {
      groupId,
      releaseId: differentEditionId,
      reason: 'The saved release group needs an exact edition match.',
    },
  })
})

it.each([
  ['typed', '59847123'],
  ['reference', '59847124'],
  ['override', '59847125'],
  ['link', '59847126'],
])(
  'uses a pinned Discogs pressing with a %s claim and preserves a conflicting saved edition',
  async (kind, discogsId) => {
    const groupId = randomUUID()
    const releases = [randomUUID(), randomUUID()]
    const albumId = `fixture-discogs-pressing-${kind}`
    const title = `Fixture Discogs Pressing ${kind}`
    await seedAlbum(albumId, title)
    const source = {
      id: randomUUID(),
      mediaItemId: albumId,
      provider: 'discogs',
    }
    const url = `https://www.discogs.com/release/${discogsId}-Fixture-Pressing`
    const claim =
      kind === 'typed'
        ? { referenceType: 'release', externalId: discogsId }
        : { referenceType: 'url', externalId: url }
    if (kind === 'link') {
      await fixture
        .insert(schema.externalLink)
        .values({ ...source, label: 'Discogs', url })
    } else if (kind === 'override') {
      await fixture
        .insert(schema.providerReferenceOverride)
        .values({ ...source, ...claim })
    } else {
      await fixture
        .insert(schema.providerReference)
        .values({ ...source, ...claim, metadata: { verified: true } })
    }
    for (const [index, releaseId] of releases.entries()) {
      const series = await seedPinnedCollection('release')
      const core = pinnedCollectionFixture(
        {
          seriesId: series.id,
          total: 1,
          page: 1,
          pageSize: 50,
          members: [
            {
              id: releaseId,
              groupId,
              entityType: 'release',
              relationId: index + 1,
              title,
              artist: 'Fixture Ensemble',
              sourceOrder: 0,
              number: 'Side A',
              ended: false,
              artistCredits: [
                {
                  name: 'Fixture Ensemble',
                  musicbrainzId: artistId,
                  billingOrder: 0,
                  joinPhrase: '',
                },
              ],
            },
          ],
        },
        series.revision,
        series.snapshotDate,
      )
      const edition = pinnedEditionSourceFixture({
        releaseId,
        groupId,
        snapshotDate: series.snapshotDate,
        mirrorCommit: series.revision,
        discogsId,
      })
      const jobId = await importPinnedFixture(
        series.collectionId,
        async (key, limit, range) =>
          (await edition(key, limit, range)) ?? core.read(key, limit, range),
      )
      const saved = await fixture.query.playlistItem.findMany({
        where: eq(schema.playlistItem.playlistId, series.collectionId),
      })
      if (index === 0) {
        expect(saved).toMatchObject([{ mediaItemId: albumId }])
        await expect(
          fixture.query.catalogObservation.findFirst({
            where: and(
              eq(schema.catalogObservation.jobId, jobId),
              eq(
                schema.catalogObservation.relationshipRole,
                'collection-member',
              ),
            ),
          }),
        ).resolves.toMatchObject({
          targetId: albumId,
          details: {
            releaseId,
            pinnedAddressEvidence: [
              {
                provider: 'discogs',
                referenceType: 'release',
                externalId: discogsId,
                scope: 'release',
                musicBrainzId: releaseId,
              },
            ],
          },
        })
        await fixture.insert(schema.providerCurrentState).values({
          id: randomUUID(),
          mediaItemId: albumId,
          provider,
          status: 'ready',
          checksum: randomUUID(),
          payload: {
            releaseGroup: { id: groupId },
            release: { id: releaseId },
          },
        })
      } else {
        expect(saved).toHaveLength(0)
        await expect(
          fixture.query.catalogObservation.findFirst({
            where: and(
              eq(schema.catalogObservation.jobId, jobId),
              eq(schema.catalogObservation.relationshipRole, 'held-member'),
            ),
          }),
        ).resolves.toMatchObject({
          details: {
            releaseId,
            reason:
              'An existing MusicBrainz identity or decision requires review.',
          },
        })
      }
    }
    expect(
      await fixture.query.providerReference.findMany({
        where: eq(schema.providerReference.mediaItemId, albumId),
      }),
    ).toMatchObject(
      kind === 'typed' || kind === 'reference'
        ? [{ provider: 'discogs', ...claim }]
        : [],
    )
  },
)

it('preserves a rank-specific Undo across a pinned import, including repeated source groups', async () => {
  const series = await seedPinnedCollection('release_group')
  const unlinked = randomUUID()
  const allowed = randomUUID()
  const members: SeriesMemberRosterPage['members'] = [
    {
      id: unlinked,
      relationId: 81,
      title: 'Fixture repeated candidate',
      number: 'Side A',
    },
    {
      id: unlinked,
      relationId: 82,
      title: 'Fixture repeated candidate',
      number: 'Side B',
    },
    {
      id: allowed,
      relationId: 83,
      title: 'Fixture allowed candidate',
      number: '1.5',
    },
    {
      id: allowed,
      relationId: 85,
      title: 'Fixture allowed candidate',
      number: null,
    },
  ].map((member, index) => ({
    ...member,
    entityType: 'release_group',
    sourcePosition: index + 1,
    artist: 'Fixture Ensemble',
    releaseDate: '1982',
    uniqueCreditTitle: true,
    ended: false,
    sourceOrder: index,
    artistCredits: [
      {
        name: 'Fixture Ensemble',
        musicbrainzId: artistId,
        billingOrder: 0,
        joinPhrase: '',
      },
    ],
  }))
  await seedAlbum('fixture-unlinked-candidate', 'Fixture repeated candidate')
  await seedAlbum('fixture-allowed-candidate', 'Fixture allowed candidate')
  for (const id of ['fixture-unlinked-candidate', 'fixture-allowed-candidate'])
    await fixture
      .update(schema.mediaItem)
      .set({ releaseDate: new Date('1982-07-01T00:00:00.000Z') })
      .where(eq(schema.mediaItem.id, id))

  const core = pinnedCollectionFixture(
    {
      seriesId: series.id,
      total: members.length,
      page: 1,
      pageSize: 50,
      members,
    },
    series.revision,
    series.snapshotDate,
  )
  const roster = () =>
    withAlbumCatalogue(core.read, () => readPinnedSeriesMembers(series.id, 1))
  const before = await roster()
  const rank = before.members.find((member) => member.relationId === 82)
  if (rank?.savedAlbumId !== 'fixture-unlinked-candidate' || !rank.matchId)
    throw new Error('The second rank needs a reversible source association')
  await expect(
    withAlbumCatalogue(core.read, () =>
      undoSeriesRankMatch(rank.matchId ?? ''),
    ),
  ).resolves.toEqual({ undone: true })
  await fixture.insert(schema.musicBrainzSeriesMatchVeto).values({
    seriesId: series.id,
    groupId: allowed,
    albumId: 'fixture-allowed-candidate',
    relationId: 84,
  })

  const jobId = await importPinnedFixture(series.collectionId, core.read)
  const [receipt] = await readProviderResponseAttempt({
    jobId,
    provider: 'musicbrainz-core',
    attempt: 1,
  })
  const response = receipt?.capture.response.body
  if (response?.state !== 'captured')
    throw new Error('The repeated-rank source receipt was not retained')
  expect(JSON.parse(response.text).roster.members).toEqual(members)
  await expect(
    fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, series.collectionId),
    }),
  ).resolves.toMatchObject([{ mediaItemId: 'fixture-allowed-candidate' }])
  expect(
    (await roster()).members.map(({ savedAlbumId }) => savedAlbumId),
  ).toEqual([
    'fixture-unlinked-candidate',
    null,
    'fixture-allowed-candidate',
    'fixture-allowed-candidate',
  ])
  await expect(
    fixture.query.catalogObservation.findFirst({
      where: and(
        eq(schema.catalogObservation.jobId, jobId),
        eq(schema.catalogObservation.relationshipRole, 'held-member'),
      ),
    }),
  ).resolves.toMatchObject({
    details: {
      groupId: unlinked,
      reason: 'A pinned rank for this album was previously unlinked.',
    },
  })
})

it.each(['dismissed', 'url-rejected', 'manual-conflict'])(
  'does not import a candidate with a %s MusicBrainz Core decision',
  async (status) => {
    const series = await seedPinnedCollection('release_group')
    const groupId = randomUUID()
    const albumId = `pinned-decision:${status}`
    const title = `Fixture source decision ${status}`
    await seedAlbum(albumId, title)
    await fixture
      .update(schema.mediaItem)
      .set({ releaseDate: new Date('1986-04-01T00:00:00.000Z') })
      .where(eq(schema.mediaItem.id, albumId))
    if (status === 'url-rejected')
      await fixture.insert(schema.mediaOverride).values({
        id: randomUUID(),
        mediaItemId: albumId,
        field: 'albumMatchRejection',
        value: {
          provider: 'musicbrainz-core',
          sourceProvider: provider,
          referenceType: 'url',
          snapshotId: 'fixture',
          identifier: `https://musicbrainz.org/release-group/${groupId}`,
        },
      })
    else
      await fixture.insert(schema.musicBrainzCoreMatch).values({
        id: randomUUID(),
        mediaItemId: albumId,
        status: status === 'dismissed' ? 'dismissed' : 'manual',
        evidence: MusicBrainzCoreEvidenceSchema.parse({
          revision: 'fixture',
          snapshotDate: series.snapshotDate,
          matchedBy: 'native',
          identities: [
            {
              provider,
              referenceType: 'release-group',
              externalId: status === 'dismissed' ? groupId : randomUUID(),
            },
          ],
        }),
      })
    const core = pinnedCollectionFixture(
      {
        seriesId: series.id,
        total: 1,
        page: 1,
        pageSize: 50,
        members: [
          {
            id: groupId,
            title,
            number: '18',
            artist: 'Fixture Ensemble',
            releaseDate: '1986',
            entityType: 'release_group',
            relationId: 78,
            sourceOrder: 0,
            ended: false,
            uniqueCreditTitle: true,
            artistCredits: [
              {
                name: 'Fixture Ensemble',
                musicbrainzId: artistId,
                billingOrder: 0,
                joinPhrase: '',
              },
            ],
          },
        ],
      },
      series.revision,
      series.snapshotDate,
    )
    const jobId = await importPinnedFixture(series.collectionId, core.read)
    await expect(
      fixture.query.playlistItem.findMany({
        where: eq(schema.playlistItem.playlistId, series.collectionId),
      }),
    ).resolves.toEqual([])
    await expect(
      fixture.query.scrapeJob.findFirst({
        where: eq(schema.scrapeJob.id, jobId),
      }),
    ).resolves.toMatchObject({
      status: 'succeeded',
      options: { collectionScan: { groups: 1, newShadow: 0, needsReview: 1 } },
    })
  },
)

it('reads existing accepted Core series and reconciles them without a provider request', async () => {
  const id = 'core-series-stored-album'
  const scope = { kind: 'album', id } satisfies Parameters<
    typeof musicBrainzSourceMatches
  >[0]
  const core = acceptedCoreMatch([
    seriesRelationship(firstSeriesId, 'Core List', '17'),
  ])
  const snapshotId = 'core-series-historical-snapshot'
  const updatedAt = new Date('2026-11-15T00:00:00Z')
  await seedAlbum(id, 'Core album')
  await fixture.insert(schema.musicBrainzCoreMatch).values({
    id: 'core-series-historical-match',
    mediaItemId: id,
    evidence: MusicBrainzCoreEvidenceSchema.parse(core),
    status: 'automatic',
    updatedAt,
  })
  await fixture.insert(schema.providerSnapshot).values({
    id: snapshotId,
    mediaItemId: id,
    provider: 'musicbrainz-core',
    checksum: snapshotId,
    payload: core,
    source: 'reference-index',
  })
  await fixture.insert(schema.providerCurrentState).values({
    id: 'core-series-historical-state',
    mediaItemId: id,
    provider: 'musicbrainz-core',
    status: 'ready',
    checksum: snapshotId,
    payload: core,
    latestSnapshotId: snapshotId,
  })
  expect(await musicBrainzSourceMatches(scope)).toMatchObject({
    core: { status: 'automatic', evidence: { revision: core.revision } },
    coreSeries: [{ id: firstSeriesId, name: 'Core List', position: 17 }],
  })
  expect(await memberships(id)).toEqual([])
  const page = { after: 'core-series-stored-', limit: 1, apply: false }
  expect(await backfillCoreSeriesPage(page)).toEqual({
    scanned: 1,
    membershipsSeen: 1,
    nextCursor: id,
  })
  expect(await memberships(id)).toEqual([])
  await backfillCoreSeriesPage({ ...page, apply: true })
  await backfillCoreSeriesPage({ ...page, apply: true })
  const [member] = await memberships(id)
  if (!member) throw new Error('Missing stored Core series member')
  expect(member).toMatchObject({ externalId: firstSeriesId, position: 17 })
  expect(
    await getAlbumCollection(member.id, AlbumCollectionQuerySchema.parse({})),
  ).toMatchObject({
    items: { totalCount: 1, items: [{ id, position: 17 }] },
    sources: [{ id: 'musicbrainz-core', label: 'MusicBrainz Core' }],
  })
  await fixture.transaction((tx) =>
    dismissCoreMatch(tx, scope, updatedAt.toISOString()),
  )
  expect(await musicBrainzSourceMatches(scope)).not.toHaveProperty('coreSeries')
  expect(await memberships(id)).toEqual([])
  expect(fakeFetch).not.toHaveBeenCalled()
})

it('keeps Core memberships outside the library and preserves newer live ranks after dismissal', async () => {
  const id = 'core-series-shadow-album'
  const scope = { kind: 'album', id } satisfies Parameters<
    typeof persistManualCoreMatch
  >[1]
  const core = acceptedCoreMatch([
    seriesRelationship(firstSeriesId, 'Core List', '3'),
    seriesRelationship(secondSeriesId, 'Core-Only List', '8'),
  ])
  await seedAlbum(id, 'Core album', false)
  await fixture.transaction((tx) => persistManualCoreMatch(tx, scope, core))
  const before = await memberships(id)
  expect(before).toMatchObject([
    { externalId: firstSeriesId, position: 3 },
    { externalId: secondSeriesId, position: 8 },
  ])
  const [first] = before
  if (!first) throw new Error('Missing Core list')
  const scopeAll = AlbumCollectionQuerySchema.parse({ libraryScope: 'all' })
  expect(await getAlbumCollection(first.id, scopeAll)).toMatchObject({
    items: { totalCount: 1, items: [{ id, position: 3 }] },
  })
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, id),
    }),
  ).toMatchObject({ inLibrary: false })
  expect(
    await fixture.query.playlistItem.findFirst({
      where: and(
        eq(schema.playlistItem.mediaItemId, id),
        eq(schema.playlistItem.playlistId, first.id),
      ),
    }),
  ).toMatchObject({
    admitsToLibrary: false,
    musicBrainzCoreSnapshotId: expect.any(String),
  })
  await saveAlbumLookup(id, albumGroupId, [
    seriesRelationship(firstSeriesId, 'Live List', '11'),
  ])
  const sources = await musicBrainzSourceMatches(scope)
  if (!sources.core) throw new Error('Missing Core decision')
  const updatedAt = sources.core.updatedAt
  expect(sources.coreSeries).toMatchObject([{ position: 3 }, { position: 8 }])
  await fixture.transaction((tx) => dismissCoreMatch(tx, scope, updatedAt))
  expect(await memberships(id)).toEqual([
    { ...first, name: 'Live List', position: 11 },
  ])
  expect(
    await fixture.query.playlistItem.findFirst({
      where: and(
        eq(schema.playlistItem.mediaItemId, id),
        eq(schema.playlistItem.playlistId, first.id),
      ),
    }),
  ).toMatchObject({ musicBrainzCoreSnapshotId: null })
  expect(fakeFetch).not.toHaveBeenCalled()
})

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
  const initialJobs = await fixture.$count(schema.scrapeJob)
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
  expect(await fixture.$count(schema.scrapeJob)).toBe(initialJobs)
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
    providerLabel: 'MusicBrainz live',
    name: collectionName,
    url: `https://musicbrainz.org/series/${scanSeriesId}`,
  })
  expect(complete.sources).toEqual([
    { id: 'musicbrainz', label: 'MusicBrainz live' },
  ])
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

it('reuses the same shadow across repeated scans and different MusicBrainz series', async () => {
  const mainId = 'shared-series-library-album'
  const mainGroup = randomUUID()
  const sharedGroup = randomUUID()
  const firstSeries = randomUUID()
  const secondSeries = randomUUID()
  const tie = 'Shared series album'
  await seedAlbum(mainId, 'Local album name')
  await saveAlbumLookup(mainId, mainGroup, [
    seriesRelationship(firstSeries, 'First selection', '2'),
    seriesRelationship(secondSeries, 'Second selection', '5'),
  ])
  const stored = await memberships(mainId)
  const first = stored.find(({ externalId }) => externalId === firstSeries)
  const second = stored.find(({ externalId }) => externalId === secondSeries)
  if (!first || !second) throw new Error('Expected both discovered series')
  const albumCount = await fixture.$count(schema.album)
  const firstScan = await scanSeries(first.id, firstSeries, [
    albumRelationship(mainGroup, 'Title from MusicBrainz', '2'),
    albumRelationship(sharedGroup, tie, '7'),
  ])
  const shadow = await fixture.query.providerReference.findFirst({
    where: and(
      eq(schema.providerReference.provider, provider),
      eq(schema.providerReference.referenceType, 'release-group'),
      eq(schema.providerReference.externalId, sharedGroup),
    ),
  })
  if (!shadow)
    throw new Error(
      'Expected the series member to have a shared shadow identity',
    )
  expect(shadow.mediaItemId).not.toBe(mainId)
  const sharedId = shadow.mediaItemId
  const repeated = await scanSeries(first.id, firstSeries, [
    albumRelationship(mainGroup, 'Title from MusicBrainz', '2'),
    albumRelationship(sharedGroup, 'Title edited on MusicBrainz', '8'),
  ])
  const other = await scanSeries(second.id, secondSeries, [
    albumRelationship(mainGroup, 'Title from MusicBrainz', '5'),
    albumRelationship(sharedGroup, tie, '19'),
  ])
  expect(await fixture.$count(schema.album)).toBe(albumCount + 1)
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, sharedId),
    }),
  ).toMatchObject({ inLibrary: false })
  for (const { collectionId, jobId, position, newShadow } of [
    {
      collectionId: first.id,
      jobId: firstScan.jobId,
      position: 7,
      newShadow: 1,
    },
    {
      collectionId: first.id,
      jobId: repeated.jobId,
      position: 8,
      newShadow: 0,
    },
    { collectionId: second.id, jobId: other.jobId, position: 19, newShadow: 0 },
  ]) {
    expect(
      await fixture.query.scrapeJob.findFirst({
        where: eq(schema.scrapeJob.id, jobId),
      }),
    ).toMatchObject({
      status: 'succeeded',
      options: {
        collectionScan: {
          matchedLibrary: 1,
          reusedShadow: 1 - newShadow,
          newShadow,
        },
      },
    })
    expect(
      await fixture.query.catalogObservation.findFirst({
        where: and(
          eq(schema.catalogObservation.jobId, jobId),
          eq(schema.catalogObservation.mediaItemId, sharedId),
          eq(schema.catalogObservation.relationshipRole, 'collection-member'),
        ),
      }),
    ).toMatchObject({
      subjectKind: 'collection',
      subjectId: collectionId,
      position,
      responseId: expect.any(String),
      details: {
        source: { groupId: sharedGroup, referenceType: 'release-group' },
      },
    })
  }
  for (const { collectionId, position } of [
    { collectionId: first.id, position: 8 },
    { collectionId: second.id, position: 19 },
  ]) {
    const outside = await getAlbumCollection(
      collectionId,
      AlbumCollectionQuerySchema.parse({ libraryScope: 'outside' }),
    )
    expect(outside.items).toMatchObject({
      totalCount: 1,
      items: [{ id: sharedId, position }],
    })
    expect(
      await fixture.query.playlistItem.findFirst({
        where: and(
          eq(schema.playlistItem.playlistId, collectionId),
          eq(schema.playlistItem.mediaItemId, sharedId),
        ),
      }),
    ).toMatchObject({ position, admitsToLibrary: false })
  }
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

it('keeps the explicit scan rank after dismissing a Core-only series origin', async () => {
  const id = 'core-series-scan-album'
  const seriesId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const groupId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const scope = { kind: 'album', id } satisfies Parameters<
    typeof persistManualCoreMatch
  >[1]
  await seedAlbum(id, 'Core album')
  // The existing native album reference is independently usable by the scan.
  await fixture.insert(schema.providerReference).values({
    id: 'core-series-verified-native-album',
    mediaItemId: id,
    provider,
    referenceType: 'release-group',
    externalId: groupId,
    isPrimary: true,
  })
  await fixture.transaction((tx) =>
    persistManualCoreMatch(
      tx,
      scope,
      acceptedCoreMatch(
        [seriesRelationship(seriesId, 'Core ranked list', '19')],
        groupId,
      ),
    ),
  )
  const [membership] = await memberships(id)
  if (!membership) throw new Error('Missing Core rank before scan')
  expect(membership.position).toBe(19)
  await scanSeries(membership.id, seriesId, [
    albumRelationship(groupId, 'Core album', '9'),
  ])
  const source = await musicBrainzSourceMatches(scope)
  if (!source.core) throw new Error('Missing Core state after scan')
  const updatedAt = source.core.updatedAt
  expect(source.coreSeries).toMatchObject([{ position: 19 }])
  await fixture.transaction((tx) => dismissCoreMatch(tx, scope, updatedAt))
  expect(await memberships(id)).toEqual([
    { ...membership, name: collectionName, position: 9 },
  ])
})

it('resolves historical mixed-case release groups and manual overrides but respects a veto and distinct entity type', async () => {
  const seriesId = randomUUID()
  const ownedGroup = randomUUID()
  const correctedGroup = randomUUID()
  const rejectedGroup = randomUUID()
  const wrongTypeGroup = randomUUID()
  const collectionId = 'series-historical-mbid'
  const legacyId = 'series-legacy-group'
  const correctedId = 'series-corrected-group'
  const rejectedId = 'series-rejected-group'
  const editionId = 'series-legacy-edition'
  for (const id of [legacyId, correctedId, rejectedId, editionId])
    await seedAlbum(id, 'Unrelated original title ' + id)
  await fixture.insert(schema.playlist).values({
    id: collectionId,
    name: collectionName,
    kind: 'collection',
    catalogProvider: provider,
    catalogExternalId: seriesId,
  })
  for (const [mediaItemId, type, externalId] of [
    [legacyId, 'release-group', ownedGroup],
    [correctedId, 'release-group', randomUUID()],
    [rejectedId, 'release-group', rejectedGroup],
    [editionId, 'release', wrongTypeGroup],
  ]) {
    if (!mediaItemId || !type || !externalId)
      throw new Error('Missing fixture address')
    await fixture.insert(schema.providerReference).values({
      id: mediaItemId + '-reference',
      mediaItemId,
      provider,
      referenceType: type,
      externalId: ' ' + externalId.toUpperCase() + ' ',
    })
  }
  await fixture.insert(schema.providerReferenceOverride).values({
    id: 'series-genuine-mbid-override',
    mediaItemId: correctedId,
    provider,
    referenceType: 'release-group',
    externalId: ' ' + correctedGroup.toUpperCase() + ' ',
  })
  await fixture.insert(schema.mediaOverride).values({
    id: 'series-genuine-mbid-veto',
    mediaItemId: rejectedId,
    field: 'albumMatchRejection',
    value: {
      provider,
      sourceProvider: provider,
      snapshotId: 'series-fixture-snapshot',
      referenceType: 'release-group',
      identifier: ' ' + rejectedGroup.toUpperCase() + ' ',
    },
  })
  const { jobId } = await scanSeries(collectionId, seriesId, [
    albumRelationship(ownedGroup, 'Changed title', '1'),
    albumRelationship(correctedGroup, 'Corrected title', '2'),
    albumRelationship(rejectedGroup, 'Rejected title', '3'),
    albumRelationship(wrongTypeGroup, 'Different release group', '4'),
  ])
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, jobId),
    }),
  ).toMatchObject({
    status: 'succeeded',
    options: { collectionScan: { matchedLibrary: 2, newShadow: 2 } },
  })
  const library = await getAlbumCollection(
    collectionId,
    AlbumCollectionQuerySchema.parse({ libraryScope: 'library' }),
  )
  expect(
    library.items.items.map(({ id, position }) => ({ id, position })),
  ).toEqual([
    { id: legacyId, position: 1 },
    { id: correctedId, position: 2 },
  ])
  const outside = await getAlbumCollection(
    collectionId,
    AlbumCollectionQuerySchema.parse({ libraryScope: 'outside' }),
  )
  expect(outside.items.items.map(({ position }) => position)).toEqual([3, 4])
  const retained = await fixture.query.providerReference.findMany({
    where: eq(schema.providerReference.mediaItemId, legacyId),
  })
  expect(retained.map(({ externalId }) => externalId)).toEqual([
    ' ' + ownedGroup.toUpperCase() + ' ',
  ])
})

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
