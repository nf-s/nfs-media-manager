import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { hashPassword } from 'better-auth/crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { MusicBrainzLocalIdentitiesSchema } from '@repo/schemas/musicbrainz-local-identities'
import {
  MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
  MusicBrainzLocalRecordingLookupRequestSchema,
} from '@repo/schemas/musicbrainz-local'
import {
  withMusicBrainzLocalLookupCarrier,
  type MusicBrainzLocalLookupCarrier,
} from '@/services/musicbrainz-local/remote'
import { getMediaSourceSnapshot } from '@/services/history'
import { lookupTrackRecordingEvidence } from '@/services/track-recording-lookup'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { getMusicBrainzLocalIdentities } from '@/services/musicbrainz-local-identities'
import {
  identityFixture,
  seedMusicBrainzLocalIdentityFixture,
} from './fixtures/musicbrainz-local-identities'

const owner = vi.hoisted(() => ({
  id: 'fixture-identities-owner',
  email: 'owner@example.test',
  origin: 'https://identities.example.test',
}))
vi.mock('@/env', async (importOriginal) => {
  const { env } = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...env,
      RUNTIME_KIND: 'node',
      MUSICBRAINZ_LOCAL_DATABASE_URL: undefined,
      APP_URL: owner.origin,
      AUTH_BASE_URL: owner.origin,
      TRUSTED_ORIGINS: [owner.origin],
      OWNER_USER_ID: owner.id,
      OWNER_EMAIL: owner.email,
    },
  }
})
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

const database = 'mb_local_identities_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: 'postgres' })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
let created = false
let cookie = ''

async function request(path: string) {
  const { default: app } = await import('@/app')
  return app.request(new URL(path, owner.origin), {
    headers: { cookie, origin: owner.origin },
  })
}

const ResponseSchema = z.object({ data: MusicBrainzLocalIdentitiesSchema })

async function read(id: string) {
  const response = await request(
    `/api/v1/media/${encodeURIComponent(id)}/musicbrainz-local-ids`,
  )
  expect(response.status).toBe(200)
  return ResponseSchema.parse(await response.json()).data
}

beforeAll(async () => {
  await admin.connect()
  await admin.query('create database ' + database)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  const password = randomUUID()
  await fixture.insert(schema.user).values({
    id: owner.id,
    name: 'Fixture Owner',
    email: owner.email,
    role: 'admin',
  })
  await fixture.insert(schema.account).values({
    id: 'fixture-identities-account',
    userId: owner.id,
    providerId: 'credential',
    accountId: owner.id,
    password: await hashPassword(password),
    updatedAt: new Date(),
  })
  const login = await (
    await import('@/app')
  ).default.request(new URL('/api/auth/sign-in/email', owner.origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: owner.origin },
    body: JSON.stringify({ email: owner.email, password }),
  })
  expect(login.status).toBe(200)
  cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  await seedMusicBrainzLocalIdentityFixture(fixture)
  await fixture.insert(schema.mediaItem).values({
    id: 'fixture-mb-unread',
    slug: 'fixture-mb-unread',
    mediaType: 'album',
    title: 'Unread Album',
  })
  await fixture
    .insert(schema.album)
    .values({ mediaItemId: 'fixture-mb-unread' })
  await fixture.insert(schema.mediaItem).values({
    id: 'fixture-mb-film',
    slug: 'fixture-mb-film',
    mediaType: 'film',
    title: 'Example Film',
  })
}, 120_000)

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database if exists ${database}`)
  await admin.end()
})

describe('external IDs from the local MusicBrainz database', () => {
  it('batches a typed pair, reopens the receipt, reuses it and records a failed refresh', async () => {
    const ids = ['lookup-recording', 'lookup-track']
    const recording = '00000000-0000-4000-8000-000000000001'
    const releaseTrack = '00000000-0000-4000-8000-000000000002'
    for (const id of ids) {
      await fixture.insert(schema.mediaItem).values({
        id,
        slug: id,
        mediaType: 'track',
        title: 'Fixture recording',
      })
      await fixture.insert(schema.libraryTrack).values({ mediaItemId: id })
      await fixture.insert(schema.providerReference).values({
        id,
        mediaItemId: id,
        provider: 'musicbrainz',
        referenceType: id === 'lookup-track' ? 'release-track' : 'recording',
        externalId: id === 'lookup-track' ? releaseTrack : recording,
      })
    }
    const contractVersion = MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION
    let lookups = 0
    const carrier: MusicBrainzLocalLookupCarrier = async (path, init) => {
      if (path === '/v1/status')
        return Response.json({
          contractVersion,
          exportName: 'fixture',
          buildCommit: null,
        })
      lookups++
      if (lookups > 1)
        return Response.json(
          { message: 'Temporary failure', token: 'fixture-only-private-value' },
          { status: 503 },
        )
      const { inputs } = MusicBrainzLocalRecordingLookupRequestSchema.parse(
        JSON.parse(init.body ?? 'null'),
      )
      expect(inputs.map((row) => row.mbid)).toEqual([recording, releaseTrack])
      return Response.json({
        contractVersion,
        result: {
          status: 'ok',
          exportName: 'fixture',
          elapsedMs: 2,
          results: inputs.map(({ key, mbid }) => ({
            key,
            outcome: 'matched',
            truncated: false,
            recordings: [
              {
                method: mbid === recording ? 'mbid' : 'track-redirect',
                mbid: recording,
                lengthMs: 1000,
                isrcs: [],
                spotifyTrackIds: [],
                tidalTrackIds: [],
              },
            ],
          })),
        },
      })
    }
    await withMusicBrainzLocalLookupCarrier(carrier, async () => {
      const first = await lookupTrackRecordingEvidence(ids)
      for (const id of ids) {
        const entry = first.get(id)
        expect(entry?.status).toBe('confirmed')
        if (!entry) throw new Error('Missing fixture receipt')
        expect(
          (await getMediaSourceSnapshot(id, 'musicbrainz', entry.snapshotId))
            .data,
        ).toMatchObject({
          response: {
            status: 200,
            body: {
              state: 'captured',
              text: expect.stringContaining('track-redirect'),
            },
          },
          subjectKeys: [expect.any(String)],
        })
      }
      expect(await lookupTrackRecordingEvidence(ids)).toEqual(first)
      expect(lookups).toBe(1)
      await fixture.insert(schema.providerReference).values({
        id: 'second-track-id',
        mediaItemId: 'lookup-track',
        provider: 'musicbrainz',
        referenceType: 'release-track',
        externalId: '00000000-0000-4000-8000-000000000003',
      })
      const changed = await lookupTrackRecordingEvidence(ids)
      const failed = changed.get('lookup-recording')
      expect(failed).toMatchObject({
        status: 'unavailable',
        reason: 'unreachable',
      })
      if (!failed) throw new Error('Missing failed lookup')
      const snapshot = await getMediaSourceSnapshot(
        'lookup-recording',
        'musicbrainz',
        failed.snapshotId,
      )
      expect(snapshot.data).toMatchObject({
        response: {
          status: 503,
          body: {
            state: 'captured',
            text: expect.stringContaining('Temporary failure'),
          },
        },
      })
      expect(JSON.stringify(snapshot.data)).not.toContain(
        'fixture-only-private-value',
      )
      expect(lookups).toBe(2)
    })
  })
  it('shows release-level links of an album known only by its release group', async () => {
    const { groupOnly } = identityFixture
    const result = await read(groupOnly.id)
    expect(result.identified).toEqual({
      entityType: 'release-group',
      mbid: groupOnly.group,
      matchMethod: 'title-artist',
      basis: 'name',
    })
    expect(result.musicBrainz).toEqual({
      entityType: 'release-group',
      mbid: groupOnly.group,
    })
    const services = result.ids
      .filter((id) => id.sources.some((s) => s.mbid === groupOnly.release))
      .map((id) => `${id.service}/${id.kind}`)
    expect(services).toEqual(
      expect.arrayContaining([
        'spotify/album',
        'applemusic/album',
        'deezer/album',
        'bleep/release',
      ]),
    )
    const spotify = result.ids.find((id) => id.service === 'spotify')
    expect(spotify).toMatchObject({
      value: groupOnly.spotify,
      url: `https://open.spotify.com/album/${groupOnly.spotify}`,
      sources: [
        {
          entityType: 'release',
          mbid: groupOnly.release,
          linkType: 'streaming',
          ended: false,
          exportName: identityFixture.exportName,
        },
      ],
      workingId: {
        origin: 'pass',
        decidedBy: 'only',
        sourceMbid: groupOnly.release,
      },
    })
    // Evidence only: the pass writes no Bleep working ID.
    expect(
      result.ids.find((id) => id.service === 'bleep')?.workingId,
    ).toBeNull()
  })

  it('marks the selected candidate and its deciding step', async () => {
    const { editions } = identityFixture
    const result = await read(editions.id)
    const spotify = result.ids.filter((id) => id.service === 'spotify')
    expect(spotify.map((id) => [id.value, id.workingId?.decidedBy])).toEqual([
      [editions.spotifyStandard, undefined],
      [editions.spotifyDeluxe, 'edition'],
    ])
    expect(spotify[0]?.workingId).toBeNull()
    const deezer = result.ids.filter((id) => id.service === 'deezer')
    expect(deezer.map((id) => [id.value, id.sources.length])).toEqual([
      [editions.deezerStandard, 2],
      [editions.deezerDeluxe, 1],
    ])
    expect(deezer[0]?.workingId?.decidedBy).toBe('most-linked')
    // An ID the library held before the pass is the library's.
    expect(result.ids.find((id) => id.service === 'tidal')?.workingId).toEqual({
      origin: 'library',
      decidedBy: null,
      sourceMbid: null,
    })
    // No MusicBrainz reference: the header link comes from the evidence.
    expect(result.musicBrainz).toEqual({
      entityType: 'release-group',
      mbid: editions.group,
    })
  })

  it('reports an ended link and keeps the current one as the working ID', async () => {
    const { ended } = identityFixture
    const result = await read(ended.id)
    const tidal = result.ids.filter((id) => id.service === 'tidal')
    expect(
      tidal.map((id) => [
        id.value,
        id.sources[0]?.ended,
        id.workingId?.decidedBy,
      ]),
    ).toEqual([
      [ended.tidalEnded, true, undefined],
      [ended.tidalCurrent, false, 'official'],
    ])
    expect(result.ids.find((id) => id.service === 'discogs')?.url).toBe(
      `https://www.discogs.com/master/${ended.discogsMaster}`,
    )
  })

  it('returns nothing for an album the pass has not reached', async () => {
    expect(
      await getMusicBrainzLocalIdentities({
        kind: 'media',
        id: 'fixture-mb-unread',
      }),
    ).toEqual({ identified: null, musicBrainz: null, ids: [] })
  })

  it('rejects films, unknown items and anonymous requests', async () => {
    for (const id of ['fixture-mb-film', 'fixture-mb-missing'])
      expect(
        (await request(`/api/v1/media/${id}/musicbrainz-local-ids`)).status,
      ).toBe(404)
    const { default: app } = await import('@/app')
    const anonymous = await app.request(
      new URL(
        `/api/v1/media/${identityFixture.groupOnly.id}/musicbrainz-local-ids`,
        owner.origin,
      ),
    )
    expect(anonymous.status).toBe(401)
  })
})
