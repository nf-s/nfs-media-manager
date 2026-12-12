import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import type { TaskJobContext } from '@/services/jobs'
import { advanceSpotifyPlaylistLinks } from '@/services/spotify-playlist-links'

const database = `playlist_links_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const account = 'fixture-listener'
const captureId = 'earlier-capture'
const batchId = 'earlier-link-run'
const playlistId = 'fixture-playlist'
const manualId = 'manually-chosen-track'
const currentId = 'replacement-playlist-track'

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/services/lastfm-scrobbles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/lastfm-scrobbles')>()),
  getLastfmAccount: async () => account,
}))

let created = false
beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

function taskContext(interrupt = false): TaskJobContext {
  return {
    jobId: 'fixture-background-job',
    requestedByUserId: null,
    assertActive: async () => {},
    isActive: async () => true,
    log: async () => {},
    progress: async () => {},
    activity: async () => {},
    checkpoint: (write) =>
      fixture.transaction(async (tx) => {
        const result = await write(tx)
        if (interrupt) throw new Error('Simulated interruption')
        return result
      }),
  }
}

it('resumes an older listening checkpoint using its own capture after the playlist changes', async () => {
  await fixture.insert(schema.scrapeJob).values({
    id: captureId,
    provider: 'spotify',
    status: 'succeeded',
    scope: {},
    options: {},
  })
  await fixture.insert(schema.spotifyPlaylistCapture).values({
    jobId: captureId,
    target: {},
    complete: true,
  })
  await fixture.insert(schema.spotifyPlaylistCapturePage).values({
    jobId: captureId,
    page: 1,
    data: {},
  })
  await fixture.insert(schema.libraryChangeBatch).values({
    id: batchId,
    trigger: 'playlist-import',
  })
  const legacyCursor = {
    phase: 'plan',
    batchId,
    account,
    page: 0,
    pageCount: 0,
    after: null,
  }
  await fixture.insert(schema.spotifyPlaylistImportWrite).values({
    jobId: captureId,
    playlistId,
    phase: 'published',
    links: legacyCursor,
    priorTracks: [],
  })
  const capturedTitles = Array.from(
    { length: 26 },
    (_, index) => `Captured ${String(index).padStart(2, '0')}`,
  )
  await fixture.insert(schema.spotifyPlaylistImportTrack).values(
    capturedTitles.map((title, index) => ({
      jobId: captureId,
      spotifyId: `captured${String(index).padStart(14, '0')}`,
      firstPage: 1,
      firstPosition: index + 1,
      data: { title },
    })),
  )
  const replacementTitle = 'Replacement recording'
  await fixture.insert(schema.mediaItem).values([
    {
      id: manualId,
      slug: manualId,
      title: 'Manual recording',
      mediaType: 'track',
    },
    {
      id: currentId,
      slug: currentId,
      title: replacementTitle,
      mediaType: 'track',
    },
  ])
  await fixture
    .insert(schema.libraryTrack)
    .values([
      { mediaItemId: manualId },
      { mediaItemId: currentId, spotifyTrackId: 'replacement00000000000' },
    ])
  await fixture.insert(schema.playlist).values({
    id: playlistId,
    kind: 'playlist',
    source: 'spotify',
    name: 'Fixture playlist',
  })
  await fixture.insert(schema.playlistItem).values({
    playlistId,
    mediaItemId: currentId,
    position: 1,
  })
  const artistKey = 'fixture artist'
  const names = [...capturedTitles, replacementTitle].map((title) => ({
    artistKey,
    trackKey: title.toLowerCase(),
  }))
  await fixture.insert(schema.lastfmScrobble).values(
    [...capturedTitles, replacementTitle].map((title) => ({
      id: randomUUID(),
      username: account,
      artistName: 'Fixture Artist',
      artistKey,
      trackName: title,
      trackKey: title.toLowerCase(),
      listenedAt: new Date('2025-01-01T00:00:00Z'),
    })),
  )
  await fixture.insert(schema.lastfmTrackSource).values(
    names.map((name) => ({
      ...name,
      username: account,
      trackMediaItemId: manualId,
      manuallyMatched: true,
    })),
  )
  const readState = () =>
    fixture.query.spotifyPlaylistImportWrite.findFirst({
      where: eq(schema.spotifyPlaylistImportWrite.jobId, captureId),
    })
  const readPages = () => fixture.select().from(schema.spotifyPlaylistLinkPage)

  await expect(
    advanceSpotifyPlaylistLinks(taskContext(true), captureId),
  ).rejects.toThrow('Simulated interruption')
  expect(await readPages()).toEqual([])
  expect((await readState())?.links).toEqual(legacyCursor)

  const advance = () => advanceSpotifyPlaylistLinks(taskContext(), captureId)
  expect(await advance()).toBe(false)
  expect(await readPages()).toEqual([
    { captureJobId: captureId, page: 0, names: names.slice(0, -1) },
  ])
  expect(await advance()).toBe(false)
  expect((await readState())?.links).toMatchObject({
    phase: 'sources',
    page: 0,
    nameOffset: 25,
  })
  expect(await advance()).toBe(false)
  expect(await advance()).toBe(false)
  expect(await advance()).toBe(true)
  expect(await advance()).toBe(true)
  expect(await readState()).toMatchObject({
    links: { phase: 'done' },
    priorTracks: null,
  })
  expect(await readPages()).toEqual([])
  expect(
    await fixture.select().from(schema.spotifyPlaylistImportTrack),
  ).toEqual([])
  expect(
    await fixture.select().from(schema.spotifyPlaylistCapturePage),
  ).toEqual([])
  expect(await fixture.select().from(schema.libraryChangeBatch)).toEqual([])
  expect(await fixture.select().from(schema.lastfmTrackLink)).toHaveLength(26)
  expect(
    await fixture.query.libraryTrack.findFirst({
      where: eq(schema.libraryTrack.mediaItemId, manualId),
    }),
  ).toMatchObject({ scrobbleCount: 26 })
  expect(await fixture.select().from(schema.lastfmTrackSource)).toEqual(
    expect.arrayContaining(
      names.map((name) => ({
        ...name,
        username: account,
        trackMediaItemId: manualId,
        manuallyMatched: true,
        candidateIds: null,
      })),
    ),
  )
})
