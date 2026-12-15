import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import {
  PluginResultSchema,
  ProviderItemAmbiguousError,
} from '@repo/media-plugin-sdk'
import {
  AlbumAdmissionOptionsSchema,
  ALBUM_ADMISSION_METADATA_TASK,
} from '@repo/schemas/album-admission'
import { LIBRARY_JOB_PROVIDER } from '@repo/schemas/job'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import {
  SpotifyAlbumSchema,
  SpotifySavedPageSchema,
  normalizeSpotifyAlbum,
} from '@/lib/spotify-api'
import { SPOTIFY_SAVED_ALBUM_TASK } from '@repo/schemas/spotify'
import { spotifyAlbumFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import { applyProviderResultInTransaction } from '@/services/provider-state'
import {
  getJob,
  createRescrapeJob,
  bulkCancelJobs,
  processQueuedJobById,
  type QueuedJobExecution,
} from '@/services/jobs'
import { listCloudQueuedJobIds } from '@/services/cloud-job-store'
import { addCatalogItem } from '@/services/spotify-album-reference'
import { commitAlbumImportRecord } from '@/services/album-imports'
import {
  promoteStoredSpotifySavedAlbum,
  saveSpotifySavedAlbumJobPage,
} from '@/services/spotify-saved-album-store'
import { withJobDispatchWakeup } from '@/services/job-dispatch-context'
import { addManualMedia } from '@/services/manual-add'
import {
  addLibraryPlaylistEntries,
  createLibraryPlaylist,
} from '@/services/library-playlists'

const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const database = `album_admission_${randomUUID().replaceAll('-', '')}`
const admin = new pg.Client({
  ...connection,
  database: env.DATABASE_NAME,
})
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
let created = false
const owner = 'album-fixture-owner'
const artist = 'album-fixture-artist'
const link =
  'https://rateyourmusic.com/release/album/example-artist/example-album/'
const releaseMbid = '00000000-0000-4000-8000-000000000012'
const groupMbid = '00000000-0000-4000-8000-000000000013'
const events = vi.hoisted(() => ({
  stages: new Array<string>(),
  failSpotify: false,
}))

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
  get providerLookupDb() {
    return fixture
  },
}))
vi.mock('@/services/musicbrainz-local/lookup', async (original) => ({
  ...(await original<typeof import('@/services/musicbrainz-local/lookup')>()),
  lookupMusicBrainzLocalIdPass: async () => {
    events.stages.push('core')
    return { status: 'unavailable', reason: 'not-configured' }
  },
}))
vi.mock('@/services/catalog-core-discoveries', async (original) => ({
  ...(await original<typeof import('@/services/catalog-core-discoveries')>()),
  discoveryReader: () => undefined,
}))
vi.mock('@/plugins/registry', async (original) => {
  const registry = await original<typeof import('@/plugins/registry')>()
  return {
    ...registry,
    getScrapePlugin: async (provider: string) => {
      const plugin = await registry.getScrapePlugin(provider)
      if (!plugin || provider === LIBRARY_JOB_PROVIDER) return plugin
      return {
        ...plugin,
        manifest: {
          ...plugin.manifest,
          secrets: [],
          localWorkerRequired: false,
        },
        async scrapeMediaItem() {
          events.stages.push(provider)
          if (provider === 'spotify') {
            if (events.failSpotify)
              throw new ProviderItemAmbiguousError(
                'Fixture has several editions.',
              )
            return normalizeSpotifyAlbum(
              SpotifyAlbumSchema.parse(spotifyAlbumFixture()),
            )
          }
          return PluginResultSchema.parse({
            payload: { provider },
            normalized: {},
          })
        },
      } satisfies NonNullable<
        Awaited<ReturnType<typeof registry.getScrapePlugin>>
      >
    },
  }
})

const control: QueuedJobExecution = {
  canContinue: async () => true,
  recordOutcome: async () => {},
}

beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Live provider traffic is disabled in the fixture')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture
    .insert(schema.user)
    .values({ id: owner, name: 'Example Owner', email: 'owner@example.test' })
  await fixture
    .insert(schema.artist)
    .values({ id: artist, name: 'Example Artist' })
}, 30000)

beforeEach(() => {
  events.stages.length = 0
  events.failSpotify = false
})

it('keeps a dismissed Core match and does not schedule on a blocked admission', async () => {
  await seed('held-core-album', 'Held Core Album')
  await fixture.insert(schema.musicBrainzCoreMatch).values({
    id: 'fixture-dismissed-core',
    mediaItemId: 'held-core-album',
    status: 'dismissed',
    evidence: {
      revision: 'fixture',
      snapshotDate: '2020-01-01',
      matchedBy: 'fixture',
      identities: [],
    },
  })
  const parent = await start('held-core-album')
  expect(events.stages).toEqual([])
  expect(await state(parent)).toMatchObject({
    steps: [
      {
        stage: 'core',
        status: 'skipped',
        message: expect.stringContaining('dismissed'),
      },
    ],
  })
  await bulkCancelJobs({ jobIds: [parent], confirmRunning: false }, owner)

  const conflictingReleaseId = 'Q'.repeat(22)
  for (const albumId of ['first-conflict', 'second-conflict']) {
    await seed(albumId, 'Conflicting Album')
    await fixture.insert(schema.providerReference).values({
      id: `fixture-${albumId}`,
      mediaItemId: albumId,
      provider: 'spotify',
      referenceType: 'album',
      externalId: conflictingReleaseId,
      isPrimary: true,
    })
  }
  await expect(addCatalogItem('first-conflict', owner)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  const jobs = await fixture.query.scrapeJob.findMany()
  expect(
    jobs.filter(
      ({ options }) =>
        options.task === ALBUM_ADMISSION_METADATA_TASK &&
        options.albumId === 'first-conflict',
    ),
  ).toEqual([])
  expect(
    (
      await fixture.query.mediaItem.findFirst({
        where: (table, operators) => operators.eq(table.id, 'first-conflict'),
      })
    )?.inLibrary,
  ).toBe(false)
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

async function seed(albumId: string, title: string) {
  await fixture.insert(schema.mediaItem).values({
    id: albumId,
    title,
    slug: albumId,
    mediaType: 'album',
    inLibrary: false,
    releaseDate: new Date('2020-05-01'),
  })
  await fixture.insert(schema.album).values({ mediaItemId: albumId })
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: albumId,
    artistId: artist,
    role: 'artist',
    billingOrder: 0,
  })
}

async function admissionId(albumId: string) {
  const jobs = await fixture.query.scrapeJob.findMany({
    columns: { id: true, options: true },
  })
  const admissions = jobs.filter(
    ({ options }) =>
      options.task === ALBUM_ADMISSION_METADATA_TASK &&
      options.albumId === albumId,
  )
  expect(admissions).toHaveLength(1)
  const [job] = admissions
  if (!job) throw new Error('Expected one metadata job for the admitted album')
  return job.id
}

async function start(albumId: string) {
  const admission = await addCatalogItem(albumId, owner)
  expect(admission).toEqual({ created: true, mediaItemId: albumId })
  const parent = await admissionId(albumId)
  await processQueuedJobById(parent, LIBRARY_JOB_PROVIDER, control)
  return parent
}

async function state(jobId: string) {
  const job = await getJob(jobId)
  if (!job) throw new Error('Expected an album admission job')
  return {
    job,
    ...AlbumAdmissionOptionsSchema.parse(job.options).albumAdmission,
  }
}

async function child(parentId: string, provider: string) {
  const parent = await state(parentId)
  if (!parent.waitingFor) throw new Error('Expected a provider job')
  const job = await getJob(parent.waitingFor)
  expect(job).toMatchObject({ provider, status: 'queued' })
  expect(
    await listCloudQueuedJobIds(LIBRARY_JOB_PROVIDER, [], 100, [parentId]),
  ).toEqual([])
  return parent.waitingFor
}

it('admits a title-and-credit-only shadow once, then saves Spotify before independent providers', async () => {
  await seed('ordered-album', 'Example Album')
  await fixture.insert(schema.providerReference).values({
    id: 'fixture-rym',
    mediaItemId: 'ordered-album',
    provider: 'serply',
    referenceType: 'rym-url',
    externalId: link,
    isPrimary: true,
  })
  const parent = await start('ordered-album')
  await expect(addCatalogItem('ordered-album', owner)).resolves.toEqual({
    mediaItemId: 'ordered-album',
    created: false,
  })
  expect(events.stages).toEqual(['core'])
  const spotify = await child(parent, 'spotify')
  await processQueuedJobById(spotify, 'spotify', control)
  await processQueuedJobById(parent, LIBRARY_JOB_PROVIDER, control)
  expect(events.stages).toEqual(['core', 'spotify', 'core'])
  for (const provider of ['musicbrainz', 'discogs']) {
    const id = await child(parent, provider)
    expect((await getJob(id))?.options.albumAdmissionAddress).toMatchObject({
      referenceType: 'upc',
      externalId: '012345678901',
    })
    await processQueuedJobById(id, provider, control)
    await processQueuedJobById(parent, LIBRARY_JOB_PROVIDER, control)
  }
  const rym = await child(parent, 'serply')
  expect((await getJob(rym))?.options.verifiedRymReleaseUrl).toBe(link)
  await processQueuedJobById(rym, 'serply', control)
  await processQueuedJobById(parent, LIBRARY_JOB_PROVIDER, control)
  expect(events.stages).toEqual([
    'core',
    'spotify',
    'core',
    'musicbrainz',
    'discogs',
    'serply',
  ])
  expect(await state(parent)).toMatchObject({
    job: { status: 'succeeded' },
    steps: expect.arrayContaining([
      { stage: 'lastfm', status: 'review', message: expect.any(String) },
    ]),
  })
  expect(
    await fixture.$count(
      schema.providerSnapshot,
      eq(schema.providerSnapshot.scrapeJobId, spotify),
    ),
  ).toBe(1)
})

it('records a failed match for review, never reruns it, and wakes the parent on child cancellation', async () => {
  events.failSpotify = true
  await seed('unresolved-album', 'Unresolved Album')
  await fixture.insert(schema.providerReference).values({
    id: 'fixture-independent-address',
    mediaItemId: 'unresolved-album',
    provider: 'musicbrainz',
    referenceType: 'release',
    externalId: '00000000-0000-4000-8000-000000000099',
    isPrimary: true,
  })
  const parent = await start('unresolved-album')
  const spotify = await child(parent, 'spotify')
  await processQueuedJobById(spotify, 'spotify', control)
  await processQueuedJobById(parent, LIBRARY_JOB_PROVIDER, control)
  const waiting = await state(parent)
  expect(waiting.steps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        stage: 'spotify',
        status: 'review',
        childJobId: spotify,
      }),
    ]),
  )
  expect(events.stages).toEqual(['core', 'spotify'])
  const musicbrainz = await child(parent, 'musicbrainz')
  const wake = vi.fn(async () => {})
  await withJobDispatchWakeup({ wake, resume: wake }, () =>
    bulkCancelJobs({ jobIds: [musicbrainz], confirmRunning: false }, owner),
  )
  expect(wake).toHaveBeenCalledWith(LIBRARY_JOB_PROVIDER)
  await processQueuedJobById(parent, LIBRARY_JOB_PROVIDER, control)
  expect(await state(parent)).toMatchObject({ job: { status: 'cancelled' } })
  expect(events.stages).toEqual(['core', 'spotify'])
})

it('holds dependent searches after a Spotify conflict and appends only the explicitly confirmed paid lookup', async () => {
  events.failSpotify = true
  const albumId = 'no-independent-ids'
  await seed(albumId, 'Unresolved edition')
  const jobId = await start(albumId)
  await processQueuedJobById(await child(jobId, 'spotify'), 'spotify', control)
  await processQueuedJobById(jobId, LIBRARY_JOB_PROVIDER, control)
  const pending = await state(jobId)
  expect(pending.job.status).toBe('succeeded')
  expect(
    pending.steps
      .filter((step) => step.status === 'review')
      .map((step) => step.stage),
  ).toEqual(['spotify', 'musicbrainz', 'discogs', 'lastfm', 'serply'])
  expect(events.stages).toEqual(['core', 'spotify'])
  const url =
    'https://rateyourmusic.com/release/album/example-artist/confirmed-edition/'
  const confirm = () =>
    createRescrapeJob(albumId, 'serply', owner, { jobId, url })
  await expect(confirm()).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  await fixture.insert(schema.providerReference).values({
    id: 'fixture-confirmed-address',
    mediaItemId: albumId,
    provider: 'serply',
    referenceType: 'rym-url',
    externalId: url,
    isPrimary: true,
  })
  const confirmed = await confirm()
  expect(confirmed.options).toMatchObject({
    verifiedRymReleaseUrl: url,
    batchId: jobId,
  })
  expect((await state(jobId)).confirmedRymJobId).toBe(confirmed.id)
  expect((await confirm()).id).toBe(confirmed.id)
  await processQueuedJobById(confirmed.id, 'serply', control)
  expect(events.stages).toEqual(['core', 'spotify', 'serply'])
})

it('reuses a complete exact Spotify release and a release MBID for Last.fm without a new Spotify job', async () => {
  await seed('stored-album', 'Example Album')
  const spotify = SpotifyAlbumSchema.parse({
    ...spotifyAlbumFixture(),
    id: 'X'.repeat(22),
  })
  const result = normalizeSpotifyAlbum(spotify)
  await fixture.transaction((tx) =>
    applyProviderResultInTransaction(
      {
        ...result,
        provider: 'spotify',
        mediaItemId: 'stored-album',
        mediaType: 'album',
        source: 'file-import',
      },
      tx,
    ),
  )
  await fixture.insert(schema.providerReference).values([
    {
      id: 'fixture-release',
      mediaItemId: 'stored-album',
      provider: 'musicbrainz',
      referenceType: 'release',
      externalId: releaseMbid,
      isPrimary: true,
    },
    {
      id: 'fixture-group',
      mediaItemId: 'stored-album',
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId: groupMbid,
      isPrimary: false,
    },
  ])
  const admission = await addManualMedia(
    { mediaType: 'album', externalId: spotify.id },
    owner,
  )
  expect(admission).toMatchObject({
    mediaItemId: 'stored-album',
    created: true,
  })
  const parent = await admissionId('stored-album')
  await processQueuedJobById(parent, LIBRARY_JOB_PROVIDER, control)
  for (const provider of ['musicbrainz', 'discogs']) {
    await processQueuedJobById(await child(parent, provider), provider, control)
    await processQueuedJobById(parent, LIBRARY_JOB_PROVIDER, control)
  }
  const lastfm = await child(parent, 'lastfm')
  expect((await getJob(lastfm))?.options.albumAdmissionAddress).toEqual({
    referenceType: 'mbid',
    externalId: releaseMbid,
  })
  await bulkCancelJobs({ jobIds: [parent], confirmRunning: false }, owner)
  expect((await getJob(lastfm))?.status).toBe('cancelled')
  expect(events.stages).toEqual(['core', 'musicbrainz', 'discogs'])
})

it('promotes the canonical album before adding to a library playlist, with no second admission', async () => {
  await seed('playlist-album', 'Playlist Album')
  await fixture
    .insert(schema.catalogMediaAlias)
    .values({ aliasId: 'playlist-album-alias', mediaItemId: 'playlist-album' })
  const playlist = await createLibraryPlaylist(
    { type: 'playlist', library: 'albums', name: 'Example Playlist' },
    owner,
  )
  const selection = { ids: ['playlist-album'] }
  await expect(
    addLibraryPlaylistEntries(playlist.playlist.id, selection, 'skip'),
  ).rejects.toThrow()
  const [original, duplicate] = await Promise.all([
    addCatalogItem('playlist-album-alias', owner),
    addCatalogItem('playlist-album', owner),
  ])
  const admissions = [original, duplicate].filter((entry) => entry.created)
  expect(admissions).toEqual([
    {
      mediaItemId: 'playlist-album',
      created: true,
    },
  ])
  const parent = await admissionId('playlist-album')
  await expect(
    addLibraryPlaylistEntries(playlist.playlist.id, selection, 'skip'),
  ).resolves.toMatchObject({ added: 1 })
  await expect(
    addLibraryPlaylistEntries(playlist.playlist.id, selection, 'skip'),
  ).resolves.toMatchObject({ added: 0 })
  expect((await state(parent)).job.scope.mediaItemIds).toEqual([
    'playlist-album',
  ])
  await bulkCancelJobs({ jobIds: [parent], confirmRunning: false }, owner)
})

it('keeps rescans read-only for membership until the saved-album schedule promotes a qualifying edition', async () => {
  const enabledAt = '2020-05-01T00:00:00.000Z'
  const spotify = SpotifyAlbumSchema.parse({
    ...spotifyAlbumFixture(),
    id: 'W'.repeat(22),
    name: 'Scanned Album',
  })
  const page = SpotifySavedPageSchema.parse({
    items: [{ album: spotify, added_at: '2020-06-01T00:00:00.000Z' }],
    total: 1,
    next: null,
    limit: 20,
    offset: 0,
  })
  const jobId = 'fixture-saved-album-scan'
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'spotify',
    status: 'running',
    scope: { mediaItemIds: [], mediaType: 'album', limit: 20 },
    options: { task: SPOTIFY_SAVED_ALBUM_TASK },
    requestedByUserId: owner,
  })
  await fixture.insert(schema.spotifySavedAlbumSchedule).values({
    userId: owner,
    schedule: 'daily',
    enabledAt: new Date(enabledAt),
  })
  await saveSpotifySavedAlbumJobPage(owner, jobId, page)
  await saveSpotifySavedAlbumJobPage(owner, jobId, page)
  const stored = await fixture.query.spotifySavedAlbum.findFirst({
    where: (table, operators) => operators.eq(table.spotifyId, spotify.id),
  })
  if (!stored) throw new Error('Expected a stored album discovery')
  const membership = () =>
    fixture.query.mediaItem.findFirst({
      where: (table, operators) => operators.eq(table.id, stored.mediaItemId),
    })
  await expect(membership()).resolves.toMatchObject({ inLibrary: false })
  await saveSpotifySavedAlbumJobPage(owner, jobId, page, enabledAt)
  await saveSpotifySavedAlbumJobPage(owner, jobId, page, enabledAt)
  await expect(membership()).resolves.toMatchObject({ inLibrary: true })
  const jobs = await fixture.query.scrapeJob.findMany()
  expect(
    jobs.filter(
      ({ options }) =>
        options.task === ALBUM_ADMISSION_METADATA_TASK &&
        options.albumId === stored.mediaItemId,
    ),
  ).toEqual([])
  await fixture
    .update(schema.scrapeJob)
    .set({ status: 'succeeded', finishedAt: new Date() })
    .where(eq(schema.scrapeJob.id, jobId))
})

it('keeps imports and repeat imports on their selected-provider path', async () => {
  await seed('import-album', 'Imported Album')
  const candidate = {
    provider: 'album-csv' satisfies 'album-csv',
    source: 'synthetic.csv',
    action: 'new' satisfies 'new',
    catalogMediaItemId: 'import-album',
    result: PluginResultSchema.parse({
      payload: {},
      normalized: {
        mediaPatch: { title: 'Imported Album' },
        credits: [{ role: 'artist', name: 'Example Artist', billingOrder: 0 }],
      },
    }),
  }
  await expect(commitAlbumImportRecord(candidate)).resolves.toEqual({
    id: 'import-album',
    created: true,
  })
  await expect(commitAlbumImportRecord(candidate)).resolves.toEqual({
    id: 'import-album',
    created: false,
  })
  await seed('saved-album', 'Saved Album')
  const spotify = SpotifyAlbumSchema.parse({
    ...spotifyAlbumFixture(),
    id: 'Z'.repeat(22),
    name: 'Saved Album',
  })
  await fixture.insert(schema.providerReference).values({
    id: 'fixture-saved-spotify',
    mediaItemId: 'saved-album',
    provider: 'spotify',
    referenceType: 'album',
    externalId: spotify.id,
    isPrimary: true,
  })
  await fixture.insert(schema.spotifySavedAlbum).values({
    userId: owner,
    spotifyId: spotify.id,
    mediaItemId: 'saved-album',
    dateAdded: new Date('2020-06-01'),
    artists: ['Example Artist'],
    payload: spotify,
  })
  await expect(
    fixture.transaction((tx) =>
      promoteStoredSpotifySavedAlbum(tx, owner, spotify.id),
    ),
  ).resolves.toEqual({ id: 'saved-album', created: true })
  await expect(
    fixture.transaction((tx) =>
      promoteStoredSpotifySavedAlbum(tx, owner, spotify.id),
    ),
  ).resolves.toEqual({ id: 'saved-album', created: false })
  const jobs = await fixture.query.scrapeJob.findMany()
  expect(
    jobs.filter(
      ({ options }) =>
        options.task === ALBUM_ADMISSION_METADATA_TASK &&
        ['import-album', 'saved-album'].includes(String(options.albumId)),
    ),
  ).toEqual([])
})
