import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { MusicBrainzCoreEvidenceSchema } from '@repo/schemas/musicbrainz-core'
import { env } from '@/env'
import { normalizeLegacyBrowse } from '@/lib/legacy-browse'
import { nativeCollectionId } from '@/lib/media-utils'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import * as schema from '@/schemas/db'
import {
  albumCollectionScanProviders,
  queueAlbumCollectionScan,
} from '@/services/album-collection-scan'
import { persistManualCoreMatch } from '@/services/musicbrainz-core-state'
import { applyProviderResult } from '@/services/provider-state'

const database = `musicbrainz_series_writers_${randomUUID().replaceAll('-', '')}`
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
const membershipTypeId = '01018437-91d8-36b9-bf89-3f885d53b5bd'
const runId = 'fixture-series-pass-run'
const passCheckedAt = new Date('2026-11-28T00:00:00.000Z')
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

function seriesRelationship(id: string, name: string, rank: string) {
  return {
    type: 'part of',
    'type-id': membershipTypeId,
    direction: 'forward',
    'target-type': 'series',
    'attribute-values': { number: rank },
    series: { id, name, type: 'Release group series' },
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

/** The rows the series pass writes for an album series and one linked album. */
async function seedPassCollection(
  seriesId: string,
  name: string,
  albumId: string,
  position: number,
) {
  const id = nativeCollectionId(provider, seriesId)
  await fixture.insert(schema.playlist).values({
    id,
    name,
    kind: 'collection',
    catalogProvider: provider,
    catalogExternalId: seriesId,
    checkedAt: passCheckedAt,
    snapshotId: 'fixture-series-pass-job',
    musicBrainzSeriesRunId: runId,
  })
  await fixture.insert(schema.playlistItem).values({
    playlistId: id,
    mediaItemId: albumId,
    position,
    admitsToLibrary: false,
    musicBrainzSeriesRunId: runId,
  })
  return id
}

async function seriesCollectionRows() {
  const collections = await fixture
    .select({
      id: schema.playlist.id,
      name: schema.playlist.name,
      externalId: schema.playlist.catalogExternalId,
      checkedAt: schema.playlist.checkedAt,
      snapshotId: schema.playlist.snapshotId,
      runId: schema.playlist.musicBrainzSeriesRunId,
    })
    .from(schema.playlist)
    .where(eq(schema.playlist.catalogProvider, provider))
    .orderBy(asc(schema.playlist.id))
  const items = await fixture
    .select({
      playlistId: schema.playlistItem.playlistId,
      mediaItemId: schema.playlistItem.mediaItemId,
      position: schema.playlistItem.position,
      admitsToLibrary: schema.playlistItem.admitsToLibrary,
      coreSnapshotId: schema.playlistItem.musicBrainzCoreSnapshotId,
      runId: schema.playlistItem.musicBrainzSeriesRunId,
    })
    .from(schema.playlistItem)
    .innerJoin(
      schema.playlist,
      eq(schema.playlist.id, schema.playlistItem.playlistId),
    )
    .where(eq(schema.playlist.catalogProvider, provider))
    .orderBy(
      asc(schema.playlistItem.playlistId),
      asc(schema.playlistItem.mediaItemId),
    )
  return { collections, items }
}

async function saveAlbumLookup(
  mediaItemId: string,
  groupId: string,
  relations: ReturnType<typeof seriesRelationship>[],
) {
  const scrape = musicbrainzPlugin.scrapeMediaItem
  if (!scrape) throw new Error('Missing MusicBrainz album scraper')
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
    request: async () =>
      Response.json({
        id: groupId,
        title: 'Title from MusicBrainz',
        'artist-credit': [
          { artist: { id: randomUUID(), name: 'Fixture Ensemble' } },
        ],
        relations,
      }),
    log: async () => {},
  })
  await applyProviderResult({
    mediaItemId,
    mediaType: 'album',
    provider,
    source: 'scrape-job',
    ...result,
  })
}

it('keeps series facts from a MusicBrainz album lookup without changing series collections', async () => {
  const albumId = 'lookup-album'
  const groupId = randomUUID()
  const listedSeries = randomUUID()
  const omittedSeries = randomUUID()
  const newSeries = randomUUID()
  await seedAlbum(albumId, 'Fixture lookup album')
  await seedPassCollection(listedSeries, 'Fixture Listed Series', albumId, 3)
  await seedPassCollection(omittedSeries, 'Fixture Release Series', albumId, 6)
  const before = await seriesCollectionRows()

  await saveAlbumLookup(albumId, groupId, [
    seriesRelationship(listedSeries, 'Fixture Listed Series Renamed', '5'),
    seriesRelationship(newSeries, 'Fixture New Series', '2'),
  ])

  expect(await seriesCollectionRows()).toEqual(before)
  const stored = await fixture.query.mediaItem.findFirst({
    columns: { metadata: true },
    where: eq(schema.mediaItem.id, albumId),
  })
  expect(stored?.metadata).toMatchObject({
    'plugin.musicbrainz.details': {
      collections: [
        {
          id: listedSeries,
          name: 'Fixture Listed Series Renamed',
          position: 5,
        },
        { id: newSeries, name: 'Fixture New Series', position: 2 },
      ],
    },
  })
})

it('refuses a MusicBrainz series collection scan before a job or provider request exists', async () => {
  const albumId = 'scan-album'
  const seriesId = randomUUID()
  await seedAlbum(albumId, 'Fixture scanned album')
  const collectionId = await seedPassCollection(
    seriesId,
    'Fixture Scanned Series',
    albumId,
    4,
  )
  const before = await seriesCollectionRows()
  const jobs = await fixture.$count(schema.scrapeJob)

  expect(await albumCollectionScanProviders(collectionId)).toEqual({
    providers: [],
  })
  await expect(
    queueAlbumCollectionScan(collectionId, provider, null),
  ).rejects.toMatchObject({ response: { statusCode: 422 } })

  expect(await fixture.$count(schema.scrapeJob)).toBe(jobs)
  expect(await seriesCollectionRows()).toEqual(before)
  expect(fakeFetch).not.toHaveBeenCalled()
})

it('stores a Core album match without writing series collections', async () => {
  const albumId = 'core-album'
  const groupId = randomUUID()
  const seriesId = randomUUID()
  await seedAlbum(albumId, 'Fixture Core album')
  const before = await seriesCollectionRows()

  await fixture.transaction((tx) =>
    persistManualCoreMatch(
      tx,
      { kind: 'album', id: albumId },
      {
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
            title: 'Fixture Core album',
            'artist-credit': [
              { artist: { id: randomUUID(), name: 'Fixture Ensemble' } },
            ],
            relations: [
              seriesRelationship(seriesId, 'Fixture Core Series', '7'),
            ],
          },
        },
      },
    ),
  )

  expect(await seriesCollectionRows()).toEqual(before)
})

it('keeps the series pass items of an album through a legacy clean import', async () => {
  const albumId = 'legacy-album'
  const passSeries = randomUUID()
  const coreSeries = randomUUID()
  await seedAlbum(albumId, 'Fixture legacy album')
  await seedPassCollection(passSeries, 'Fixture Pass Series', albumId, 2)
  const coreCollection = nativeCollectionId(provider, coreSeries)
  await fixture.insert(schema.playlist).values([
    {
      id: coreCollection,
      name: 'Fixture Core Series',
      kind: 'collection',
      catalogProvider: provider,
      catalogExternalId: coreSeries,
    },
    { id: 'legacy-list', name: 'Fixture legacy list', kind: 'collection' },
    {
      id: 'legacy-playlist',
      name: 'Fixture legacy playlist',
      kind: 'playlist',
    },
  ])
  await fixture.insert(schema.playlistItem).values(
    [coreCollection, 'legacy-list', 'legacy-playlist'].map((playlistId) => ({
      playlistId,
      mediaItemId: albumId,
      position: 1,
    })),
  )
  const before = await seriesCollectionRows()

  await applyProviderResult({
    ...normalizeLegacyBrowse({ title: 'Fixture legacy album' }, 'album'),
    mediaItemId: albumId,
    mediaType: 'album',
    provider: 'legacy-browser',
    source: 'legacy-clean-import',
  })

  expect(await seriesCollectionRows()).toEqual(before)
  expect(
    await fixture
      .select({ playlistId: schema.playlistItem.playlistId })
      .from(schema.playlistItem)
      .where(eq(schema.playlistItem.mediaItemId, albumId))
      .orderBy(asc(schema.playlistItem.playlistId)),
  ).toEqual(
    before.items
      .filter(({ mediaItemId }) => mediaItemId === albumId)
      .map(({ playlistId }) => ({ playlistId })),
  )
  expect(await fixture.$count(schema.musicBrainzSeriesPassChange)).toBe(0)
})
