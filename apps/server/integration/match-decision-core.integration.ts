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
import { asc } from 'drizzle-orm'
import { env } from '@/env'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import * as schema from '@/schemas/db'
import type { CoreMatch } from '@/services/musicbrainz-core-match'
import type { MusicBrainzCoreScope } from '@repo/schemas/musicbrainz-core'

vi.mock('@/lib/load-workspace-env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/load-workspace-env')>()),
  loadWorkspaceEnv: () => {},
}))

const database = 'match_decision_core_' + randomUUID().replaceAll('-', '')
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
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
vi.mock('@/plugins/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/plugins/registry')>()),
  getScrapePlugin: async (id: string) =>
    id === 'musicbrainz' ? fixturePlugin : null,
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({
    appName: 'OfflineFixture',
    appVersion: '2.0',
    contact: 'offline@example.test',
  }),
}))

const ownerId = 'owner-fixture'
const artistId = 'artist-fixture'
const albumId = 'album-fixture'
const trackId = 'track-fixture'
const firstMbid = '11111111-1111-4111-8111-111111111111'
const secondMbid = '22222222-2222-4222-8222-222222222222'

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query('create database ' + database)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await databaseClient.insert(schema.user).values({
    id: ownerId,
    name: 'Fixture Owner',
    email: 'fixture@example.invalid',
  })
})
beforeEach(async () => {
  request.mockReset()
  request.mockImplementation(async () => {
    throw new Error('Unexpected request')
  })
  await databaseClient.delete(schema.matchDecision)
  await databaseClient.delete(schema.mediaItem)
  await databaseClient.delete(schema.providerSnapshot)
  await databaseClient.delete(schema.artist)
  await databaseClient
    .insert(schema.artist)
    .values({ id: artistId, name: 'Artist Fixture' })
  await databaseClient.insert(schema.mediaItem).values([
    {
      id: albumId,
      slug: albumId,
      title: 'Album Fixture',
      mediaType: 'album',
      releaseDate: new Date('2001-04-02T00:00:00Z'),
    },
    { id: trackId, slug: trackId, title: 'Track Fixture', mediaType: 'track' },
  ])
  await databaseClient.insert(schema.album).values({ mediaItemId: albumId })
  await databaseClient.insert(schema.mediaCredit).values([
    { mediaItemId: albumId, artistId, role: 'artist' },
    { mediaItemId: trackId, artistId, role: 'artist' },
  ])
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query('drop database ' + database)
  await admin.end()
  vi.unstubAllGlobals()
})

function decisions() {
  return databaseClient
    .select()
    .from(schema.matchDecision)
    .orderBy(asc(schema.matchDecision.decidedAt), asc(schema.matchDecision.id))
}

describe('MusicBrainz Core decisions', () => {
  async function mockCatalogue() {
    const catalogue = await import('@/services/album-catalogue')
    const group = {
      id: firstMbid,
      title: 'Alternate published title',
      'first-release-date': '2001-04-02',
      'artist-credit': [
        { artist: { id: randomUUID(), name: 'Alternate credited name' } },
      ],
    }
    const edition = { ...group, id: secondMbid }
    const revision = 'fixture-r1'
    const snapshotDate = '2026-11-28'
    return vi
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
  }

  it('records the chosen album edition, then its dismissal, and nothing for a refused one', async () => {
    const { chooseCoreMatch, removeCoreMatch } =
      await import('@/services/musicbrainz-source-matches')
    const { readMusicBrainzCoreStates } =
      await import('@/services/musicbrainz-core-state')
    const lookup = await mockCatalogue()
    try {
      const scope = {
        kind: 'album',
        id: albumId,
      } satisfies MusicBrainzCoreScope
      await chooseCoreMatch(
        scope,
        { referenceType: 'release', externalId: secondMbid },
        ownerId,
      )
      const [coreRow] = await databaseClient
        .select({ id: schema.musicBrainzCoreMatch.id })
        .from(schema.musicBrainzCoreMatch)
      const [chosen, ...others] = await decisions()
      expect(others).toEqual([])
      expect(chosen).toMatchObject({
        subjectKind: 'album',
        subjectId: albumId,
        subjectIdentity: {
          title: 'Album Fixture',
          credits: ['Artist Fixture'],
          year: 2001,
        },
        provider: 'musicbrainz-core',
        step: 'core-match',
        action: 'choose-candidate',
        origin: 'search',
        chosenReferenceType: 'release',
        chosenExternalId: secondMbid,
        chosenIdentity: {
          title: 'Alternate published title',
          credits: ['Alternate credited name'],
          year: 2001,
        },
        decidedByUserId: ownerId,
        details: { coreMatchId: coreRow?.id },
        supersededById: null,
      })

      // Choosing the same identity again writes nothing new.
      await chooseCoreMatch(
        scope,
        { referenceType: 'release', externalId: secondMbid },
        ownerId,
      )
      expect(await decisions()).toHaveLength(1)

      const state = (
        await readMusicBrainzCoreStates(databaseClient, {
          mediaItemIds: [albumId],
        })
      ).media.get(albumId)
      if (!state) throw new Error('Missing Core state.')
      await removeCoreMatch(scope, state.updatedAt, ownerId)
      const [, dismissed] = await decisions()
      expect(dismissed).toMatchObject({
        subjectKind: 'album',
        subjectId: albumId,
        provider: 'musicbrainz-core',
        step: 'core-match',
        action: 'reject-match',
        origin: 'current-match',
        chosenReferenceType: 'release',
        chosenExternalId: secondMbid,
        chosenIdentity: {
          title: 'Alternate published title',
          credits: ['Alternate credited name'],
        },
        decidedByUserId: ownerId,
        details: { coreMatchId: coreRow?.id, matchedBy: 'manual' },
      })
      expect((await decisions())[0]?.supersededById).toBe(dismissed?.id)

      // A stale dismissal is refused and leaves no decision.
      await expect(
        removeCoreMatch(scope, state.updatedAt, ownerId),
      ).rejects.toMatchObject({ statusCode: 409 })
      // An ID absent from the catalogue is refused and leaves no decision.
      await expect(
        chooseCoreMatch(
          scope,
          {
            referenceType: 'release',
            externalId: '44444444-4444-4444-8444-444444444444',
          },
          ownerId,
        ),
      ).rejects.toMatchObject({ statusCode: 404 })
      expect(await decisions()).toHaveLength(2)
    } finally {
      lookup.mockRestore()
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('records an artist dismissal but nothing for automatic matches', async () => {
    const { removeCoreMatch } =
      await import('@/services/musicbrainz-source-matches')
    const { persistAutomaticCoreMatch, readMusicBrainzCoreStates } =
      await import('@/services/musicbrainz-core-state')
    const scope = {
      kind: 'artist',
      id: artistId,
    } satisfies MusicBrainzCoreScope
    const match: CoreMatch = {
      revision: 'fixture-1',
      snapshotDate: '2026-11-28',
      matchedBy: 'artist',
      identities: [
        {
          provider: 'musicbrainz',
          referenceType: 'artist',
          externalId: firstMbid,
        },
      ],
      comparison: {
        title: 'Artist Fixture',
        sourceTitle: 'Artist Source',
        artists: [],
        sourceArtists: [],
      },
      record: { fixture: true },
    }
    expect(
      await databaseClient.transaction((tx) =>
        persistAutomaticCoreMatch(tx, scope, match),
      ),
    ).toBe(true)
    expect(await decisions()).toEqual([])
    const state = (
      await readMusicBrainzCoreStates(databaseClient, { artistIds: [artistId] })
    ).artists.get(artistId)
    if (!state) throw new Error('Missing Core state.')
    await removeCoreMatch(scope, state.updatedAt, ownerId)
    expect(await decisions()).toEqual([
      expect.objectContaining({
        subjectKind: 'artist',
        subjectId: artistId,
        subjectIdentity: { title: 'Artist Fixture', credits: [], year: null },
        provider: 'musicbrainz-core',
        step: 'core-match',
        action: 'reject-match',
        origin: 'current-match',
        chosenReferenceType: 'artist',
        chosenExternalId: firstMbid,
        chosenIdentity: { title: 'Artist Source', credits: [], year: null },
        decidedByUserId: ownerId,
        details: expect.objectContaining({ matchedBy: 'artist' }),
      }),
    ])
  })

  it('records the live recording the owner chose', async () => {
    const { chooseLiveRecording } =
      await import('@/services/musicbrainz-source-matches')
    const scope = { kind: 'track', id: trackId } satisfies MusicBrainzCoreScope
    request.mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname
      if (path === `/ws/2/recording/${firstMbid}`)
        return Response.json({
          id: firstMbid,
          title: 'Recording Fixture',
          'first-release-date': '1999-05-01',
          'artist-credit': [{ artist: { name: 'Recording Credit' } }],
        })
      if (path === `/ws/2/recording/${secondMbid}`)
        return Response.json({ id: firstMbid, title: 'Recording Fixture' })
      throw new Error('Unexpected recording request.')
    })
    await chooseLiveRecording(scope, firstMbid, ownerId)
    const [reference] = await databaseClient
      .select({ id: schema.providerReference.id })
      .from(schema.providerReference)
    expect(await decisions()).toEqual([
      expect.objectContaining({
        subjectKind: 'track',
        subjectId: trackId,
        subjectIdentity: {
          title: 'Track Fixture',
          credits: ['Artist Fixture'],
          year: null,
        },
        provider: 'musicbrainz',
        step: 'recording-lookup',
        action: 'choose-candidate',
        origin: 'search',
        chosenReferenceType: 'recording',
        chosenExternalId: firstMbid,
        chosenIdentity: {
          title: 'Recording Fixture',
          credits: ['Recording Credit'],
          year: 1999,
        },
        decidedByUserId: ownerId,
        details: { providerReferenceId: reference?.id },
      }),
    ])
    // A recording whose ID changed is refused and leaves no decision.
    await expect(
      chooseLiveRecording(scope, secondMbid, ownerId),
    ).rejects.toMatchObject({ statusCode: 409 })
    expect(await decisions()).toHaveLength(1)
  })
})
