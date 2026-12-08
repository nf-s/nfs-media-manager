import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { createMiddleware } from 'hono/factory'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { env } from '@/env'
import albumsApi from '@/routes/albums'
import * as schema from '@/schemas/db'
import { patchAlbum, patchFilm } from '@/services/media'

const database = 'match_decision_media_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
const fetch = vi.fn<typeof globalThis.fetch>()

vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
vi.mock('@/middlewares/auth', () => ({
  authMiddleware: () => createMiddleware(async (_context, next) => next()),
  mutationOriginMiddleware: () =>
    createMiddleware(async (_context, next) => next()),
}))

const albumId = 'album-fixture'
const otherAlbumId = 'album-other'
const filmId = 'film-fixture'
const failedJobId = 'failed-rym-lookup'
const otherJobId = 'failed-rym-lookup-other'
const chosenUrl = 'https://rateyourmusic.com/release/album/fixture/chosen/'
const otherUrl = 'https://rateyourmusic.com/release/album/fixture/other/'

let created = false
beforeAll(async () => {
  fetch.mockRejectedValue(new Error('Unexpected provider request'))
  vi.stubGlobal('fetch', fetch)
  await admin.connect()
  await admin.query('create database ' + database)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
})
beforeEach(async () => {
  await databaseClient.delete(schema.matchDecision)
  await databaseClient.delete(schema.scrapeJob)
  await databaseClient.delete(schema.mediaItem)
  await databaseClient.delete(schema.artist)
  await databaseClient
    .insert(schema.artist)
    .values({ id: 'artist-fixture', name: 'Fixture Artist' })
  await databaseClient.insert(schema.mediaItem).values([
    {
      id: albumId,
      slug: albumId,
      title: 'Fixture Album',
      mediaType: 'album',
      releaseDate: new Date('2001-05-06T00:00:00Z'),
    },
    {
      id: otherAlbumId,
      slug: otherAlbumId,
      title: 'Other Album',
      mediaType: 'album',
    },
    { id: filmId, slug: filmId, title: 'Fixture Film', mediaType: 'film' },
  ])
  await databaseClient
    .insert(schema.album)
    .values([{ mediaItemId: albumId }, { mediaItemId: otherAlbumId }])
  await databaseClient.insert(schema.film).values({ mediaItemId: filmId })
  await databaseClient.insert(schema.mediaCredit).values({
    mediaItemId: albumId,
    artistId: 'artist-fixture',
    role: 'artist',
  })
  for (const { jobId, mediaItemId } of [
    { jobId: failedJobId, mediaItemId: albumId },
    { jobId: otherJobId, mediaItemId: otherAlbumId },
  ]) {
    await databaseClient.insert(schema.scrapeJob).values({
      id: jobId,
      provider: 'rym',
      status: 'failed',
      scope: {},
      options: {},
    })
    await databaseClient.insert(schema.scrapeJobItem).values({
      id: `${jobId}-item`,
      jobId,
      mediaItemId,
      provider: 'rym',
      status: 'failed',
    })
  }
  await databaseClient.insert(schema.scrapeJobLog).values({
    id: 'failed-rym-lookup-log',
    jobId: failedJobId,
    level: 'error',
    message: 'Several releases matched',
    metadata: {
      classification: 'ambiguous',
      diagnostics: [
        {
          stage: 'serply.search',
          evidence: {
            candidates: [
              {
                reason: 'title-mismatch',
                response: { title: 'Fixture Album', link: chosenUrl },
              },
              {
                reason: 'artist-mismatch',
                response: { title: 'Fixture Album (Live)', link: otherUrl },
              },
            ],
          },
        },
        { stage: 'serply.selection', evidence: { reason: 'several-close' } },
      ],
    },
  })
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
    .orderBy(schema.matchDecision.decidedAt)
}

function overrides(mediaItemId: string) {
  return databaseClient
    .select()
    .from(schema.providerReferenceOverride)
    .where(eq(schema.providerReferenceOverride.mediaItemId, mediaItemId))
    .orderBy(schema.providerReferenceOverride.createdAt)
}

const override = (externalId: string) => ({
  provider: 'rym',
  referenceType: 'rym-url',
  externalId,
})

describe('manual matching decisions for album and film identifiers', () => {
  it('records a chosen job candidate with the evidence the job kept', async () => {
    const response = await albumsApi.request(`/${albumId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        referenceOverrides: [override(chosenUrl)],
        match: {
          origin: 'job-candidates',
          jobId: failedJobId,
          candidate: {
            title: 'Fixture Album',
            credits: ['Fixture Artist'],
            releaseDate: '2001',
          },
        },
        note: 'Chosen from the kept list',
      }),
    })
    expect(response.status).toBe(200)
    const [saved] = await overrides(albumId)
    expect(await decisions()).toEqual([
      expect.objectContaining({
        subjectKind: 'album',
        subjectId: albumId,
        subjectIdentity: {
          title: 'Fixture Album',
          credits: ['Fixture Artist'],
          year: 2001,
        },
        provider: 'rym',
        step: 'album-lookup',
        action: 'choose-candidate',
        origin: 'job-candidates',
        chosenReferenceType: 'rym-url',
        chosenExternalId: chosenUrl,
        chosenIdentity: {
          title: 'Fixture Album',
          credits: ['Fixture Artist'],
          year: 2001,
        },
        jobId: failedJobId,
        jobItemId: `${failedJobId}-item`,
        classification: 'ambiguous',
        reasonCode: 'several-close',
        candidates: [
          expect.objectContaining({
            rank: 1,
            referenceType: 'rym-url',
            externalId: chosenUrl,
            title: 'Fixture Album',
            url: chosenUrl,
            reason: 'title-mismatch',
          }),
          expect.objectContaining({ rank: 2, externalId: otherUrl }),
        ],
        details: { overrideId: saved?.id },
        note: 'Chosen from the kept list',
        decidedByUserId: null,
        supersededById: null,
      }),
    ])
  })

  it('records a typed identifier and supersedes the earlier choice', async () => {
    await patchAlbum(
      albumId,
      {
        referenceOverrides: [override(otherUrl)],
        match: { origin: 'search', query: 'fixture album' },
      },
      null,
    )
    await patchAlbum(
      albumId,
      {
        referenceOverrides: [override(chosenUrl)],
        match: { origin: 'identifier' },
      },
      null,
    )
    const [first, second] = await decisions()
    const saved = await overrides(albumId)
    expect(first).toMatchObject({
      action: 'choose-candidate',
      origin: 'search',
      chosenExternalId: otherUrl,
      jobId: null,
      candidates: null,
      details: { query: 'fixture album', overrideId: saved[0]?.id },
      supersededById: second?.id,
    })
    expect(second).toMatchObject({
      action: 'enter-identifier',
      origin: 'identifier',
      chosenExternalId: chosenUrl,
      chosenIdentity: null,
      details: { overrideId: saved[1]?.id },
      supersededById: null,
    })
  })

  it('treats a request without a choice as a typed identifier', async () => {
    await patchAlbum(
      albumId,
      { referenceOverrides: [override(chosenUrl)] },
      null,
    )
    expect(await decisions()).toEqual([
      expect.objectContaining({
        action: 'enter-identifier',
        origin: 'identifier',
      }),
    ])
  })

  it('refuses a job that did not look up the album and keeps nothing', async () => {
    await expect(
      patchAlbum(
        albumId,
        {
          referenceOverrides: [override(chosenUrl)],
          match: { origin: 'job-candidates', jobId: otherJobId },
        },
        null,
      ),
    ).rejects.toMatchObject({ response: { statusCode: 422 } })
    expect(await overrides(albumId)).toEqual([])
    expect(await decisions()).toEqual([])
  })

  it('writes no decision without an identifier and records the Spotify link', async () => {
    await patchAlbum(
      albumId,
      { title: 'Fixture Album', match: { origin: 'identifier' } },
      null,
    )
    expect(await decisions()).toEqual([])
    const spotifyUrl = 'https://open.spotify.com/album/0123456789abcdefghijkl'
    await patchAlbum(albumId, { spotifyUrl }, null)
    expect(await decisions()).toEqual([
      expect.objectContaining({
        subjectKind: 'album',
        provider: 'spotify',
        step: 'album-lookup',
        action: 'enter-identifier',
        origin: 'identifier',
        chosenReferenceType: 'album',
        chosenExternalId: spotifyUrl,
        details: null,
      }),
    ])
  })

  it('records a film identifier', async () => {
    await patchFilm(
      filmId,
      {
        referenceOverrides: [
          { provider: 'tmdb', referenceType: 'tmdb', externalId: '603' },
        ],
        match: {
          origin: 'search',
          query: 'fixture film',
          candidate: {
            title: 'Fixture Film',
            credits: ['Fixture Director'],
            releaseDate: '1999-03-31',
          },
        },
      },
      null,
    )
    const [saved] = await overrides(filmId)
    expect(await decisions()).toEqual([
      expect.objectContaining({
        subjectKind: 'film',
        subjectId: filmId,
        subjectIdentity: { title: 'Fixture Film', credits: [], year: null },
        provider: 'tmdb',
        step: 'film-lookup',
        action: 'choose-candidate',
        origin: 'search',
        chosenReferenceType: 'tmdb',
        chosenExternalId: '603',
        chosenIdentity: {
          title: 'Fixture Film',
          credits: ['Fixture Director'],
          year: 1999,
        },
        details: { query: 'fixture film', overrideId: saved?.id },
      }),
    ])
  })
})
