import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { matchCandidatesDiagnostic } from '@repo/media-plugin-sdk'
import { CreateJobSchema } from '@repo/schemas/job'
import { eq, sql } from 'drizzle-orm'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import { createJobDiagnostics } from '@/lib/job-diagnostics'
import { discogsPlugin } from '@/plugins/builtin/discogs'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import * as schema from '@/schemas/db'
import type { CoreMatch } from '@/services/musicbrainz-core-match'
import type { MusicBrainzCoreScope } from '@repo/schemas/musicbrainz-core'

vi.mock('@/lib/load-workspace-env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/load-workspace-env')>()),
  loadWorkspaceEnv: () => {},
}))

const database = 'find_match_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
const request = vi.fn<typeof fetch>()
const fixturePlugin = {
  ...musicbrainzPlugin,
  manifest: {
    ...musicbrainzPlugin.manifest,
    rateLimit: { ...musicbrainzPlugin.manifest.rateLimit, minTimeMs: 0 },
  },
}
const discogsFixturePlugin = {
  ...discogsPlugin,
  manifest: {
    ...discogsPlugin.manifest,
    rateLimit: { ...discogsPlugin.manifest.rateLimit, minTimeMs: 0 },
  },
}
const spotifyFixturePlugin = {
  ...spotifyPlugin,
  manifest: {
    ...spotifyPlugin.manifest,
    rateLimit: { ...spotifyPlugin.manifest.rateLimit, minTimeMs: 0 },
  },
}
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
vi.mock('@/plugins/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/plugins/registry')>()),
  getScrapePlugin: async (id: string) => {
    if (id === 'musicbrainz') return fixturePlugin
    if (id === 'discogs') return discogsFixturePlugin
    if (id === 'lastfm') return lastfmPlugin
    if (id === 'spotify') return spotifyFixturePlugin
    return null
  },
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({
    token: 'discogs-fixture-token',
    apiKey: 'fixture-lastfm',
    username: 'fixture-listener',
    appName: 'OfflineFixture',
    appVersion: '2.0',
    contact: 'offline@example.test',
    clientId: 'fixture-spotify-client',
    clientSecret: 'fixture-spotify-secret',
  }),
}))

const artistId = 'artist-fixture'
const artistName = 'Artist Fixture'
const albumId = 'album-fixture'
const firstMbid = '11111111-1111-4111-8111-111111111111'
const secondMbid = '22222222-2222-4222-8222-222222222222'
const groupMbid = '33333333-3333-4333-8333-333333333333'
const importRevision = 'core-2026-11-28-fixture-v1'
const importSnapshotDate = '2026-11-28'
const importMirrorCommit = '1111111111111111111111111111111111111111'
const seriesImportSource = 'MusicBrainz Core dump'

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query('create database ' + database)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await databaseClient.insert(schema.user).values({
    id: 'fixture-owner',
    name: 'Fixture',
    email: 'fixture@example.test',
    role: 'admin',
  })
})
beforeEach(async () => {
  request.mockReset()
  request.mockImplementation(async () => {
    throw new Error('Unexpected request')
  })
  await databaseClient.delete(schema.matchDecision)
  await databaseClient.delete(schema.scrapeJob)
  await databaseClient.delete(schema.mediaItem)
  await databaseClient.delete(schema.providerSnapshot)
  await databaseClient.delete(schema.artist)
  await databaseClient.delete(schema.providerRequestState)
  await databaseClient.delete(schema.providerRequestEvent)
  await databaseClient
    .insert(schema.artist)
    .values({ id: artistId, name: artistName })
  await databaseClient.insert(schema.mediaItem).values({
    id: albumId,
    slug: albumId,
    title: 'Album Fixture',
    mediaType: 'album',
  })
  await databaseClient.insert(schema.album).values({ mediaItemId: albumId })
  await databaseClient
    .insert(schema.mediaCredit)
    .values({ mediaItemId: albumId, artistId, role: 'artist' })
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query('drop database ' + database)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('MusicBrainz Core series import evidence', () => {
  const scope = { kind: 'album', id: albumId } satisfies MusicBrainzCoreScope

  async function addImportReference() {
    await databaseClient.insert(schema.providerReference).values({
      id: 'core-series-reference',
      mediaItemId: albumId,
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId: groupMbid,
      isPrimary: true,
      metadata: {
        verified: true,
        source: seriesImportSource,
        sourceRevision: importRevision,
        snapshotDate: importSnapshotDate,
        mirrorCommit: importMirrorCommit,
      },
    })
  }

  async function addImportObservation(
    operation: string,
    groupId = groupMbid,
    provider = 'musicbrainz',
  ) {
    await databaseClient.insert(schema.catalogObservation).values({
      id: `fixture-${operation}`,
      mediaItemId: albumId,
      targetKind: 'album',
      targetId: albumId,
      operation,
      provider,
      subjectKind: 'collection',
      subjectId: 'fixture-series',
      relationshipRole: 'collection-member',
      importId: importRevision,
      details: {
        source: seriesImportSource,
        revision: importRevision,
        snapshotDate: importSnapshotDate,
        mirrorCommit: importMirrorCommit,
        groupId,
        seriesId: firstMbid,
        outcome: 'reuse',
      },
    })
  }

  const importedEvidence = {
    groupId: groupMbid,
    revision: importRevision,
    snapshotDate: importSnapshotDate,
    mirrorCommit: importMirrorCommit,
  }

  it('attributes a verified import reference to Core without making a request', async () => {
    const { musicBrainzSourceMatches } =
      await import('@/services/musicbrainz-source-matches')
    await addImportReference()
    await expect(musicBrainzSourceMatches(scope)).resolves.toMatchObject({
      core: null,
      coreImport: importedEvidence,
      coreAlbum: importedEvidence,
    })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    ['musicbrainz-core-series-import', 'musicbrainz'],
    ['musicbrainz-core-series-credit-recovery', 'musicbrainz-core'],
  ])(
    'uses a qualifying %s observation from %s and attributes its discovery',
    async (operation, provider) => {
      const { musicBrainzSourceMatches } =
        await import('@/services/musicbrainz-source-matches')
      const { listCatalogObservations } =
        await import('@/services/catalog-discoveries')
      await addImportObservation(operation, groupMbid, provider)
      await expect(musicBrainzSourceMatches(scope)).resolves.toMatchObject({
        core: null,
        coreImport: importedEvidence,
        coreAlbum: importedEvidence,
      })
      await expect(
        listCatalogObservations(albumId, { page: 1, size: 10 }),
      ).resolves.toMatchObject({
        items: [{ operation, provider: 'musicbrainz-core' }],
      })
      expect(request).not.toHaveBeenCalled()
    },
  )

  it('keeps a conflicting explicit release-group choice and dismissed Core match in force', async () => {
    const { musicBrainzSourceMatches } =
      await import('@/services/musicbrainz-source-matches')
    await addImportReference()
    await databaseClient.insert(schema.providerReferenceOverride).values({
      id: 'other-group',
      mediaItemId: albumId,
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId: secondMbid,
    })
    await expect(musicBrainzSourceMatches(scope)).resolves.toMatchObject({
      core: null,
      coreImport: null,
      coreAlbum: null,
    })
    await databaseClient.delete(schema.providerReferenceOverride)
    await databaseClient.insert(schema.musicBrainzCoreMatch).values({
      id: 'dismissed-import',
      mediaItemId: albumId,
      status: 'dismissed',
      evidence: {
        revision: importRevision,
        snapshotDate: importSnapshotDate,
        matchedBy: 'release-group',
        identities: [
          {
            provider: 'musicbrainz',
            referenceType: 'release-group',
            externalId: groupMbid,
          },
        ],
      },
    })
    await expect(musicBrainzSourceMatches(scope)).resolves.toMatchObject({
      core: { status: 'dismissed' },
      coreImport: null,
      coreAlbum: null,
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps ambiguous imports and an ordinary MusicBrainz observation out of Core status', async () => {
    const { musicBrainzSourceMatches } =
      await import('@/services/musicbrainz-source-matches')
    await addImportObservation('album-collection-scan', groupMbid)
    await expect(musicBrainzSourceMatches(scope)).resolves.toMatchObject({
      coreImport: null,
      coreAlbum: null,
    })
    await addImportReference()
    await addImportObservation('musicbrainz-core-series-import', secondMbid)
    await expect(musicBrainzSourceMatches(scope)).resolves.toMatchObject({
      coreImport: null,
      coreAlbum: null,
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('uses a saved manual edition and its parent instead of an older import', async () => {
    const { musicBrainzSourceMatches } =
      await import('@/services/musicbrainz-source-matches')
    await addImportReference()
    await databaseClient.insert(schema.musicBrainzCoreMatch).values({
      id: 'manual-edition',
      mediaItemId: albumId,
      status: 'manual',
      evidence: {
        revision: 'core-manual-fixture-v2',
        snapshotDate: '2026-11-30',
        matchedBy: 'manual',
        identities: [
          {
            provider: 'musicbrainz',
            referenceType: 'release',
            externalId: firstMbid,
          },
          {
            provider: 'musicbrainz',
            referenceType: 'release-group',
            externalId: secondMbid,
          },
        ],
      },
    })
    await expect(musicBrainzSourceMatches(scope)).resolves.toMatchObject({
      core: { status: 'manual' },
      coreImport: null,
      coreAlbum: {
        groupId: secondMbid,
        releaseId: firstMbid,
        revision: 'core-manual-fixture-v2',
        snapshotDate: '2026-11-30',
      },
    })
    expect(request).not.toHaveBeenCalled()
  })
})

it('lets the owner choose a different album title and credit, retaining the edition and its parent', async () => {
  const catalogue = await import('@/services/album-catalogue')
  const { chooseCoreMatch } =
    await import('@/services/musicbrainz-source-matches')
  const { readMusicBrainzCoreStates } =
    await import('@/services/musicbrainz-core-state')
  const group = {
    id: firstMbid,
    title: 'Alternate published title',
    'artist-credit': [
      { artist: { id: randomUUID(), name: 'Alternate credited name' } },
    ],
  }
  const edition = { ...group, id: secondMbid }
  const { revision, snapshotDate } = {
    revision: 'fixture-r1',
    snapshotDate: '2026-11-28',
  }
  const lookup = vi
    .spyOn(catalogue, 'musicBrainzCatalogueLookup')
    .mockReturnValue(async (key) => {
      if (key === 'edition:' + secondMbid)
        return {
          revision,
          snapshotDate,
          value: { kind: 'edition', groupId: firstMbid, edition },
        }
      if (key === 'group:' + firstMbid)
        return { revision, snapshotDate, value: { kind: 'group', group } }
      return null
    })
  try {
    const scope = { kind: 'album', id: albumId } satisfies MusicBrainzCoreScope
    await chooseCoreMatch(scope, {
      referenceType: 'release',
      externalId: secondMbid,
    })
    const chosen = (
      await readMusicBrainzCoreStates(databaseClient, {
        mediaItemIds: [albumId],
      })
    ).media.get(albumId)
    expect(chosen).toMatchObject({
      status: 'manual',
      evidence: {
        revision,
        matchedBy: 'manual',
        identities: [
          {
            provider: 'musicbrainz',
            referenceType: 'release',
            externalId: secondMbid,
          },
          {
            provider: 'musicbrainz',
            referenceType: 'release-group',
            externalId: firstMbid,
          },
        ],
        comparison: {
          sourceTitle: group.title,
          sourceArtists: ['Alternate credited name'],
        },
      },
    })
    expect(chosen?.evidence.comparison?.title).not.toBe(group.title)
  } finally {
    lookup.mockRestore()
  }
})

it('keeps Core dismissals and manual decisions across newer automatic matches', async () => {
  const {
    dismissCoreMatch,
    persistAutomaticCoreMatch,
    persistManualCoreMatch,
    readMusicBrainzCoreStates,
  } = await import('@/services/musicbrainz-core-state')
  const trackId = 'core-track-fixture'
  await databaseClient.insert(schema.mediaItem).values({
    id: trackId,
    slug: trackId,
    title: 'Track Fixture',
    mediaType: 'track',
  })
  await databaseClient.insert(schema.libraryTrack).values({
    mediaItemId: trackId,
    spotifyTrackId: '1111111111111111111111',
  })
  const subjects: Array<{
    scope: MusicBrainzCoreScope
    referenceType: string
  }> = [
    { scope: { kind: 'album', id: albumId }, referenceType: 'release-group' },
    { scope: { kind: 'track', id: trackId }, referenceType: 'recording' },
    { scope: { kind: 'artist', id: artistId }, referenceType: 'artist' },
  ]
  for (const { scope, referenceType } of subjects) {
    const match: CoreMatch = {
      revision: 'fixture-1',
      snapshotDate: '2026-11-28',
      matchedBy: referenceType,
      identities: [
        { provider: 'musicbrainz', referenceType, externalId: firstMbid },
      ],
      comparison: {
        title: 'Fixture input',
        sourceTitle: 'Fixture source title',
        artists: ['Fixture credit'],
        sourceArtists: ['Source credit'],
        durationSec: 196,
        sourceDurationSec: 195,
      },
      record: { fixture: true },
    }
    const state = async () => {
      const found = await readMusicBrainzCoreStates(databaseClient, {
        mediaItemIds: [scope.id],
        artistIds: [scope.id],
      })
      return found.media.get(scope.id) ?? found.artists.get(scope.id)
    }
    const repeated = { ...match, revision: 'fixture-2' }
    if (scope.kind === 'track') {
      const conflict = {
        ...match,
        identities: [
          ...match.identities,
          {
            provider: 'spotify',
            referenceType: 'track',
            externalId: '2222222222222222222222',
          },
        ],
      }
      expect(
        await databaseClient.transaction((tx) =>
          persistAutomaticCoreMatch(tx, scope, conflict),
        ),
      ).toBe(false)
      expect(await state()).toBeUndefined()
    }
    expect(
      await databaseClient.transaction((tx) =>
        persistAutomaticCoreMatch(tx, scope, match),
      ),
    ).toBe(true)
    expect(
      await databaseClient.transaction((tx) =>
        persistAutomaticCoreMatch(tx, scope, match),
      ),
    ).toBe(false)
    const automatic = await state()
    if (!automatic) throw new Error('Missing automatic Core state.')
    expect(automatic.evidence.comparison).toEqual(match.comparison)
    expect(
      await databaseClient.transaction((tx) =>
        dismissCoreMatch(tx, scope, automatic.updatedAt),
      ),
    ).toMatchObject({ status: 'dismissed' })
    expect(
      await databaseClient.transaction((tx) =>
        persistAutomaticCoreMatch(tx, scope, repeated),
      ),
    ).toBe(false)
    expect(await state()).toMatchObject({
      status: 'dismissed',
      evidence: { revision: 'fixture-1' },
    })
    expect(
      await databaseClient.transaction((tx) =>
        persistManualCoreMatch(tx, scope, { ...repeated, matchedBy: 'manual' }),
      ),
    ).toBe(true)
    expect(
      await databaseClient.transaction((tx) =>
        persistAutomaticCoreMatch(tx, scope, match),
      ),
    ).toBe(false)
    expect(await state()).toMatchObject({
      status: 'manual',
      evidence: { revision: 'fixture-2' },
    })
  }
  expect(request).not.toHaveBeenCalled()
})

it('reads a verified Sonovault recording ID before either MusicBrainz source has been used', async () => {
  const { musicBrainzSourceMatches } =
    await import('@/services/musicbrainz-source-matches')
  const id = 'historical-recording'
  await databaseClient
    .insert(schema.mediaItem)
    .values({ id, slug: id, title: 'Historical track', mediaType: 'track' })
  await databaseClient.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: id,
    provider: 'sonovault',
    referenceType: 'musicbrainz-recording',
    externalId: firstMbid,
    metadata: { verified: true },
  })
  expect(await musicBrainzSourceMatches({ kind: 'track', id })).toMatchObject({
    core: null,
    liveRecording: null,
    recording: { externalId: firstMbid, provider: 'sonovault', manual: false },
  })
  await databaseClient.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: id,
    provider: 'lastfm',
    referenceType: 'recording-mbid',
    externalId: secondMbid,
  })
  expect(
    (await musicBrainzSourceMatches({ kind: 'track', id })).recording,
  ).toBeNull()
  await databaseClient.insert(schema.providerReferenceOverride).values({
    id: randomUUID(),
    mediaItemId: id,
    provider: 'musicbrainz',
    referenceType: 'recording',
    externalId: firstMbid,
  })
  expect(await musicBrainzSourceMatches({ kind: 'track', id })).toMatchObject({
    liveReadAt: null,
    recording: { externalId: firstMbid, manual: true },
  })
  expect(request).not.toHaveBeenCalled()
})

it('searches and confirms a live track recording with both responses retained', async () => {
  const { searchMatchCandidates } = await import('@/services/find-match')
  const { chooseLiveRecording, musicBrainzSourceMatches } =
    await import('@/services/musicbrainz-source-matches')
  const scope = {
    kind: 'track',
    id: 'live-track-fixture',
  } satisfies MusicBrainzCoreScope
  await databaseClient.insert(schema.mediaItem).values({
    id: scope.id,
    slug: scope.id,
    title: 'Recording Fixture',
    mediaType: 'track',
  })
  const recording = { id: firstMbid, title: 'Recording Fixture' }
  await databaseClient.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: scope.id,
    provider: 'musicbrainz',
    referenceType: 'recording',
    externalId: secondMbid,
  })
  expect((await musicBrainzSourceMatches(scope)).liveRecording).toMatchObject({
    externalId: secondMbid,
    manual: false,
  })
  request.mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname
    if (path === '/ws/2/recording')
      return Response.json({ recordings: [recording] })
    if (path === `/ws/2/recording/${secondMbid}`)
      return Response.json({ ...recording, id: secondMbid })
    if (path === `/ws/2/recording/${firstMbid}`) return Response.json(recording)
    throw new Error('Unexpected recording request.')
  })
  expect(
    await searchMatchCandidates({ ...scope, provider: 'musicbrainz' }),
  ).toMatchObject({
    items: [
      { referenceType: 'recording', externalId: secondMbid, current: true },
    ],
  })
  expect(
    await searchMatchCandidates({
      ...scope,
      provider: 'musicbrainz',
      q: 'Another recording',
    }),
  ).toMatchObject({
    items: [{ referenceType: 'recording', externalId: firstMbid }],
  })
  expect(await chooseLiveRecording(scope, firstMbid)).toMatchObject({
    core: null,
    liveRecording: { externalId: firstMbid, manual: true },
    liveReadAt: expect.any(String),
  })
  expect(request).toHaveBeenCalledTimes(3)
  expect(
    await databaseClient
      .select()
      .from(schema.providerSnapshot)
      .where(eq(schema.providerSnapshot.mediaItemId, scope.id)),
  ).toHaveLength(3)
})

it('gives a corroborated album-track identity priority over names and preserves the legacy input contract', async () => {
  const spotifyId = '1111111111111111111111'
  const conflictingId = '2222222222222222222222'
  await databaseClient.insert(schema.mediaItem).values([
    {
      id: 'track-core',
      slug: 'track-core',
      title: 'Core matches',
      mediaType: 'track',
    },
    {
      id: 'track-native',
      slug: 'track-native',
      title: 'Native matches',
      mediaType: 'track',
    },
    {
      id: 'track-hidden',
      slug: 'track-hidden',
      title: 'Hidden',
      mediaType: 'track',
      metadata: { legacyHidden: true },
    },
    { id: 'track-old', slug: 'track-old', title: 'Repeat', mediaType: 'track' },
  ])
  await databaseClient
    .insert(schema.libraryTrack)
    .values([
      { mediaItemId: 'track-core', spotifyTrackId: conflictingId },
      { mediaItemId: 'track-native', spotifyTrackId: spotifyId },
      { mediaItemId: 'track-hidden' },
      { mediaItemId: 'track-old', albumMediaItemId: albumId, durationSec: 100 },
    ])
  await databaseClient.insert(schema.track).values({
    id: 'old-position',
    albumMediaItemId: albumId,
    trackMediaItemId: 'track-old',
    title: 'Repeat',
    position: 1,
    durationSec: 100,
  })
  const inputs = [
    {
      id: 'explicit-native',
      title: 'Native',
      position: 2,
      spotify_id: spotifyId,
      core_recording_id: 'track-core',
    },
    {
      id: 'legacy-native',
      title: 'Native',
      position: 3,
      external_id: spotifyId,
    },
    {
      id: 'reuse-core',
      title: 'Changed title',
      position: 4,
      external_id: spotifyId,
      spotify_id: null,
      core_recording_id: 'track-core',
    },
    {
      id: 'hidden-core',
      title: 'Fresh studio cut',
      position: 5,
      spotify_id: null,
      core_recording_id: 'track-hidden',
    },
    {
      id: 'conflicting-core',
      title: 'Fresh edit',
      position: 6,
      spotify_id: '3333333333333333333333',
      core_recording_id: 'track-core',
    },
    {
      id: 'longer-recording',
      title: 'Repeat',
      position: 1,
      spotify_id: null,
      duration_sec: 200,
    },
  ]
  const { rows } =
    await databaseClient.execute(sql`select entry_id, recording_id
    from resolve_album_library_tracks(${albumId}, ${JSON.stringify(inputs)}::jsonb)`)
  expect(rows).toEqual([
    {
      entry_id: 'longer-recording',
      recording_id: expect.stringMatching(/^library-track_/),
    },
    { entry_id: 'explicit-native', recording_id: 'track-native' },
    { entry_id: 'legacy-native', recording_id: 'track-native' },
    { entry_id: 'reuse-core', recording_id: 'track-core' },
    {
      entry_id: 'hidden-core',
      recording_id: expect.stringMatching(/^library-track_/),
    },
    {
      entry_id: 'conflicting-core',
      recording_id: expect.stringMatching(/^library-track_/),
    },
  ])
})

async function runJob(id: string) {
  const { processQueuedJobById } = await import('@/services/jobs')
  await processQueuedJobById(id, 'musicbrainz', {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })
}

const otherGroupMbid = '44444444-4444-4444-8444-444444444444'

/** A release-group search with two equal matches and one other title. */
function tiedReleaseGroups() {
  const credit = [{ artist: { id: firstMbid, name: artistName } }]
  return Response.json({
    count: 3,
    'release-groups': [
      {
        id: otherGroupMbid,
        title: 'Other Album',
        'artist-credit': credit,
        'first-release-date': '1999',
        'primary-type': 'Album',
      },
      {
        id: groupMbid,
        title: 'Album Fixture',
        'artist-credit': credit,
        'first-release-date': '2001-05-01',
        'primary-type': 'Album',
      },
      {
        id: secondMbid,
        title: 'Album Fixture',
        'artist-credit': credit,
        'first-release-date': '2003-02',
        'primary-type': 'EP',
      },
    ],
  })
}

async function runAlbumJob(
  provider: 'musicbrainz' | 'spotify',
  recordOutcome: () => Promise<void> = async () => {},
) {
  const { createJob, getJob, processQueuedJobById } =
    await import('@/services/jobs')
  const job = await createJob(
    CreateJobSchema.parse({ provider, scope: { mediaItemIds: [albumId] } }),
    null,
  )
  await processQueuedJobById(job.id, provider, {
    canContinue: async () => true,
    recordOutcome,
  })
  return getJob(job.id)
}

/**
 * Runs five album jobs that end with one classified failure and checks that
 * none of them counts toward the provider's safety stop.
 */
async function expectClassifiedWithoutProviderStop(input: {
  provider: 'musicbrainz' | 'spotify'
  classification: 'ambiguous' | 'needs-review'
  reason: string
  message: string
  prepare: () => void
}) {
  const { getProviderSafety } = await import('@/services/provider-requests')
  const { listUnresolvedMatches } = await import('@/services/find-match')
  const recordOutcome = vi.fn(async () => {})
  for (let index = 0; index < 5; index += 1) {
    input.prepare()
    const failed = await runAlbumJob(input.provider, recordOutcome)
    expect(failed).toMatchObject({
      status: 'failed',
      summary: { actions: expect.arrayContaining(['find-match']) },
    })
    expect(failed?.logs).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: expect.stringContaining(input.message),
        metadata: expect.objectContaining({
          classification: input.classification,
        }),
      }),
    )
  }
  expect(recordOutcome).not.toHaveBeenCalled()
  expect(await getProviderSafety(input.provider)).toMatchObject({
    consecutiveFailures: 0,
    cooldownUntil: null,
    halted: false,
  })
  expect(
    await listUnresolvedMatches({ kind: 'album', id: albumId }),
  ).toMatchObject({
    items: [
      {
        provider: input.provider,
        outcome: input.classification,
        reason: input.reason,
      },
    ],
  })
}

const releaseGroupCandidate = (
  id: string,
  title: string,
  releaseDate: string,
  type: string,
  reason: string,
  plausible: boolean,
) => ({
  referenceType: 'release-group',
  externalId: id,
  title,
  subtitle: artistName,
  releaseDate,
  artworkUrl: null,
  url: `https://musicbrainz.org/release-group/${id}`,
  current: false,
  type,
  reason,
  plausible,
})

const spotifyAlbumId = 'FixtureSpotifyAlbum000'

/** A Spotify title search with one exact match whose details then differ. */
function mockSpotifyChangedAlbum() {
  const album = {
    id: spotifyAlbumId,
    artists: [{ id: 'FixtureSpotifyArtist00', name: artistName }],
    album_type: 'album',
    release_date: '2001-05-01',
  }
  request.mockImplementation(async (url) => {
    const address = new URL(String(url))
    if (address.href === 'https://accounts.spotify.com/api/token')
      return Response.json({
        access_token: 'fixture-spotify-token',
        token_type: 'Bearer',
        expires_in: 3600,
      })
    if (address.pathname === '/v1/search')
      return Response.json({
        albums: { items: [{ ...album, name: 'Album Fixture' }], total: 1 },
      })
    if (address.pathname === `/v1/albums/${spotifyAlbumId}`)
      return Response.json({ ...album, name: 'Album Fixture (Live)' })
    throw new Error('Unexpected Spotify fixture request.')
  })
}

const discogsRelease = { referenceType: 'release', externalId: '11' }
const discogsMaster = { referenceType: 'master', externalId: '22' }
const discogsRecord = {
  title: 'Album Fixture',
  artists: [{ id: 3, name: artistName }],
}

function mockDiscogsLookup(searchMatches = true) {
  request.mockImplementation(async (url) => {
    const path = new URL(String(url))
    if (path.pathname === '/database/search') {
      const candidate =
        path.searchParams.get('type') === 'master'
          ? discogsMaster
          : discogsRelease
      return Response.json({
        results: searchMatches
          ? [
              {
                type: candidate.referenceType,
                id: Number(candidate.externalId),
                title: `${artistName} - ${discogsRecord.title}`,
              },
            ]
          : [],
      })
    }
    if (path.pathname === '/masters/22')
      return Response.json({ ...discogsRecord, id: 22, main_release: 33 })
    if (path.pathname === '/releases/33')
      return Response.json({ ...discogsRecord, id: 33, master_id: 22 })
    if (path.pathname === '/releases/11')
      return Response.json({ ...discogsRecord, id: 11 })
    throw new Error('Unexpected Discogs fixture request.')
  })
}

async function selectDiscogs(choice: typeof discogsRelease) {
  const { patchAlbum } = await import('@/services/media')
  await patchAlbum(
    albumId,
    { referenceOverrides: [{ ...choice, provider: 'discogs' }] },
    null,
  )
}

async function enqueueDiscogs() {
  const { createJob } = await import('@/services/jobs')
  return createJob(
    CreateJobSchema.parse({
      provider: 'discogs',
      scope: { mediaItemIds: [albumId] },
      options: { force: true },
    }),
    null,
  )
}

async function runDiscogs(id: string) {
  const { getJob, processQueuedJobById } = await import('@/services/jobs')
  await processQueuedJobById(id, 'discogs', {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })
  return getJob(id)
}

async function discogsReplayReferences(jobId: string) {
  const { reconstructProviderReplayContext } =
    await import('@/services/provider-response-context')
  const item = await databaseClient.query.scrapeJobItem.findFirst({
    where: eq(schema.scrapeJobItem.jobId, jobId),
  })
  if (!item) throw new Error('Expected a Discogs job item.')
  const replay = await reconstructProviderReplayContext(
    { jobId, jobItemId: item.id, artistId: null, attempt: 1 },
    { provider: 'discogs', mediaItemId: albumId, options: {} },
    [{ phase: 'media', artistId: null }],
  )
  const input = replay?.inputs[0]
  if (input?.phase !== 'media')
    throw new Error('Expected a media replay context.')
  return input.context.existingReferences
}

async function findDiscogsMatches() {
  const { searchMatchCandidates } = await import('@/services/find-match')
  const result = await searchMatchCandidates({
    kind: 'album',
    id: albumId,
    provider: 'discogs',
  })
  return result.items
}

async function insertOldDiscogsReference(choice: typeof discogsRelease) {
  await databaseClient.insert(schema.providerReference).values({
    ...choice,
    id: 'stale-discogs-reference',
    mediaItemId: albumId,
    provider: 'discogs',
    isPrimary: true,
  })
}

function lookupPaths() {
  return request.mock.calls.map(([url]) => new URL(String(url)).pathname)
}

function albumReferences() {
  return databaseClient
    .select()
    .from(schema.providerReference)
    .where(eq(schema.providerReference.mediaItemId, albumId))
}

describe('find match', () => {
  it('keeps community observations on their pressing when a master changes main release', async () => {
    mockDiscogsLookup()
    await selectDiscogs(discogsMaster)
    await databaseClient
      .update(schema.mediaItem)
      .set({
        metadata: {
          browse: {
            'plugin.discogs.ratingScope': 'Main release 21 only',
            'plugin.discogs.have': 5,
            'plugin.discogs.want': 1,
            popularityDiscogs: 6,
            ratingDiscogsValue: 4,
            ratingDiscogsVotes: 2,
          },
        },
      })
      .where(eq(schema.mediaItem.id, albumId))
    expect(await runDiscogs((await enqueueDiscogs()).id)).toMatchObject({
      status: 'succeeded',
    })
    const item = await databaseClient.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, albumId),
    })
    expect(item?.metadata?.browse).toEqual({
      'plugin.discogs.ratingScope': 'Main release 33 only',
    })
  })
  it('retains an alternate tracklist without changing the album or sending a username', async () => {
    const { previewAlbumCandidate } =
      await import('@/services/album-candidate-preview')
    const url = 'https://www.last.fm/music/Fixture+Artist/Alternate'
    request.mockResolvedValueOnce(
      Response.json({
        album: {
          name: 'Alternate',
          artist: 'Fixture Artist',
          url,
          tracks: { track: [{ name: 'First Track', duration: '200' }] },
        },
      }),
    )
    const result = await previewAlbumCandidate({
      albumId,
      provider: 'lastfm',
      referenceType: 'url',
      externalId: url,
    })
    expect(result).toEqual({
      title: 'Alternate',
      artists: ['Fixture Artist'],
      url,
      date: null,
      masterId: null,
      mainReleaseId: null,
      trackCount: 1,
      tracks: [
        {
          position: 1,
          title: 'First Track',
          durationSec: 200,
          catalogMediaItemId: expect.any(String),
        },
      ],
    })
    const trackId = result.tracks[0]?.catalogMediaItemId
    if (!trackId) throw new Error('Missing discovered preview track')
    expect(
      await databaseClient.query.mediaItem.findFirst({
        where: eq(schema.mediaItem.id, trackId),
      }),
    ).toMatchObject({ inLibrary: false, title: 'First Track' })
    expect(request).toHaveBeenCalledTimes(1)
    const outgoing = new URL(String(request.mock.calls[0]?.[0]))
    expect(outgoing.searchParams.get('method')).toBe('album.getInfo')
    expect(outgoing.searchParams.has('username')).toBe(false)
    expect(
      await databaseClient.select().from(schema.providerSnapshot),
    ).toHaveLength(0)
    expect(await albumReferences()).toHaveLength(0)
    await databaseClient.insert(schema.mediaOverride).values({
      id: 'fixture-match-rejection',
      mediaItemId: albumId,
      field: 'albumMatchRejection',
      value: {
        provider: 'lastfm',
        sourceProvider: 'lastfm',
        snapshotId: 'archive',
        referenceType: 'url',
        identifier: url,
      },
    })
    await expect(
      previewAlbumCandidate({
        albumId,
        provider: 'lastfm',
        referenceType: 'url',
        externalId: url,
      }),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
    expect(request).toHaveBeenCalledTimes(1)
    request.mockResolvedValueOnce(
      Response.json({
        album: { name: 'Alternate', artist: 'Fixture Artist', url },
      }),
    )
    await expect(
      previewAlbumCandidate({
        albumId,
        provider: 'lastfm',
        referenceType: 'url',
        externalId: url + '+edition',
      }),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('returns Discogs master and main release IDs with the inspected track names', async () => {
    const { previewAlbumCandidate } =
      await import('@/services/album-candidate-preview')
    const artist = { id: 3, name: 'Fixture Artist' }
    const record = {
      title: 'Album Fixture',
      artists: [artist],
      tracklist: [
        {
          position: 'A1',
          type_: 'track',
          title: 'First Track',
          duration: '3:10',
        },
      ],
    }
    request.mockResolvedValueOnce(
      Response.json({ ...record, id: 11, main_release: 22, year: 2020 }),
    )
    request.mockResolvedValueOnce(
      Response.json({ ...record, id: 22, master_id: 11 }),
    )
    const result = await previewAlbumCandidate({
      albumId,
      provider: 'discogs',
      referenceType: 'master',
      externalId: '11',
    })
    expect(result).toMatchObject({
      title: 'Album Fixture',
      masterId: '11',
      mainReleaseId: '22',
      date: '2020',
      tracks: [{ title: 'First Track', durationSec: 190 }],
    })
    expect(request).toHaveBeenCalledTimes(2)
    expect(
      await databaseClient.select().from(schema.providerSnapshot),
    ).toHaveLength(0)
  })

  it.each([
    [
      'release to master and back',
      [discogsRelease, discogsMaster, discogsRelease],
    ],
    [
      'master to release and back',
      [discogsMaster, discogsRelease, discogsMaster],
    ],
  ])('uses one selected Discogs reference for %s', async (_name, choices) => {
    mockDiscogsLookup()
    for (const choice of choices) {
      await selectDiscogs(choice)
      expect(await albumReferences()).toEqual([expect.objectContaining(choice)])

      // Simulate a stored reference left by the previous version of the app.
      await insertOldDiscogsReference(
        choice === discogsMaster ? discogsRelease : discogsMaster,
      )
      const job = await enqueueDiscogs()
      expect(await discogsReplayReferences(job.id)).toEqual([
        {
          ...choice,
          isPrimary: true,
          metadata: { sourceProvider: 'discogs', manualOverride: true },
        },
      ])

      const matches = await findDiscogsMatches()
      expect(matches).toHaveLength(2)
      expect(matches.filter(({ current }) => current)).toEqual([
        expect.objectContaining(choice),
      ])

      request.mockClear()
      expect(await runDiscogs(job.id)).toMatchObject({ status: 'succeeded' })
      expect(lookupPaths()).toEqual(
        choice === discogsMaster
          ? ['/masters/22', '/releases/33']
          : ['/releases/11'],
      )
      expect(await albumReferences()).toEqual([expect.objectContaining(choice)])
      expect(await databaseClient.select().from(schema.externalLink)).toEqual([
        expect.objectContaining({
          url: `https://www.discogs.com/${choice.referenceType}/${choice.externalId}`,
        }),
      ])
    }
    const overrides = await databaseClient
      .select()
      .from(schema.providerReferenceOverride)
      .orderBy(schema.providerReferenceOverride.createdAt)
    expect(
      overrides.map(({ referenceType, externalId }) => ({
        referenceType,
        externalId,
      })),
    ).toEqual(choices)
  })

  it('requires fresh Discogs evidence after rejecting the newest selection', async () => {
    const { rejectAlbumMatch } =
      await import('@/services/album-match-rejections')
    await selectDiscogs(discogsRelease)
    await selectDiscogs(discogsMaster)
    mockDiscogsLookup()
    const initial = await enqueueDiscogs()
    expect(await runDiscogs(initial.id)).toMatchObject({ status: 'succeeded' })
    const original = await databaseClient.query.providerSnapshot.findFirst({
      where: eq(schema.providerSnapshot.scrapeJobId, initial.id),
    })
    if (!original) throw new Error('Expected a Discogs snapshot.')
    await rejectAlbumMatch(
      albumId,
      {
        provider: 'discogs',
        sourceProvider: 'discogs',
        snapshotId: original.id,
        referenceType: discogsMaster.referenceType,
        identifier: discogsMaster.externalId,
      },
      null,
    )
    await insertOldDiscogsReference(discogsRelease)

    const noMatch = await enqueueDiscogs()
    expect(await discogsReplayReferences(noMatch.id)).toEqual([])
    expect(await findDiscogsMatches()).toEqual([
      expect.objectContaining({ ...discogsRelease, current: false }),
    ])
    request.mockClear()
    mockDiscogsLookup(false)
    expect(await runDiscogs(noMatch.id)).toMatchObject({ status: 'failed' })
    expect(lookupPaths()).toEqual(['/database/search', '/database/search'])
    expect(await databaseClient.select().from(schema.providerSnapshot)).toEqual(
      [original],
    )

    const rediscovered = await enqueueDiscogs()
    request.mockClear()
    mockDiscogsLookup()
    expect(await runDiscogs(rediscovered.id)).toMatchObject({
      status: 'succeeded',
    })
    expect(lookupPaths()).toEqual([
      '/database/search',
      '/database/search',
      '/releases/11',
    ])
    expect(await findDiscogsMatches()).toEqual([
      expect.objectContaining({ ...discogsRelease, current: true }),
    ])
    request.mockClear()
    expect(await runDiscogs((await enqueueDiscogs()).id)).toMatchObject({
      status: 'succeeded',
    })
    expect(lookupPaths()).toEqual(['/releases/11'])

    await expect(selectDiscogs(discogsMaster)).rejects.toMatchObject({
      response: { statusCode: 409 },
    })
    expect(
      await databaseClient.select().from(schema.providerReferenceOverride),
    ).toHaveLength(2)
    expect(await databaseClient.select().from(schema.providerSnapshot)).toEqual(
      expect.arrayContaining([original]),
    )
  })

  it('keeps a newer Discogs selection when an older lookup is still running', async () => {
    await selectDiscogs(discogsRelease)
    const job = await enqueueDiscogs()
    let finishRequest = () => {}
    const requestHold = new Promise<void>((resolve) => {
      finishRequest = resolve
    })
    request.mockImplementationOnce(async () => {
      await requestHold
      return Response.json({ ...discogsRecord, id: 11 })
    })
    const pending = runDiscogs(job.id)
    try {
      await vi.waitFor(() => expect(lookupPaths()).toEqual(['/releases/11']))
      await selectDiscogs(discogsMaster)
    } finally {
      finishRequest()
      await pending
    }
    expect(await pending).toMatchObject({ status: 'failed' })
    expect(await databaseClient.select().from(schema.providerSnapshot)).toEqual(
      [],
    )
    expect(await albumReferences()).toEqual([
      expect.objectContaining(discogsMaster),
    ])
    expect(await databaseClient.select().from(schema.externalLink)).toEqual([])
  })

  it('keeps rejected evidence through a concurrent refresh and retries with a different exact match', async () => {
    const { rejectAlbumMatch } =
      await import('@/services/album-match-rejections')
    const { createJob, getJob, retryJob } = await import('@/services/jobs')
    const { patchAlbum } = await import('@/services/media')
    const reference = (externalId: string) => ({
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId,
    })
    const releaseGroup = (id: string) => ({
      id,
      title: 'Album Fixture',
      'artist-credit': [{ artist: { id: firstMbid, name: artistName } }],
    })
    const enqueue = () =>
      createJob(
        CreateJobSchema.parse({
          provider: 'musicbrainz',
          scope: { mediaItemIds: [albumId] },
          options: { force: true },
        }),
        null,
      )
    await databaseClient.insert(schema.providerReferenceOverride).values({
      ...reference(firstMbid),
      id: 'prior-override',
      mediaItemId: albumId,
      createdAt: new Date('2001-01-01T00:00:00Z'),
    })
    await patchAlbum(
      albumId,
      { referenceOverrides: [reference(groupMbid)] },
      null,
    )
    const initial = await enqueue()
    request.mockResolvedValueOnce(Response.json(releaseGroup(groupMbid)))
    await runJob(initial.id)
    const original = await databaseClient.query.providerSnapshot.findFirst({
      where: eq(schema.providerSnapshot.scrapeJobId, initial.id),
    })
    if (!original) throw new Error('Expected original fixture snapshot.')

    const queued = await enqueue()
    let finishRequest = () => {}
    const requestHold = new Promise<void>((resolve) => {
      finishRequest = resolve
    })
    request.mockImplementationOnce(async () => {
      await requestHold
      return Response.json(releaseGroup(groupMbid))
    })
    const pending = runJob(queued.id)
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
      await rejectAlbumMatch(
        albumId,
        {
          provider: 'musicbrainz',
          sourceProvider: 'musicbrainz',
          snapshotId: original.id,
          referenceType: 'release-group',
          identifier: groupMbid,
        },
        null,
      )
    } finally {
      finishRequest()
      await pending
    }
    expect(await getJob(queued.id)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('previously rejected'),
    })
    await expect(
      patchAlbum(albumId, { referenceOverrides: [reference(groupMbid)] }, null),
    ).rejects.toMatchObject({
      response: {
        statusCode: 409,
        message: expect.stringContaining('previously rejected'),
      },
    })

    const onlyRejected = await retryJob(queued.id, null)
    request.mockResolvedValueOnce(
      Response.json({ count: 1, 'release-groups': [releaseGroup(groupMbid)] }),
    )
    await runJob(onlyRejected.id)
    expect(await getJob(onlyRejected.id)).toMatchObject({ status: 'failed' })
    expect(await databaseClient.select().from(schema.providerSnapshot)).toEqual(
      [original],
    )

    const replacement = await retryJob(onlyRejected.id, null)
    request
      .mockResolvedValueOnce(
        Response.json({
          count: 2,
          'release-groups': [releaseGroup(groupMbid), releaseGroup(secondMbid)],
        }),
      )
      .mockResolvedValueOnce(Response.json(releaseGroup(secondMbid)))
    await runJob(replacement.id)
    expect(await getJob(replacement.id)).toMatchObject({ status: 'succeeded' })
    const snapshots = await databaseClient
      .select()
      .from(schema.providerSnapshot)
    expect(snapshots).toHaveLength(2)
    expect(snapshots).toEqual(
      expect.arrayContaining([
        original,
        expect.objectContaining({ scrapeJobId: replacement.id }),
      ]),
    )
    expect(await albumReferences()).toEqual([
      expect.objectContaining({
        ...reference(secondMbid),
        mediaItemId: albumId,
      }),
    ])
    expect(
      request.mock.calls.slice(2).map(([url]) => new URL(String(url)).pathname),
    ).toEqual([
      '/ws/2/release-group/',
      '/ws/2/release-group/',
      `/ws/2/release-group/${secondMbid}`,
    ])
  })

  it('keeps bounded Discogs matches in review without tripping the provider stop', async () => {
    const { createJob, getJob, processQueuedJobById } =
      await import('@/services/jobs')
    const { getProviderSafety } = await import('@/services/provider-requests')
    const recordOutcome = vi.fn(async () => {})
    const execute = async () => {
      const job = await createJob(
        CreateJobSchema.parse({
          provider: 'discogs',
          scope: { mediaItemIds: [albumId] },
        }),
        null,
      )
      await processQueuedJobById(job.id, 'discogs', {
        canContinue: async () => true,
        recordOutcome,
      })
      return getJob(job.id)
    }

    for (let index = 0; index < 5; index += 1) {
      request.mockResolvedValueOnce(
        Response.json({
          pagination: { items: 6 },
          results: [
            { id: 11, type: 'master', title: 'Artist Fixture - Album Fixture' },
          ],
        }),
      )
      const failed = await execute()
      expect(failed).toMatchObject({
        status: 'failed',
        summary: { actions: ['find-match', 'retry'] },
      })
      expect(failed?.logs).toContainEqual(
        expect.objectContaining({
          level: 'error',
          canMarkBenign: false,
          metadata: expect.objectContaining({
            classification: 'ambiguous',
            diagnostics: expect.arrayContaining([
              expect.objectContaining({ stage: 'discogs.response' }),
            ]),
          }),
        }),
      )
    }
    expect(recordOutcome).not.toHaveBeenCalled()
    expect(await getProviderSafety('discogs')).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      halted: false,
    })
    expect(request).toHaveBeenCalledTimes(5)
    expect(
      await databaseClient
        .select()
        .from(schema.providerSnapshot)
        .where(eq(schema.providerSnapshot.provider, 'discogs')),
    ).toEqual([])

    request.mockResolvedValueOnce(
      Response.json({ message: 'Fixture service error' }, { status: 500 }),
    )
    expect((await execute())?.status).toBe('failed')
    expect(recordOutcome).toHaveBeenCalledExactlyOnceWith('stopped')
    expect(await getProviderSafety('discogs')).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: expect.any(String),
      halted: false,
    })
  })

  it('lists the artists an ambiguous lookup kept without a new request', async () => {
    const { enqueueArtistEnrichment } =
      await import('@/services/artist-enrichment')
    const { listUnresolvedMatches } = await import('@/services/find-match')
    const job = await enqueueArtistEnrichment(
      { artistId, provider: 'musicbrainz' },
      null,
    )
    request.mockResolvedValueOnce(
      Response.json({
        count: 2,
        artists: [
          { id: firstMbid, name: artistName, disambiguation: 'Band' },
          { id: secondMbid, name: artistName },
        ],
      }),
    )
    await runJob(job.id)
    expect(request).toHaveBeenCalledTimes(1)
    expect(
      await listUnresolvedMatches({ kind: 'artist', id: artistId }),
    ).toEqual({
      query: artistName,
      items: [
        {
          provider: 'musicbrainz',
          jobId: job.id,
          outcome: 'ambiguous',
          candidates: [
            {
              referenceType: 'artist',
              externalId: firstMbid,
              title: artistName,
              subtitle: 'Band',
              releaseDate: null,
              artworkUrl: null,
              url: `https://musicbrainz.org/artist/${firstMbid}`,
              current: false,
              type: null,
              reason: 'several-matches',
              plausible: true,
            },
            expect.objectContaining({
              externalId: secondMbid,
              subtitle: null,
            }),
          ],
          reason: 'several-matches',
        },
      ],
    })
    expect(request).toHaveBeenCalledTimes(1)
    expect(await listUnresolvedMatches({ kind: 'album', id: albumId })).toEqual(
      { query: null, items: [] },
    )
  })

  it('dismisses only the selected failure and blocks retries until reopened, keeping the evidence', async () => {
    const { listNeedsMatch, setMatchAvailability } =
      await import('@/services/match-review')
    const { listUnresolvedMatches } = await import('@/services/find-match')
    const { retryJob } = await import('@/services/jobs')
    const { listMatchDecisions } = await import('@/services/match-decisions')
    request.mockResolvedValueOnce(tiedReleaseGroups())
    const job = await runAlbumJob('musicbrainz')
    if (!job) throw new Error('Missing failed job')
    const query = {
      kind: 'album',
      page: 1,
      size: 10,
      provider: 'musicbrainz',
    } satisfies Parameters<typeof listNeedsMatch>[0]
    const page = await listNeedsMatch(query)
    expect(page).toMatchObject({
      totalCount: 1,
      items: [
        {
          jobId: job.id,
          identity: { title: 'Album Fixture', credits: [artistName] },
          candidateCount: 3,
        },
      ],
    })
    expect(
      await listNeedsMatch({ ...query, reason: 'another-reason' }),
    ).toMatchObject({ totalCount: 0, items: [] })
    const action = {
      action: 'no-match',
      kind: query.kind,
      id: albumId,
      jobId: job.id,
      provider: query.provider,
    } satisfies Parameters<typeof setMatchAvailability>[0]
    await expect(
      setMatchAvailability({ ...action, provider: 'discogs' }, 'fixture-owner'),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
    const { decisionId } = await setMatchAvailability(action, 'fixture-owner')
    await expect(
      setMatchAvailability(action, 'fixture-owner'),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
    expect(await listNeedsMatch(query)).toMatchObject({
      totalCount: 0,
      items: [],
    })
    expect(
      (await listUnresolvedMatches({ kind: 'album', id: albumId })).items,
    ).toEqual([])
    await expect(retryJob(job.id, null, false)).rejects.toMatchObject({
      response: { statusCode: 409, message: expect.stringContaining('Reopen') },
    })
    const reopen = {
      action: 'restore-automatic',
      decisionId,
    } satisfies Parameters<typeof setMatchAvailability>[0]
    const restored = await setMatchAvailability(reopen, 'fixture-owner')
    await expect(
      setMatchAvailability(reopen, 'fixture-owner'),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
    expect((await listNeedsMatch(query)).totalCount).toBe(1)
    const records = await listMatchDecisions({
      page: 1,
      size: 10,
      action: 'no-match',
    })
    expect(records.items).toMatchObject([
      {
        supersededById: restored.decisionId,
        matcher: {
          jobId: job.id,
          classification: 'ambiguous',
          candidates: [{ rank: 1 }, { rank: 2 }, { rank: 3 }],
        },
      },
    ])
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('keeps each album’s saved group and decline reason with its own job item', async () => {
    const { listUnresolvedMatches } = await import('@/services/find-match')
    const { listNeedsMatch } = await import('@/services/match-review')
    const { jobMatchEvidence } = await import('@/services/match-decisions')
    const jobId = 'two-items'
    await databaseClient.insert(schema.mediaItem).values({
      id: 'other',
      title: 'Second',
      slug: 'second',
      mediaType: 'album',
    })
    await databaseClient.insert(schema.scrapeJob).values({
      id: jobId,
      provider: 'fixture',
      scope: {},
      options: {},
      status: 'failed',
    })
    for (const [index, id] of [albumId, 'other'].entries()) {
      await databaseClient.insert(schema.scrapeJobItem).values({
        id,
        jobId,
        provider: 'fixture',
        mediaItemId: id,
        status: 'failed',
      })
      await databaseClient.insert(schema.scrapeJobLog).values({
        id,
        jobId,
        level: 'error',
        message: 'Unmatched',
        metadata: {
          mediaItemId: id,
          classification: 'needs-review',
          diagnostics: [
            {
              stage: 'release.match',
              evidence: {
                reason: 'title-mismatch',
                queries: [
                  { candidates: [{ groupId: index + 1, title: id }] },
                  { candidates: [{ groupId: 1, title: id }] },
                ],
              },
            },
          ],
        },
      })
    }
    const scope = { kind: 'album', id: albumId, jobId } satisfies Parameters<
      typeof listUnresolvedMatches
    >[0]
    const candidates = [
      { externalId: '1', referenceType: 'group', title: albumId },
    ]
    expect((await listUnresolvedMatches(scope)).items).toMatchObject([
      { reason: 'title-mismatch', candidates },
    ])
    expect(await jobMatchEvidence(databaseClient, jobId, scope)).toMatchObject({
      reasonCode: 'title-mismatch',
      candidates,
    })
    const ordered = await listNeedsMatch({
      kind: 'album',
      sortBy: 'candidates',
      direction: 'desc',
      page: 1,
      size: 1,
    })
    expect(ordered).toMatchObject({
      totalCount: 2,
      items: [{ id: 'other', candidateCount: 2 }],
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('sorts legacy artist failures by the valid candidates displayed', async () => {
    const { listNeedsMatch } = await import('@/services/match-review')
    const { ARTIST_ENRICHMENT_TASK } =
      await import('@repo/schemas/artist-profiles')
    for (const { provider, ids } of [
      { provider: 'discogs', ids: [''] },
      { provider: 'spotify', ids: ['one'] },
    ]) {
      await databaseClient.insert(schema.scrapeJob).values({
        id: provider,
        provider,
        status: 'failed',
        scope: {},
        options: { task: ARTIST_ENRICHMENT_TASK, artistId },
      })
      await databaseClient.insert(schema.scrapeJobLog).values({
        id: provider,
        jobId: provider,
        level: 'error',
        message: 'Unmatched',
        metadata: {
          classification: 'needs-review',
          diagnostics: [
            {
              stage: 'artist.candidates',
              evidence: {
                candidates: ids.map((id) => ({ id, name: artistName })),
              },
            },
          ],
        },
      })
    }
    const result = await listNeedsMatch({
      kind: 'artist',
      sortBy: 'candidates',
      direction: 'asc',
      page: 1,
      size: 2,
    })
    expect(result.items).toMatchObject([
      { provider: 'discogs', candidateCount: 0 },
      { provider: 'spotify', candidateCount: 1 },
    ])
    const { artistSourceIds } = await import('@/services/browse-sources')
    const { setMatchAvailability } = await import('@/services/match-review')
    const eligible = () => artistSourceIds('discogs', [artistId])
    expect(await eligible()).toEqual([artistId])
    const { decisionId } = await setMatchAvailability(
      {
        action: 'no-match',
        kind: 'artist',
        id: artistId,
        provider: 'discogs',
        jobId: 'discogs',
      },
      'fixture-owner',
    )
    expect(await eligible()).toEqual([])
    await setMatchAvailability(
      { action: 'restore-automatic', decisionId },
      'fixture-owner',
    )
    expect(await eligible()).toEqual([artistId])
  })

  it('only offers a bulk artist match for unique recording evidence and checks it again on save', async () => {
    const { listNeedsMatch } = await import('@/services/match-review')
    const { enqueueArtistEnrichment } =
      await import('@/services/artist-enrichment')
    const { ARTIST_ENRICHMENT_TASK } =
      await import('@repo/schemas/artist-profiles')
    const provider = 'spotify'
    const externalId = 'A'.repeat(22)
    const otherId = 'B'.repeat(22)
    const jobId = 'artist-review'
    await databaseClient.insert(schema.scrapeJob).values({
      id: jobId,
      provider,
      status: 'failed',
      scope: {},
      options: { task: ARTIST_ENRICHMENT_TASK, artistId },
    })
    await databaseClient.insert(schema.scrapeJobLog).values({
      id: 'artist-failure',
      jobId,
      level: 'error',
      message: 'Ambiguous artist',
      metadata: {
        classification: 'ambiguous',
        diagnostics: [
          {
            stage: 'match.candidates',
            evidence: {
              reason: 'several-matches',
              candidates: [externalId, otherId].map((id) => ({
                referenceType: 'artist',
                externalId: id,
                title: artistName,
                plausible: true,
              })),
            },
          },
        ],
      },
    })
    const read = () => listNeedsMatch({ kind: 'artist', page: 1, size: 20 })
    expect((await read()).items[0]?.recordingMatch).toBeUndefined()
    async function credit(id: string, identifier: string) {
      await databaseClient.insert(schema.mediaItem).values({
        id,
        slug: id,
        mediaType: 'track',
        title: id,
        metadata: {
          spotifyArtistCredits: [{ id: identifier, name: artistName }],
        },
      })
      await databaseClient
        .insert(schema.mediaCredit)
        .values({ mediaItemId: id, artistId, role: 'artist' })
    }
    await credit('recording-a', externalId)
    expect((await read()).items[0]?.recordingMatch).toMatchObject({
      externalId,
      tracks: [{ id: 'recording-a' }],
    })
    await credit('recording-b', otherId)
    expect((await read()).items[0]?.recordingMatch).toBeUndefined()
    const save = () =>
      enqueueArtistEnrichment(
        {
          artistId,
          provider,
          providerArtistId: externalId,
          match: { origin: 'bulk-review', jobId },
        },
        null,
      )
    await expect(save()).rejects.toMatchObject({
      response: { statusCode: 409 },
    })
    await databaseClient
      .delete(schema.mediaItem)
      .where(eq(schema.mediaItem.id, 'recording-b'))
    await save()
    expect(
      (await databaseClient.select().from(schema.matchDecision))[0],
    ).toMatchObject({
      jobId,
      origin: 'bulk-review',
      chosenExternalId: externalId,
      details: { recordingIds: ['recording-a'] },
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('reports an album lookup that found nothing until a newer job replaces it', async () => {
    const { createJob } = await import('@/services/jobs')
    const { listUnresolvedMatches } = await import('@/services/find-match')
    const job = await createJob(
      CreateJobSchema.parse({
        provider: 'musicbrainz',
        scope: { mediaItemIds: [albumId] },
      }),
      null,
    )
    request.mockResolvedValueOnce(
      Response.json({ count: 0, 'release-groups': [] }),
    )
    await runJob(job.id)
    expect(await listUnresolvedMatches({ kind: 'album', id: albumId })).toEqual(
      {
        query: `${artistName} Album Fixture`,
        items: [
          {
            provider: 'musicbrainz',
            jobId: job.id,
            outcome: 'not-found',
            reason: 'no-results',
            candidates: [],
          },
        ],
      },
    )
    await createJob(
      CreateJobSchema.parse({
        provider: 'musicbrainz',
        scope: { mediaItemIds: [albumId] },
      }),
      null,
    )
    expect(await listUnresolvedMatches({ kind: 'album', id: albumId })).toEqual(
      { query: null, items: [] },
    )
    const missing = {
      response: { statusCode: 404, message: 'Item not found.' },
    }
    await expect(
      listUnresolvedMatches({ kind: 'album', id: 'missing-album' }),
    ).rejects.toMatchObject(missing)
    await expect(
      listUnresolvedMatches({ kind: 'film', id: albumId }),
    ).rejects.toMatchObject(missing)
    await expect(
      listUnresolvedMatches({ kind: 'artist', id: 'missing-artist' }),
    ).rejects.toMatchObject(missing)
  })

  it('lists the release groups an ambiguous album lookup kept without a new request', async () => {
    const { listUnresolvedMatches } = await import('@/services/find-match')
    request.mockResolvedValueOnce(tiedReleaseGroups())
    const job = await runAlbumJob('musicbrainz')
    expect(job).toMatchObject({
      status: 'failed',
      summary: { actions: expect.arrayContaining(['find-match']) },
    })
    expect(job?.logs).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: expect.stringContaining(
          'MusicBrainz search is ambiguous. Set a release-group ID.',
        ),
        metadata: expect.objectContaining({ classification: 'ambiguous' }),
      }),
    )
    expect(request).toHaveBeenCalledTimes(1)
    expect(await listUnresolvedMatches({ kind: 'album', id: albumId })).toEqual(
      {
        query: `${artistName} Album Fixture`,
        items: [
          {
            provider: 'musicbrainz',
            jobId: job?.id,
            outcome: 'ambiguous',
            reason: 'several-matches',
            candidates: [
              releaseGroupCandidate(
                groupMbid,
                'Album Fixture',
                '2001',
                'Album',
                'several-matches',
                true,
              ),
              releaseGroupCandidate(
                secondMbid,
                'Album Fixture',
                '2003',
                'EP',
                'several-matches',
                true,
              ),
              releaseGroupCandidate(
                otherGroupMbid,
                'Other Album',
                '1999',
                'Album',
                'title-mismatch',
                false,
              ),
            ],
          },
        ],
      },
    )
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('leaves a stored album candidate marked incorrect out of the list', async () => {
    const { listUnresolvedMatches } = await import('@/services/find-match')
    request.mockResolvedValueOnce(tiedReleaseGroups())
    await runAlbumJob('musicbrainz')
    await databaseClient.insert(schema.mediaOverride).values({
      id: 'fixture-release-group-rejection',
      mediaItemId: albumId,
      field: 'albumMatchRejection',
      value: {
        provider: 'musicbrainz',
        sourceProvider: 'musicbrainz',
        snapshotId: 'archive',
        referenceType: 'release-group',
        identifier: secondMbid,
      },
    })
    const listed = await listUnresolvedMatches({ kind: 'album', id: albumId })
    expect(
      listed.items.flatMap(({ candidates }) =>
        candidates.map(({ externalId }) => externalId),
      ),
    ).toEqual([groupMbid, otherGroupMbid])
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('lists the films a declined lookup kept and marks the stored identifier', async () => {
    const { listUnresolvedMatches } = await import('@/services/find-match')
    const filmId = 'film-fixture'
    await databaseClient.insert(schema.mediaItem).values({
      id: filmId,
      slug: filmId,
      title: 'Film Fixture',
      mediaType: 'film',
    })
    await databaseClient.insert(schema.providerReference).values({
      id: 'film-fixture-tmdb',
      mediaItemId: filmId,
      provider: 'tmdb',
      referenceType: 'tmdb',
      externalId: '202',
      isPrimary: true,
    })
    const diagnostics = createJobDiagnostics([])
    diagnostics.recordDiagnostic({
      stage: 'lookup.search',
      evidence: { query: 'Film Fixture' },
    })
    diagnostics.recordDiagnostic(
      matchCandidatesDiagnostic({
        reason: 'detail-mismatch',
        candidates: [
          {
            referenceType: 'tmdb',
            externalId: 101,
            title: 'Film Fixture',
            credits: ['Fixture Director'],
            year: '2010-04-01',
            type: 'movie',
            url: 'https://www.themoviedb.org/movie/101',
            reason: 'detail-mismatch',
            plausible: true,
          },
          {
            referenceType: 'tmdb',
            externalId: 202,
            title: 'Film Fixture Returns',
            credits: [],
            year: 2014,
            type: 'movie',
            url: 'https://www.themoviedb.org/movie/202',
            reason: 'title-mismatch',
            plausible: false,
          },
        ],
      }),
    )
    await databaseClient.insert(schema.scrapeJob).values({
      id: 'film-review-job',
      provider: 'tmdb',
      status: 'failed',
      scope: {},
      options: {},
    })
    await databaseClient.insert(schema.scrapeJobItem).values({
      id: 'film-review-item',
      jobId: 'film-review-job',
      mediaItemId: filmId,
      provider: 'tmdb',
      status: 'failed',
    })
    await databaseClient.insert(schema.scrapeJobLog).values({
      id: 'film-review-log',
      jobId: 'film-review-job',
      level: 'error',
      message: 'Film details do not match',
      metadata: {
        classification: 'needs-review',
        diagnostics: diagnostics.snapshot(),
      },
    })
    expect(await listUnresolvedMatches({ kind: 'film', id: filmId })).toEqual({
      query: 'Film Fixture',
      items: [
        {
          provider: 'tmdb',
          jobId: 'film-review-job',
          outcome: 'needs-review',
          reason: 'detail-mismatch',
          candidates: [
            {
              referenceType: 'tmdb',
              externalId: '101',
              title: 'Film Fixture',
              subtitle: 'Fixture Director',
              releaseDate: '2010',
              artworkUrl: null,
              url: 'https://www.themoviedb.org/movie/101',
              current: false,
              type: 'movie',
              reason: 'detail-mismatch',
              plausible: true,
            },
            {
              referenceType: 'tmdb',
              externalId: '202',
              title: 'Film Fixture Returns',
              subtitle: null,
              releaseDate: '2014',
              artworkUrl: null,
              url: 'https://www.themoviedb.org/movie/202',
              current: true,
              type: 'movie',
              reason: 'title-mismatch',
              plausible: false,
            },
          ],
        },
      ],
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps ambiguous MusicBrainz album lookups out of the provider stop', async () => {
    await expectClassifiedWithoutProviderStop({
      provider: 'musicbrainz',
      classification: 'ambiguous',
      reason: 'several-matches',
      message: 'MusicBrainz search is ambiguous. Set a release-group ID.',
      prepare: () => request.mockResolvedValueOnce(tiedReleaseGroups()),
    })
    expect(request).toHaveBeenCalledTimes(5)
  })

  it('keeps Spotify album lookups declined for review out of the provider stop', async () => {
    mockSpotifyChangedAlbum()
    await expectClassifiedWithoutProviderStop({
      provider: 'spotify',
      classification: 'needs-review',
      reason: 'detail-mismatch',
      message:
        'Spotify album identity changed after search; set its ID explicitly',
      prepare: () => {},
    })
  })

  it('searches through the request policy and records the request', async () => {
    const { searchMatchCandidates } = await import('@/services/find-match')
    request.mockResolvedValueOnce(
      Response.json({
        count: 1,
        'release-groups': [
          {
            id: groupMbid,
            title: 'Album Fixture',
            'artist-credit': [{ artist: { id: firstMbid, name: artistName } }],
          },
        ],
      }),
    )
    await databaseClient.insert(schema.providerReferenceOverride).values({
      id: 'override-fixture',
      mediaItemId: albumId,
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId: groupMbid,
    })
    const result = await searchMatchCandidates({
      kind: 'album',
      id: albumId,
      provider: 'musicbrainz',
    })
    expect(result).toMatchObject({
      query: `${artistName} Album Fixture`,
      items: [{ externalId: groupMbid, subtitle: artistName, current: true }],
    })
    expect(request).toHaveBeenCalledTimes(1)
    expect(
      await databaseClient.select().from(schema.providerRequestEvent),
    ).toMatchObject([{ provider: 'musicbrainz' }])
  })

  it('refuses while the provider is cooling down or halted, without a request', async () => {
    const { searchMatchCandidates } = await import('@/services/find-match')
    await databaseClient.insert(schema.providerRequestState).values({
      provider: 'musicbrainz',
      cooldownUntil: new Date(Date.now() + 3600000),
    })
    const refusal = await searchMatchCandidates({
      kind: 'artist',
      id: artistId,
      provider: 'musicbrainz',
    }).catch((error: unknown) => error)
    if (!(refusal instanceof ServerError)) throw new Error('Expected refusal')
    expect(refusal.response).toMatchObject({
      statusCode: 422,
      message: expect.stringMatching(/cooldown/i),
    })
    await databaseClient
      .update(schema.providerRequestState)
      .set({ cooldownUntil: null, halted: true })
    await expect(
      searchMatchCandidates({
        kind: 'album',
        id: albumId,
        provider: 'musicbrainz',
      }),
    ).rejects.toMatchObject({ response: { statusCode: 422 } })
    expect(request).not.toHaveBeenCalled()
    expect(
      await databaseClient.select().from(schema.providerRequestEvent),
    ).toEqual([])
  })
})

it('keeps linked scrobbles from reviving a rejected Last.fm recording', async () => {
  const { musicBrainzSourceMatches } =
    await import('@/services/musicbrainz-source-matches')
  const { dismissCoreMatch, persistManualCoreMatch } =
    await import('@/services/musicbrainz-core-state')
  const scope = {
    kind: 'track',
    id: 'rejected-lastfm-recording-fixture',
  } satisfies MusicBrainzCoreScope
  await databaseClient.insert(schema.mediaItem).values({
    id: scope.id,
    slug: scope.id,
    title: 'Rejected Recording Fixture',
    mediaType: 'track',
  })
  await databaseClient
    .insert(schema.libraryTrack)
    .values({ mediaItemId: scope.id })
  const track = {
    username: 'rejected-recording-listener',
    artistKey: 'fixture artist',
    trackKey: 'rejected recording fixture',
  }
  await databaseClient.insert(schema.lastfmTrackSource).values({
    ...track,
    trackMediaItemId: scope.id,
  })
  const addScrobble = (trackMbid: string, day: number) =>
    databaseClient.insert(schema.lastfmScrobble).values({
      ...track,
      id: randomUUID(),
      artistName: 'Fixture Artist',
      trackName: 'Rejected Recording Fixture',
      trackMbid,
      listenedAt: new Date(Date.UTC(2026, 0, day)),
    })
  await addScrobble(firstMbid, 1)
  const rejected = { rejected: true }
  await databaseClient.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: scope.id,
    provider: 'lastfm',
    referenceType: 'recording-mbid',
    externalId: firstMbid,
    metadata: rejected,
  })
  const sources = () => musicBrainzSourceMatches(scope)
  expect((await sources()).recording).toBeNull()

  await addScrobble(secondMbid, 2)
  expect((await sources()).recording).toBeNull()
  await databaseClient.insert(schema.providerReference).values([
    {
      id: randomUUID(),
      mediaItemId: scope.id,
      provider: 'musicbrainz',
      referenceType: 'recording',
      externalId: secondMbid,
      metadata: rejected,
    },
    {
      id: randomUUID(),
      mediaItemId: scope.id,
      provider: 'sonovault',
      referenceType: 'musicbrainz-recording',
      externalId: secondMbid,
      metadata: { verified: true },
    },
  ])
  expect(await sources()).toMatchObject({
    liveRecording: null,
    recording: { externalId: secondMbid, provider: 'sonovault' },
  })

  await databaseClient.transaction((tx) =>
    persistManualCoreMatch(tx, scope, {
      revision: 'fixture-recording-rejection',
      snapshotDate: '2026-01-01',
      matchedBy: 'manual',
      identities: [
        {
          provider: 'musicbrainz',
          referenceType: 'recording',
          externalId: secondMbid,
        },
      ],
      record: { id: secondMbid },
    }),
  )
  const { core, recording } = await sources()
  expect(recording).toMatchObject({ externalId: secondMbid, manual: true })
  if (!core) throw new Error('Expected a manual Core match.')
  await databaseClient.transaction((tx) =>
    dismissCoreMatch(tx, scope, core.updatedAt),
  )
  expect(await sources()).toMatchObject({
    core: { status: 'dismissed' },
    liveRecording: null,
    recording: { externalId: secondMbid, provider: 'sonovault' },
  })
  expect(request).not.toHaveBeenCalled()
})

it.each(['album', 'artist'] as const)(
  'opens the first Core match of an identified %s by its typed ID even when the name differs',
  async (kind) => {
    const catalogue = await import('@/services/album-catalogue')
    const { searchCoreMatches } =
      await import('@/services/musicbrainz-source-matches')
    const scope = { kind, id: kind === 'album' ? albumId : artistId }
    if (kind === 'album') {
      await databaseClient.insert(schema.providerReference).values({
        id: randomUUID(),
        mediaItemId: albumId,
        provider: 'musicbrainz',
        referenceType: 'release-group',
        externalId: firstMbid,
        metadata: { manualOverride: true },
      })
    } else {
      await databaseClient
        .update(schema.artist)
        .set({ catalogProvider: 'musicbrainz', catalogExternalId: firstMbid })
        .where(eq(schema.artist.id, artistId))
    }
    const calls: string[] = []
    const exactKey = `${kind === 'album' ? 'group' : 'artist'}:${firstMbid}`
    const value =
      kind === 'album'
        ? {
            kind: 'group',
            group: {
              id: firstMbid,
              title: 'Different Core Title',
              'artist-credit': [
                { artist: { id: secondMbid, name: 'Different Core Credit' } },
              ],
            },
          }
        : {
            kind: 'artist',
            id: firstMbid,
            name: 'Different Core Title',
            artists: [],
          }
    let includeAlternative = false
    const read = vi
      .spyOn(catalogue, 'musicBrainzCatalogueLookup')
      .mockReturnValue(async (key) => {
        calls.push(key)
        if (includeAlternative && key === `group:${secondMbid}` && value.group)
          return {
            revision: 'core-exact-default',
            snapshotDate: '2026-01-01',
            value: { kind: 'group', group: { ...value.group, id: secondMbid } },
          }
        return key === exactKey
          ? {
              revision: 'core-exact-default',
              snapshotDate: '2026-01-01',
              value,
            }
          : null
      })
    try {
      expect(await searchCoreMatches(scope)).toMatchObject({
        query: firstMbid,
        items: [
          {
            externalId: firstMbid,
            referenceType: kind === 'album' ? 'release-group' : 'artist',
            title: 'Different Core Title',
            current: false,
          },
        ],
      })
      expect(calls).toContain(exactKey)
      expect((await searchCoreMatches(scope, 'Other Query')).query).toBe(
        'Other Query',
      )
      expect(calls.at(-1)).toBe(
        kind === 'artist'
          ? 'artist-name:other query'
          : 'title:other query\tartist fixture',
      )
      expect(
        await databaseClient.select().from(schema.musicBrainzCoreMatch),
      ).toEqual([])
      if (kind === 'album') {
        const conflicting = randomUUID()
        await databaseClient.insert(schema.providerReference).values({
          id: conflicting,
          mediaItemId: albumId,
          provider: 'musicbrainz',
          referenceType: 'release-group',
          externalId: secondMbid,
        })
        const beforeConflict = calls.length
        expect(await searchCoreMatches(scope)).toMatchObject({
          query: 'Album Fixture',
          items: [],
        })
        expect(calls.slice(beforeConflict)).not.toContain(
          'title:album fixture\tartist fixture',
        )
        await databaseClient
          .update(schema.providerReference)
          .set({ metadata: { superseded: true } })
          .where(eq(schema.providerReference.id, conflicting))
        expect((await searchCoreMatches(scope)).query).toBe(firstMbid)

        await databaseClient.insert(schema.providerReferenceOverride).values({
          id: randomUUID(),
          mediaItemId: albumId,
          provider: 'musicbrainz',
          referenceType: 'release',
          externalId: groupMbid,
        })
        expect((await searchCoreMatches(scope)).query).toBe(groupMbid)
        expect(calls.at(-1)).toBe(`edition:${groupMbid}`)
        await databaseClient.insert(schema.mediaOverride).values({
          id: randomUUID(),
          mediaItemId: albumId,
          field: 'albumMatchRejection',
          value: {
            provider: 'musicbrainz',
            sourceProvider: 'musicbrainz',
            snapshotId: 'fixture',
            referenceType: 'release',
            identifier: groupMbid,
          },
        })
        const beforeRejection = calls.length
        expect(await searchCoreMatches(scope)).toMatchObject({
          query: 'Album Fixture',
          items: [],
        })
        expect(calls).toHaveLength(beforeRejection)

        const {
          dismissCoreMatch,
          persistManualCoreMatch,
          readMusicBrainzCoreStates,
        } = await import('@/services/musicbrainz-core-state')
        await databaseClient.transaction((tx) =>
          persistManualCoreMatch(tx, scope, {
            revision: 'core-exact-default',
            snapshotDate: '2026-01-01',
            matchedBy: 'manual',
            identities: [
              {
                provider: 'musicbrainz',
                referenceType: 'release-group',
                externalId: firstMbid,
              },
            ],
            record: value,
          }),
        )
        const decision = (
          await readMusicBrainzCoreStates(databaseClient, {
            mediaItemIds: [albumId],
          })
        ).media.get(albumId)
        if (!decision) throw new Error('Missing fixture decision.')
        await databaseClient.transaction((tx) =>
          dismissCoreMatch(tx, scope, decision.updatedAt),
        )
        await databaseClient
          .delete(schema.providerReferenceOverride)
          .where(eq(schema.providerReferenceOverride.mediaItemId, albumId))
        await databaseClient
          .update(schema.providerReference)
          .set({ metadata: null })
          .where(eq(schema.providerReference.id, conflicting))
        includeAlternative = true
        expect(await searchCoreMatches(scope)).toMatchObject({
          query: secondMbid,
          items: [{ externalId: secondMbid, referenceType: 'release-group' }],
        })
        expect(calls.at(-1)).toBe(`group:${secondMbid}`)
        expect((await searchCoreMatches(scope, firstMbid)).items).toMatchObject(
          [{ externalId: firstMbid }],
        )
      }
      expect(request).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
  },
)

it.each(['album', 'artist', 'track'] as const)(
  'only runs the default %s name search when there is no known identity conflict',
  async (kind) => {
    const catalogue = await import('@/services/album-catalogue')
    const { searchCoreMatches } =
      await import('@/services/musicbrainz-source-matches')
    const id =
      kind === 'artist'
        ? artistId
        : kind === 'album'
          ? albumId
          : 'recording-conflict-fixture'
    if (kind === 'track') {
      await databaseClient
        .insert(schema.mediaItem)
        .values({ id, slug: id, title: 'Track Fixture', mediaType: 'track' })
      await databaseClient
        .insert(schema.mediaCredit)
        .values({ mediaItemId: id, artistId, role: 'artist' })
    }
    const seen: string[] = []
    const read = vi
      .spyOn(catalogue, 'musicBrainzCatalogueLookup')
      .mockReturnValue(async (key) => {
        seen.push(key)
        return null
      })
    try {
      await searchCoreMatches({ kind, id })
      expect(seen).toEqual([
        kind === 'artist'
          ? 'artist-name:artist fixture'
          : kind === 'track'
            ? 'recording-title:track fixture\tartist fixture'
            : 'title:album fixture\tartist fixture',
      ])
      seen.length = 0
      if (kind === 'album') return
      if (kind === 'artist') {
        const snapshotId = randomUUID()
        await databaseClient
          .update(schema.artist)
          .set({ catalogProvider: 'musicbrainz', catalogExternalId: firstMbid })
          .where(eq(schema.artist.id, id))
        await databaseClient.insert(schema.artistProviderSnapshot).values({
          id: snapshotId,
          artistId: id,
          provider: 'lastfm',
          payload: {},
          normalizedData: { externalId: secondMbid },
        })
        await databaseClient.insert(schema.artistProviderCurrentState).values({
          artistId: id,
          provider: 'lastfm',
          latestSnapshotId: snapshotId,
        })
      } else {
        await databaseClient.insert(schema.providerReference).values(
          [firstMbid, secondMbid].map((externalId) => ({
            id: randomUUID(),
            mediaItemId: id,
            provider: 'musicbrainz',
            referenceType: 'recording',
            externalId,
          })),
        )
      }
      expect((await searchCoreMatches({ kind, id })).items).toEqual([])
      expect(seen).toEqual([])
      await searchCoreMatches({ kind, id }, 'Search Anyway')
      expect(seen).toEqual([
        kind === 'artist'
          ? 'artist-name:search anyway'
          : 'recording-title:search anyway\tartist fixture',
      ])
    } finally {
      read.mockRestore()
    }
  },
)
